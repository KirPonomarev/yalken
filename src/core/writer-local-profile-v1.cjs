'use strict';

const WRITER_LOCAL_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v1';
const WRITER_LOCAL_PROFILE_ID = 'WRITER_LOCAL_V1';
const WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED = 'WRITER_LOCAL_PROFILE_OPTIONAL_SYSTEM_DISABLED';
const WRITER_LOCAL_DOCX_REVIEW_ROUNDTRIP_COMMAND_IDS = Object.freeze([
  'cmd.project.review.openComments',
  'cmd.project.review.openDocxReviewPreviewSession',
  'cmd.project.review.exportDocxReviewPacket',
  'cmd.project.review.exportFullManuscriptDocxReviewPacket',
  'cmd.project.review.editComment',
  'cmd.project.review.decidePendingRevision',
  'cmd.project.review.recordTextRevisions',
  'cmd.project.review.activateDocxReviewPreviewSession',
  'cmd.project.review.applyExactTextChangesBatch',
  'cmd.project.review.applyFormattingReturn',
  'cmd.project.review.applyStructuralReturn',
  'cmd.project.review.inspectFormattingReturnReplay',
  'cmd.project.review.inspectStructuralReturnReplay',
  'cmd.project.review.reloadReconciledScene',
]);
const WRITER_LOCAL_DOCX_REVIEW_ROUNDTRIP_COMMAND_ID_SET = new Set(WRITER_LOCAL_DOCX_REVIEW_ROUNDTRIP_COMMAND_IDS);

const OPTIONAL_PRODUCT_DOMAINS = Object.freeze([
  'atlas',
  'blackBox',
  'idea',
  'manualMap',
  'meaning',
  'stage10',
]);
const OPTIONAL_PRODUCT_DOMAIN_SET = new Set(OPTIONAL_PRODUCT_DOMAINS);
const OPTIONAL_COMMAND_PREFIXES = Object.freeze([
  'cmd.project.plan.',
  'cmd.project.review.',
]);
const OPTIONAL_QUERY_IDS = Object.freeze([
  'query.collabScopeLocal',
  'query.stage10ProductState',
  'query.atlasOverview',
  'query.atlasEntityDossier',
  'query.atlasRelationDossier',
  'query.atlasMatrices',
  'query.atlasHeatmap',
  'query.atlasTemporalLayout',
  'query.atlasContinuityLedgerSurface',
  'query.atlasReportsSavedQueries',
  'query.atlasDiagnosticsStageAcceptance',
  'query.atlasCurrentScene',
  'query.manualMapWorkbench',
  'query.projectionInspector',
  'query.atlasGlobalCompositeGraph',
]);
const OPTIONAL_QUERY_ID_SET = new Set(OPTIONAL_QUERY_IDS);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizeIdentity(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function createWriterLocalProfileProjection({ isPackaged = false, platform = '' } = {}) {
  const normalizedPlatform = normalizeIdentity(platform);
  const active = isPackaged === true && normalizedPlatform === 'darwin';
  return Object.freeze({
    schemaVersion: WRITER_LOCAL_PROFILE_SCHEMA_VERSION,
    profileId: active ? WRITER_LOCAL_PROFILE_ID : '',
    active,
    platform: normalizedPlatform,
    packaged: isPackaged === true,
    localPackagingAndCertificationOnly: active,
    optionalSystemsEnabled: !active,
    signing: false,
    notarization: false,
    publicDistribution: false,
    dependencyAdoption: false,
    cloudAuthority: false,
    userDataMutation: false,
  });
}

function isActiveWriterLocalProfile(profile) {
  return isPlainObject(profile)
    && profile.schemaVersion === WRITER_LOCAL_PROFILE_SCHEMA_VERSION
    && profile.profileId === WRITER_LOCAL_PROFILE_ID
    && profile.active === true
    && profile.packaged === true
    && profile.platform === 'darwin'
    && profile.optionalSystemsEnabled === false;
}

function isOptionalWriterLocalCommand(commandId, productCommandRecord = null) {
  const normalizedCommandId = normalizeIdentity(commandId);
  if (!normalizedCommandId) return false;
  if (WRITER_LOCAL_DOCX_REVIEW_ROUNDTRIP_COMMAND_ID_SET.has(normalizedCommandId)) {
    return false;
  }
  if (OPTIONAL_COMMAND_PREFIXES.some((prefix) => normalizedCommandId.startsWith(prefix))) {
    return true;
  }
  if (!isPlainObject(productCommandRecord) || productCommandRecord.id !== normalizedCommandId) {
    return false;
  }
  return OPTIONAL_PRODUCT_DOMAIN_SET.has(normalizeIdentity(productCommandRecord.domain));
}

// A separate packaging projection, not a broader capability or entitlement.
const WRITER_ATLAS_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v2';
const WRITER_ATLAS_PROFILE_ID = 'WRITER_LOCAL_ATLAS_V2';
const WRITER_ATLAS_COMMAND_IDS = Object.freeze(['manualMap.create', 'manualMap.node.add']);
const WRITER_ATLAS_QUERY_IDS = Object.freeze(['query.atlasCurrentScene', 'query.manualMapWorkbench']);
const WRITER_ATLAS_COMMAND_SET = new Set(WRITER_ATLAS_COMMAND_IDS);
const WRITER_ATLAS_QUERY_SET = new Set(WRITER_ATLAS_QUERY_IDS);

function createWriterAtlasProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  if (!legacy.active) return legacy;
  return Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_PROFILE_SCHEMA_VERSION,
    profileId: WRITER_ATLAS_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_COMMAND_IDS,
    admittedQueryIds: WRITER_ATLAS_QUERY_IDS,
  });
}

function isWriterAtlasProfileCandidate(profile) {
  return isPlainObject(profile) && (profile.profileId === WRITER_ATLAS_PROFILE_ID
    || profile.schemaVersion === WRITER_ATLAS_PROFILE_SCHEMA_VERSION);
}

function isActiveWriterAtlasProfile(profile) {
  if (!isWriterAtlasProfileCandidate(profile)) return false;
  const expected = createWriterAtlasProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Object.keys(expected);
  return Object.keys(profile).length === keys.length && keys.every(key => Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]);
}

function atlasProfileAccess(allowed) {
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_PROFILE_ID });
}

// V1 and V2 remain stable. V3 opens only the existing manual-map workbench.
const WRITER_MANUAL_MAP_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v3';
const WRITER_MANUAL_MAP_PROFILE_ID = 'WRITER_LOCAL_MANUAL_MAP_V3';
const WRITER_MANUAL_MAP_COMMAND_IDS = Object.freeze([
  'manualMap.create', 'manualMap.node.add', 'manualMap.node.update', 'manualMap.node.delete',
  'manualMap.edge.add', 'manualMap.edge.update', 'manualMap.edge.delete',
  'manualMap.group.create', 'manualMap.group.update', 'manualMap.group.delete',
  'manualMap.attachment.add', 'manualMap.portal.add', 'manualMap.template.apply',
  'manualMap.export.json', 'manualMap.export.imagePdf', 'manualMap.import.jsonRepeat',
]);
function createWriterManualMapProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_MANUAL_MAP_PROFILE_SCHEMA_VERSION, profileId: WRITER_MANUAL_MAP_PROFILE_ID,
    admittedCommandIds: WRITER_MANUAL_MAP_COMMAND_IDS, admittedQueryIds: WRITER_ATLAS_QUERY_IDS,
  }) : legacy;
}
function isWriterManualMapProfileCandidate(profile) {
  return isPlainObject(profile) && (profile.profileId === WRITER_MANUAL_MAP_PROFILE_ID
    || profile.schemaVersion === WRITER_MANUAL_MAP_PROFILE_SCHEMA_VERSION);
}
function isActiveWriterManualMapProfile(profile) {
  if (!isWriterManualMapProfileCandidate(profile)) return false;
  const expected = createWriterManualMapProfileProjection({ isPackaged: true, platform: 'darwin' });
  return Object.keys(profile).length === Object.keys(expected).length && Object.keys(expected).every(key =>
    Array.isArray(expected[key]) ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && expected[key].every((id, index) => profile[key][index] === id) : profile[key] === expected[key]);
}
function manualMapProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterManualMapProfile(profile) && (optional ? selected : true);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_MANUAL_MAP_PROFILE_ID });
}

