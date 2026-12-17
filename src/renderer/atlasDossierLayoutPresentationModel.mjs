import { hashCanonicalValue } from '../core/browser-safe-hash.mjs';
import { ATLAS_WORKSPACE_AUTHORED_KIND } from './atlasSurfacePresentationModel.mjs';
import { ATLAS_DEEP_LINK_KIND, ATLAS_DOSSIER_LOD } from '../core/atlas-dossier-layout-links-v1.mjs';

export const ATLAS_DOSSIER_PRESENTATION_SCHEMA_VERSION = 'yalken.renderer.atlasDossierLayoutPresentation.v1';
const DOSSIER_LINK_TEXT_LIMIT = 320;
const SAVED_SOURCE_LABELS = { decision: 'Решение', suppression: 'Подавление', reassignment: 'Переназначение' };

function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function freezeDeep(value) { if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value; for (const child of Object.values(value)) freezeDeep(child); return Object.freeze(value); }
function safeText(value, fallback = '', maximum = DOSSIER_LINK_TEXT_LIMIT) { if (typeof value !== 'string') return fallback; const text = value.normalize('NFC').replace(/[\u0000-\u001f\u007f]/gu, '').trim(); return text.slice(0, maximum) || fallback; }
function safeCount(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function normalizeLod(value) { return Object.values(ATLAS_DOSSIER_LOD).includes(value) ? value : ATLAS_DOSSIER_LOD.CONTEXT; }
function stablePosition(rowId) {
  const hash = hashCanonicalValue({ namespace: 'WP504_STABLE_LAYOUT_V1', rowId });
  return Object.freeze({ rowId, x: 36 + (Number.parseInt(hash.slice(0, 8), 16) % 928), y: 36 + (Number.parseInt(hash.slice(8, 16), 16) % 628) });
}
function typedLink(kind, targetId, label, meta = '') { return Object.freeze({ kind, targetId: safeText(targetId), label: safeText(label, targetId), meta: safeText(meta) }); }
function hasCurrentRange(row, state, sceneId, startOffset, endOffset) {
  if (!sceneId || startOffset === null || endOffset === null || endOffset <= startOffset) return false;
  if (state === 'CURRENT' && row.rowKind !== 'sourceRecord') return true;
  let anchor;
  if (state === 'CURRENT' || state === 'REATTACHED') anchor = row.currentEvidenceAnchor;
  else if (state === 'SUPPRESSED' && row.rowKind === 'observation') anchor = row.evidenceAnchor;
  return anchor?.sceneId === sceneId && anchor.startOffset === startOffset && anchor.endOffset === endOffset;
}

function evidenceRows(rows) {
  const result = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const sourceId = safeText(row.ledgerRowId || row.evidenceRowId || row.evidenceId || row.anchorId || row.observationId || row.sourceRecordId || row.cellId);
    const sceneId = safeText(row.sceneId);
    const startOffset = Number.isSafeInteger(row.startOffset) && row.startOffset >= 0 ? row.startOffset : null;
    const endOffset = Number.isSafeInteger(row.endOffset) && row.endOffset >= (startOffset ?? 0) ? row.endOffset : null;
    const rawState = row.evidenceState ?? row.state;
    const state = ['CURRENT', 'REATTACHED', 'SUPPRESSED', 'REVIEW_REQUIRED'].includes(rawState) ? rawState : 'UNKNOWN';
    const locatable = sourceId && hasCurrentRange(row, state, sceneId, startOffset, endOffset);
    result.push(Object.freeze({
      evidenceId: sourceId || `evidence-${result.length + 1}`,
      label: safeText(row.quote || row.label || row.sourceRecordId || row.observationId, 'Evidence', 480),
      sceneId,
      startOffset: locatable ? startOffset : null,
      endOffset: locatable ? endOffset : null,
      state,
    }));
  }
  return result;
}
export function getAtlasDossierSavedReattachments(dossier, projectId, entityId) {
  const ledger = dossier?.evidenceLedger;
  const records = ledger?.sourceRecords;
  if (!projectId || !entityId || dossier?.state !== 'ready' || dossier.projectId !== projectId
    || dossier.selectedEntityId !== entityId || ledger?.state !== 'ready'
    || !Array.isArray(records) || records.length > 24 || typeof ledger.sourceRecordsComplete !== 'boolean'
    || !Number.isSafeInteger(ledger.sourceRecordCount) || ledger.sourceRecordCount < records.length
    || ledger.sourceRecordsComplete && ledger.sourceRecordCount !== records.length) return [];

  const counts = new Map();
  for (const record of records) counts.set(record?.ledgerRowId, (counts.get(record?.ledgerRowId) || 0) + 1);
  return records.filter(record => {
    if (record?.rowKind !== 'sourceRecord' || record.evidenceState !== 'REATTACHED'
      || record.projectId !== projectId || record.entityId !== entityId
      || !['decision', 'suppression', 'reassignment'].includes(record.sourceRecordKind)
      || typeof record.sourceRecordId !== 'string' || !record.sourceRecordId
      || record.ledgerRowId !== 'atlas-ledger-source:' + record.sourceRecordKind + ':' + record.sourceRecordId
      || safeText(record.ledgerRowId) !== record.ledgerRowId || counts.get(record.ledgerRowId) !== 1
      || typeof record.sourceRecordHash !== 'string' || !/^[a-f0-9]{64}$/u.test(record.sourceRecordHash)
      || typeof record.reattachmentId !== 'string' || !record.reattachmentId) return false;
    const anchor = record.currentEvidenceAnchor;
    return anchor?.schemaVersion === 'atlas.evidenceAnchor.v1' && anchor.projectId === projectId && anchor.entityId === entityId
      && typeof anchor.anchorId === 'string' && Boolean(anchor.anchorId)
      && typeof record.sceneId === 'string' && Boolean(record.sceneId) && anchor.sceneId === record.sceneId
      && Number.isSafeInteger(anchor.startOffset) && anchor.startOffset >= 0
      && Number.isSafeInteger(anchor.endOffset) && anchor.endOffset > anchor.startOffset
      && anchor.startOffset === record.startOffset && anchor.endOffset === record.endOffset
      && typeof anchor.quote === 'string' && anchor.quote.length === anchor.endOffset - anchor.startOffset
      && anchor.quote === record.quote && hashCanonicalValue(anchor.quote) === anchor.quoteHash
      && typeof anchor.sceneTextHash === 'string' && /^[a-f0-9]{64}$/u.test(anchor.sceneTextHash);
  });
}

