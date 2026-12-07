import { createDerivedError, deriveView, hashCanonicalValue } from '../deriveView.mjs';
import { deriveAtlasRelationSegmentsPerspective } from './deriveAtlasRelationSegmentsPerspective.mjs';
import { deriveAtlasSceneTemporalAnchors } from './deriveAtlasSceneTemporalAnchors.mjs';
import { ATLAS_CALENDAR_CONVERSION_RULE_SCHEMA_VERSION, ATLAS_CALENDAR_DEFINITION_SCHEMA_VERSION } from './atlasCalendarTypes.mjs';
import { ATLAS_SCENE_TEMPORAL_ANCHOR_SCHEMA_VERSION, ATLAS_TEMPORAL_POINT_SCHEMA_VERSION, ATLAS_TEMPORAL_RANGE_SCHEMA_VERSION } from './atlasTemporalRangeTypes.mjs';
import {
  ATLAS_TEMPORAL_LAYOUT_BUDGET_PROOF_SCHEMA_VERSION,
  ATLAS_TEMPORAL_LAYOUT_KEYBOARD_CONTRACT_SCHEMA_VERSION,
  ATLAS_TEMPORAL_LAYOUT_LIST_PARITY_SCHEMA_VERSION,
  ATLAS_TEMPORAL_LAYOUT_PACKET_SCHEMA_VERSION,
  ATLAS_TEMPORAL_LAYOUT_SCHEMA_VERSION,
  ATLAS_TEMPORAL_LAYOUT_SURFACE_MANIFEST_VERSION,
  ATLAS_TIME_SLIDER_STATE_SCHEMA_VERSION,
  sortAtlasTemporalLayoutEvents,
  sortAtlasTemporalLayoutSegments,
} from './atlasTemporalLayoutTypes.mjs';

const VIEW_ID = 'derived.atlas.temporalLayout.v1';
const PROVIDER_ID = 'query.atlasTemporalLayout';
const SURFACE_ID = 'surface.atlas.temporalLayout';
const RIGHT_RAIL_SLOT_ID = 'rightRail.context.atlas.temporalLayout';
const DEFAULT_SCENE_LIMIT = 48;
const MAX_SCENE_LIMIT = 120;
const DEFAULT_SEGMENT_LIMIT = 32;
const MAX_SEGMENT_LIMIT = 96;
const GREGORIAN_MONTH_STARTS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeLimit(value, fallback, max) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) return fallback;
  return Math.min(number, max);
}

function normalizeSliderValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isCapabilityEnabled(snapshot) {
  if (!isPlainObject(snapshot)) return true;
  if (snapshot['atlas.temporalLayout'] === false) return false;
  const capabilities = isPlainObject(snapshot.capabilities) ? snapshot.capabilities : {};
  if (capabilities['atlas.temporalLayout'] === false) return false;
  if (capabilities.atlasTemporalLayout === false) return false;
  if (isPlainObject(capabilities.atlas) && capabilities.atlas.temporalLayout === false) return false;
  return true;
}

function buildSurfaceManifest() {
  return {
    schemaVersion: ATLAS_TEMPORAL_LAYOUT_SURFACE_MANIFEST_VERSION,
    surfaceId: SURFACE_ID,
    providerId: PROVIDER_ID,
    host: 'rightRail',
    slotId: RIGHT_RAIL_SLOT_ID,
    contributionKind: 'readOnlyHeavyProjection',
    allowedStateClasses: ['DERIVED_STATE', 'TRANSIENT_STATE'],
    commandAuthority: 'none',
    productMutation: false,
    storageAuthority: false,
    heavySurface: true,
    explicitOpenRequired: true,
    fallback: {
      empty: 'ATLAS_TEMPORAL_LAYOUT_EMPTY',
      degradedVisual: 'ATLAS_TEMPORAL_LAYOUT_LIST_PARITY',
      unavailable: 'ATLAS_TEMPORAL_LAYOUT_UNAVAILABLE',
    },
  };
}

