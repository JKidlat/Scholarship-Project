import {
  parseAllowedOrigins,
  buildCorsHeaders,
  isOriginForbidden,
  defaultEnvReader,
  type EnvReader,
} from '../_shared/cors.ts';
import { okResponse, errorResponse } from '../_shared/response.ts';
import {
  createSupabaseClients,
  verifyCaller,
  hasAllowedAdminRole,
} from '../_shared/auth.ts';

export interface AdminManageLogoDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any }>;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const BUCKET = 'scholarship-logos';

export function detectImageSignature(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }

  return null;
}

function randomToken(len = 6): string {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, len);
}

export async function handleRequest(req: Request, deps: AdminManageLogoDeps = {}): Promise<Response> {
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

  try {
    const { serviceClient } = deps.createClients
      ? await deps.createClients(req.headers.get('authorization'))
      : await createSupabaseClients(req.headers.get('authorization'), envReader);

    const { user, admin, error: authErr } = await verifyCaller(req, serviceClient);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', authErr || 'Authentication required.', corsHeaders);
    }
    if (!hasAllowedAdminRole(admin, ['super_admin', 'admin', 'editor'])) {
      return errorResponse(403, 'FORBIDDEN', 'Active administrator privileges required to manage logos.', corsHeaders);
    }

    if (req.method === 'POST') {
      const formData = await req.formData().catch(() => null);
      if (!formData) {
        return errorResponse(400, 'INVALID_MULTIPART', 'Expected multipart/form-data upload.', corsHeaders);
      }

      const file = formData.get('file');
      const targetType = String(formData.get('targetType') || 'scholarship').trim();
      const targetId = String(formData.get('targetId') || '').trim() || null;
      const altText = String(formData.get('altText') || '').trim() || null;
      let previousStoragePath = String(formData.get('previousStoragePath') || '').trim() || null;

      if (!file || typeof (file as File).arrayBuffer !== 'function') {
        return errorResponse(400, 'VALIDATION_ERROR', 'Logo file is required.', corsHeaders);
      }
      if (targetType !== 'scholarship' && targetType !== 'provider') {
        return errorResponse(400, 'VALIDATION_ERROR', 'targetType must be scholarship or provider.', corsHeaders);
      }

      const uploadedFile = file as File;
      if (uploadedFile.size <= 0 || uploadedFile.size > MAX_FILE_BYTES) {
        return errorResponse(400, 'FILE_TOO_LARGE', 'Logo must be greater than 0 bytes and at most 5 MB.', corsHeaders);
      }

      const bytes = new Uint8Array(await uploadedFile.arrayBuffer());
      const detected = detectImageSignature(bytes);
      if (!detected) {
        return errorResponse(
          400,
          'INVALID_FILE_SIGNATURE',
          'Unsupported or invalid image binary. Only PNG, JPEG, and WebP raster images are permitted.',
          corsHeaders
        );
      }

      // Inspect current DB logo_storage_path before replacing if targetId supplied
      const table = targetType === 'provider' ? 'scholarship_providers' : 'scholarships';
      if (targetId) {
        const { data: existingRow, error: existingErr } = await serviceClient
          .from(table)
          .select('id, logo_storage_path')
          .eq('id', targetId)
          .maybeSingle();

        if (existingErr) {
          return errorResponse(500, 'TARGET_LOOKUP_FAILED', existingErr.message, corsHeaders);
        }
        if (!existingRow) {
          return errorResponse(404, 'TARGET_NOT_FOUND', `${targetType} record not found.`, corsHeaders);
        }
        if (!previousStoragePath && existingRow.logo_storage_path) {
          previousStoragePath = existingRow.logo_storage_path;
        }
      }

      const prefix = targetId ? `${targetType}s/${targetId}` : 'logos/pending';
      const newPath = `${prefix}/${Date.now()}_${randomToken(6)}.${detected.ext}`;

      const { error: uploadErr } = await serviceClient.storage
        .from(BUCKET)
        .upload(newPath, bytes, { contentType: detected.mime, upsert: false });

      if (uploadErr) {
        return errorResponse(500, 'STORAGE_UPLOAD_FAILED', uploadErr.message, corsHeaders);
      }

      const { data: pubUrlData } = serviceClient.storage.from(BUCKET).getPublicUrl(newPath);
      const publicUrl = pubUrlData?.publicUrl || '';

      if (targetId) {
        const updatePayload =
          targetType === 'provider'
            ? {
                logo_url: publicUrl,
                logo_storage_path: newPath,
                updated_at: new Date().toISOString(),
              }
            : {
                logo_url: publicUrl,
                logo_storage_path: newPath,
                ...(altText !== null ? { logo_alt_text: altText } : {}),
                logo_updated_at: new Date().toISOString(),
                updated_by: user.id,
                updated_at: new Date().toISOString(),
              };

        const { error: dbErr } = await serviceClient
          .from(table)
          .update(updatePayload)
          .eq('id', targetId);

        if (dbErr) {
          // Roll back new storage object immediately so Storage does not drift from DB
          await serviceClient.storage.from(BUCKET).remove([newPath]);
          return errorResponse(
            500,
            'LOGO_DB_UPDATE_FAILED',
            `Database update failed (${dbErr.message}); newly uploaded object was removed.`,
            corsHeaders
          );
        }
      }

      let cleanupPending = false;
      if (previousStoragePath && previousStoragePath !== newPath) {
        const { error: removeOldErr } = await serviceClient.storage
          .from(BUCKET)
          .remove([previousStoragePath]);

        if (removeOldErr) {
          cleanupPending = true;
          await serviceClient.from('storage_cleanup_queue').insert({
            bucket_id: BUCKET,
            storage_path: previousStoragePath,
            reason: `logo_replace_${targetType}`,
            last_error: removeOldErr.message,
          });
        }
      }

      return okResponse(
        {
          url: publicUrl,
          storagePath: newPath,
          mimeType: detected.mime,
          cleanupPending,
        },
        corsHeaders,
        'Logo uploaded and persisted.'
      );
    }

    if (req.method === 'DELETE') {
      const body = await req.json().catch(() => ({}));
      const targetType = String(body?.targetType || 'scholarship').trim();
      const targetId = String(body?.targetId || '').trim() || null;
      let storagePath = String(body?.storagePath || '').trim() || null;

      if (targetType !== 'scholarship' && targetType !== 'provider') {
        return errorResponse(400, 'VALIDATION_ERROR', 'targetType must be scholarship or provider.', corsHeaders);
      }

      const table = targetType === 'provider' ? 'scholarship_providers' : 'scholarships';
      if (targetId) {
        const { data: row, error: fetchErr } = await serviceClient
          .from(table)
          .select('id, logo_storage_path')
          .eq('id', targetId)
          .maybeSingle();

        if (fetchErr) return errorResponse(500, 'TARGET_LOOKUP_FAILED', fetchErr.message, corsHeaders);
        if (!row) return errorResponse(404, 'TARGET_NOT_FOUND', `${targetType} record not found.`, corsHeaders);

        storagePath = storagePath || row.logo_storage_path || null;

        const clearPayload =
          targetType === 'provider'
            ? { logo_url: null, logo_storage_path: null, updated_at: new Date().toISOString() }
            : {
                logo_url: null,
                logo_storage_path: null,
                logo_alt_text: null,
                logo_updated_at: new Date().toISOString(),
                updated_by: user.id,
                updated_at: new Date().toISOString(),
              };

        const { error: clearErr } = await serviceClient.from(table).update(clearPayload).eq('id', targetId);
        if (clearErr) return errorResponse(500, 'LOGO_DB_CLEAR_FAILED', clearErr.message, corsHeaders);
      }

      let cleanupPending = false;
      if (storagePath) {
        const { error: rmErr } = await serviceClient.storage.from(BUCKET).remove([storagePath]);
        if (rmErr) {
          cleanupPending = true;
          await serviceClient.from('storage_cleanup_queue').insert({
            bucket_id: BUCKET,
            storage_path: storagePath,
            reason: `logo_delete_${targetType}`,
            last_error: rmErr.message,
          });
        }
      }

      return okResponse(
        { removedStoragePath: storagePath, cleanupPending },
        corsHeaders,
        'Logo removed.'
      );
    }

    return errorResponse(405, 'METHOD_NOT_ALLOWED', 'Method not supported.', corsHeaders);
  } catch (err: any) {
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected error in admin-manage-logo.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