function normalizeSavedSourceText(value) {
  return typeof value === 'string'
    ? value.normalize('NFC').replace(/[\uD800-\uDFFF]/gu, '').replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
}

function clipSavedSourceText(text, budget) {
  if (text.length <= budget) return text;
  if (budget <= 0) return '';
  if (typeof Intl.Segmenter !== 'function') return '…';
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text)) {
    if (index + segment.length >= budget) break;
    end = index + segment.length;
  }
  return text.slice(0, end) + '…';
}

function savedReattachmentLinks(records) {
  const maximumOrdinal = `Источник ${records.length} · `.length;
  const entries = records.map(record => {
    const { sceneId, startOffset, endOffset } = record.currentEvidenceAnchor;
    const original = record.evidenceAnchor;
    const quote = normalizeSavedSourceText(original?.quote);
    const context = [normalizeSavedSourceText(original?.prefixSelector), quote ? `«${quote}»` : '',
      normalizeSavedSourceText(original?.suffixSelector)].filter(Boolean).join(' ');
    const originalRange = Number.isSafeInteger(original?.startOffset) && original.startOffset >= 0
      && Number.isSafeInteger(original?.endOffset) && original.endOffset > original.startOffset
      ? ` · [${original.startOffset}, ${original.endOffset})` : '';
    const scene = clipSavedSourceText(normalizeSavedSourceText(sceneId), 96);
    const lead = `${SAVED_SOURCE_LABELS[record.sourceRecordKind]} · исходно `;
    const tail = `${originalRange} · сейчас ${scene} · [${startOffset}, ${endOffset})`;
    const budget = DOSSIER_LINK_TEXT_LIMIT - maximumOrdinal - lead.length - tail.length;
    const destination = JSON.stringify([sceneId, startOffset, endOffset]);
    return { record, destination, meta: lead + clipSavedSourceText(context || 'контекст недоступен', budget) + tail };
  });

  // Captions can look identical after clipping or with invisible Unicode.
  // Sort persisted IDs to keep the ordinals stable for the same destination group.
  const sourcesByDestination = new Map();
  for (const { record, destination } of entries) {
    if (!sourcesByDestination.has(destination)) sourcesByDestination.set(destination, []);
    sourcesByDestination.get(destination).push(record.ledgerRowId);
  }
  for (const ids of sourcesByDestination.values()) ids.sort(compare);
  return entries.map(({ record, destination, meta }) => {
    const { sceneId, startOffset, endOffset } = record.currentEvidenceAnchor;
    const ids = sourcesByDestination.get(destination);
    const detail = ids.length > 1 ? `Источник ${ids.indexOf(record.ledgerRowId) + 1} · ${meta}` : meta;
    return {
      ...typedLink(ATLAS_DEEP_LINK_KIND.EVIDENCE, record.ledgerRowId, 'Найти сохранённую привязку', detail),
      savedReattachment: { projectId: record.projectId, entityId: record.entityId, sourceDigest: hashCanonicalValue(record),
        sceneId, startOffset, endOffset },
    };
  });
}

