import {
  supabase,
  assertSupabaseConfigured,
  invokeEdgeFunction,
  isSupabaseConfigured,
} from './supabase';
import {
  normalizeScholarshipRecord,
  buildUpsertRpcPayload,
} from './mappers/scholarshipMapper';

// Short 10s in-memory SWR cache strictly for public directory/home views
const SWR_TTL_MS = 10_000;
const swrCache = new Map();

function getSwr(key) {
  const hit = swrCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > SWR_TTL_MS) {
    swrCache.delete(key);
    return null;
  }
  return hit.data;
}

function setSwr(key, data) {
  swrCache.set(key, { ts: Date.now(), data });
}

export function invalidateScholarshipCache() {
  swrCache.clear();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('scholarship-updated'));
  }
}

// =====================================================================
// SUPABASE REALTIME + RECONNECTION + FOCUS/VISIBILITY FALLBACK ENGINE
// =====================================================================
let realtimeInitialized = false;
let activeChannel = null;
let reconnectTimer = null;
let retryAttempt = 0;

export function startPortalRealtimeSync() {
  if (typeof window === 'undefined' || !isSupabaseConfigured() || realtimeInitialized) {
    return;
  }
  realtimeInitialized = true;

  const scheduleReconnect = () => {
    if (reconnectTimer) return;
    const delayMs = Math.min(30_000, 1000 * Math.pow(2, retryAttempt));
    retryAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectChannel(true);
    }, delayMs);
  };

  const connectChannel = (isReconnect = false) => {
    if (activeChannel) {
      supabase.removeChannel(activeChannel);
      activeChannel = null;
    }

    activeChannel = supabase
      .channel('public-portal-sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'scholarships' },
        () => {
          invalidateScholarshipCache();
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'site_settings' },
        () => {
          invalidateScholarshipCache();
        }
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          retryAttempt = 0;
          if (isReconnect) {
            invalidateScholarshipCache();
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          swrCache.clear();
          scheduleReconnect();
        }
      });
  };

  connectChannel(false);

  const fallbackRefresh = () => {
    swrCache.clear();
    window.dispatchEvent(new CustomEvent('scholarship-updated'));
  };

  window.addEventListener('focus', fallbackRefresh);
  window.addEventListener('online', () => {
    fallbackRefresh();
    connectChannel(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      fallbackRefresh();
    }
  });
}

const SCHOLARSHIP_DETAIL_SELECT = `
  id, source_id, slug, title, short_description, full_description,
  geographic_scope, funding_type, application_status, gender_eligibility, verification_status,
  provider_id, institution_id, institution_specific, institution_category,
  public_school_specific, public_school_restriction_note, host_country, target_countries,
  eligibility_requirements, application_instructions, benefits, required_documents, application_process,
  application_open_date, application_deadline, deadline_type, deadline_text,
  application_url, information_url, official_source_url,
  logo_url, logo_storage_path, logo_alt_text, logo_updated_at,
  admin_notes, evidence_strength, research_notes, last_verified_at,
  is_published, is_featured, created_at, updated_at,
  provider:scholarship_providers(id, name, slug, website, logo_url),
  institution:institutions(id, name, slug, category, logo_url),
  scholarship_study_levels(level),
  scholarship_fields(fields_of_study(id, name, slug)),
  scholarship_category_assignments(scholarship_categories(id, name, slug)),
  scholarship_tag_assignments(scholarship_tags(id, name, slug))
`;

// =====================================================================
// PUBLIC & ADMIN READS
// =====================================================================

/**
 * Fetch public directory stats via RPC (10s SWR for public homepage).
 */
export async function getScholarshipStats() {
  assertSupabaseConfigured();
  const cached = getSwr('stats_overview');
  if (cached) return cached;

  const { data, error } = await supabase.rpc('get_public_portal_stats');
  if (error) throw new Error(error.message);

  const stats = {
    total: Number(data?.total || 0),
    open: Number(data?.open || 0),
    local: Number(data?.local || 0),
    international: Number(data?.international || 0),
    verified: Number(data?.verified || 0),
  };

  setSwr('stats_overview', stats);
  return stats;
}