function evaluateWriterLocalCommandAccess({ profile, commandId, productCommandRecord = null } = {}) {
  if (commandId === STORY_EVENT_COMMAND || matchesBookProfilePrefix(profile, STORY_EVENT_PROFILE, STORY_EVENT_SCHEMA)) {
    return evaluateStoryEventAccess(profile, commandId, productCommandRecord);
  }
  if (matchesBookProfilePrefix(profile, ALTERNATIVE_PROFILE, ALTERNATIVE_SCHEMA)) return evaluateAlternativeAccess(profile, commandId, productCommandRecord);
  if (matchesBookProfilePrefix(profile, REVISION_PASS_PROFILE, REVISION_PASS_SCHEMA)) return evaluateRevisionPassAccess(profile, commandId, productCommandRecord);
  if (commandId === REVISION_PASS_COMMAND) {
    return Object.freeze({ allowed: false, profileId: '', reason: WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
  }
  if (isReaderDisclosureProfileCandidate(profile)) return evaluateReaderDisclosureAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasAuthorDecisionsProfileCandidate(profile)) return evaluateAuthorDecisionsAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasProjectLanguageProfileCandidate(profile)) return evaluateProjectLanguageAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasRangeLanguageProfileCandidate(profile)) return evaluateRangeLanguageAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasGlobalCompositeProfileCandidate(profile)) return evaluateGlobalCompositeAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasAssociationsProfileCandidate(profile)) return evaluateAtlasAssociationsAccess(profile, commandId, productCommandRecord);
  if (isWriterSceneLanguageTagProfileCandidate(profile)) return evaluateSceneLanguageTagCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterIdeaMeaningAuthoringProfileCandidate(profile)) return evaluateIdeaMeaningAuthoringCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasEntityCorrectionsProfileCandidate(profile)) return evaluateEntityCorrectionsCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasTemporalAuthoringProfileCandidate(profile)) return evaluateTemporalAuthoringCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasReadSurfacesProfileCandidate(profile)) return evaluateReadSurfacesCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasExplicitSuppressionProfileCandidate(profile)) return evaluateSuppressionCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterAtlasEvidenceReattachmentProfileCandidate(profile)) return evaluateReattachmentCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterExactAtlasProfileCandidate(profile)) return evaluateExactAtlasCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterManualMapMarkdownProfileCandidate(profile)) return evaluateMarkdownCommandAccess(profile, commandId, productCommandRecord);
  if (isWriterManualMapProfileCandidate(profile)) {
    const id = normalizeIdentity(commandId);
    return manualMapProfileAccess(profile, WRITER_MANUAL_MAP_COMMAND_IDS.includes(commandId)
      && isPlainObject(productCommandRecord) && productCommandRecord.id === commandId
      && productCommandRecord.domain === 'manualMap',
    isOptionalWriterLocalCommand(commandId, productCommandRecord)
      || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
  }
  if (isWriterAtlasProfileCandidate(profile)) {
    const id = normalizeIdentity(commandId);
    const selected = WRITER_ATLAS_COMMAND_SET.has(commandId) && isPlainObject(productCommandRecord)
      && productCommandRecord.id === commandId && productCommandRecord.domain === 'manualMap';
    const optional = isOptionalWriterLocalCommand(commandId, productCommandRecord)
      || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.'));
    return atlasProfileAccess(isActiveWriterAtlasProfile(profile) && (!optional || selected));
  }
  const denied = isActiveWriterLocalProfile(profile)
    && isOptionalWriterLocalCommand(commandId, productCommandRecord);
  return Object.freeze({
    allowed: !denied,
    reason: denied ? WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED : '',
    profileId: isActiveWriterLocalProfile(profile) ? WRITER_LOCAL_PROFILE_ID : '',
  });
}

