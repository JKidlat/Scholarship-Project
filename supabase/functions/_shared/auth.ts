import { defaultEnvReader, type EnvReader } from './cors.ts';

export type AdminRole = 'super_admin' | 'admin' | 'editor';

export interface VerifiedUser {
  id: string;
  email: string;
  role?: string | null;
}

export interface AdminRecord {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: AdminRole;
  is_active: boolean;
}

export interface SupabaseClients {
  serviceClient: any;
  userClient: any;
}

export async function createSupabaseClients(
  authHeader: string | null,
  envReader: EnvReader = defaultEnvReader
): Promise<SupabaseClients> {
  const supabaseUrl = envReader.get('SUPABASE_URL') || '';
  const serviceKey = envReader.get('SUPABASE_SERVICE_ROLE_KEY') || '';
  const anonKey = envReader.get('SUPABASE_ANON_KEY') || '';

  if (!supabaseUrl || !serviceKey) {
    throw new Error('SERVER_MISCONFIGURED: Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.');
  }

  // Dynamic import keeps Edge Functions compatible with both Deno runtime and Node test runners
  const { createClient } = await import('@supabase/supabase-js');

  const serviceClient = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const userClient = createClient(supabaseUrl, anonKey || serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: authHeader ? { headers: { Authorization: authHeader } } : undefined,
  });

  return { serviceClient, userClient };
}

export async function verifyCaller(
  req: Request,
  serviceClient: any
): Promise<{ user: VerifiedUser | null; admin: AdminRecord | null; error?: string }> {
  const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { user: null, admin: null, error: 'Missing bearer authorization token.' };
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return { user: null, admin: null, error: 'Empty bearer authorization token.' };
  }

  const { data: userData, error: userErr } = await serviceClient.auth.getUser(token);
  if (userErr || !userData?.user) {
    return { user: null, admin: null, error: userErr?.message || 'Invalid or expired session token.' };
  }

  const user: VerifiedUser = {
    id: userData.user.id,
    email: userData.user.email || '',
    role: userData.user.role || null,
  };

  // Authoritative role check strictly from protected DB admin_users table (never user_metadata)
  const { data: adminRow, error: adminErr } = await serviceClient
    .from('admin_users')
    .select('id, user_id, email, full_name, role, is_active')
    .eq('user_id', user.id)
    .eq('is_active', true)
    .maybeSingle();

  if (adminErr) {
    throw new Error(`ADMIN_LOOKUP_FAILED: ${adminErr.message}`);
  }

  return { user, admin: (adminRow as AdminRecord | null) || null };
}

export function hasAllowedAdminRole(
  admin: AdminRecord | null,
  allowedRoles: AdminRole[]
): boolean {
  if (!admin || !admin.is_active) return false;
  return allowedRoles.includes(admin.role);
}

export function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}
