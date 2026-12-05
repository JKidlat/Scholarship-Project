import {
  supabase,
  assertSupabaseConfigured,
  invokeEdgeFunction,
  isSupabaseConfigured,
} from './supabase';
import { uploadUserAvatar, deleteUserAvatar } from './storage';

const STUDENT_PROFILE_COLUMNS =
  'id, user_id, email, full_name, nationality, country_of_residence, current_level, institution, field_of_study, gpa, gender, preferred_destination, graduation_year, avatar_url, avatar_storage_path, created_at, updated_at';

/**
 * Generate a random temporary password using Web Crypto (only for Super Admin provisioning UI).
 */
export function generateSecurePassword(length = 14) {
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += charset[bytes[i] % charset.length];
  }
  return out;
}

/**
 * Register a new student account via Supabase Auth.
 */
export async function registerUser({
  email,
  password,
  full_name,
  current_level = 'undergraduate',
}) {
  assertSupabaseConfigured();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(full_name || '').trim();

  const { data, error } = await supabase.auth.signUp({
    email: cleanEmail,
    password,
    options: {
      data: {
        full_name: cleanName,
        current_level,
      },
      emailRedirectTo: `${window.location.origin}/auth/login`,
    },
  });

  if (error) {
    throw new Error(error.message);
  }

  return {
    user: data?.user || null,
    session: data?.session || null,
    requiresEmailConfirmation: Boolean(data?.user && !data?.session),
  };
}

/**
 * Sign in via Supabase Auth.
 */
export async function loginUser({ email, password }) {
  assertSupabaseConfigured();
  const cleanEmail = String(email || '').trim().toLowerCase();

  const { data, error } = await supabase.auth.signInWithPassword({
    email: cleanEmail,
    password,
  });

  if (error) {
    throw new Error(error.message);
  }

  return {
    user: data.user,
    session: data.session,
  };
}

/**
 * Sign out and clear Supabase session.
 */
export async function logoutUser() {
  if (!isSupabaseConfigured()) return;
  const { error } = await supabase.auth.signOut();
  if (error) throw new Error(error.message);
}

/**
 * Get the current authenticated session from Supabase SDK.
 */
export async function getActiveSession() {
  if (!isSupabaseConfigured()) return null;
  const { data, error } = await supabase.auth.getSession();
  if (error) return null;
  return data?.session || null;
}

/**
 * Verify active admin record strictly from RLS-protected public.admin_users table.
 */
export async function getAdminRecord(user) {
  const uid = user?.id;
  if (!uid || !isSupabaseConfigured()) return null;

  const { data, error } = await supabase
    .from('admin_users')
    .select('id, user_id, email, full_name, role, is_active, must_change_password')
    .eq('user_id', uid)
    .eq('is_active', true)
    .maybeSingle();

  if (error) return null;
  return data || null;
}

export async function checkIsAdmin(user) {
  const record = await getAdminRecord(user);
  return Boolean(record && record.is_active);
}

export async function getAdminRole(user) {
  const record = await getAdminRecord(user);
  return record?.role || null;
}

/**
 * Fetch student profile strictly from PostgreSQL (RLS: user_id = auth.uid()).
 */