function evaluateWriterLocalQueryAccess({ profile, queryId } = {}) {
  if (matchesBookProfilePrefix(profile, STORY_EVENT_PROFILE, STORY_EVENT_SCHEMA)) return evaluateStoryEventAccess(profile, queryId);
  if (matchesBookProfilePrefix(profile, ALTERNATIVE_PROFILE, ALTERNATIVE_SCHEMA)) return evaluateAlternativeAccess(profile, queryId);
  if (matchesBookProfilePrefix(profile, REVISION_PASS_PROFILE, REVISION_PASS_SCHEMA)) return evaluateRevisionPassAccess(profile, queryId);
  if (isReaderDisclosureProfileCandidate(profile)) return evaluateReaderDisclosureAccess(profile, queryId);
  if (isWriterAtlasAuthorDecisionsProfileCandidate(profile)) return evaluateAuthorDecisionsAccess(profile, queryId);
  if (isWriterAtlasProjectLanguageProfileCandidate(profile)) return evaluateProjectLanguageAccess(profile, queryId);
  if (isWriterAtlasRangeLanguageProfileCandidate(profile)) return evaluateRangeLanguageAccess(profile, queryId);
  if (isWriterAtlasGlobalCompositeProfileCandidate(profile)) return evaluateGlobalCompositeAccess(profile, queryId);
  if (isWriterAtlasAssociationsProfileCandidate(profile)) return evaluateAtlasAssociationsAccess(profile, queryId);
  if (isWriterSceneLanguageTagProfileCandidate(profile)) return evaluateSceneLanguageTagQueryAccess(profile, queryId);
  if (isWriterIdeaMeaningAuthoringProfileCandidate(profile)) return evaluateIdeaMeaningAuthoringQueryAccess(profile, queryId);
  if (isWriterAtlasEntityCorrectionsProfileCandidate(profile)) return evaluateEntityCorrectionsQueryAccess(profile, queryId);
  if (isWriterAtlasTemporalAuthoringProfileCandidate(profile)) return evaluateTemporalAuthoringQueryAccess(profile, queryId);
  if (isWriterAtlasReadSurfacesProfileCandidate(profile)) return evaluateReadSurfacesQueryAccess(profile, queryId);
  if (isWriterAtlasExplicitSuppressionProfileCandidate(profile)) return evaluateSuppressionQueryAccess(profile, queryId);
  if (isWriterAtlasEvidenceReattachmentProfileCandidate(profile)) return evaluateReattachmentQueryAccess(profile, queryId);
  if (isWriterExactAtlasProfileCandidate(profile)) return evaluateExactAtlasQueryAccess(profile, queryId);
  if (isWriterManualMapMarkdownProfileCandidate(profile)) return evaluateMarkdownQueryAccess(profile, queryId);
  if (isWriterManualMapProfileCandidate(profile)) {
    const id = normalizeIdentity(queryId);
    return manualMapProfileAccess(profile, WRITER_ATLAS_QUERY_IDS.includes(queryId),
      OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
  }
  if (isWriterAtlasProfileCandidate(profile)) {
    const id = normalizeIdentity(queryId);
    const optional = OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.'));
    return atlasProfileAccess(isActiveWriterAtlasProfile(profile) && (!optional || WRITER_ATLAS_QUERY_SET.has(queryId)));
  }
  const denied = isActiveWriterLocalProfile(profile)
    && OPTIONAL_QUERY_ID_SET.has(normalizeIdentity(queryId));
  return Object.freeze({
    allowed: !denied,
    reason: denied ? WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED : '',
    profileId: isActiveWriterLocalProfile(profile) ? WRITER_LOCAL_PROFILE_ID : '',
  });
}

// V4 adds only saved-map Markdown; historical projections remain closed.
const WRITER_MANUAL_MAP_MARKDOWN_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v4';
const WRITER_MANUAL_MAP_MARKDOWN_PROFILE_ID = 'WRITER_LOCAL_MANUAL_MAP_V4';
const WRITER_MANUAL_MAP_MARKDOWN_COMMAND_IDS = Object.freeze([...WRITER_MANUAL_MAP_COMMAND_IDS, 'manualMap.export.markdown']);
function createWriterManualMapMarkdownProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_MANUAL_MAP_MARKDOWN_PROFILE_SCHEMA_VERSION, profileId: WRITER_MANUAL_MAP_MARKDOWN_PROFILE_ID,
    admittedCommandIds: WRITER_MANUAL_MAP_MARKDOWN_COMMAND_IDS, admittedQueryIds: WRITER_ATLAS_QUERY_IDS,
  }) : legacy;
}
function isWriterManualMapMarkdownProfileCandidate(profile) {
  return isPlainObject(profile) && (profile.profileId === WRITER_MANUAL_MAP_MARKDOWN_PROFILE_ID
    || profile.schemaVersion === WRITER_MANUAL_MAP_MARKDOWN_PROFILE_SCHEMA_VERSION);
}
function isActiveWriterManualMapMarkdownProfile(profile) {
  if (!isWriterManualMapMarkdownProfileCandidate(profile)) return false;
  const expected = createWriterManualMapMarkdownProfileProjection({ isPackaged: true, platform: 'darwin' });
  return Object.keys(profile).length === Object.keys(expected).length && Object.keys(expected).every(key =>
    Array.isArray(expected[key]) ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && expected[key].every((id, index) => profile[key][index] === id) : profile[key] === expected[key]);
}
function markdownProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterManualMapMarkdownProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_MANUAL_MAP_MARKDOWN_PROFILE_ID });
}
function evaluateMarkdownCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_MANUAL_MAP_MARKDOWN_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === 'manualMap';
  return markdownProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateMarkdownQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return markdownProfileAccess(profile, WRITER_ATLAS_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V5 admits only the existing exact Atlas authoring journey.
const WRITER_EXACT_ATLAS_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v5';
const WRITER_EXACT_ATLAS_PROFILE_ID = 'WRITER_LOCAL_EXACT_ATLAS_V5';
const WRITER_EXACT_ATLAS_AUTHOR_COMMAND_IDS = Object.freeze(['atlas.entity.create', 'atlas.alias.add', 'atlas.mention.confirm']);
const WRITER_EXACT_ATLAS_COMMAND_IDS = Object.freeze([...WRITER_MANUAL_MAP_MARKDOWN_COMMAND_IDS, ...WRITER_EXACT_ATLAS_AUTHOR_COMMAND_IDS]);
const WRITER_EXACT_ATLAS_QUERY_IDS = Object.freeze([...WRITER_ATLAS_QUERY_IDS, 'query.atlasEntityDossier']);
function createWriterExactAtlasProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_EXACT_ATLAS_PROFILE_SCHEMA_VERSION, profileId: WRITER_EXACT_ATLAS_PROFILE_ID,
    admittedCommandIds: WRITER_EXACT_ATLAS_COMMAND_IDS, admittedQueryIds: WRITER_EXACT_ATLAS_QUERY_IDS,
  }) : legacy;
}
function isWriterExactAtlasProfileCandidate(profile) {
  return isPlainObject(profile) && (normalizeIdentity(profile.profileId).startsWith(WRITER_EXACT_ATLAS_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_EXACT_ATLAS_PROFILE_SCHEMA_VERSION)
    || Array.isArray(profile.admittedCommandIds) && WRITER_EXACT_ATLAS_AUTHOR_COMMAND_IDS.some(id => profile.admittedCommandIds.includes(id))
    || Array.isArray(profile.admittedQueryIds) && profile.admittedQueryIds.includes('query.atlasEntityDossier'));
}
function isActiveWriterExactAtlasProfile(profile) {
  if (!isWriterExactAtlasProfileCandidate(profile)) return false;
  const expected = createWriterExactAtlasProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function exactAtlasProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterExactAtlasProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_EXACT_ATLAS_PROFILE_ID });
}
function evaluateExactAtlasCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_EXACT_ATLAS_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId &&
    productCommandRecord.domain === (WRITER_EXACT_ATLAS_AUTHOR_COMMAND_IDS.includes(commandId) ? 'atlas' : 'manualMap');
  return exactAtlasProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateExactAtlasQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return exactAtlasProfileAccess(profile, WRITER_EXACT_ATLAS_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V6 admits only explicit saved Atlas evidence reattachment.
const WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v6';
const WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_ID = 'WRITER_LOCAL_ATLAS_EVIDENCE_REATTACHMENT_V6';
const WRITER_ATLAS_EVIDENCE_REATTACHMENT_COMMAND_IDS = Object.freeze([...WRITER_EXACT_ATLAS_COMMAND_IDS, 'atlas.evidence.reattach']);
function createWriterAtlasEvidenceReattachmentProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_SCHEMA_VERSION, profileId: WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_EVIDENCE_REATTACHMENT_COMMAND_IDS, admittedQueryIds: WRITER_EXACT_ATLAS_QUERY_IDS,
  }) : legacy;
}
function isWriterAtlasEvidenceReattachmentProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_SCHEMA_VERSION)
    || Array.isArray(profile.admittedCommandIds) && profile.admittedCommandIds.includes('atlas.evidence.reattach'));
}
function isActiveWriterAtlasEvidenceReattachmentProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterAtlasEvidenceReattachmentProfileCandidate(profile)) return false;
  const expected = createWriterAtlasEvidenceReattachmentProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function reattachmentProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterAtlasEvidenceReattachmentProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_ID });
}
function evaluateReattachmentCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_ATLAS_EVIDENCE_REATTACHMENT_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === (commandId.startsWith('atlas.') ? 'atlas' : 'manualMap');
  return reattachmentProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateReattachmentQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return reattachmentProfileAccess(profile, WRITER_EXACT_ATLAS_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V7 admits only explicit Atlas occurrence suppression.
const WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v7';
const WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_ID = 'WRITER_LOCAL_ATLAS_EXPLICIT_SUPPRESSION_V7';
const WRITER_ATLAS_EXPLICIT_SUPPRESSION_COMMAND_IDS = Object.freeze([...WRITER_ATLAS_EVIDENCE_REATTACHMENT_COMMAND_IDS, 'atlas.observation.suppress']);
function createWriterAtlasExplicitSuppressionProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_SCHEMA_VERSION, profileId: WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_EXPLICIT_SUPPRESSION_COMMAND_IDS, admittedQueryIds: WRITER_EXACT_ATLAS_QUERY_IDS,
  }) : legacy;
}
function isWriterAtlasExplicitSuppressionProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_SCHEMA_VERSION)
    || Array.isArray(profile.admittedCommandIds) && profile.admittedCommandIds.includes('atlas.observation.suppress'));
}
function isActiveWriterAtlasExplicitSuppressionProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterAtlasExplicitSuppressionProfileCandidate(profile)) return false;
  const expected = createWriterAtlasExplicitSuppressionProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function suppressionProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterAtlasExplicitSuppressionProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_ID });
}
function evaluateSuppressionCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_ATLAS_EXPLICIT_SUPPRESSION_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === (commandId.startsWith('atlas.') ? 'atlas' : 'manualMap');
  return suppressionProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateSuppressionQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return suppressionProfileAccess(profile, WRITER_EXACT_ATLAS_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V8 admits only the existing Atlas read surfaces.
const WRITER_ATLAS_READ_SURFACES_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v8';
const WRITER_ATLAS_READ_SURFACES_PROFILE_ID = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';
const WRITER_ATLAS_READ_SURFACES_COMMAND_IDS = WRITER_ATLAS_EXPLICIT_SUPPRESSION_COMMAND_IDS;
const WRITER_ATLAS_READ_SURFACES_QUERY_IDS = Object.freeze([...WRITER_EXACT_ATLAS_QUERY_IDS,
  'query.atlasOverview', 'query.atlasRelationDossier', 'query.atlasMatrices', 'query.atlasHeatmap',
  'query.atlasTemporalLayout', 'query.atlasContinuityLedgerSurface', 'query.atlasReportsSavedQueries',
  'query.atlasDiagnosticsStageAcceptance', 'query.projectionInspector']);
function createWriterAtlasReadSurfacesProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_READ_SURFACES_PROFILE_SCHEMA_VERSION, profileId: WRITER_ATLAS_READ_SURFACES_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_READ_SURFACES_COMMAND_IDS, admittedQueryIds: WRITER_ATLAS_READ_SURFACES_QUERY_IDS,
  }) : legacy;
}
function isWriterAtlasReadSurfacesProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_ATLAS_READ_SURFACES_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_ATLAS_READ_SURFACES_PROFILE_SCHEMA_VERSION));
}
function isActiveWriterAtlasReadSurfacesProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterAtlasReadSurfacesProfileCandidate(profile)) return false;
  const expected = createWriterAtlasReadSurfacesProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function readSurfacesProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterAtlasReadSurfacesProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_READ_SURFACES_PROFILE_ID });
}
function evaluateReadSurfacesCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_ATLAS_READ_SURFACES_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === (commandId.startsWith('atlas.') ? 'atlas' : 'manualMap');
  return readSurfacesProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateReadSurfacesQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return readSurfacesProfileAccess(profile, WRITER_ATLAS_READ_SURFACES_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V9 admits only the four existing Atlas temporal authoring commands.
const WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v9';
const WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_ID = 'WRITER_LOCAL_ATLAS_TEMPORAL_AUTHORING_V9';
const WRITER_ATLAS_TEMPORAL_AUTHORING_COMMAND_IDS = Object.freeze([...WRITER_ATLAS_READ_SURFACES_COMMAND_IDS,
  'atlas.calendar.define', 'atlas.sceneTemporalAnchor.set', 'atlas.continuityFact.record', 'atlas.savedQuery.save']);
const WRITER_ATLAS_TEMPORAL_AUTHORING_QUERY_IDS = WRITER_ATLAS_READ_SURFACES_QUERY_IDS;
function createWriterAtlasTemporalAuthoringProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_SCHEMA_VERSION, profileId: WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_TEMPORAL_AUTHORING_COMMAND_IDS, admittedQueryIds: WRITER_ATLAS_TEMPORAL_AUTHORING_QUERY_IDS,
  }) : legacy;
}
function isWriterAtlasTemporalAuthoringProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_SCHEMA_VERSION));
}
function isActiveWriterAtlasTemporalAuthoringProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterAtlasTemporalAuthoringProfileCandidate(profile)) return false;
  const expected = createWriterAtlasTemporalAuthoringProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function temporalAuthoringProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterAtlasTemporalAuthoringProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_ID });
}
function evaluateTemporalAuthoringCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_ATLAS_TEMPORAL_AUTHORING_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === (commandId.startsWith('atlas.') ? 'atlas' : 'manualMap');
  return temporalAuthoringProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateTemporalAuthoringQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return temporalAuthoringProfileAccess(profile, WRITER_ATLAS_TEMPORAL_AUTHORING_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V10 admits only the three existing Atlas entity correction commands.
const WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v10';
const WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_ID = 'WRITER_LOCAL_ATLAS_ENTITY_CORRECTIONS_V10';
const WRITER_ATLAS_ENTITY_CORRECTIONS_COMMAND_IDS = Object.freeze([...WRITER_ATLAS_TEMPORAL_AUTHORING_COMMAND_IDS,
  'atlas.observation.reassign', 'atlas.entity.merge', 'atlas.entity.splitRestore']);
const WRITER_ATLAS_ENTITY_CORRECTIONS_QUERY_IDS = WRITER_ATLAS_TEMPORAL_AUTHORING_QUERY_IDS;
function createWriterAtlasEntityCorrectionsProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_SCHEMA_VERSION, profileId: WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_ID,
    admittedCommandIds: WRITER_ATLAS_ENTITY_CORRECTIONS_COMMAND_IDS, admittedQueryIds: WRITER_ATLAS_ENTITY_CORRECTIONS_QUERY_IDS,
  }) : legacy;
}
function isWriterAtlasEntityCorrectionsProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_SCHEMA_VERSION));
}
function isActiveWriterAtlasEntityCorrectionsProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterAtlasEntityCorrectionsProfileCandidate(profile)) return false;
  const expected = createWriterAtlasEntityCorrectionsProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function entityCorrectionsProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterAtlasEntityCorrectionsProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_ID });
}
function evaluateEntityCorrectionsCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_ATLAS_ENTITY_CORRECTIONS_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === (commandId.startsWith('atlas.') ? 'atlas' : 'manualMap');
  return entityCorrectionsProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateEntityCorrectionsQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return entityCorrectionsProfileAccess(profile, WRITER_ATLAS_ENTITY_CORRECTIONS_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V11 adds only explicit Idea and Meaning authoring through the existing Kernel.
const WRITER_IDEA_MEANING_AUTHORING_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v11';
const WRITER_IDEA_MEANING_AUTHORING_PROFILE_ID = 'WRITER_LOCAL_IDEA_MEANING_AUTHORING_V11';
const WRITER_IDEA_MEANING_AUTHORING_COMMAND_IDS = Object.freeze([...WRITER_ATLAS_ENTITY_CORRECTIONS_COMMAND_IDS,
  'idea.create', 'idea.originLink.add', 'meaning.promote']);
const WRITER_IDEA_MEANING_AUTHORING_QUERY_IDS = WRITER_ATLAS_ENTITY_CORRECTIONS_QUERY_IDS;
function createWriterIdeaMeaningAuthoringProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_IDEA_MEANING_AUTHORING_PROFILE_SCHEMA_VERSION, profileId: WRITER_IDEA_MEANING_AUTHORING_PROFILE_ID,
    admittedCommandIds: WRITER_IDEA_MEANING_AUTHORING_COMMAND_IDS, admittedQueryIds: WRITER_IDEA_MEANING_AUTHORING_QUERY_IDS,
  }) : legacy;
}
function isWriterIdeaMeaningAuthoringProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_IDEA_MEANING_AUTHORING_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_IDEA_MEANING_AUTHORING_PROFILE_SCHEMA_VERSION));
}
function isActiveWriterIdeaMeaningAuthoringProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterIdeaMeaningAuthoringProfileCandidate(profile)) return false;
  const expected = createWriterIdeaMeaningAuthoringProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function ideaMeaningAuthoringProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterIdeaMeaningAuthoringProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_IDEA_MEANING_AUTHORING_PROFILE_ID });
}
function evaluateIdeaMeaningAuthoringCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_IDEA_MEANING_AUTHORING_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === commandId.split('.')[0];
  return ideaMeaningAuthoringProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateIdeaMeaningAuthoringQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return ideaMeaningAuthoringProfileAccess(profile, WRITER_IDEA_MEANING_AUTHORING_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

const WRITER_SCENE_LANGUAGE_TAG_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v12';
const WRITER_SCENE_LANGUAGE_TAG_PROFILE_ID = 'WRITER_LOCAL_SCENE_LANGUAGE_TAG_V12';
const WRITER_SCENE_LANGUAGE_TAG_COMMAND_IDS = Object.freeze([...WRITER_IDEA_MEANING_AUTHORING_COMMAND_IDS,
  'atlas.languageTag.set', 'atlas.languageTag.clear']);
const WRITER_SCENE_LANGUAGE_TAG_QUERY_IDS = WRITER_IDEA_MEANING_AUTHORING_QUERY_IDS;
function createWriterSceneLanguageTagProfileProjection(options = {}) {
  const legacy = createWriterLocalProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy,
    schemaVersion: WRITER_SCENE_LANGUAGE_TAG_PROFILE_SCHEMA_VERSION, profileId: WRITER_SCENE_LANGUAGE_TAG_PROFILE_ID,
    admittedCommandIds: WRITER_SCENE_LANGUAGE_TAG_COMMAND_IDS, admittedQueryIds: WRITER_SCENE_LANGUAGE_TAG_QUERY_IDS,
  }) : legacy;
}
function isWriterSceneLanguageTagProfileCandidate(profile) {
  return Boolean(profile) && typeof profile === 'object' && (normalizeIdentity(profile.profileId).startsWith(WRITER_SCENE_LANGUAGE_TAG_PROFILE_ID)
    || normalizeIdentity(profile.schemaVersion).startsWith(WRITER_SCENE_LANGUAGE_TAG_PROFILE_SCHEMA_VERSION));
}
function isActiveWriterSceneLanguageTagProfile(profile) {
  if (!isPlainObject(profile)) return false;
  if (!isWriterSceneLanguageTagProfileCandidate(profile)) return false;
  const expected = createWriterSceneLanguageTagProfileProjection({ isPackaged: true, platform: 'darwin' });
  const keys = Reflect.ownKeys(expected);
  return Reflect.ownKeys(profile).length === keys.length && keys.every(key => Object.hasOwn(profile, key) && (Array.isArray(expected[key])
    ? Array.isArray(profile[key]) && profile[key].length === expected[key].length
      && Reflect.ownKeys(profile[key]).length === expected[key].length + 1
      && expected[key].every((id, index) => Object.hasOwn(profile[key], index))
      && expected[key].every((id, index) => profile[key][index] === id)
    : profile[key] === expected[key]));
}
function sceneLanguageTagProfileAccess(profile, selected, optional) {
  const allowed = isActiveWriterSceneLanguageTagProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_SCENE_LANGUAGE_TAG_PROFILE_ID });
}
function evaluateSceneLanguageTagCommandAccess(profile, commandId, productCommandRecord) {
  const id = normalizeIdentity(commandId);
  const selected = WRITER_SCENE_LANGUAGE_TAG_COMMAND_IDS.includes(commandId) && isPlainObject(productCommandRecord)
    && productCommandRecord.id === commandId && productCommandRecord.domain === commandId.split('.')[0];
  return sceneLanguageTagProfileAccess(profile, selected, isOptionalWriterLocalCommand(commandId, productCommandRecord)
    || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.')));
}
function evaluateSceneLanguageTagQueryAccess(profile, queryId) {
  const id = normalizeIdentity(queryId);
  return sceneLanguageTagProfileAccess(profile, WRITER_SCENE_LANGUAGE_TAG_QUERY_IDS.includes(queryId),
    OPTIONAL_QUERY_IDS.some(query => id === query || id.startsWith(query + '.')));
}

// V1-V12 are historical exact projections. V13 adds one author command;
// it retains every inherited deny and grants no publication/tier authority.
const WRITER_ATLAS_ASSOCIATIONS_PROFILE_ID = 'WRITER_LOCAL_ATLAS_ASSOCIATIONS_V13';
const WRITER_ATLAS_ASSOCIATIONS_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v13';
const WRITER_ATLAS_ASSOCIATIONS_COMMAND_IDS = Object.freeze([...WRITER_SCENE_LANGUAGE_TAG_COMMAND_IDS, 'atlas.association.record']);
const WRITER_ATLAS_ASSOCIATIONS_QUERY_IDS = WRITER_SCENE_LANGUAGE_TAG_QUERY_IDS;
function createWriterAtlasAssociationsProfileProjection(options = {}) {
  const legacy = createWriterSceneLanguageTagProfileProjection(options);
  return legacy.active ? Object.freeze({ ...legacy, profileId: WRITER_ATLAS_ASSOCIATIONS_PROFILE_ID,
    schemaVersion: WRITER_ATLAS_ASSOCIATIONS_PROFILE_SCHEMA_VERSION, admittedCommandIds: WRITER_ATLAS_ASSOCIATIONS_COMMAND_IDS }) : legacy;
}
function isWriterAtlasAssociationsProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const value = key => Object.getOwnPropertyDescriptor(profile, key)?.value;
  return normalizeIdentity(value('profileId')).startsWith(WRITER_ATLAS_ASSOCIATIONS_PROFILE_ID)
    || normalizeIdentity(value('schemaVersion')).startsWith(WRITER_ATLAS_ASSOCIATIONS_PROFILE_SCHEMA_VERSION)
    || Array.isArray(value('admittedCommandIds')) && value('admittedCommandIds').includes('atlas.association.record');
}
function isActiveWriterAtlasAssociationsProfile(profile) {
  if (!isPlainObject(profile) || !isWriterAtlasAssociationsProfileCandidate(profile)) return false;
  const expected = createWriterAtlasAssociationsProfileProjection({ isPackaged: true, platform: 'darwin' });
  return Reflect.ownKeys(profile).length === Reflect.ownKeys(expected).length && Reflect.ownKeys(expected).every(key => {
    const d = Object.getOwnPropertyDescriptor(profile, key);
    if (!d || !d.enumerable || !Object.hasOwn(d, 'value')) return false;
    const value = d.value;
    return Array.isArray(expected[key]) ? Array.isArray(value) && value.length === expected[key].length
      && Reflect.ownKeys(value).length === value.length + 1 && expected[key].every((id, index) => {
        const item = Object.getOwnPropertyDescriptor(value, String(index)); return item?.enumerable && Object.hasOwn(item, 'value') && item.value === id;
      }) : value === expected[key];
  });
}
function evaluateAtlasAssociationsAccess(profile, identifier, productCommandRecord) {
  const query = productCommandRecord === undefined, id = normalizeIdentity(identifier);
  const selected = query ? WRITER_ATLAS_ASSOCIATIONS_QUERY_IDS.includes(identifier)
    : WRITER_ATLAS_ASSOCIATIONS_COMMAND_IDS.includes(identifier) && isPlainObject(productCommandRecord)
      && productCommandRecord.id === identifier && productCommandRecord.domain === identifier.split('.')[0];
  const optional = query ? OPTIONAL_QUERY_IDS.some(value => id === value || id.startsWith(value + '.'))
    : isOptionalWriterLocalCommand(identifier, productCommandRecord) || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.'));
  const allowed = isActiveWriterAtlasAssociationsProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED, profileId: WRITER_ATLAS_ASSOCIATIONS_PROFILE_ID });
}

