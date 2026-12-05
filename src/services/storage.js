import { supabase, assertSupabaseConfigured, invokeEdgeFunction } from './supabase';

export const LOGO_BUCKET = 'scholarship-logos';
export const AVATAR_BUCKET = 'avatars';
export const MAX_FILE_SIZE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export function validateLogoFile(file) {
  if (!file) {
    return { valid: false, error: 'Please select an image file to upload.' };
  }
  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    return {
      valid: false,
      error: 'Unsupported file format. Only raster PNG, JPEG, and WebP images are permitted.',
    };
  }
  if (file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
    return {
      valid: false,
      error: 'File size exceeds the 5 MB limit.',
    };
  }
  return { valid: true, error: null };
}

export function validateAvatarFile(file) {
  if (!file) {
    return { valid: false, error: 'Please select a profile image.' };
  }
  const avatarMimes = ['image/png', 'image/jpeg', 'image/webp'];
  if (!avatarMimes.includes(file.type)) {
    return {
      valid: false,
      error: 'Only PNG, JPEG, and WebP images are supported for avatars.',
    };
  }
  if (file.size <= 0 || file.size > MAX_FILE_SIZE_BYTES) {
    return { valid: false, error: 'Avatar image must be under 5 MB.' };
  }
  return { valid: true, error: null };
}

/**
 * Upload or replace a scholarship/provider logo exclusively via the `admin-manage-logo` Edge Function.
 * Enforces admin JWT auth, server-side binary magic-byte validation, DB persistence, and orphan cleanup.
 */
export async function uploadScholarshipLogo(
  file,
  { targetType = 'scholarship', targetId = null, previousStoragePath = null, altText = '' } = {}
) {
  const check = validateLogoFile(file);
  if (!check.valid) {
    throw new Error(check.error);
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('targetType', targetType);
  if (targetId) formData.append('targetId', String(targetId));
  if (previousStoragePath) formData.append('previousStoragePath', String(previousStoragePath));
  if (altText) formData.append('altText', String(altText));

  const res = await invokeEdgeFunction('admin-manage-logo', {
    method: 'POST',
    formData,
    requireAuth: true,
  });

  return {
    url: res.url,
    storagePath: res.storagePath,
    mimeType: res.mimeType,
    cleanupPending: Boolean(res.cleanupPending),
  };
}

/**
 * Delete a scholarship/provider logo via `admin-manage-logo` Edge Function.
 */
export async function deleteScholarshipLogo({ targetType = 'scholarship', targetId = null, storagePath = null } = {}) {
  if (!targetId && !storagePath) return { removedStoragePath: null, cleanupPending: false };

  return invokeEdgeFunction('admin-manage-logo', {
    method: 'DELETE',
    body: { targetType, targetId, storagePath },
    requireAuth: true,
  });
}

/**
 * Upload a student avatar into their owner-scoped folder `avatars/{userId}/...`.
 */
export async function uploadUserAvatar(file, userId) {
  assertSupabaseConfigured();
  if (!userId) throw new Error('Authentication required.');

  const check = validateAvatarFile(file);
  if (!check.valid) throw new Error(check.error);

  const ext = file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
  const randBytes = new Uint8Array(4);
  crypto.getRandomValues(randBytes);
  const rand = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const storagePath = `${userId}/${Date.now()}_${rand}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from(AVATAR_BUCKET)
    .upload(storagePath, file, {
      contentType: file.type,
      cacheControl: '3600',
      upsert: false,
    });

  if (uploadErr) {
    throw new Error(`Avatar upload failed: ${uploadErr.message}`);
  }

  const { data: pub } = supabase.storage.from(AVATAR_BUCKET).getPublicUrl(storagePath);
  return {
    url: pub?.publicUrl || '',
    storagePath,
  };
}

/**
 * Remove an old student avatar. If immediate Storage deletion fails, enqueue it via RPC
 * so `cleanup-storage-queue` retries asynchronously.
 */
export async function deleteUserAvatar(storagePath, { queueOnError = true } = {}) {
  if (!storagePath) return true;
  assertSupabaseConfigured();

  const { error } = await supabase.storage.from(AVATAR_BUCKET).remove([storagePath]);
  if (!error) return true;

  if (queueOnError) {
    await supabase.rpc('queue_orphan_avatar_cleanup', { p_storage_path: storagePath }).catch(() => {});
  }
  return false;
}