function buildAuthority(calendar) {
  return {
    sourceOfTruth: [
      'derived.atlas.sceneTemporalAnchors.v1',
      'derived.atlas.relationSegmentsPerspective.v1',
      ...(calendar ? ['atlas.author.v1.calendarDefinitions'] : []),
    ],
    readModelOnly: true,
    commandAuthority: 'none',
    projectTruthMutation: false,
    manuscriptMutation: false,
    storageMutation: false,
    networkMutation: false,
    rendererMutation: false,
    automaticCorrection: false,
    backgroundDaemon: false,
    typingHotPath: false,
    heavySurface: true,
    explicitOpenRequired: true,
  };
}

function pointValue(point) {
  if (!isPlainObject(point) || point.pointKind !== 'ordinalDay') return null;
  return Number.isSafeInteger(point.dayIndex) ? point.dayIndex : null;
}

function pointLabel(point) {
  if (!isPlainObject(point)) return '';
  if (point.pointKind === 'ordinalDay') {
    return Number.isSafeInteger(point.dayIndex) ? `day ${point.dayIndex}` : '';
  }
  const label = normalizeString(point.label) || normalizeString(point.value);
  const calendarId = normalizeString(point.calendarId);
  return label && calendarId ? `${label} (${calendarId})` : label;
}

function rangeLabel(range) {
  if (!isPlainObject(range)) return 'unknown';
  const kind = normalizeString(range.rangeKind) || 'unknown';
  if (kind === 'unknown') return kind;

  const start = pointLabel(range.start);
  const end = pointLabel(range.end);
  let label = '';
  if (start && end) label = start === end ? start : `${start} to ${end}`;
  else if (start) label = `from ${start}`;
  else if (end) label = `until ${end}`;
  if (!label) return kind;
  return kind === 'approximate' ? `approximately ${label}` : label;
}

function rangeTimeValue(range) {
  if (!isPlainObject(range) || range.rangeKind === 'unknown') return null;
  const points = [range.start, range.end].filter(isPlainObject);
  if (points.length < 1 || points.some((point) => pointValue(point) === null)) return null;
  return pointValue(points[0]);
}

function gregorianDayIndex(value) {
  if (typeof value !== 'string' || value.length !== 10) return null;
  const date = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/u.exec(value);
  if (!date) return null;
  const [, yearText, monthText, dayText] = date;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLength = GREGORIAN_MONTH_STARTS[month] - GREGORIAN_MONTH_STARTS[month - 1] + (leap && month === 2 ? 1 : 0);
  if (day > monthLength) return null;
  const previousYears = year - 1;
  return 365 * previousYears + Math.floor(previousYears / 4) - Math.floor(previousYears / 100) + Math.floor(previousYears / 400)
    + GREGORIAN_MONTH_STARTS[month - 1] + (leap && month > 2 ? 1 : 0) + day - 1;
}

function ownRecord(records, key) {
  return isPlainObject(records) && Object.hasOwn(records, key) ? records[key] : null;
}

function resolveGregorianStoryAxis(rows, atlas) {
  if (!rows.length) return null;
  const values = [];
  let calendarId = null;
  // Use the authored spelling. The anchor projection normalizes strings for display.
  for (const { sceneId } of rows) {
    const range = ownRecord(atlas?.sceneTemporalAnchors, sceneId)?.storyRange;
    if (range?.rangeKind !== 'exact' || range.explicitUnknown === true) return null;
    const { start, end } = range;
    if (start?.pointKind !== 'calendarDate' || end?.pointKind !== 'calendarDate'
      || typeof start.calendarId !== 'string' || start.calendarId.length === 0
      || start.calendarId !== end.calendarId || start.value !== end.value) return null;
    calendarId ??= start.calendarId;
    if (start.calendarId !== calendarId) return null;
    const day = gregorianDayIndex(start.value);
    if (day === null) return null;
    values.push(day);
  }

  const definition = ownRecord(atlas?.calendarDefinitions, calendarId);
  if (definition?.schemaVersion !== ATLAS_CALENDAR_DEFINITION_SCHEMA_VERSION || definition.id !== calendarId
    || definition.calendarKind !== 'real' || definition.calendarSystem !== 'gregorian-proleptic-local'
    || !Array.isArray(definition.conversionRules)) return null;
  const rules = definition.conversionRules.filter(rule => rule?.sourceScale === 'iso-date' && rule.targetScale === 'iso-date');
  const [rule] = rules;
  if (rules.length !== 1 || rule.schemaVersion !== ATLAS_CALENDAR_CONVERSION_RULE_SCHEMA_VERSION
    || typeof rule.id !== 'string' || rule.id.length === 0
    || rule.ruleKind !== 'identity' || rule.precision !== 'exact' || rule.canConvert !== true) return null;
  return {
    values,
    evidence: { calendarId, definitionHash: hashCanonicalValue(definition), ruleId: rule.id, ruleHash: hashCanonicalValue(rule) },
  };
}