// V14 preserves every V1-V13 projection and admits only one extra read query.
const WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID = 'WRITER_LOCAL_ATLAS_GLOBAL_COMPOSITE_V14';
const WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v14';
const WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_ID = 'query.atlasGlobalCompositeGraph';
const WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_IDS = Object.freeze([...WRITER_ATLAS_ASSOCIATIONS_QUERY_IDS,
  WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_ID]);
function createWriterAtlasGlobalCompositeProfileProjection(options = {}) {
  const inherited = createWriterAtlasAssociationsProfileProjection(options);
  return inherited.active ? Object.freeze({ ...inherited, profileId: WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID,
    schemaVersion: WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_SCHEMA_VERSION,
    admittedQueryIds: WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_IDS }) : inherited;
}
function isWriterAtlasGlobalCompositeProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  const value = key => Object.getOwnPropertyDescriptor(profile, key)?.value;
  const queries = value('admittedQueryIds');
  return normalizeIdentity(value('profileId')).startsWith(WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID)
    || normalizeIdentity(value('schemaVersion')).startsWith(WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_SCHEMA_VERSION)
    || Array.isArray(queries) && Reflect.ownKeys(queries).some(key =>
      Object.getOwnPropertyDescriptor(queries, key)?.value === WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_ID);
}
function isActiveWriterAtlasGlobalCompositeProfile(profile) {
  if (!isPlainObject(profile) || !isWriterAtlasGlobalCompositeProfileCandidate(profile)) return false;
  const expected = createWriterAtlasGlobalCompositeProfileProjection({ isPackaged: true, platform: 'darwin' });
  return Reflect.ownKeys(profile).length === Reflect.ownKeys(expected).length && Reflect.ownKeys(expected).every(key => {
    const d = Object.getOwnPropertyDescriptor(profile, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return false;
    const value = d.value;
    return Array.isArray(expected[key]) ? Array.isArray(value) && value.length === expected[key].length
      && Reflect.ownKeys(value).length === value.length + 1 && expected[key].every((id, index) => {
        const item = Object.getOwnPropertyDescriptor(value, String(index));
        return item?.enumerable && Object.hasOwn(item, 'value') && item.value === id;
      }) : value === expected[key];
  });
}
function evaluateGlobalCompositeAccess(profile, identifier, productCommandRecord) {
  const query = productCommandRecord === undefined, id = normalizeIdentity(identifier);
  const selected = query ? WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_IDS.includes(identifier)
    : WRITER_ATLAS_ASSOCIATIONS_COMMAND_IDS.includes(identifier) && isPlainObject(productCommandRecord)
      && productCommandRecord.id === identifier && productCommandRecord.domain === identifier.split('.')[0];
  const optional = query ? OPTIONAL_QUERY_IDS.some(value => id === value || id.startsWith(value + '.'))
    : isOptionalWriterLocalCommand(identifier, productCommandRecord) || OPTIONAL_PRODUCT_DOMAINS.some(domain => id.startsWith(domain + '.'));
  const allowed = isActiveWriterAtlasGlobalCompositeProfile(profile) && (!optional || selected);
  return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
    profileId: WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID });
}

