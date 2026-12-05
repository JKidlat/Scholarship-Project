import { supabase, assertSupabaseConfigured, invokeEdgeFunction } from './supabase';

export async function getSiteSettings() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('site_settings')
    .select('key, value, is_public, updated_at')
    .order('key', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function upsertSiteSetting(key, value, isPublic = true) {
  assertSupabaseConfigured();
  const { data: userRes } = await supabase.auth.getUser();
  const { data, error } = await supabase
    .from('site_settings')
    .upsert(
      {
        key,
        value,
        is_public: Boolean(isPublic),
        updated_by: userRes?.user?.id || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    )
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function getContactInquiries() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('contact_inquiries')
    .select('id, name, email, subject, message, status, created_at')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw new Error(error.message);
  return data || [];
}

export async function updateInquiryStatus(id, status) {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('contact_inquiries')
    .update({ status })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function getStorageCleanupQueue() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('storage_cleanup_queue')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) throw new Error(error.message);
  return data || [];
}

export async function runStorageCleanupNow() {
  return invokeEdgeFunction('cleanup-storage-queue', {
    method: 'POST',
    body: { batchSize: 50 },
    requireAuth: true,
  });
}