function hasAuthoredSourceHash(record) {
  if (!isPlainObject(record)) return false;
  const { sourceHash, ...authored } = record;
  return sourceHash === hashCanonicalValue(authored);
}

function buildSelectedSceneTime(project, projectId, selection, admission) {
  const unknown = (reason, sceneId = '') => ({
    state: 'unknown', reason, projectId, sceneId, date: null, dayIndex: null, storyRange: null, evidence: null,
  });
  const sceneId = selection?.sceneId;
  if (typeof sceneId !== 'string' || !/^tree-node-[a-f0-9]{32}$/u.test(sceneId)) return unknown('INVALID_SCENE_TIME_SELECTION');
  const scene = ownRecord(project?.scenes, sceneId);
  if (project?.id !== projectId || project.revisionScope !== 'WHOLE_PROJECT' || scene?.id !== sceneId) {
    return unknown('UNKNOWN_SCENE_TIME_SCENE');
  }
  const { projectRevisionId, manifestRevision } = project;
  const { sceneRevision } = scene;
  if (![projectRevisionId, manifestRevision, sceneRevision].every(revision => typeof revision === 'string' && /^sha256:[a-f0-9]{64}$/u.test(revision))
    || manifestRevision !== selection.manifestRevision || sceneRevision !== selection.sceneRevision
    || admission?.sceneId !== sceneId || admission.manifestRevision !== manifestRevision || admission.sceneRevision !== sceneRevision) {
    return unknown('STALE_SCENE_TIME_SOURCE', sceneId);
  }
  const atlas = project.atlas;
  const anchor = ownRecord(atlas?.sceneTemporalAnchors, sceneId);
  const storyRange = anchor?.storyRange;
  if (atlas?.schemaVersion !== 'atlas.author.v1' || anchor?.schemaVersion !== ATLAS_SCENE_TEMPORAL_ANCHOR_SCHEMA_VERSION
    || anchor.projectId !== projectId || anchor.sceneId !== sceneId || anchor.source !== 'author'
    || typeof anchor.id !== 'string' || !anchor.id || !hasAuthoredSourceHash(anchor)
    || storyRange?.schemaVersion !== ATLAS_TEMPORAL_RANGE_SCHEMA_VERSION || storyRange.explicitUnknown !== false
    || storyRange.start?.schemaVersion !== ATLAS_TEMPORAL_POINT_SCHEMA_VERSION
    || storyRange.end?.schemaVersion !== ATLAS_TEMPORAL_POINT_SCHEMA_VERSION
    || !hasAuthoredSourceHash(ownRecord(atlas.calendarDefinitions, storyRange.start.calendarId))) {
    return unknown('UNKNOWN_AUTHORED_SCENE_TIME', sceneId);
  }
  const gregorian = resolveGregorianStoryAxis([{ sceneId }], atlas);
  if (!gregorian) return unknown('UNKNOWN_AUTHORED_SCENE_TIME', sceneId);
  return {
    state: 'ready', reason: '', projectId, sceneId, projectRevisionId, manifestRevision, sceneRevision,
    date: storyRange.start.value, dayIndex: gregorian.values[0], storyRange,
    evidence: { anchorId: anchor.id, anchorHash: anchor.sourceHash, ...gregorian.evidence },
  };
}

