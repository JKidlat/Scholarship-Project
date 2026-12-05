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

export interface AdminImportDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any }>;
}

const VALID_MODES = ['atomic_strict', 'skip_invalid_rows'] as const;

export async function handleRequest(req: Request, deps: AdminImportDeps = {}): Promise<Response> {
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

  let serviceClient: any = null;
  let createdLogId: string | null = null;

  try {
    const clients = deps.createClients
      ? await deps.createClients(req.headers.get('authorization'))
      : await createSupabaseClients(req.headers.get('authorization'), envReader);
    serviceClient = clients.serviceClient;

    const { user, admin, error: authErr } = await verifyCaller(req, serviceClient);
    if (!user) {
      return errorResponse(401, 'UNAUTHORIZED', authErr || 'Authentication required.', corsHeaders);
    }
    if (!hasAllowedAdminRole(admin, ['super_admin', 'admin'])) {
      return errorResponse(403, 'FORBIDDEN', 'Only Admin or Super Admin may execute bulk imports.', corsHeaders);
    }

    const body = await req.json().catch(() => null);
    const filename = String(body?.filename || '').trim();
    const sheetName = body?.sheetName ? String(body.sheetName).trim() : null;
    const mode = String(body?.mode || 'atomic_strict');
    const rows = Array.isArray(body?.rows) ? body.rows : null;

    if (!filename) {
      return errorResponse(400, 'VALIDATION_ERROR', 'filename is required.', corsHeaders);
    }
    if (!VALID_MODES.includes(mode as any)) {
      return errorResponse(400, 'VALIDATION_ERROR', 'mode must be atomic_strict or skip_invalid_rows.', corsHeaders);
    }
    if (!rows || rows.length === 0 || rows.length > 2000) {
      return errorResponse(400, 'VALIDATION_ERROR', 'rows must contain between 1 and 2000 records.', corsHeaders);
    }

    // 1. Pre-create import log row in its own committed request so atomic_strict rollback keeps audit history
    const { data: logRow, error: logCreateErr } = await serviceClient
      .from('scholarship_import_logs')
      .insert({
        filename,
        sheet_name: sheetName,
        mode,
        total_rows: rows.length,
        status: 'processing',
        imported_by: user.id,
      })
      .select('id')
      .single();

    if (logCreateErr || !logRow?.id) {
      return errorResponse(500, 'IMPORT_LOG_CREATE_FAILED', logCreateErr?.message || 'Unable to initialize import log.', corsHeaders);
    }
    createdLogId = logRow.id;

    // 2. Execute single-transaction PostgreSQL RPC
    const { data: rpcResult, error: rpcErr } = await serviceClient.rpc('import_scholarships_batch', {
      p_log_id: createdLogId,
      p_rows: rows,
      p_imported_by: user.id,
      p_mode: mode,
    });

    if (rpcErr) {
      // RPC transaction rolled back cleanly; update surviving pre-created log row to 'failed'
      await serviceClient
        .from('scholarship_import_logs')
        .update({
          status: 'failed',
          error_count: 1,
          error_details: [{ rowNumber: null, message: rpcErr.message }],
          completed_at: new Date().toISOString(),
        })
        .eq('id', createdLogId);

      return errorResponse(
        422,
        'IMPORT_BATCH_FAILED',
        rpcErr.message,
        corsHeaders,
        { logId: createdLogId, mode, rolledBack: mode === 'atomic_strict' }
      );
    }

    return okResponse(rpcResult, corsHeaders, 'Bulk import completed.');
  } catch (err: any) {
    if (serviceClient && createdLogId) {
      await serviceClient
        .from('scholarship_import_logs')
        .update({
          status: 'failed',
          error_count: 1,
          error_details: [{ rowNumber: null, message: err?.message || 'Unexpected failure' }],
          completed_at: new Date().toISOString(),
        })
        .eq('id', createdLogId);
    }
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected import failure.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