// V15 changes only the current language intent version. The command/query
// denominator and every historical profile remain exact V14 inheritance.
const WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID = 'WRITER_LOCAL_ATLAS_RANGE_LANGUAGE_V15';
const WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v15';
function createWriterAtlasRangeLanguageProfileProjection(options = {}) {
  const inherited = createWriterAtlasGlobalCompositeProfileProjection(options);
  return inherited.active ? Object.freeze({ ...inherited, profileId: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID,
    schemaVersion: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION }) : inherited;
}
function isWriterAtlasRangeLanguageProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return ['profileId', 'schemaVersion'].some(key => {
    const value = Object.getOwnPropertyDescriptor(profile, key)?.value;
    return typeof value === 'string' && value.startsWith(key === 'profileId'
      ? WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID : WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION);
  });
}
function isActiveWriterAtlasRangeLanguageProfile(profile) {
  if (!isPlainObject(profile)) return false;
  const d = Object.getOwnPropertyDescriptors(profile);
  if (d.profileId?.value !== WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID
    || d.schemaVersion?.value !== WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION) return false;
  return isActiveWriterAtlasGlobalCompositeProfile(Object.defineProperties({}, { ...d,
    profileId: { ...d.profileId, value: WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID },
    schemaVersion: { ...d.schemaVersion, value: WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_SCHEMA_VERSION } }));
}
function evaluateRangeLanguageAccess(profile, identifier, productCommandRecord) {
  if (!isActiveWriterAtlasRangeLanguageProfile(profile)) return Object.freeze({ allowed: false,
    reason: WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED, profileId: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID });
  const inherited = evaluateGlobalCompositeAccess(createWriterAtlasGlobalCompositeProfileProjection({ isPackaged: true, platform: 'darwin' }),
    identifier, productCommandRecord);
  return Object.freeze({ ...inherited, profileId: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID });
}