function percentFor(value, min, max) {
  if (!Number.isFinite(value) || min === max) return 0;
  return Math.max(0, Math.min(100, Math.round(((value - min) / (max - min)) * 100)));
}

function countRelationsByScene(segments) {
  const counts = new Map();
  for (const segment of Array.isArray(segments) ? segments : []) {
    for (const sceneId of Array.isArray(segment.sceneIds) ? segment.sceneIds : []) {
      counts.set(sceneId, (counts.get(sceneId) || 0) + 1);
    }
  }
  return counts;
}

function buildBudgetProof({
  totalSceneCount,
  visibleSceneCount,
  totalSegmentCount,
  visibleSegmentCount,
  sceneLimit,
  segmentLimit,
}) {
  return {
    schemaVersion: ATLAS_TEMPORAL_LAYOUT_BUDGET_PROOF_SCHEMA_VERSION,
    sceneLimit,
    segmentLimit,
    totalSceneCount,
    visibleSceneCount,
    omittedSceneCount: Math.max(0, totalSceneCount - visibleSceneCount),
    totalSegmentCount,
    visibleSegmentCount,
    omittedSegmentCount: Math.max(0, totalSegmentCount - visibleSegmentCount),
    virtualized: true,
    renderAllScenes: false,
    renderAllSegments: false,
    clippingHonest: totalSceneCount > visibleSceneCount || totalSegmentCount > visibleSegmentCount,
    queryOnlyOnExplicitOpen: true,
    typingHotPathNonblocking: true,
    refreshOnTyping: false,
    noBackgroundDaemon: true,
  };
}

function emptyState(projectId, reason = '', invalidationKey = '') {
  return {
    schemaVersion: ATLAS_TEMPORAL_LAYOUT_SCHEMA_VERSION,
    state: reason ? 'unavailable' : 'empty',
    unavailableReason: reason,
    surfaceManifest: buildSurfaceManifest(),
    authority: buildAuthority(),
    projectId,
    summary: {
      sceneCount: 0,
      anchoredSceneCount: 0,
      unknownTemporalSceneCount: 0,
      relationSegmentCount: 0,
      selectedSceneCount: 0,
      layoutHash: '',
      sourceHash: '',
      invalidationKey,
    },
    layoutPacket: {
      schemaVersion: ATLAS_TEMPORAL_LAYOUT_PACKET_SCHEMA_VERSION,
      state: reason ? 'unavailable' : 'empty',
      axis: { min: 0, max: 0, step: 1, label: 'story time' },
      events: [],
      segments: [],
    },
    timeSliderState: {
      schemaVersion: ATLAS_TIME_SLIDER_STATE_SCHEMA_VERSION,
      min: 0,
      max: 0,
      step: 1,
      value: 0,
      selectedSceneIds: [],
      rangeLabel: 'empty',
    },
    listParity: {
      schemaVersion: ATLAS_TEMPORAL_LAYOUT_LIST_PARITY_SCHEMA_VERSION,
      rows: [],
      equivalentToTimeline: true,
      omittedRowCount: 0,
    },
    keyboardContract: buildKeyboardContract(),
    largeProjectBudgetProof: buildBudgetProof({
      totalSceneCount: 0,
      visibleSceneCount: 0,
      totalSegmentCount: 0,
      visibleSegmentCount: 0,
      sceneLimit: 0,
      segmentLimit: 0,
    }),
    evidence: buildEvidence({ layoutHash: '', sourceHashes: {} }),
  };
}

function buildKeyboardContract() {
  return {
    schemaVersion: ATLAS_TEMPORAL_LAYOUT_KEYBOARD_CONTRACT_SCHEMA_VERSION,
    timelineFocusModel: 'roving-event-tabindex',
    listFallbackFocusModel: 'native-list-buttons',
    supportedKeys: ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', ' '],
    equivalentListParity: true,
    sliderNativeInput: true,
    noPointerOnlyState: true,
  };
}

