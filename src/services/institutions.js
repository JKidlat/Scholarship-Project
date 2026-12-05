import { supabase, assertSupabaseConfigured } from './supabase';
import { generateSlug } from '../utils/formatters';

export async function getInstitutions() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('institutions')
    .select('id, name, slug, category, country_id, website, logo_url, logo_storage_path, created_at')
    .order('name', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createInstitution({ name, category = 'public_university', website = null }) {
  assertSupabaseConfigured();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Institution name is required.');
  const { data, error } = await supabase
    .from('institutions')
    .insert({ name: cleanName, slug: generateSlug(cleanName), category, website: website || null })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function updateInstitution(id, updates) {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('institutions')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function deleteInstitution(id) {
  assertSupabaseConfigured();
  const { error } = await supabase.from('institutions').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export async function getProviders() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('scholarship_providers')
    .select('id, name, slug, website, logo_url, logo_storage_path, description, is_verified, created_at')
    .order('name', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createProvider({ name, website = null, description = null, is_verified = false }) {
  assertSupabaseConfigured();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Provider name is required.');
  const { data, error } = await supabase
    .from('scholarship_providers')
    .insert({
      name: cleanName,
      slug: generateSlug(cleanName),
      website: website || null,
      description: description || null,
      is_verified: Boolean(is_verified),
    })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}
