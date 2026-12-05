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
  constantTimeEquals,
} from '../_shared/auth.ts';

export interface CleanupQueueDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any }>;
  nowMs?: number;
}

export async function handleRequest(req: Request, deps: CleanupQueueDeps = {}): Promise<Response> {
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

    const cronHeader = (req.headers.get('x-cron-secret') || '').trim();
    const expectedCronSecret = (envReader.get('CRON_SECRET') || '').trim();
    const isValidCron = Boolean(
      cronHeader && expectedCronSecret && constantTimeEquals(cronHeader, expectedCronSecret)
    );

    if (!isValidCron) {
      const { user, admin, error: authErr } = await verifyCaller(req, serviceClient);
      if (!user) {
        return errorResponse(401, 'UNAUTHORIZED', authErr || 'CRON secret or admin token required.', corsHeaders);
      }
      if (!hasAllowedAdminRole(admin, ['super_admin', 'admin'])) {
        return errorResponse(403, 'FORBIDDEN', 'Admin or Super Admin access required.', corsHeaders);
      }
    }

    const body = await req.json().catch(() => ({}));
    const batchSize = Math.min(200, Math.max(1, Number(body?.batchSize || 50)));
    const nowMs = deps.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const { data: queueItems, error: fetchErr } = await serviceClient
      .from('storage_cleanup_queue')
      .select('id, bucket_id, storage_path, retry_count, max_retries, next_retry_at')
      .eq('status', 'pending')
      .lte('next_retry_at', nowIso)
      .order('next_retry_at', { ascending: true })
      .limit(batchSize);

    if (fetchErr) {
      return errorResponse(500, 'QUEUE_FETCH_FAILED', fetchErr.message, corsHeaders);
    }

    let resolved = 0;
    let rescheduled = 0;
    let deadLettered = 0;

    for (const item of queueItems || []) {
      const { error: rmErr } = await serviceClient.storage
        .from(item.bucket_id)
        .remove([item.storage_path]);

      if (!rmErr) {
        resolved += 1;
        await serviceClient
          .from('storage_cleanup_queue')
          .update({ status: 'resolved', resolved_at: nowIso, last_error: null })
          .eq('id', item.id);
      } else {
        const nextRetryCount = Number(item.retry_count || 0) + 1;
        const maxRetries = Number(item.max_retries || 5);
        if (nextRetryCount >= maxRetries) {
          deadLettered += 1;
          await serviceClient
            .from('storage_cleanup_queue')
            .update({
              status: 'dead_letter',
              retry_count: nextRetryCount,
              last_error: rmErr.message,
            })
            .eq('id', item.id);
        } else {
          rescheduled += 1;
          // Exponential backoff: 2^n * 5 minutes
          const backoffMs = Math.pow(2, nextRetryCount) * 5 * 60 * 1000;
          await serviceClient
            .from('storage_cleanup_queue')
            .update({
              retry_count: nextRetryCount,
              next_retry_at: new Date(nowMs + backoffMs).toISOString(),
              last_error: rmErr.message,
            })
            .eq('id', item.id);
        }
      }
    }

    // Also sweep abandoned `logos/pending/*` objects older than 24 hours that were never linked in DB
    let sweptPendingLogos = 0;
    const cutoffMs = nowMs - 24 * 60 * 60 * 1000;
    const { data: pendingObjects } = await serviceClient.storage
      .from('scholarship-logos')
      .list('logos/pending', { limit: 100 });

    if (Array.isArray(pendingObjects) && pendingObjects.length > 0) {
      const staleCandidates = pendingObjects.filter((obj: any) => {
        if (!obj?.name) return false;
        const createdAtMs = obj.created_at ? new Date(obj.created_at).getTime() : 0;
        return createdAtMs > 0 && createdAtMs < cutoffMs;
      });

      if (staleCandidates.length > 0) {
        const candidatePaths = staleCandidates.map((obj: any) => `logos/pending/${obj.name}`);
        const [{ data: schRefs }, { data: provRefs }] = await Promise.all([
          serviceClient
            .from('scholarships')
            .select('logo_storage_path')
            .in('logo_storage_path', candidatePaths),
          serviceClient
            .from('scholarship_providers')
            .select('logo_storage_path')
            .in('logo_storage_path', candidatePaths),
        ]);

        const referencedSet = new Set([
          ...(schRefs || []).map((r: any) => r.logo_storage_path),
          ...(provRefs || []).map((r: any) => r.logo_storage_path),
        ]);

        const unreferenced = candidatePaths.filter((p: string) => !referencedSet.has(p));
        if (unreferenced.length > 0) {
          const { error: sweepErr } = await serviceClient.storage
            .from('scholarship-logos')
            .remove(unreferenced);
          if (!sweepErr) sweptPendingLogos = unreferenced.length;
        }
      }
    }

    return okResponse(
      {
        processed: (queueItems || []).length,
        resolved,
        rescheduled,
        deadLettered,
        sweptPendingLogos,
      },
      corsHeaders,
      'Storage cleanup cycle completed.'
    );
  } catch (err: any) {
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected error in cleanup-storage-queue.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
