import {
  parseAllowedOrigins,
  buildCorsHeaders,
  isOriginForbidden,
  defaultEnvReader,
  type EnvReader,
} from '../_shared/cors.ts';
import { okResponse, errorResponse } from '../_shared/response.ts';
import { createSupabaseClients } from '../_shared/auth.ts';
import { checkRateLimit, getClientIp, sha256Hex } from '../_shared/rateLimit.ts';

export interface PublicIntakeDeps {
  envReader?: EnvReader;
  createClients?: (authHeader: string | null) => Promise<{ serviceClient: any }>;
  verifyTurnstile?: (token: string, remoteIp: string) => Promise<boolean>;
}

const VALID_EVENTS = new Set(['view', 'save', 'apply_click', 'search', 'share']);
const VALID_SUBJECTS = new Set([
  'general',
  'submit_scholarship',
  'deadline_update',
  'sponsor_partnership',
  'technical_feedback',
]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function defaultVerifyTurnstile(
  secret: string,
  token: string,
  remoteIp: string
): Promise<boolean> {
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (remoteIp && remoteIp !== 'unknown') form.append('remoteip', remoteIp);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) return false;
  const payload = await res.json().catch(() => ({ success: false }));
  return Boolean(payload?.success);
}

export async function handleRequest(req: Request, deps: PublicIntakeDeps = {}): Promise<Response> {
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
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return errorResponse(400, 'INVALID_JSON', 'Request body must be valid JSON.', corsHeaders);
    }

    // Silent honeypot drop for automated bots
    if (typeof body.honeypot === 'string' && body.honeypot.trim().length > 0) {
      return okResponse({ accepted: true }, corsHeaders);
    }

    const action = String(body.action || '').trim();
    if (!['track_event', 'subscribe', 'contact'].includes(action)) {
      return errorResponse(400, 'INVALID_ACTION', 'action must be track_event, subscribe, or contact.', corsHeaders);
    }

    const { serviceClient } = deps.createClients
      ? await deps.createClients(req.headers.get('authorization'))
      : await createSupabaseClients(req.headers.get('authorization'), envReader);

    const clientIp = getClientIp(req);
    const salt = envReader.get('RATE_LIMIT_SALT') || 'gh-scholarship-portal';
    const ipHash = await sha256Hex(`${clientIp}|${salt}`);

    // Rate limits per action & ip_hash
    const limitConfig =
      action === 'track_event'
        ? { maxHits: 60, windowMs: 60_000 }
        : action === 'subscribe'
        ? { maxHits: 5, windowMs: 3_600_000 }
        : { maxHits: 3, windowMs: 3_600_000 };

    const rl = await checkRateLimit(
      serviceClient,
      `public_intake:${action}:${ipHash}`,
      limitConfig.maxHits,
      limitConfig.windowMs
    );

    if (!rl.allowed) {
      return errorResponse(
        429,
        'RATE_LIMITED',
        'Too many requests. Please wait before trying again.',
        { ...corsHeaders, 'Retry-After': String(rl.retryAfterSeconds) }
      );
    }

    // Optional Turnstile enforcement for subscribe & contact if TURNSTILE_SECRET_KEY is configured
    const turnstileSecret = envReader.get('TURNSTILE_SECRET_KEY') || '';
    if (turnstileSecret && (action === 'subscribe' || action === 'contact')) {
      const token = String(body.turnstileToken || '').trim();
      if (!token) {
        return errorResponse(400, 'TURNSTILE_REQUIRED', 'Human verification is required.', corsHeaders);
      }
      const passed = deps.verifyTurnstile
        ? await deps.verifyTurnstile(token, clientIp)
        : await defaultVerifyTurnstile(turnstileSecret, token, clientIp);
      if (!passed) {
        return errorResponse(403, 'TURNSTILE_FAILED', 'Human verification failed.', corsHeaders);
      }
    }

    // Derive authenticated user_id strictly from JWT (never from request body)
    let verifiedUserId: string | null = null;
    const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice('Bearer '.length).trim();
      if (token) {
        const { data: userData } = await serviceClient.auth.getUser(token);
        if (userData?.user?.id) verifiedUserId = userData.user.id;
      }
    }

    if (action === 'track_event') {
      const eventType = String(body.eventType || '').trim();
      const scholarshipId = body.scholarshipId ? String(body.scholarshipId).trim() : null;
      const searchQuery = body.searchQuery ? String(body.searchQuery).trim().slice(0, 200) : null;
      const sessionHash = body.sessionHash
        ? String(body.sessionHash).trim().slice(0, 64)
        : ipHash.slice(0, 24);
      const metadata =
        body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
          ? body.metadata
          : {};

      if (!VALID_EVENTS.has(eventType)) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Unsupported analytics eventType.', corsHeaders);
      }
      if (scholarshipId && !UUID_RE.test(scholarshipId)) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Invalid scholarshipId.', corsHeaders);
      }

      const { error: insertErr } = await serviceClient.from('analytics_events').insert({
        event_type: eventType,
        scholarship_id: scholarshipId,
        user_id: verifiedUserId,
        session_hash: sessionHash,
        search_query: searchQuery,
        metadata,
      });
      if (insertErr) {
        return errorResponse(500, 'ANALYTICS_INSERT_FAILED', insertErr.message, corsHeaders);
      }
      return okResponse({ recorded: true }, corsHeaders, undefined, 202);
    }

    if (action === 'subscribe') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
        return errorResponse(400, 'VALIDATION_ERROR', 'Please enter a valid email address.', corsHeaders);
      }

      const preferences =
        body.preferences && typeof body.preferences === 'object' && !Array.isArray(body.preferences)
          ? body.preferences
          : { new_scholarships: true, deadline_alerts: true, matched_opportunities: true };

      const { data: existingSub } = await serviceClient
        .from('email_subscriptions')
        .select('id')
        .ilike('email', email)
        .maybeSingle();

      if (existingSub?.id) {
        const { error: updErr } = await serviceClient
          .from('email_subscriptions')
          .update({
            user_id: verifiedUserId,
            preferences,
            is_active: true,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existingSub.id);
        if (updErr) return errorResponse(500, 'SUBSCRIBE_FAILED', updErr.message, corsHeaders);
      } else {
        const { error: insErr } = await serviceClient.from('email_subscriptions').insert({
          email,
          user_id: verifiedUserId,
          preferences,
          is_active: true,
        });
        if (insErr) return errorResponse(500, 'SUBSCRIBE_FAILED', insErr.message, corsHeaders);
      }

      return okResponse({ subscribed: true, email }, corsHeaders, 'Subscribed to scholarship alerts.');
    }

    // action === 'contact'
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const subject = String(body.subject || 'general').trim();
    const message = String(body.message || '').trim();

    if (name.length < 2 || name.length > 120) {
      return errorResponse(400, 'VALIDATION_ERROR', 'Name must be between 2 and 120 characters.', corsHeaders);
    }
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return errorResponse(400, 'VALIDATION_ERROR', 'Please provide a valid email address.', corsHeaders);
    }
    if (!VALID_SUBJECTS.has(subject)) {
      return errorResponse(400, 'VALIDATION_ERROR', 'Invalid inquiry subject.', corsHeaders);
    }
    if (message.length < 10 || message.length > 4000) {
      return errorResponse(400, 'VALIDATION_ERROR', 'Message must be between 10 and 4000 characters.', corsHeaders);
    }

    const { data: inquiry, error: contactErr } = await serviceClient
      .from('contact_inquiries')
      .insert({
        name,
        email,
        subject,
        message,
        ip_hash: ipHash,
      })
      .select('id, created_at')
      .single();

    if (contactErr) {
      return errorResponse(500, 'CONTACT_SAVE_FAILED', contactErr.message, corsHeaders);
    }

    return okResponse(
      { inquiryId: inquiry?.id, createdAt: inquiry?.created_at },
      corsHeaders,
      'Your message has been received. Our team will respond shortly.',
      201
    );
  } catch (err: any) {
    return errorResponse(500, 'INTERNAL_ERROR', err?.message || 'Unexpected error in public-intake.', corsHeaders);
  }
}

const denoRuntime = (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response> | Response) => void } }).Deno;
if (denoRuntime?.serve) {
  denoRuntime.serve((req) => handleRequest(req));
}
