import {
  parseAllowedOrigins,
  buildCorsHeaders,
  isOriginForbidden,
  defaultEnvReader,
  type EnvReader,
} from '../_shared/cors.ts';
import { okResponse, errorResponse } from '../_shared/response.ts';
import { createSupabaseClients, verifyCaller } from '../_shared/auth.ts';

export interface StudentDeleteDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any }>;
}

const AVATAR_BUCKET = 'avatars';

export async function handleRequest(req: Request, deps: StudentDeleteDeps = {}): Promise<Response> {
  const envReader = deps.envReader || defaultEnvReader;
  const origin = req.headers.get('origin');
  const allowedOrigins = parseAllowedOrigins(envReader);
  const corsHeaders = buildCorsHeaders(origin, allowedOrigins);

  if (req.method === 'OPTIONS') {
    if (isOriginForbidden(origin, allowedOrigins)) {
      return errorResponse(403, 'ORIGIN_FORBIDDEN', 'Origin not permitted.', corsHeaders);
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (isOriginForbidden(origin, allowedOrigins)) {
    return errorResponse(403, 'ORIGIN_FORBIDDEN', 'Origin not permitted.', corsHeaders);
  }
  if (req.method !== 'POST') {
    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Only POST is supported.', corsHeaders);
  }

  try {
    const { serviceClient } = deps.createClients
      ? await deps.createClients(req.headers.get('authorization'))
      : await createSupabaseClients(req.headers.get('authorization'), envReader);

    const { user, admin, error: authErr } = await verifyCaller(req, serviceClient);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', authErr || 'Authentication required.', corsHeaders);
    }

    // Explicitly protect ALL active admin roles (super_admin, admin, AND editor)
    if (admin && admin.is_active) {
      return errorResponse(
        403,
        'ADMIN_ACCOUNT_PROTECTED',
        'Administrator accounts (super_admin, admin, editor) cannot self-delete. Contact a Super Administrator.',
        corsHeaders
      );
    }

    const body = await req.json().catch(() => ({}));
    if (String(body?.confirmation || '').trim() !== 'DELETE') {
      return errorResponse(
        400,
        'CONFIRMATION_REQUIRED',
        'Confirmation string "DELETE" is required.',
        corsHeaders
      );
    }

    // Remove all avatar objects owned by this user in avatars/{user.id}/
    let queuedOrphans = 0;
    const folderPrefix = user.id;
    const { data: listedFiles } = await serviceClient.storage
      .from(AVATAR_BUCKET)
      .list(folderPrefix, { limit: 100 });

    if (Array.isArray(listedFiles) && listedFiles.length > 0) {
      const paths = listedFiles
        .filter((f: any) => f?.name)
        .map((f: any) => `${folderPrefix}/${f.name}`);

      if (paths.length > 0) {
        const { error: rmErr } = await serviceClient.storage.from(AVATAR_BUCKET).remove(paths);
        if (rmErr) {
          queuedOrphans = paths.length;
          await serviceClient.from('storage_cleanup_queue').insert(
            paths.map((storagePath: string) => ({
              bucket_id: AVATAR_BUCKET,
              storage_path: storagePath,
              reason: 'student_account_deleted_avatar_purge',
              last_error: rmErr.message,
            }))
          );
        }
      }
    }

    // Unlink email subscriptions & delete Auth user (cascades student_profiles, saved_scholarships, application_tracking)
    await serviceClient
      .from('email_subscriptions')
      .update({ user_id: null })
      .eq('user_id', user.id);

    const { error: delAuthErr } = await serviceClient.auth.admin.deleteUser(user.id);
    if (delAuthErr) {
      return errorResponse(500, 'ACCOUNT_DELETE_FAILED', delAuthErr.message, corsHeaders);
    }

    return okResponse(
      { deletedUserId: user.id, queuedOrphans },
      corsHeaders,
      'Your student account and associated data have been deleted.'
    );
  } catch (err: any) {
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected error deleting account.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
