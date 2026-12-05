import { createClient } from '@supabase/supabase-js';

const rawUrl = (import.meta?.env?.VITE_SUPABASE_URL || '').trim();
const rawAnonKey = (import.meta?.env?.VITE_SUPABASE_ANON_KEY || '').trim();

export function isSupabaseConfigured() {
  return Boolean(
    rawUrl &&
      /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(rawUrl) &&
      !rawUrl.includes('placeholder') &&
      !rawUrl.includes('example.com') &&
      rawAnonKey &&
      rawAnonKey.length > 20 &&
      !rawAnonKey.includes('placeholder')
  );
}

const clientUrl = isSupabaseConfigured() ? rawUrl : 'https://unconfigured.invalid';
const clientKey = isSupabaseConfigured() ? rawAnonKey : 'unconfigured_anon_key';

export const supabase = createClient(clientUrl, clientKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
  realtime: {
    params: {
      eventsPerSecond: 5,
    },
  },
});

export function assertSupabaseConfigured() {
  if (!isSupabaseConfigured()) {
    throw new Error(
      'Supabase environment variables (VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY) are not configured.'
    );
  }
}

export function getFunctionsBaseUrl() {
  assertSupabaseConfigured();
  return `${rawUrl.replace(/\/+$/, '')}/functions/v1`;
}

/**
 * Invoke a deployed Supabase Edge Function cleanly with automatic Supabase JWT auth.
 */
export async function invokeEdgeFunction(
  functionName,
  { method = 'POST', body = undefined, formData = undefined, query = undefined, requireAuth = false } = {}
) {
  assertSupabaseConfigured();

  const { data: sessionData } = await supabase.auth.getSession();
  const accessToken = sessionData?.session?.access_token || null;

  if (requireAuth && !accessToken) {
    throw new Error('Authentication required. Please sign in to continue.');
  }

  let url = `${getFunctionsBaseUrl()}/${functionName}`;
  if (query && typeof query === 'object') {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([k, v]) => {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        params.set(k, String(v));
      }
    });
    const qs = params.toString();
    if (qs) url += `?${qs}`;
  }

  const headers = {
    apikey: rawAnonKey,
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const fetchOptions = { method, headers };
  if (formData) {
    fetchOptions.body = formData;
  } else if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    fetchOptions.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(url, fetchOptions);
  } catch (networkErr) {
    throw new Error(
      `Unable to reach service endpoint (${functionName}). Check your internet connection and try again.`
    );
  }

  const payload = await response.json().catch(() => null);
  if (!response.ok || (payload && payload.success === false)) {
    const msg =
      payload?.message ||
      `Edge Function ${functionName} returned HTTP ${response.status}.`;
    const err = new Error(msg);
    err.status = response.status;
    err.code = payload?.code || `HTTP_${response.status}`;
    err.data = payload?.data;
    throw err;
  }

  return payload?.data ?? payload;
}