function buildSelectedDossier(row, entityDossier = {}, relationDossier = {}, projectId) {
  if (!row) return freezeDeep({ state: 'empty', rowId: '', kicker: 'Dossier', title: 'Select an Atlas item', meta: 'Evidence and typed links stay bound to the current selection.', evidence: [], typedLinks: [] });
  if (row.kind === ATLAS_WORKSPACE_AUTHORED_KIND) return freezeDeep({
    state: 'ready', rowId: row.rowId, kicker: row.status, title: row.title, meta: row.subtitle, evidence: [], typedLinks: [],
  });
  const typedLinks = [typedLink(ATLAS_DEEP_LINK_KIND.ROW, row.rowId, row.title, row.kind)];
  let evidence = [], savedReattachments = [];
  if (row.kind === 'ENTITY') {
    const entityId = row.rowId.slice('entity:'.length);
    typedLinks.push(typedLink(ATLAS_DEEP_LINK_KIND.ENTITY, entityId, 'Open entity dossier', row.status));
    if (safeText(entityDossier?.selectedEntityId) === entityId) {
      evidence = evidenceRows(entityDossier?.evidenceLedger?.rows);
      savedReattachments = getAtlasDossierSavedReattachments(entityDossier, projectId, entityId);
    }
  } else if (row.kind === 'RELATION') {
    const pairId = row.rowId.slice('relation:'.length);
    typedLinks.push(typedLink(ATLAS_DEEP_LINK_KIND.RELATION, pairId, 'Open relation dossier', row.status));
    if (safeText(relationDossier?.selectedPairId) === pairId) evidence = evidenceRows(relationDossier?.evidencePacket?.rows);
  } else if (row.kind === 'SCENE') {
    const sceneId = row.rowId.slice('scene:'.length);
    typedLinks.push(typedLink(ATLAS_DEEP_LINK_KIND.SCENE, sceneId, 'Locate scene', row.status));
  }
  const targetCounts = new Map();
  for (const { evidenceId } of evidence) targetCounts.set(evidenceId, (targetCounts.get(evidenceId) || 0) + 1);
  for (const item of evidence) {
    if (item.startOffset !== null && targetCounts.get(item.evidenceId) === 1) {
      typedLinks.push(typedLink(ATLAS_DEEP_LINK_KIND.EVIDENCE, item.evidenceId, 'Locate evidence', item.sceneId));
    }
  }
  typedLinks.push(...savedReattachmentLinks(savedReattachments.filter(record => !targetCounts.has(record.ledgerRowId))));
  return freezeDeep({
    state: 'ready', rowId: row.rowId, kicker: `${row.kind} dossier`, title: row.title,
    meta: `${row.subtitle} · ${evidence.length} evidence ${evidence.length === 1 ? 'item' : 'items'}`,
    evidence, typedLinks,
  });
}

