export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for') || '';
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return (
    req.headers.get('cf-connecting-ip') ||
    req.headers.get('x-real-ip') ||
    'unknown'
  ).trim();
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export async function checkRateLimit(
  serviceClient: any,
  bucketKey: string,
  maxHits: number,
  windowMs: number,
  nowMs: number = Date.now()
): Promise<RateLimitResult> {
  const { data: existing, error: fetchErr } = await serviceClient
    .from('rate_limit_buckets')
    .select('bucket_key, hits, window_start')
    .eq('bucket_key', bucketKey)
    .maybeSingle();

  if (fetchErr) {
    throw new Error(`RATE_LIMIT_READ_FAILED: ${fetchErr.message}`);
  }

  if (!existing) {
    const { error: insertErr } = await serviceClient
      .from('rate_limit_buckets')
      .insert({
        bucket_key: bucketKey,
        hits: 1,
        window_start: new Date(nowMs).toISOString(),
      });
    if (insertErr) {
      throw new Error(`RATE_LIMIT_WRITE_FAILED: ${insertErr.message}`);
    }
    return { allowed: true, remaining: Math.max(0, maxHits - 1), retryAfterSeconds: 0 };
  }

  const windowStartMs = new Date(existing.window_start).getTime();
  const elapsedMs = Math.max(0, nowMs - windowStartMs);

  if (elapsedMs >= windowMs) {
    const { error: resetErr } = await serviceClient
      .from('rate_limit_buckets')
      .update({ hits: 1, window_start: new Date(nowMs).toISOString() })
      .eq('bucket_key', bucketKey);
    if (resetErr) {
      throw new Error(`RATE_LIMIT_RESET_FAILED: ${resetErr.message}`);
    }
    return { allowed: true, remaining: Math.max(0, maxHits - 1), retryAfterSeconds: 0 };
  }

  if (existing.hits >= maxHits) {
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - elapsedMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }

  const nextHits = existing.hits + 1;
  const { error: incErr } = await serviceClient
    .from('rate_limit_buckets')
    .update({ hits: nextHits })
    .eq('bucket_key', bucketKey);
  if (incErr) {
    throw new Error(`RATE_LIMIT_INC_FAILED: ${incErr.message}`);
  }

  return {
    allowed: true,
    remaining: Math.max(0, maxHits - nextHits),
    retryAfterSeconds: 0,
  };
}