// V16 adds a project-bound intent path; its authority denominator is unchanged.
const WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID = 'WRITER_LOCAL_ATLAS_PROJECT_LANGUAGE_V16';
const WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v16';
function createWriterAtlasProjectLanguageProfileProjection(options = {}) {
  const inherited = createWriterAtlasRangeLanguageProfileProjection(options);
  return inherited.active ? Object.freeze({ ...inherited, profileId: WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID,
    schemaVersion: WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_SCHEMA_VERSION }) : inherited;
}
function isWriterAtlasProjectLanguageProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return ['profileId', 'schemaVersion'].some(key => {
    const value = Object.getOwnPropertyDescriptor(profile, key)?.value;
    return typeof value === 'string' && value.startsWith(key === 'profileId'
      ? WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID : WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_SCHEMA_VERSION);
  });
}
function isActiveWriterAtlasProjectLanguageProfile(profile) {
  if (!isPlainObject(profile)) return false;
  const d = Object.getOwnPropertyDescriptors(profile);
  if (d.profileId?.value !== WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID
    || d.schemaVersion?.value !== WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_SCHEMA_VERSION) return false;
  return isActiveWriterAtlasRangeLanguageProfile(Object.defineProperties({}, { ...d,
    profileId: { ...d.profileId, value: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID },
    schemaVersion: { ...d.schemaVersion, value: WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION } }));
}
function evaluateProjectLanguageAccess(profile, identifier, productCommandRecord) {
  if (!isActiveWriterAtlasProjectLanguageProfile(profile)) return Object.freeze({ allowed: false,
    reason: WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED, profileId: WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID });
  const inherited = evaluateRangeLanguageAccess(createWriterAtlasRangeLanguageProfileProjection({ isPackaged: true, platform: 'darwin' }),
    identifier, productCommandRecord);
  return Object.freeze({ ...inherited, profileId: WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID });
}

// V17 extends the live authoring profile with one explicit decision command.
// Historical V1..V16 constructors, exact rosters and validators stay unchanged.
const WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID = 'WRITER_LOCAL_ATLAS_AUTHOR_DECISIONS_V17';
const WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_SCHEMA_VERSION = 'writer-local-profile.v17';
const AUTHOR_DECISION_COMMAND_ID = 'atlas.authorDecision.record';
function createWriterAtlasAuthorDecisionsProfileProjection(options = {}) {
  const inherited = createWriterAtlasProjectLanguageProfileProjection(options);
  return inherited.active ? Object.freeze({ ...inherited, profileId: WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID,
    schemaVersion: WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_SCHEMA_VERSION,
    admittedCommandIds: Object.freeze([...inherited.admittedCommandIds, AUTHOR_DECISION_COMMAND_ID]) }) : inherited;
}
function isWriterAtlasAuthorDecisionsProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return ['profileId', 'schemaVersion'].some(key => {
    const value = Object.getOwnPropertyDescriptor(profile, key)?.value;
    return typeof value === 'string' && value.startsWith(key === 'profileId'
      ? WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID : WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_SCHEMA_VERSION);
  });
}
function isActiveWriterAtlasAuthorDecisionsProfile(profile) {
  return matchesExactAuthoringProfile(profile, createWriterAtlasAuthorDecisionsProfileProjection({ isPackaged: true, platform: 'darwin' }));
}
function matchesExactAuthoringProfile(profile, expected) {
  if (!isPlainObject(profile)) return false;
  return Reflect.ownKeys(profile).length === Reflect.ownKeys(expected).length && Reflect.ownKeys(expected).every(key => {
    const d = Object.getOwnPropertyDescriptor(profile, key);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) return false;
    const value = d.value;
    return Array.isArray(expected[key]) ? Array.isArray(value) && value.length === expected[key].length
      && Reflect.ownKeys(value).length === value.length + 1 && expected[key].every((id, index) => {
        const item = Object.getOwnPropertyDescriptor(value, String(index));
        return item?.enumerable && Object.hasOwn(item, 'value') && item.value === id;
      }) : value === expected[key];
  });
}
function evaluateAuthorDecisionsAccess(profile, identifier, productCommandRecord) {
  if (!isActiveWriterAtlasAuthorDecisionsProfile(profile)) return Object.freeze({ allowed: false,
    reason: WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED, profileId: WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID });
  if (identifier === AUTHOR_DECISION_COMMAND_ID) {
    const required = { id: AUTHOR_DECISION_COMMAND_ID, domain: 'atlas', capabilityId: 'cap.atlas.authorDecision.record' };
    const allowed = isPlainObject(productCommandRecord) && Object.entries(required).every(([key, value]) => {
      const d = Object.getOwnPropertyDescriptor(productCommandRecord, key);
      return d?.enumerable && Object.hasOwn(d, 'value') && d.value === value;
    });
    return Object.freeze({ allowed, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
      profileId: WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID });
  }
  const inherited = evaluateProjectLanguageAccess(createWriterAtlasProjectLanguageProfileProjection({ isPackaged: true, platform: 'darwin' }),
    identifier, productCommandRecord);
  return Object.freeze({ ...inherited, profileId: WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID });
}