export function buildAtlasDossierLayoutPresentation(input = {}) {
  const source = input.surfacePresentation && typeof input.surfacePresentation === 'object' ? input.surfacePresentation : {};
  const rows = Array.isArray(source.rows) ? source.rows : [];
  const rowIds = rows.map((row) => safeText(row?.rowId)).filter(Boolean);
  const selectedRowId = rowIds.includes(source.selectedRowId) ? source.selectedRowId : (rowIds[0] || '');
  const selectedRow = rows.find((row) => row?.rowId === selectedRowId) || null;
  const lod = normalizeLod(input.lod);
  const detail = { OVERVIEW: 'DOT', CONTEXT: 'LABEL', EVIDENCE: 'EVIDENCE_COUNT' }[lod];
  const dossier = buildSelectedDossier(selectedRow, input.entityDossier, input.relationDossier, input.projectId);
  const graphNodes = rows.map((row) => Object.freeze({ ...stablePosition(row.rowId), detail, selected: row.rowId === selectedRowId,
    evidenceCount: row.rowId === selectedRowId ? dossier.evidence.length : 0 }));
  const positionDigest = `sha256:${hashCanonicalValue(graphNodes.map(({ rowId, x, y }) => ({ rowId, x, y })).sort((a, b) => compare(a.rowId, b.rowId)))}`;
  return freezeDeep({
    schemaVersion: ATLAS_DOSSIER_PRESENTATION_SCHEMA_VERSION,
    state: source.state === 'unavailable' ? 'unavailable' : rows.length ? 'ready' : 'empty',
    lod, selectedRowId, rowIds, rowCount: rows.length, graphNodes, positionDigest,
    dossier,
    summary: Object.freeze({ dossierCount: rows.length, selectedEvidenceCount: dossier.evidence.length, linkCount: dossier.typedLinks.length }),
  });
}

export function assertAtlasDossierPresentationParity(presentation, surfacePresentation) {
  if (!presentation || presentation.schemaVersion !== ATLAS_DOSSIER_PRESENTATION_SCHEMA_VERSION) throw new Error('E_ATLAS_DOSSIER_PRESENTATION_SCHEMA');
  if (!surfacePresentation || JSON.stringify(presentation.rowIds) !== JSON.stringify(surfacePresentation.rowIds)) throw new Error('E_ATLAS_DOSSIER_PRESENTATION_ROW_PARITY');
  if (presentation.rowCount !== presentation.rowIds.length || presentation.graphNodes.length !== presentation.rowCount) throw new Error('E_ATLAS_DOSSIER_PRESENTATION_DENOMINATOR');
  if (new Set(presentation.graphNodes.map((node) => node.rowId)).size !== presentation.rowCount) throw new Error('E_ATLAS_DOSSIER_PRESENTATION_NODE_DUPLICATE');
  return presentation;
}

export function assertAtlasDossierPresentationMentalMapStable(...presentations) {
  if (presentations.length < 2) throw new Error('E_ATLAS_DOSSIER_PRESENTATION_STABILITY_DENOMINATOR');
  const positions = new Map();
  for (const presentation of presentations) for (const node of presentation.graphNodes) {
    const value = `${node.x}:${node.y}`;
    if (positions.has(node.rowId) && positions.get(node.rowId) !== value) throw new Error(`E_ATLAS_DOSSIER_PRESENTATION_POSITION_DRIFT:${node.rowId}`);
    positions.set(node.rowId, value);
  }
  return Object.freeze({ status: 'PASS', presentationCount: presentations.length, survivorCount: positions.size });
}

export { ATLAS_DEEP_LINK_KIND, ATLAS_DOSSIER_LOD };
