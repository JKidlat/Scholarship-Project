import { supabase, assertSupabaseConfigured, isSupabaseConfigured } from './supabase';
import { normalizeScholarshipRecord } from './mappers/scholarshipMapper';

export const APPLICATION_STATUSES = [
  { key: 'saved', label: 'Saved', badge: 'bg-slate-100 text-slate-700 border-slate-200', dot: 'bg-slate-400' },
  { key: 'preparing', label: 'Preparing Documents', badge: 'bg-amber-50 text-amber-800 border-amber-200', dot: 'bg-amber-500' },
  { key: 'started', label: 'Application Started', badge: 'bg-sky-50 text-sky-800 border-sky-200', dot: 'bg-sky-500' },
  { key: 'submitted', label: 'Submitted', badge: 'bg-blue-50 text-blue-800 border-blue-200', dot: 'bg-blue-600' },
  { key: 'under_review', label: 'Under Review', badge: 'bg-indigo-50 text-indigo-800 border-indigo-200', dot: 'bg-indigo-500' },
  { key: 'shortlisted', label: 'Shortlisted', badge: 'bg-purple-50 text-purple-800 border-purple-200', dot: 'bg-purple-500' },
  { key: 'interview', label: 'Interview Stage', badge: 'bg-violet-50 text-violet-800 border-violet-200', dot: 'bg-violet-600' },
  { key: 'awarded', label: 'Awarded', badge: 'bg-emerald-50 text-emerald-800 border-emerald-200', dot: 'bg-emerald-500' },
  { key: 'unsuccessful', label: 'Unsuccessful', badge: 'bg-rose-50 text-rose-800 border-rose-200', dot: 'bg-rose-500' },
  { key: 'withdrawn', label: 'Withdrawn', badge: 'bg-gray-100 text-gray-600 border-gray-200', dot: 'bg-gray-400' },
];

export function getStatusMeta(statusKey) {
  return APPLICATION_STATUSES.find((s) => s.key === statusKey) || APPLICATION_STATUSES[0];
}

// Ephemeral in-memory map per signed-in user for instant UI state; cleared on sign-out
const memoryTrackedByUser = new Map();

function emitTrackedChanged() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('tracked-applications-changed'));
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('portal-auth-cleared', () => {
    memoryTrackedByUser.clear();
    emitTrackedChanged();
  });
}

function mapTrackingRow(row) {
  if (!row) return null;
  const sch = row.scholarship ? normalizeScholarshipRecord(row.scholarship) : null;
  return {
    id: row.id,
    user_id: row.user_id,
    scholarship_id: row.scholarship_id,
    status: row.status || 'preparing',
    reference_number: row.reference_number || '',
    submission_date: row.submission_date || null,
    interview_date: row.interview_date || null,
    notes: row.notes || '',
    timeline: Array.isArray(row.timeline) ? row.timeline : [],
    created_at: row.created_at,
    updated_at: row.updated_at,
    // Convenience joined display attributes
    scholarship_title: sch?.title || 'Scholarship',
    scholarship_slug: sch?.slug || row.scholarship_id,
    provider_name: sch?.provider?.name || 'Scholarship Provider',
    application_deadline: sch?.application_deadline || null,
    deadline_text: sch?.deadline_text || '',
    scholarship: sch,
  };
}

function resolveUserId(userOrId) {
  if (!userOrId) return null;
  return typeof userOrId === 'string' ? userOrId : userOrId.id || null;
}

export async function hydrateTrackedApplications(userOrId) {
  const userId = resolveUserId(userOrId);
  if (!userId || !isSupabaseConfigured()) return new Map();

  const { data, error } = await supabase
    .from('application_tracking')
    .select('id, user_id, scholarship_id, status, reference_number, submission_date, interview_date, notes, timeline, created_at, updated_at')
    .eq('user_id', userId);

  if (error) return new Map();

  const map = new Map();
  (data || []).forEach((row) => {
    map.set(row.scholarship_id, mapTrackingRow(row));
  });
  memoryTrackedByUser.set(userId, map);
  emitTrackedChanged();
  return map;
}

