export interface EnvReader {
  get(key: string): string | undefined;
}

export const defaultEnvReader: EnvReader = {
  get(key: string): string | undefined {
    const deno = (globalThis as { Deno?: { env?: { get(k: string): string | undefined } } }).Deno;
    if (deno?.env) return deno.env.get(key);
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    return proc?.env?.[key];
  },
};

export function parseAllowedOrigins(envReader: EnvReader = defaultEnvReader): string[] {
  const raw = envReader.get('ALLOWED_ORIGINS') || '';
  const defaults = [
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
  ];
  const configured = raw
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return Array.from(new Set([...configured, ...defaults]));
}

export function buildCorsHeaders(
  origin: string | null,
  allowedOrigins: string[]
): Record<string, string> {
  const cleanOrigin = origin ? origin.trim().replace(/\/+$/, '') : '';
  const isAllowed = Boolean(cleanOrigin && allowedOrigins.includes(cleanOrigin));

  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
    'Vary': 'Origin',
  };

  if (isAllowed) {
    headers['Access-Control-Allow-Origin'] = cleanOrigin;
  } else if (!origin && allowedOrigins.length > 0) {
    headers['Access-Control-Allow-Origin'] = allowedOrigins[0];
  }

  return headers;
}

export function isOriginForbidden(origin: string | null, allowedOrigins: string[]): boolean {
  if (!origin) return false;
  const cleanOrigin = origin.trim().replace(/\/+$/, '');
  return !allowedOrigins.includes(cleanOrigin);
}