function buildRpcSearchFilters(rawFilters = {}) {
  const page = Math.max(1, Number(rawFilters.page || 1));
  const pageSize = Math.min(250, Math.max(1, Number(rawFilters.pageSize || rawFilters.limit || 12)));
  const offset = rawFilters.offset !== undefined ? Number(rawFilters.offset) : (page - 1) * pageSize;

  const rpcFilters = {
    limit: pageSize,
    offset,
    sort: rawFilters.sort || 'newest',
  };

  const q = rawFilters.q ?? rawFilters.query;
  if (q && String(q).trim()) rpcFilters.q = String(q).trim();
  if (rawFilters.scope && rawFilters.scope !== 'all') rpcFilters.scope = rawFilters.scope;
  if (Array.isArray(rawFilters.status) && rawFilters.status.length > 0) {
    rpcFilters.statuses = rawFilters.status;
  } else if (typeof rawFilters.status === 'string' && rawFilters.status && rawFilters.status !== 'all') {
    rpcFilters.status = rawFilters.status;
  }
  if (rawFilters.gender && rawFilters.gender !== 'all') rpcFilters.gender = rawFilters.gender;
  if (rawFilters.destination) rpcFilters.destination = rawFilters.destination;
  if (rawFilters.institution_id) rpcFilters.institution_id = rawFilters.institution_id;

  const instCat = rawFilters.institution_category || rawFilters.institutionCategory;
  if (instCat && instCat !== 'all') rpcFilters.institution_category = instCat;

  const fieldSlug = rawFilters.field_slug || rawFilters.field;
  if (fieldSlug) rpcFilters.field_slug = fieldSlug;
  if (rawFilters.category_slug) rpcFilters.category_slug = rawFilters.category_slug;
  if (rawFilters.featured !== undefined) rpcFilters.featured = Boolean(rawFilters.featured);
  if (rawFilters.include_unpublished) rpcFilters.include_unpublished = true;

  if (Array.isArray(rawFilters.levels) && rawFilters.levels.length > 0) {
    rpcFilters.study_levels = rawFilters.levels;
  } else if (rawFilters.study_level && rawFilters.study_level !== 'all') {
    rpcFilters.study_level = rawFilters.study_level;
  }

  if (Array.isArray(rawFilters.fundingTypes) && rawFilters.fundingTypes.length > 0) {
    rpcFilters.funding_types = rawFilters.fundingTypes;
  } else if (rawFilters.funding_type && rawFilters.funding_type !== 'all') {
    rpcFilters.funding_type = rawFilters.funding_type;
  }

  return { rpcFilters, page, pageSize };
}

/**
 * Paginated directory search via PostgreSQL `search_scholarships` RPC (10s SWR).
 * Returns `{ data, total, page, pageSize, totalPages }` to match Scholarships.jsx.
 */
export async function getFilteredScholarships(filters = {}) {
  assertSupabaseConfigured();
  const { rpcFilters, page, pageSize } = buildRpcSearchFilters(filters);
  const key = `search:${JSON.stringify(rpcFilters)}`;
  const cached = getSwr(key);
  if (cached) return cached;

  const { data, error } = await supabase.rpc('search_scholarships', {
    p_filters: rpcFilters,
  });

  if (error) throw new Error(error.message);

  const items = Array.isArray(data?.items)
    ? data.items.map(normalizeScholarshipRecord).filter(Boolean)
    : [];
  const total = Number(data?.total ?? items.length);
  const response = {
    data: items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };

  setSwr(key, response);
  return response;
}

export async function getPublishedScholarships(limitOrOptions = 250) {
  const opts =
    typeof limitOrOptions === 'number'
      ? { pageSize: Math.min(250, limitOrOptions), page: 1 }
      : { pageSize: 250, page: 1, ...limitOrOptions };
  const res = await getFilteredScholarships(opts);
  return res.data;
}

export async function getFeaturedOpenScholarships(limit = 6) {
  assertSupabaseConfigured();
  const key = `featured:${limit}`;
  const cached = getSwr(key);
  if (cached) return cached;

  const featuredRes = await getFilteredScholarships({ featured: true, pageSize: 24, page: 1 });
  const featured = featuredRes.data || [];
  if (featured.length >= limit) {
    const slice = featured.slice(0, limit);
    setSwr(key, slice);
    return slice;
  }

  // Fill remaining slots with currently open published scholarships
  const openRes = await getFilteredScholarships({ status: 'open', pageSize: 24, page: 1 });
  const open = openRes.data || [];
  const seen = new Set(featured.map((s) => s.id));
  const combined = [...featured, ...open.filter((s) => !seen.has(s.id))].slice(0, limit);
  setSwr(key, combined);
  return combined;
}

/**
 * Admin master list (always network-first, staleTime: 0).
 */
export async function getAllScholarships() {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('search_scholarships', {
    p_filters: { include_unpublished: true, limit: 250, sort: 'newest' },
  });

  if (error) throw new Error(error.message);

  const items = Array.isArray(data?.items)
    ? data.items.map(normalizeScholarshipRecord).filter(Boolean)
    : [];
  return items;
}

/**
 * Public/Admin detail read by slug or source_id (network-first, staleTime: 0).
 */
