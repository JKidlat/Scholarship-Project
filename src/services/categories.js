import { supabase, assertSupabaseConfigured } from './supabase';
import { generateSlug } from '../utils/formatters';

export async function getFieldsOfStudy() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('fields_of_study')
    .select('id, name, slug, description, icon_name, is_active, created_at')
    .order('name', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createFieldOfStudy({ name, description = '', icon_name = 'BookOpen' }) {
  assertSupabaseConfigured();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Field name is required.');
  const { data, error } = await supabase
    .from('fields_of_study')
    .insert({ name: cleanName, slug: generateSlug(cleanName), description, icon_name })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function getScholarshipCategories() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('scholarship_categories')
    .select('id, name, slug, description, icon_name, display_order, is_active, created_at')
    .order('display_order', { ascending: true })
    .order('name', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createScholarshipCategory({ name, description = '', icon_name = 'Award', display_order = 0 }) {
  assertSupabaseConfigured();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Category name is required.');
  const { data, error } = await supabase
    .from('scholarship_categories')
    .insert({ name: cleanName, slug: generateSlug(cleanName), description, icon_name, display_order })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function updateScholarshipCategory(id, updates) {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('scholarship_categories')
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function deleteScholarshipCategory(id) {
  assertSupabaseConfigured();
  const { error } = await supabase.from('scholarship_categories').delete().eq('id', id);
  if (error) throw new Error(error.message);
}

export async function getScholarshipTags() {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('scholarship_tags')
    .select('id, name, slug, created_at')
    .order('name', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createScholarshipTag(name) {
  assertSupabaseConfigured();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Tag name is required.');
  const { data, error } = await supabase
    .from('scholarship_tags')
    .insert({ name: cleanName, slug: generateSlug(cleanName) })
    .select('*')
    .single();
  if (error) throw new Error(error.message);
  return data;
}