function resolveScholarshipId(scholarshipOrId) {
  if (!scholarshipOrId) return null;
  return typeof scholarshipOrId === 'string' ? scholarshipOrId : scholarshipOrId.id || null;
}

export function isScholarshipTracked(userOrId, scholarshipOrId) {
  const userId = resolveUserId(userOrId);
  const scholarshipId = resolveScholarshipId(scholarshipOrId);
  if (!userId || !scholarshipId) return false;
  return memoryTrackedByUser.get(userId)?.has(scholarshipId) || false;
}

export function getTrackedRecord(userOrId, scholarshipOrId) {
  const userId = resolveUserId(userOrId);
  const scholarshipId = resolveScholarshipId(scholarshipOrId);
  if (!userId || !scholarshipId) return null;
  return memoryTrackedByUser.get(userId)?.get(scholarshipId) || null;
}

export async function getTrackedApplications(userOrId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) return [];

  const { data, error } = await supabase
    .from('application_tracking')
    .select(`
      id, user_id, scholarship_id, status, reference_number, submission_date,
      interview_date, notes, timeline, created_at, updated_at,
      scholarship:scholarships (
        id, source_id, slug, title, application_deadline, deadline_text, application_status,
        geographic_scope, funding_type, logo_url,
        provider:scholarship_providers(id, name, slug, logo_url)
      )
    `)
    .eq('user_id', userId)
    .order('updated_at', { ascending: false });

  if (error) throw new Error(error.message);

  const mapped = (data || []).map(mapTrackingRow);
  const map = new Map();
  mapped.forEach((item) => map.set(item.scholarship_id, item));
  memoryTrackedByUser.set(userId, map);
  return mapped;
}

export async function addTrackedApplication(
  userOrId,
  scholarship,
  status = 'preparing',
  details = {}
) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) throw new Error('Please sign in to track applications.');
  const scholarshipId = typeof scholarship === 'string' ? scholarship : scholarship?.id;
  if (!scholarshipId) throw new Error('Scholarship ID is required.');

  const existing = getTrackedRecord(userId, scholarshipId);
  const nextTimeline = Array.isArray(existing?.timeline) ? [...existing.timeline] : [];
  if (!existing || existing.status !== status) {
    nextTimeline.unshift({
      status,
      date: new Date().toISOString(),
      note: details.notes || `Status set to ${getStatusMeta(status).label}`,
    });
  }

  const payload = {
    user_id: userId,
    scholarship_id: scholarshipId,
    status,
    reference_number: details.reference_number ?? existing?.reference_number ?? null,
    submission_date: details.submission_date ?? existing?.submission_date ?? (status === 'submitted' ? new Date().toISOString() : null),
    interview_date: details.interview_date ?? existing?.interview_date ?? null,
    notes: details.notes ?? existing?.notes ?? null,
    timeline: nextTimeline,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('application_tracking')
    .upsert(payload, { onConflict: 'user_id,scholarship_id' })
    .select('id, user_id, scholarship_id, status, reference_number, submission_date, interview_date, notes, timeline, created_at, updated_at')
    .single();

  if (error) throw new Error(error.message);

  const mapped = mapTrackingRow(data);
  const userMap = memoryTrackedByUser.get(userId) || new Map();
  userMap.set(scholarshipId, mapped);
  memoryTrackedByUser.set(userId, userMap);
  emitTrackedChanged();
  return mapped;
}