const READER_PROFILE = 'WRITER_LOCAL_ATLAS_READER_DISCLOSURE_V18';
const READER_SCHEMA = 'writer-local-profile.v18';
const READER_COMMAND = 'atlas.readerDisclosure.record';
function createWriterAtlasReaderDisclosureProfileProjection(options = {}) {
  const previous = createWriterAtlasAuthorDecisionsProfileProjection(options);
  if (!previous.active) return previous;
  return Object.freeze({ ...previous, profileId: READER_PROFILE, schemaVersion: READER_SCHEMA,
    admittedCommandIds: Object.freeze([...previous.admittedCommandIds, READER_COMMAND]) });
}
function isReaderDisclosureProfileCandidate(profile) {
  if (!profile || typeof profile !== 'object') return false;
  return [['profileId', READER_PROFILE], ['schemaVersion', READER_SCHEMA]].some(([key, prefix]) => {
    const value = Object.getOwnPropertyDescriptor(profile, key)?.value;
    return typeof value === 'string' && value.startsWith(prefix);
  });
}
function evaluateReaderDisclosureAccess(profile, identifier, record) {
  const settings = { isPackaged: true, platform: 'darwin' };
  const valid = matchesExactAuthoringProfile(profile, createWriterAtlasReaderDisclosureProfileProjection(settings));
  if (valid && identifier !== READER_COMMAND) {
    const previous = createWriterAtlasAuthorDecisionsProfileProjection(settings);
    return Object.freeze({ ...evaluateAuthorDecisionsAccess(previous, identifier, record), profileId: READER_PROFILE });
  }
  const expected = { id: READER_COMMAND, domain: 'atlas', capabilityId: 'cap.atlas.readerDisclosure.record' };
  const allowed = valid && isPlainObject(record) && Object.entries(expected).every(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') && descriptor.value === value;
  });
  return Object.freeze({ allowed, profileId: READER_PROFILE, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
}

const REVISION_PASS_PROFILE = 'WRITER_LOCAL_REVISION_PASS_V19';
const REVISION_PASS_SCHEMA = 'writer-local-profile.v19';
const REVISION_PASS_COMMAND = 'atlas.revisionPass.record';

function createWriterRevisionPassProfileProjection(options = {}) {
  const previous = createWriterAtlasReaderDisclosureProfileProjection(options);
  if (!previous.active) return previous;
  return Object.freeze({ ...previous, profileId: REVISION_PASS_PROFILE, schemaVersion: REVISION_PASS_SCHEMA,
    admittedCommandIds: Object.freeze([...previous.admittedCommandIds, REVISION_PASS_COMMAND]) });
}

function matchesBookProfilePrefix(profile, profileId, schemaVersion) {
  if (!profile || typeof profile !== 'object') return false;
  return [['profileId', profileId], ['schemaVersion', schemaVersion]].some(([key, prefix]) => {
    const value = Object.getOwnPropertyDescriptor(profile, key)?.value;
    return typeof value === 'string' && value.startsWith(prefix);
  });
}

function matchesBookCommandRecord(record, commandId) {
  const expected = { id: commandId, domain: 'atlas', capabilityId: 'cap.' + commandId };
  return isPlainObject(record) && Object.entries(expected).every(([key, value]) => {
    const field = Object.getOwnPropertyDescriptor(record, key);
    return field?.enumerable && Object.hasOwn(field, 'value') && field.value === value;
  });
}

function evaluateRevisionPassAccess(profile, identifier, record) {
  const settings = { isPackaged: true, platform: 'darwin' };
  const valid = matchesExactAuthoringProfile(profile, createWriterRevisionPassProfileProjection(settings));
  if (valid && identifier !== REVISION_PASS_COMMAND) {
    const prior = createWriterAtlasReaderDisclosureProfileProjection(settings);
    return Object.freeze({ ...evaluateReaderDisclosureAccess(prior, identifier, record), profileId: REVISION_PASS_PROFILE });
  }
  const allowed = valid && matchesBookCommandRecord(record, REVISION_PASS_COMMAND);
  return Object.freeze({ allowed, profileId: REVISION_PASS_PROFILE, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
}

const ALTERNATIVE_PROFILE = 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20';
const ALTERNATIVE_SCHEMA = 'writer-local-profile.v20';
const ALTERNATIVE_COMMAND = 'atlas.authoredAlternative.record';
const MANUAL_MAP_GROUP_COPY_COMMANDS = ['manualMap.group.copy', 'manualMap.group.copyUndo'];
const MANUAL_MAP_SCENE_PROMOTE_COMMAND = 'manualMap.node.promote';

function createWriterAuthoredAlternativeProfileProjection(options = {}) {
  const previous = createWriterRevisionPassProfileProjection(options);
  if (!previous.active) return previous;
  return Object.freeze({ ...previous, profileId: ALTERNATIVE_PROFILE, schemaVersion: ALTERNATIVE_SCHEMA,
    admittedCommandIds: Object.freeze([...previous.admittedCommandIds, ALTERNATIVE_COMMAND, MANUAL_MAP_SCENE_PROMOTE_COMMAND, ...MANUAL_MAP_GROUP_COPY_COMMANDS]) });
}

function evaluateAlternativeAccess(profile, identifier, record) {
  const settings = { isPackaged: true, platform: 'darwin' };
  const valid = matchesExactAuthoringProfile(profile, createWriterAuthoredAlternativeProfileProjection(settings));
  if (identifier === MANUAL_MAP_SCENE_PROMOTE_COMMAND || MANUAL_MAP_GROUP_COPY_COMMANDS.includes(identifier)) {
    const allowed = valid && record?.id === identifier && record?.domain === 'manualMap'
      && record.capabilityId === 'cap.manualMap.edit';
    return Object.freeze({ allowed, profileId: ALTERNATIVE_PROFILE, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
  }
  if (valid && identifier !== ALTERNATIVE_COMMAND) {
    const previous = createWriterRevisionPassProfileProjection(settings);
    return Object.freeze({ ...evaluateRevisionPassAccess(previous, identifier, record), profileId: ALTERNATIVE_PROFILE });
  }
  const allowed = valid && matchesBookCommandRecord(record, ALTERNATIVE_COMMAND);
  return Object.freeze({ allowed, profileId: ALTERNATIVE_PROFILE, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
}

const STORY_EVENT_PROFILE = 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21';
const STORY_EVENT_SCHEMA = 'writer-local-profile.v21';
const STORY_EVENT_COMMAND = 'atlas.storyEvent.record';

function createWriterStoryEventProfileProjection(options = {}) {
  const prior = createWriterAuthoredAlternativeProfileProjection(options);
  return prior.active ? Object.freeze({ ...prior, profileId: STORY_EVENT_PROFILE, schemaVersion: STORY_EVENT_SCHEMA,
    admittedCommandIds: Object.freeze([...prior.admittedCommandIds, STORY_EVENT_COMMAND]) }) : prior;
}

function evaluateStoryEventAccess(profile, identifier, record) {
  const settings = { isPackaged: true, platform: 'darwin' };
  const valid = matchesExactAuthoringProfile(profile, createWriterStoryEventProfileProjection(settings));
  if (valid && identifier !== STORY_EVENT_COMMAND) {
    return Object.freeze({ ...evaluateAlternativeAccess(createWriterAuthoredAlternativeProfileProjection(settings),
      identifier, record), profileId: STORY_EVENT_PROFILE });
  }
  const allowed = valid && matchesBookCommandRecord(record, STORY_EVENT_COMMAND);
  return Object.freeze({ allowed, profileId: STORY_EVENT_PROFILE, reason: allowed ? '' : WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED });
}

module.exports = Object.freeze({
  createWriterStoryEventProfileProjection,
  createWriterAuthoredAlternativeProfileProjection,
  createWriterRevisionPassProfileProjection,
  createWriterAtlasReaderDisclosureProfileProjection,
  WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_ID,
  WRITER_ATLAS_AUTHOR_DECISIONS_PROFILE_SCHEMA_VERSION,
  createWriterAtlasAuthorDecisionsProfileProjection,
  isActiveWriterAtlasAuthorDecisionsProfile,
  WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_ID,
  WRITER_ATLAS_PROJECT_LANGUAGE_PROFILE_SCHEMA_VERSION,
  createWriterAtlasProjectLanguageProfileProjection,
  isActiveWriterAtlasProjectLanguageProfile,
  WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_ID,
  WRITER_ATLAS_RANGE_LANGUAGE_PROFILE_SCHEMA_VERSION,
  createWriterAtlasRangeLanguageProfileProjection,
  isActiveWriterAtlasRangeLanguageProfile,
  WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_ID,
  WRITER_ATLAS_GLOBAL_COMPOSITE_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_GLOBAL_COMPOSITE_QUERY_IDS,
  createWriterAtlasGlobalCompositeProfileProjection,
  isActiveWriterAtlasGlobalCompositeProfile,
  WRITER_ATLAS_ASSOCIATIONS_PROFILE_ID,
  WRITER_ATLAS_ASSOCIATIONS_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_ASSOCIATIONS_COMMAND_IDS,
  WRITER_ATLAS_ASSOCIATIONS_QUERY_IDS,
  createWriterAtlasAssociationsProfileProjection,
  isActiveWriterAtlasAssociationsProfile,
  WRITER_SCENE_LANGUAGE_TAG_PROFILE_SCHEMA_VERSION,
  WRITER_SCENE_LANGUAGE_TAG_PROFILE_ID,
  WRITER_SCENE_LANGUAGE_TAG_COMMAND_IDS,
  WRITER_SCENE_LANGUAGE_TAG_QUERY_IDS,
  createWriterSceneLanguageTagProfileProjection,
  isActiveWriterSceneLanguageTagProfile,
  WRITER_IDEA_MEANING_AUTHORING_PROFILE_SCHEMA_VERSION,
  WRITER_IDEA_MEANING_AUTHORING_PROFILE_ID,
  WRITER_IDEA_MEANING_AUTHORING_COMMAND_IDS,
  WRITER_IDEA_MEANING_AUTHORING_QUERY_IDS,
  createWriterIdeaMeaningAuthoringProfileProjection,
  isActiveWriterIdeaMeaningAuthoringProfile,
  WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_ENTITY_CORRECTIONS_PROFILE_ID,
  WRITER_ATLAS_ENTITY_CORRECTIONS_COMMAND_IDS,
  WRITER_ATLAS_ENTITY_CORRECTIONS_QUERY_IDS,
  createWriterAtlasEntityCorrectionsProfileProjection,
  isActiveWriterAtlasEntityCorrectionsProfile,
  WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_TEMPORAL_AUTHORING_PROFILE_ID,
  WRITER_ATLAS_TEMPORAL_AUTHORING_COMMAND_IDS,
  WRITER_ATLAS_TEMPORAL_AUTHORING_QUERY_IDS,
  createWriterAtlasTemporalAuthoringProfileProjection,
  isActiveWriterAtlasTemporalAuthoringProfile,
  WRITER_ATLAS_READ_SURFACES_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_READ_SURFACES_PROFILE_ID,
  WRITER_ATLAS_READ_SURFACES_COMMAND_IDS,
  WRITER_ATLAS_READ_SURFACES_QUERY_IDS,
  createWriterAtlasReadSurfacesProfileProjection,
  isActiveWriterAtlasReadSurfacesProfile,
  WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_EXPLICIT_SUPPRESSION_PROFILE_ID,
  WRITER_ATLAS_EXPLICIT_SUPPRESSION_COMMAND_IDS,
  createWriterAtlasExplicitSuppressionProfileProjection,
  isActiveWriterAtlasExplicitSuppressionProfile,
  WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_EVIDENCE_REATTACHMENT_PROFILE_ID,
  WRITER_ATLAS_EVIDENCE_REATTACHMENT_COMMAND_IDS,
  createWriterAtlasEvidenceReattachmentProfileProjection,
  isActiveWriterAtlasEvidenceReattachmentProfile,
  WRITER_LOCAL_PROFILE_SCHEMA_VERSION,
  WRITER_LOCAL_PROFILE_ID,
  WRITER_LOCAL_OPTIONAL_SYSTEM_DISABLED,
  WRITER_LOCAL_DOCX_REVIEW_ROUNDTRIP_COMMAND_IDS,
  OPTIONAL_PRODUCT_DOMAINS,
  OPTIONAL_COMMAND_PREFIXES,
  OPTIONAL_QUERY_IDS,
  createWriterLocalProfileProjection,
  isActiveWriterLocalProfile,
  isOptionalWriterLocalCommand,
  evaluateWriterLocalCommandAccess,
  evaluateWriterLocalQueryAccess,
  WRITER_ATLAS_PROFILE_SCHEMA_VERSION,
  WRITER_ATLAS_PROFILE_ID,
  WRITER_ATLAS_COMMAND_IDS,
  WRITER_ATLAS_QUERY_IDS,
  createWriterAtlasProfileProjection,
  isActiveWriterAtlasProfile,
  WRITER_MANUAL_MAP_PROFILE_SCHEMA_VERSION,
  WRITER_MANUAL_MAP_PROFILE_ID,
  WRITER_MANUAL_MAP_COMMAND_IDS,
  createWriterManualMapProfileProjection,
  isActiveWriterManualMapProfile,
  WRITER_MANUAL_MAP_MARKDOWN_PROFILE_SCHEMA_VERSION,
  WRITER_MANUAL_MAP_MARKDOWN_PROFILE_ID,
  WRITER_MANUAL_MAP_MARKDOWN_COMMAND_IDS,
  createWriterManualMapMarkdownProfileProjection,
  isActiveWriterManualMapMarkdownProfile,
  WRITER_EXACT_ATLAS_PROFILE_SCHEMA_VERSION,
  WRITER_EXACT_ATLAS_PROFILE_ID,
  WRITER_EXACT_ATLAS_COMMAND_IDS,
  WRITER_EXACT_ATLAS_QUERY_IDS,
  createWriterExactAtlasProfileProjection,
  isActiveWriterExactAtlasProfile,
});
