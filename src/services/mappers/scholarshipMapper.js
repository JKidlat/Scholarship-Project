import { sanitizeUrl, generateSlug } from '../../utils/formatters';

function normalizeArray(val, fallback = []) {
  if (Array.isArray(val)) return val.filter(Boolean);
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(/\r?\n|•/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return fallback;
}

/**
 * Normalize a PostgreSQL/RPC scholarship record into a consistent UI object
 * without leaking or relying on duplicate compat alias columns.
 */
export function normalizeScholarshipRecord(record) {
  if (!record) return null;

  const title = record.title || record.name || 'Untitled Scholarship';
  const applicationStatus = record.application_status || record.status || 'unannounced';
  const geographicScope = record.geographic_scope || record.scope || 'local';
  const applicationDeadline = record.application_deadline || record.deadline || null;
  const verificationStatus =
    record.verification_status ||
    (record.is_verified === true ? 'verified' : 'needs_verification');

  const providerObj =
    record.provider && typeof record.provider === 'object'
      ? record.provider
      : record.scholarship_providers && typeof record.scholarship_providers === 'object'
      ? record.scholarship_providers
      : null;

  const institutionObj =
    record.institution && typeof record.institution === 'object'
      ? record.institution
      : record.institutions && typeof record.institutions === 'object'
      ? record.institutions
      : null;

  const studyLevelsRaw = Array.isArray(record.study_levels)
    ? record.study_levels
    : Array.isArray(record.scholarship_study_levels)
    ? record.scholarship_study_levels.map((sl) => sl?.level).filter(Boolean)
    : [];

  const fieldsRaw = Array.isArray(record.fields)
    ? record.fields
    : Array.isArray(record.scholarship_fields)
    ? record.scholarship_fields.map((sf) => sf?.fields_of_study || sf).filter(Boolean)
    : [];

  const categoriesRaw = Array.isArray(record.categories)
    ? record.categories
    : Array.isArray(record.scholarship_category_assignments)
    ? record.scholarship_category_assignments.map((ca) => ca?.scholarship_categories || ca).filter(Boolean)
    : [];

  const tagsRaw = Array.isArray(record.tags)
    ? record.tags
    : Array.isArray(record.scholarship_tag_assignments)
    ? record.scholarship_tag_assignments.map((ta) => ta?.scholarship_tags || ta).filter(Boolean)
    : [];

  return {
    id: record.id,
    source_id: record.source_id || null,
    slug: record.slug || generateSlug(title),
    title,
    short_description: record.short_description || '',
    full_description: record.full_description || record.short_description || '',
    geographic_scope: geographicScope,
    funding_type: record.funding_type || 'other',
    application_status: applicationStatus,
    gender_eligibility: record.gender_eligibility || 'all',
    verification_status: verificationStatus,
    is_verified: verificationStatus === 'verified',
    provider_id: record.provider_id || providerObj?.id || null,
    provider: providerObj
      ? {
          id: providerObj.id,
          name: providerObj.name,
          slug: providerObj.slug || null,
          website: sanitizeUrl(providerObj.website),
          logo_url: sanitizeUrl(providerObj.logo_url),
        }
      : record.provider_name
      ? { name: record.provider_name }
      : null,
    institution_id: record.institution_id || institutionObj?.id || null,
    institution: institutionObj
      ? {
          id: institutionObj.id,
          name: institutionObj.name,
          slug: institutionObj.slug || null,
          category: institutionObj.category || 'other',
          logo_url: sanitizeUrl(institutionObj.logo_url),
        }
      : record.institution_name
      ? { name: record.institution_name, category: record.institution_category || 'other' }
      : null,
    institution_specific: Boolean(record.institution_specific || institutionObj),
    institution_category:
      institutionObj?.category || record.institution_category || 'other',
    public_school_specific: Boolean(record.public_school_specific),
    public_school_restriction_note: record.public_school_restriction_note || null,
    host_country: record.host_country || 'Ghana',
    target_countries: Array.isArray(record.target_countries) && record.target_countries.length > 0
      ? record.target_countries
      : [record.host_country || 'Ghana'],
    eligibility_requirements: record.eligibility_requirements || '',
    application_instructions: record.application_instructions || '',
    benefits: normalizeArray(record.benefits),
    required_documents: normalizeArray(record.required_documents),
    application_process: normalizeArray(record.application_process),
    application_open_date: record.application_open_date || null,
    application_deadline: applicationDeadline,
    deadline_type: record.deadline_type || 'unannounced',
    deadline_text: record.deadline_text || '',
    application_url: sanitizeUrl(record.application_url),
    information_url: sanitizeUrl(record.information_url),
    official_source_url: sanitizeUrl(record.official_source_url),
    logo_url: sanitizeUrl(record.logo_url) || sanitizeUrl(providerObj?.logo_url) || '',
    logo_storage_path: record.logo_storage_path || null,
    logo_alt_text: record.logo_alt_text || `${title} logo`,
    logo_updated_at: record.logo_updated_at || null,
    admin_notes: record.admin_notes || '',
    evidence_strength: record.evidence_strength || '',
    research_notes: record.research_notes || '',
    last_verified_at: record.last_verified_at || null,
    is_published: Boolean(record.is_published),
    is_featured: Boolean(record.is_featured),
    study_levels: studyLevelsRaw,
    fields: fieldsRaw,
    categories: categoriesRaw,
    tags: tagsRaw,
    created_at: record.created_at || null,
    updated_at: record.updated_at || null,
  };
}

/**
 * Convert frontend scholarship form payload into the exact JSONB structure expected by upsert_scholarship_full RPC.
 */
export function buildUpsertRpcPayload(formInput) {
  const toArray = (v) => {
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    if (typeof v === 'string') {
      return v
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return undefined;
  };

  const providerName =
    formInput.provider_name ||
    (typeof formInput.provider === 'string' ? formInput.provider : formInput.provider?.name) ||
    '';

  const instName =
    formInput.institution_name ||
    (typeof formInput.institution === 'string' ? formInput.institution : formInput.institution?.name) ||
    '';

  const appUrl = formInput.application_url || formInput.official_url || '';
  const fullDesc = formInput.full_description ?? formInput.description ?? formInput.short_description ?? '';
  const shortDesc =
    formInput.short_description ?? (fullDesc ? String(fullDesc).trim().slice(0, 160) : '');
  const eligReq = Array.isArray(formInput.eligibility_criteria)
    ? formInput.eligibility_criteria.join('\n')
    : formInput.eligibility_requirements ?? formInput.eligibility_criteria ?? '';

  return {
    ...(formInput.id ? { id: formInput.id } : {}),
    ...(formInput.source_id ? { source_id: String(formInput.source_id).trim() } : {}),
    title: String(formInput.title || formInput.name || '').trim(),
    ...(formInput.slug ? { slug: String(formInput.slug).trim().toLowerCase() } : {}),
    short_description: shortDesc,
    full_description: fullDesc,
    geographic_scope: formInput.geographic_scope || formInput.scope || 'local',
    funding_type: formInput.funding_type || 'other',
    application_status: formInput.application_status || formInput.status || 'unannounced',
    gender_eligibility: formInput.gender_eligibility || 'all',
    verification_status:
      formInput.verification_status ||
      (formInput.is_verified === true ? 'verified' : 'needs_verification'),
    ...(formInput.provider_id ? { provider_id: formInput.provider_id } : {}),
    ...(providerName.trim() ? { provider_name: providerName.trim() } : {}),
    ...(formInput.institution_id !== undefined ? { institution_id: formInput.institution_id || null } : {}),
    ...(instName.trim() ? { institution_name: instName.trim() } : {}),
    institution_specific: Boolean(
      formInput.institution_specific || formInput.institution_id || instName.trim()
    ),
    institution_category: formInput.institution_category || 'other',
    public_school_specific: Boolean(formInput.public_school_specific),
    public_school_restriction_note: formInput.public_school_restriction_note || null,
    host_country: String(formInput.host_country || 'Ghana').trim(),
    target_countries:
      Array.isArray(formInput.target_countries) && formInput.target_countries.length > 0
        ? formInput.target_countries
        : [String(formInput.host_country || 'Ghana').trim()],
    eligibility_requirements: eligReq,
    application_instructions: formInput.application_instructions ?? '',
    ...(formInput.benefits !== undefined ? { benefits: toArray(formInput.benefits) || [] } : {}),
    ...(formInput.required_documents !== undefined
      ? { required_documents: toArray(formInput.required_documents) || [] }
      : {}),
    ...(formInput.application_process !== undefined
      ? { application_process: toArray(formInput.application_process) || [] }
      : {}),
    application_open_date: formInput.application_open_date || null,
    application_deadline: formInput.application_deadline || formInput.deadline || null,
    deadline_type: formInput.deadline_type || 'unannounced',
    deadline_text: formInput.deadline_text || '',
    application_url: appUrl ? String(appUrl).trim() : null,
    information_url: formInput.information_url ? String(formInput.information_url).trim() : null,
    official_source_url: formInput.official_source_url
      ? String(formInput.official_source_url).trim()
      : null,
    ...(!formInput.id && formInput.logo_url && formInput.logo_storage_path
      ? {
          logo_url: formInput.logo_url,
          logo_storage_path: formInput.logo_storage_path,
          logo_alt_text: formInput.logo_alt_text || null,
        }
      : {}),
    admin_notes: formInput.admin_notes ?? null,
    evidence_strength: formInput.evidence_strength ?? null,
    research_notes: formInput.research_notes ?? null,
    is_published: Boolean(formInput.is_published),
    is_featured: Boolean(formInput.is_featured),
    ...(Array.isArray(formInput.study_levels) ? { study_levels: formInput.study_levels } : {}),
    ...(Array.isArray(formInput.field_ids) ? { field_ids: formInput.field_ids } : {}),
    ...(Array.isArray(formInput.category_ids) ? { category_ids: formInput.category_ids } : {}),
    ...(Array.isArray(formInput.tag_ids) ? { tag_ids: formInput.tag_ids } : {}),
    ...(formInput.status_reason ? { status_reason: formInput.status_reason } : {}),
  };
}