function buildEvidence({ layoutHash, sourceHashes, calendar }) {
  return {
    schemaVersion: 'derived.atlas.temporalLayout.evidence.v1',
    sourceHashes,
    layoutHash,
    ...(calendar ? { calendar } : {}),
    designAdvisory: {
      applied: true,
      source: 'design-receipts',
      runtimeMetadataIncluded: false,
      readinessToken: false,
      externalReportAvailable: false,
    },
    guarantees: {
      readOnly: true,
      explicitOpenOnly: true,
      keyboardAndListParity: true,
      noManuscriptMutation: true,
      noNewDependency: true,
    },
  };
}

function buildLayout({ anchors, relationSegments, projectId, atlas, sceneLimit, segmentLimit, sliderValue, invalidationKey }) {
  const allAnchorRows = Array.isArray(anchors.sceneTemporalAnchors) ? anchors.sceneTemporalAnchors : [];
  const allSegments = Array.isArray(relationSegments.relationSegments) ? relationSegments.relationSegments : [];
  const relationCounts = countRelationsByScene(allSegments);
  const ordinalValues = allAnchorRows.map((row) => rangeTimeValue(row.storyRange));
  const hasOrdinalValues = ordinalValues.length > 0 && ordinalValues.every((value) => value !== null);
  const gregorian = hasOrdinalValues ? null : resolveGregorianStoryAxis(allAnchorRows, atlas);
  const storyValues = hasOrdinalValues ? ordinalValues : gregorian?.values;
  const calendar = gregorian?.evidence;
  const useStoryDays = Boolean(storyValues);
  const axisLabel = useStoryDays ? 'story time' : 'scene order';
  const allEvents = sortAtlasTemporalLayoutEvents(allAnchorRows.map((row, index) => {
    const fallback = Number.isFinite(Number(row.sceneOrdinal)) ? Number(row.sceneOrdinal) : 0;
    const storyRange = isPlainObject(row.storyRange) ? row.storyRange : {};
    const narrativeRange = isPlainObject(row.narrativeRange) ? row.narrativeRange : {};
    const timeValue = useStoryDays ? storyValues[index] : fallback;
    const storyLabel = rangeLabel(storyRange);
    const narrativeLabel = rangeLabel(narrativeRange);
    const temporalState = storyRange.rangeKind === 'unknown' || narrativeRange.rangeKind === 'unknown' ? 'unknown' : row.anchorState || 'anchored';
    return {
      eventId: `atlas-temporal-event:${row.sceneId || fallback}`,
      sceneId: normalizeString(row.sceneId),
      sceneTitle: normalizeString(row.sceneTitle) || normalizeString(row.sceneId) || 'Scene',
      sceneOrdinal: fallback,
      timeValue,
      storyLabel,
      narrativeLabel,
      temporalState,
      anchorState: normalizeString(row.anchorState) || 'missing',
      relationSegmentCount: relationCounts.get(row.sceneId) || 0,
      ariaLabel: `${normalizeString(row.sceneTitle) || normalizeString(row.sceneId) || 'Scene'}: ${storyLabel}, narrative ${narrativeLabel}`,
    };
  }));
  const visibleEvents = allEvents.slice(0, sceneLimit);
  const min = visibleEvents.length ? Math.min(...visibleEvents.map((event) => event.timeValue)) : 0;
  const max = visibleEvents.length ? Math.max(...visibleEvents.map((event) => event.timeValue)) : 0;
  const slider = sliderValue === null ? min : Math.max(min, Math.min(max, sliderValue));
  const selected = visibleEvents
    .filter((event) => event.timeValue <= slider)
    .slice(-3);
  const events = visibleEvents.map((event, index) => ({
    ...event,
    xPercent: percentFor(event.timeValue, min, max),
    selected: selected.some((item) => item.eventId === event.eventId),
    focusIndex: index,
  }));
  const eventByScene = new Map(events.map((event) => [event.sceneId, event]));
  const segments = sortAtlasTemporalLayoutSegments(allSegments
    .slice(0, segmentLimit)
    .map((segment) => {
      const sceneIds = Array.isArray(segment.sceneIds) ? segment.sceneIds.filter((value) => typeof value === 'string') : [];
      const segmentEvents = sceneIds.map((sceneId) => eventByScene.get(sceneId)).filter(Boolean);
      const start = segmentEvents[0] || events.find((event) => event.sceneOrdinal === segment.startSceneOrdinal) || {};
      const end = segmentEvents[segmentEvents.length - 1] || events.find((event) => event.sceneOrdinal === segment.endSceneOrdinal) || start;
      return {
        segmentId: normalizeString(segment.segmentId),
        pairId: normalizeString(segment.pairId),
        leftEntityId: normalizeString(segment.leftEntityId),
        rightEntityId: normalizeString(segment.rightEntityId),
        sceneIds,
        evidenceAnchorIds: Array.isArray(segment.evidenceAnchorIds) ? segment.evidenceAnchorIds.filter((value) => typeof value === 'string') : [],
        startTimeValue: Number.isFinite(Number(start.timeValue)) ? Number(start.timeValue) : min,
        endTimeValue: Number.isFinite(Number(end.timeValue)) ? Number(end.timeValue) : max,
        startPercent: percentFor(Number(start.timeValue), min, max),
        endPercent: percentFor(Number(end.timeValue), min, max),
        temporalState: normalizeString(segment.temporalState) || 'unknownFallback',
      };
    }));
  const listRows = events.map((event) => ({
    sceneId: event.sceneId,
    sceneTitle: event.sceneTitle,
    sceneOrdinal: event.sceneOrdinal,
    storyLabel: event.storyLabel,
    narrativeLabel: event.narrativeLabel,
    temporalState: event.temporalState,
    anchorState: event.anchorState,
    relationSegmentCount: event.relationSegmentCount,
    selected: event.selected,
  }));
  const budgetProof = buildBudgetProof({
    totalSceneCount: allEvents.length,
    visibleSceneCount: events.length,
    totalSegmentCount: allSegments.length,
    visibleSegmentCount: segments.length,
    sceneLimit,
    segmentLimit,
  });
  const sourceHashes = {
    anchorHash: normalizeString(anchors.summary?.anchorHash),
    segmentHash: normalizeString(relationSegments.summary?.segmentHash),
    ...(calendar ? { calendarDefinitionHash: calendar.definitionHash, calendarRuleHash: calendar.ruleHash } : {}),
  };
  const layoutHash = hashCanonicalValue({ events, segments, slider, budgetProof, sourceHashes });
  const unknownTemporalSceneCount = allEvents.filter((event) => event.temporalState === 'unknown').length;
  return {
    schemaVersion: ATLAS_TEMPORAL_LAYOUT_SCHEMA_VERSION,
    state: events.length < 1 ? 'empty' : unknownTemporalSceneCount > 0 ? 'degraded' : 'ready',
    unavailableReason: '',
    surfaceManifest: buildSurfaceManifest(),
    authority: buildAuthority(calendar),
    projectId,
    summary: {
      sceneCount: allEvents.length,
      anchoredSceneCount: allEvents.filter((event) => event.anchorState === 'anchored').length,
      unknownTemporalSceneCount,
      relationSegmentCount: allSegments.length,
      selectedSceneCount: selected.length,
      layoutHash,
      sourceHash: hashCanonicalValue(sourceHashes),
      invalidationKey,
    },
    layoutPacket: {
      schemaVersion: ATLAS_TEMPORAL_LAYOUT_PACKET_SCHEMA_VERSION,
      state: events.length < 1 ? 'empty' : 'ready',
      axis: { min, max, step: 1, label: axisLabel },
      events,
      segments,
    },
    timeSliderState: {
      schemaVersion: ATLAS_TIME_SLIDER_STATE_SCHEMA_VERSION,
      min,
      max,
      step: 1,
      value: slider,
      selectedSceneIds: selected.map((event) => event.sceneId),
      rangeLabel: selected.length ? selected.map((event) => event.storyLabel).join(' / ') : 'empty',
    },
    listParity: {
      schemaVersion: ATLAS_TEMPORAL_LAYOUT_LIST_PARITY_SCHEMA_VERSION,
      rows: listRows,
      equivalentToTimeline: true,
      omittedRowCount: Math.max(0, allEvents.length - listRows.length),
    },
    keyboardContract: buildKeyboardContract(),
    largeProjectBudgetProof: budgetProof,
    evidence: buildEvidence({ layoutHash, sourceHashes, calendar }),
  };
}