export async function getUserProfile(userId) {
  if (!userId || !isSupabaseConfigured()) return null;

  const { data, error } = await supabase
    .from('student_profiles')
    .select(STUDENT_PROFILE_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data || null;
}

/**
 * Create or update the signed-in student's profile row.
 * Note: Database trigger enforces student_profiles.email === auth.users.email.
 */
export async function updateUserProfile(userId, profileUpdates) {
  assertSupabaseConfigured();
  if (!userId) throw new Error('Authentication required to update profile.');

  const allowedGenders = new Set(['female', 'male', 'non_binary', 'prefer_not_to_say']);
  const safeGender = allowedGenders.has(profileUpdates.gender)
    ? profileUpdates.gender
    : 'prefer_not_to_say';

  const gradYear = profileUpdates.graduation_year
    ? parseInt(profileUpdates.graduation_year, 10)
    : null;

  const { data: userRes } = await supabase.auth.getUser();
  const authEmail = userRes?.user?.email || profileUpdates.email || '';

  const payload = {
    user_id: userId,
    email: authEmail,
    full_name: String(profileUpdates.full_name || '').trim() || authEmail.split('@')[0] || 'Student',
    nationality: profileUpdates.nationality || 'Ghanaian',
    country_of_residence: profileUpdates.country_of_residence || 'Ghana',
    current_level: profileUpdates.current_level || 'undergraduate',
    institution: profileUpdates.institution || null,
    field_of_study: profileUpdates.field_of_study || null,
    gpa: profileUpdates.gpa || null,
    gender: safeGender,
    preferred_destination: profileUpdates.preferred_destination || null,
    graduation_year: Number.isFinite(gradYear) ? gradYear : null,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('student_profiles')
    .upsert(payload, { onConflict: 'user_id' })
    .select(STUDENT_PROFILE_COLUMNS)
    .single();

  if (error) {
    throw new Error(error.message);
  }

  // Keep user_metadata full_name in sync (non-authoritative UI convenience)
  if (payload.full_name) {
    await supabase.auth.updateUser({
      data: {
        full_name: payload.full_name,
        current_level: payload.current_level,
      },
    }).catch(() => {});
  }

  return { profile: data };
}

/**
 * Upload student avatar, persist DB fields, and clean up previous avatar cleanly.
 */
export async function uploadAvatar(userId, file, currentStoragePath = null) {
  assertSupabaseConfigured();
  if (!userId) throw new Error('Authentication required.');

  const { url, storagePath } = await uploadUserAvatar(file, userId);

  const { data, error } = await supabase
    .from('student_profiles')
    .update({
      avatar_url: url,
      avatar_storage_path: storagePath,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .select(STUDENT_PROFILE_COLUMNS)
    .single();

  if (error) {
    // Clean up newly uploaded avatar if DB update fails
    await deleteUserAvatar(storagePath, { queueOnError: false }).catch(() => {});
    throw new Error(`Failed to save profile avatar: ${error.message}`);
  }

  if (currentStoragePath && currentStoragePath !== storagePath) {
    await deleteUserAvatar(currentStoragePath, { queueOnError: true }).catch(() => {});
  }

  return { url, storagePath, profile: data };
}

/**
 * Remove student's current avatar from DB and Storage (queuing cleanup on error).
 */
export async function removeAvatar(userId, currentStoragePath) {
  assertSupabaseConfigured();
  if (!userId) throw new Error('Authentication required.');

  const { data, error } = await supabase
    .from('student_profiles')
    .update({
      avatar_url: null,
      avatar_storage_path: null,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
    .select(STUDENT_PROFILE_COLUMNS)
    .single();

  if (error) throw new Error(error.message);

  if (currentStoragePath) {
    await deleteUserAvatar(currentStoragePath, { queueOnError: true }).catch(() => {});
  }

  return { profile: data };
}

/**
 * Self-service student account deletion via Edge Function.
 * Active administrators (super_admin, admin, editor) are rejected server-side with 403.
 */
export async function deleteUserAccount(confirmation = 'DELETE') {
  const result = await invokeEdgeFunction('student-delete-account', {
    method: 'POST',
    body: { confirmation },
    requireAuth: true,
  });
  await supabase.auth.signOut().catch(() => {});
  return result;
}

/**
 * Fetch combined admin & student roster via `admin-users` Edge Function (Admin / Super Admin).
 */
export async function getAdminRoster({ page = 1, perPage = 50, search = '' } = {}) {
  return invokeEdgeFunction('admin-users', {
    method: 'GET',
    query: { page, perPage, search },
    requireAuth: true,
  });
}

/**
 * Create a new administrator account via `admin-users` Edge Function (Super Admin only).
 */
export async function createAdminMember({ email, fullName, role, password }) {
  return invokeEdgeFunction('admin-users', {
    method: 'POST',
    body: {
      action: 'create_admin',
      email,
      fullName,
      role,
      ...(password ? { password } : {}),
    },
    requireAuth: true,
  });
}

export async function updateAdminRole(userId, role) {
  return invokeEdgeFunction('admin-users', {
    method: 'PATCH',
    body: { action: 'update_role', userId, role },
    requireAuth: true,
  });
}

export async function toggleAdminActive(userId, isActive) {
  return invokeEdgeFunction('admin-users', {
    method: 'PATCH',
    body: { action: 'toggle_active', userId, isActive },
    requireAuth: true,
  });
}

export async function changeUserPassword(userId, newPassword) {
  return invokeEdgeFunction('admin-users', {
    method: 'PATCH',
    body: { action: 'reset_password', userId, newPassword },
    requireAuth: true,
  });
}

export async function revokeAdminMember(userId) {
  return invokeEdgeFunction('admin-users', {
    method: 'DELETE',
    body: { userId },
    requireAuth: true,
  });
}