export async function updateTrackedApplication(userOrId, scholarshipOrRowId, updates = {}) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  const targetId = resolveScholarshipId(scholarshipOrRowId);
  if (!userId || !targetId) throw new Error('User and scholarship IDs are required.');

  const { data: current, error: fetchErr } = await supabase
    .from('application_tracking')
    .select('id, scholarship_id, status, timeline, reference_number, submission_date, interview_date, notes')
    .eq('user_id', userId)
    .or(`scholarship_id.eq.${targetId},id.eq.${targetId}`)
    .maybeSingle();

  if (fetchErr) throw new Error(fetchErr.message);
  if (!current) {
    return addTrackedApplication(userId, targetId, updates.status || 'preparing', updates);
  }

  const nextStatus = updates.status || current.status;
  const nextTimeline = Array.isArray(current.timeline) ? [...current.timeline] : [];
  if (updates.status && updates.status !== current.status) {
    nextTimeline.unshift({
      status: updates.status,
      date: new Date().toISOString(),
      note: updates.notes || `Moved to ${getStatusMeta(updates.status).label}`,
    });
  }

  const payload = {
    status: nextStatus,
    reference_number: updates.reference_number !== undefined ? updates.reference_number : current.reference_number,
    submission_date: updates.submission_date !== undefined ? updates.submission_date : current.submission_date,
    interview_date: updates.interview_date !== undefined ? updates.interview_date : current.interview_date,
    notes: updates.notes !== undefined ? updates.notes : current.notes,
    timeline: nextTimeline,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('application_tracking')
    .update(payload)
    .eq('user_id', userId)
    .eq('id', current.id)
    .select('id, user_id, scholarship_id, status, reference_number, submission_date, interview_date, notes, timeline, created_at, updated_at')
    .single();

  if (error) throw new Error(error.message);

  const mapped = mapTrackingRow(data);
  const userMap = memoryTrackedByUser.get(userId) || new Map();
  userMap.set(current.scholarship_id, mapped);
  memoryTrackedByUser.set(userId, userMap);
  emitTrackedChanged();
  return mapped;
}

export async function removeTrackedApplication(userOrId, scholarshipOrRowId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  const targetId = resolveScholarshipId(scholarshipOrRowId);
  if (!userId || !targetId) return;

  const { error } = await supabase
    .from('application_tracking')
    .delete()
    .eq('user_id', userId)
    .or(`scholarship_id.eq.${targetId},id.eq.${targetId}`);

  if (error) throw new Error(error.message);

  const userMap = memoryTrackedByUser.get(userId);
  if (userMap) {
    userMap.delete(targetId);
    for (const [schId, val] of userMap.entries()) {
      if (val?.id === targetId) userMap.delete(schId);
    }
  }
  emitTrackedChanged();
}

export async function clearUserTrackedApplications(userOrId) {
  assertSupabaseConfigured();
  const userId = resolveUserId(userOrId);
  if (!userId) return;

  const { error } = await supabase
    .from('application_tracking')
    .delete()
    .eq('user_id', userId);

  if (error) throw new Error(error.message);
  memoryTrackedByUser.delete(userId);
  emitTrackedChanged();
}

export function getApplicationReminders(trackedList = []) {
  const now = Date.now();
  const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
  const reminders = [];

  (trackedList || []).forEach((item) => {
    if (['awarded', 'unsuccessful', 'withdrawn'].includes(item.status)) return;

    if (item.interview_date) {
      const ivMs = new Date(item.interview_date).getTime();
      const diff = ivMs - now;
      if (diff >= 0 && diff <= fourteenDaysMs) {
        reminders.push({
          type: 'interview',
          scholarshipId: item.scholarship_id,
          title: item.scholarship_title,
          date: item.interview_date,
          daysLeft: Math.ceil(diff / (24 * 60 * 60 * 1000)),
        });
      }
    }

    if (item.application_deadline && item.status !== 'submitted') {
      const dlMs = new Date(item.application_deadline).getTime();
      const diff = dlMs - now;
      if (diff >= 0 && diff <= fourteenDaysMs) {
        reminders.push({
          type: 'deadline',
          scholarshipId: item.scholarship_id,
          title: item.scholarship_title,
          date: item.application_deadline,
          daysLeft: Math.ceil(diff / (24 * 60 * 60 * 1000)),
        });
      }
    }
  });

  return reminders.sort((a, b) => a.daysLeft - b.daysLeft);
}