export function deriveAtlasTemporalLayout(input = {}) {
  const projectId = normalizeString(input?.params?.projectId);
  const languageCode = normalizeString(input?.params?.languageCode);
  const sceneLimit = normalizeLimit(input?.params?.sceneLimit, DEFAULT_SCENE_LIMIT, MAX_SCENE_LIMIT);
  const segmentLimit = normalizeLimit(input?.params?.segmentLimit, DEFAULT_SEGMENT_LIMIT, MAX_SEGMENT_LIMIT);
  const sliderValue = normalizeSliderValue(input?.params?.sliderValue);
  if (!projectId) {
    return {
      ok: false,
      error: {
        code: 'E_ATLAS_PROJECT_ID_REQUIRED',
        op: VIEW_ID,
        reason: 'PROJECT_ID_REQUIRED',
      },
    };
  }

  return deriveView({
    viewId: VIEW_ID,
    coreState: input.coreState,
    params: {
      ...input.params,
      projectId,
      languageCode,
      sceneLimit,
      segmentLimit,
      sliderValue,
    },
    capabilitySnapshot: input.capabilitySnapshot,
    derive: ({ coreState, params, capabilitySnapshot, meta }) => {
      if (!isCapabilityEnabled(capabilitySnapshot)) {
        throw createDerivedError(
          'E_CAPABILITY_DISABLED_FOR_COMMAND',
          VIEW_ID,
          'ATLAS_TEMPORAL_LAYOUT_DISABLED',
          { capabilityId: 'atlas.temporalLayout' },
        );
      }
      const anchors = deriveAtlasSceneTemporalAnchors({ coreState, params: { projectId: params.projectId }, capabilitySnapshot });
      if (!anchors.ok) {
        return emptyState(params.projectId, anchors.error?.reason || 'ATLAS_SCENE_TEMPORAL_ANCHORS_UNAVAILABLE', meta.invalidationKey);
      }
      const relationSegments = deriveAtlasRelationSegmentsPerspective({
        coreState,
        params: { projectId: params.projectId, languageCode: params.languageCode },
        capabilitySnapshot,
      });
      if (!relationSegments.ok) {
        return emptyState(params.projectId, relationSegments.error?.reason || 'ATLAS_RELATION_SEGMENTS_UNAVAILABLE', meta.invalidationKey);
      }
      const project = ownRecord(coreState.data?.projects, params.projectId);
      const selectedSceneTime = Object.hasOwn(params, 'sceneTimeSelection')
        ? buildSelectedSceneTime(project, params.projectId, params.sceneTimeSelection, params.sceneTimeAdmission)
        : null;
      const layout = buildLayout({
        anchors: anchors.value,
        relationSegments: relationSegments.value,
        projectId: params.projectId,
        atlas: project?.atlas,
        sceneLimit: params.sceneLimit,
        segmentLimit: params.segmentLimit,
        sliderValue: params.sliderValue,
        invalidationKey: meta.invalidationKey,
      });
      return selectedSceneTime ? { ...layout, selectedSceneTime } : layout;
    },
  });
}

export { VIEW_ID as ATLAS_TEMPORAL_LAYOUT_VIEW_ID };