export async function getScholarshipBySlug(slugOrSourceId) {
  assertSupabaseConfigured();
  const cleanKey = String(slugOrSourceId || '').trim();
  if (!cleanKey) return null;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cleanKey);

  let query = supabase.from('scholarships').select(SCHOLARSHIP_DETAIL_SELECT).limit(1);
  if (isUuid) {
    query = query.eq('id', cleanKey);
  } else {
    query = query.or(`slug.eq.${cleanKey},source_id.eq.${cleanKey}`);
  }

  const { data, error } = await query.maybeSingle();
  if (error) throw new Error(error.message);
  return data ? normalizeScholarshipRecord(data) : null;
}

/**
 * Admin detail read by UUID (network-first, staleTime: 0).
 */
export async function getScholarshipById(id) {
  assertSupabaseConfigured();
  if (!id) return null;

  const { data, error } = await supabase
    .from('scholarships')
    .select(SCHOLARSHIP_DETAIL_SELECT)
    .eq('id', id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  return data ? normalizeScholarshipRecord(data) : null;
}

// =====================================================================
// ADMIN RPC-ONLY MUTATIONS (NO DIRECT TABLE WRITES)
// =====================================================================

export async function createScholarship(formData) {
  assertSupabaseConfigured();
  const payload = buildUpsertRpcPayload(formData);
  const { data, error } = await supabase.rpc('upsert_scholarship_full', { p_payload: payload });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return getScholarshipById(data.id);
}

export async function updateScholarship(id, updates) {
  assertSupabaseConfigured();
  const payload = buildUpsertRpcPayload({ ...updates, id });
  const { data, error } = await supabase.rpc('upsert_scholarship_full', { p_payload: payload });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return getScholarshipById(data.id);
}

export async function updateScholarshipStatus(id, newStatus, reason = '') {
  assertSupabaseConfigured();
  const existing = await getScholarshipById(id);
  if (!existing) throw new Error('Scholarship not found.');

  return updateScholarship(id, {
    title: existing.title,
    application_status: newStatus,
    status_reason: reason || null,
  });
}

export async function togglePublished(id, isPublished, isFeatured = null) {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('set_scholarship_publication', {
    p_scholarship_id: id,
    p_is_published: Boolean(isPublished),
    p_is_featured: isFeatured,
  });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return normalizeScholarshipRecord(data);
}

export async function verifyScholarship(id, verificationStatus, notes = '') {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('set_scholarship_verification', {
    p_scholarship_id: id,
    p_status: verificationStatus,
    p_notes: notes || null,
  });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return normalizeScholarshipRecord(data);
}

export async function archiveScholarship(id) {
  return updateScholarshipStatus(id, 'archived', 'Archived by administrator');
}

export async function deleteScholarship(id) {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('delete_scholarship_cascade', {
    p_scholarship_id: id,
  });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return data;
}

export async function mergeDuplicateScholarship(duplicateId, canonicalId) {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('merge_duplicate_scholarship', {
    p_duplicate_id: duplicateId,
    p_canonical_id: canonicalId,
  });
  if (error) throw new Error(error.message);

  invalidateScholarshipCache();
  return data;
}

// =====================================================================
// AUDIT HISTORY, ANALYTICS & PUBLIC INTAKE
// =====================================================================

export async function getStatusHistory(scholarshipId) {
  assertSupabaseConfigured();
  const { data, error } = await supabase
    .from('scholarship_verification_records')
    .select('id, scholarship_id, action_type, previous_value, new_value, notes, performed_by, created_at')
    .eq('scholarship_id', scholarshipId)
    .order('created_at', { ascending: false });

  if (error) throw new Error(error.message);

  return (data || []).map((row) => ({
    ...row,
    previous_status: row.previous_value,
    new_status: row.new_value,
    reason: row.notes,
  }));
}

export async function getAnalyticsSummary(period = 'all') {
  assertSupabaseConfigured();
  const { data, error } = await supabase.rpc('get_admin_analytics_summary', {
    p_period: period,
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function recordAnalyticsEvent(
  eventType,
  scholarshipId = null,
  metadata = {},
  searchQuery = null
) {
  if (!isSupabaseConfigured()) return;
  try {
    await invokeEdgeFunction('public-intake', {
      method: 'POST',
      body: {
        action: 'track_event',
        eventType,
        scholarshipId,
        searchQuery: searchQuery || metadata?.query || null,
        metadata,
      },
      requireAuth: false,
    });
  } catch {
    // Non-blocking telemetry
  }
}

export async function bulkImportScholarships({ filename, sheetName = null, mode = 'atomic_strict', rows }) {
  const res = await invokeEdgeFunction('admin-import-scholarships', {
    method: 'POST',
    body: { filename, sheetName, mode, rows },
    requireAuth: true,
  });
  invalidateScholarshipCache();
  return res;
}
