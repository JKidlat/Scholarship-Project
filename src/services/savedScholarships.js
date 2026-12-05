import { supabase, assertSupabaseConfigured, isSupabaseConfigured } from './supabase';
import { normalizeScholarshipRecord } from './mappers/scholarshipMapper';

// Ephemeral in-memory cache of saved scholarship IDs for fast button rendering; cleared on sign-out
const memorySavedByUser = new Map();

function emitSavedChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('saved-scholarships-changed'));
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('portal-auth-cleared', () => {
    memorySavedByUser.clear();
    emitSavedChanged();
  });
}

function resolveUserId(userOrId) {
  if (!userOrId) return null;
  return typeof userOrId === 'string' ? userOrId : userOrId.id || null;
}

export async function hydrateSavedScholarships(userOrId) {
  const userId = resolveUserId(userOrId);
  if (!userId || !isSupabaseConfigured()) return new Set();

  const { data, error } = await supabase
    .from('saved_scholarships')
    .select('scholarship_id')
    .eq('user_id', userId);

  if (error) return new Set();

  const set = new Set((data || []).map((r) => r.scholarship_id));
  memorySavedByUser.set(userId, set);
  emitSavedChanged();
  return set;
}

function resolveScholarshipId(scholarshipOrId) {
  if (!scholarshipOrId) return null;
  return typeof scholarshipOrId === 'string' ? scholarshipOrId : scholarshipOrId.id || null;
}

export function isScholarshipSaved(userOrId, scholarshipOrId) {
  const userId = resolveUserId(userOrId);
  const scholarshipId = resolveScholarshipId(scholarshipOrId);
  if (!userId || !scholarshipId) return false;
  return memorySavedByUser.get(userId)?.has(scholarshipId) || false;
}

export async function getSavedScholarships(userOrId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) return [];

  const { data, error } = await supabase
    .from('saved_scholarships')
    .select(`
      id,
      scholarship_id,
      created_at,
      scholarship:scholarships (
        id, source_id, slug, title, short_description, geographic_scope, funding_type,
        application_status, gender_eligibility, verification_status, application_deadline,
        deadline_type, deadline_text, host_country, logo_url, logo_storage_path, is_published,
        provider:scholarship_providers(id, name, slug, logo_url),
        institution:institutions(id, name, slug, category),
        scholarship_study_levels(level)
      )
    `)
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);

  const ids = new Set((data || []).map((row) => row.scholarship_id));
  memorySavedByUser.set(userId, ids);

  return (data || [])
    .filter((row) => row.scholarship)
    .map((row) => ({
      ...normalizeScholarshipRecord(row.scholarship),
      savedRecordId: row.id,
      saved_at: row.created_at,
    }));
}

export async function saveScholarship(userOrId, scholarship) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) throw new Error('Please sign in to save scholarships.');
  const scholarshipId = typeof scholarship === 'string' ? scholarship : scholarship?.id;
  if (!scholarshipId) throw new Error('Scholarship identifier is missing.');

  const { data, error } = await supabase
    .from('saved_scholarships')
    .upsert(
      { user_id: userId, scholarship_id: scholarshipId },
      { onConflict: 'user_id,scholarship_id' }
    )
    .select('id, scholarship_id, created_at')
    .single();

  if (error) throw new Error(error.message);

  const existing = memorySavedByUser.get(userId) || new Set();
  existing.add(scholarshipId);
  memorySavedByUser.set(userId, existing);
  emitSavedChanged();
  return data;
}

export async function removeSavedScholarship(userOrId, scholarshipOrId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  const scholarshipId = resolveScholarshipId(scholarshipOrId);
  if (!userId || !scholarshipId) return;

  const { error } = await supabase
    .from('saved_scholarships')
    .delete()
    .eq('user_id', userId)
    .eq('scholarship_id', scholarshipId);

  if (error) throw new Error(error.message);

  const existing = memorySavedByUser.get(userId);
  if (existing) existing.delete(scholarshipId);
  emitSavedChanged();
}

export async function clearUserSavedScholarships(userOrId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) return;

  const { error } = await supabase
    .from('saved_scholarships')
    .delete()
    .eq('user_id', userId);

  if (error) throw new Error(error.message);
  memorySavedByUser.delete(userId);
  emitSavedChanged();
}
