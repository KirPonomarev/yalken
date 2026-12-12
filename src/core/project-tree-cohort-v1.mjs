import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  planProjectTreeIdentityCohort, normalizeProjectTreeIdentity, createDeterministicTreeNodeId,
  projectTreeTrashReservationKey, projectTreeTrashCompanionOwner, readProjectTreeTrashReservations,
  PROJECT_TREE_SCENE_PATH_RESERVATION,
} from './projectTreeIdentity.mjs';
import envelope from './document-content-envelope-v1.cjs';
import bookmarks from './word-user-bookmarks-v1.cjs';
import pending from './word-pending-text-revisions-v1.cjs';
import mixedReturn from './word-pending-comment-return-v1.cjs';
import notesModel from './word-manuscript-notes-v1.cjs';
import commentsModel from './word-comment-authoring-v1.cjs';
import commentAnchors from './word-comment-anchor-save-v1.cjs';
import commentRanges from './word-comment-ranges-v1.cjs';
import mediaModel from './word-media-return-v1.cjs';
import storyModel from './word-stories-v1.cjs';
import mediaData from '../io/documentMedia.js';
import { replayDocumentStoryMutationSteps } from '../io/revisionBridge/reviewTransportStoriesV1.mjs';
import { materializeGenericComments } from '../io/revisionBridge/genericWordComments.mjs';
import sections from './word-sections-v1.cjs';
import { applyFreeEditProDataInvalidation } from './proRoundtripPreservation.mjs';

export const TREE_COHORT_MODE = 'PROJECT_TREE_COHORT_V1';
export const MANUAL_MAP_SCENE_PROMOTION_KIND = 'manual-map-promote-scene';
export const LEGACY_SCENE_CREATE_KIND = 'legacy-create-and-order-scene';
export const TREE_COHORT_LIMITS = Object.freeze({ files: 2048, bytes: 32 * 1024 * 1024, scenes: 512 });
const NOVEL_WORD_RETURN_BYTES=256*1024*1024;
// A larger bounded envelope is not admission: the normal planner rederives the
// proof and Core independently verifies this exact retained import origin.
function mixedWordInputLimit(input) {
  const origin=input?.novelOrigin;
  // Size classification is not admission. The full planner below still
  // regenerates every canonical member; a local manuscript has no import
  // resource to fabricate merely to receive the same bounded envelope.
  const localBook=(candidate,proof)=>candidate?.novelOrigin===undefined&&candidate.history===undefined
    &&proof?.schemaVersion===5&&proof.projectId===candidate.projectId
    &&proof.baseline?.projectId===candidate.projectId&&proof.exportMap?.scope==='full-manuscript'
    &&proof.noteContext?.schemaVersion===2&&proof.noteContext.baseline?.projectId===candidate.projectId
    &&proof.noteContext.baseline.policy==='MANUSCRIPT_NOTES_EXPLICIT_RETURN_V1'
    &&Array.isArray(candidate.scenes)&&candidate.scenes.length>0&&candidate.scenes.length<=TREE_COHORT_LIMITS.scenes
    &&Array.isArray(proof.exportMap.scenes)&&candidate.scenes.length===proof.exportMap.scenes.length
    &&candidate.scenes.every((scene,i)=>typeof scene?.sceneId==='string'&&scene.sceneId===proof.exportMap.scenes[i]?.sceneId);
  if(origin===undefined&&typeof input?.returnProofJson==='string'
    &&Buffer.byteLength(input.returnProofJson)<=TREE_COHORT_LIMITS.bytes) {
    let proof;try{proof=JSON.parse(input.returnProofJson);}catch{return TREE_COHORT_LIMITS.bytes;}
    if(localBook(input,proof))return NOVEL_WORD_RETURN_BYTES;
    const apply=input.history?.applyPacket?.plan;
    if(proof?.schemaVersion===6&&['undo','redo'].includes(proof.action)&&apply?.kind==='word-mixed-return'
      &&apply.input?.projectId===input.projectId&&typeof apply.input.returnProofJson==='string'
      &&Buffer.byteLength(apply.input.returnProofJson)<=TREE_COHORT_LIMITS.bytes
      &&Array.isArray(input.scenes)&&Array.isArray(apply.input.scenes)
      &&input.scenes.length===apply.input.scenes.length&&input.scenes.every((scene,i)=>scene?.sceneId===apply.input.scenes[i]?.sceneId)) {
      try{if(localBook(apply.input,JSON.parse(apply.input.returnProofJson)))return NOVEL_WORD_RETURN_BYTES;}catch{/* Strict planner refuses below. */}
    }
  }
  if(!origin||Object.keys(origin).sort().join(',')!=='bytes,digest,path'
    ||typeof origin.path!=='string'||!path.isAbsolute(origin.path)||!/^[a-f0-9]{64}$/u.test(origin.digest)
    ||!Number.isSafeInteger(origin.bytes)||origin.bytes<0||origin.bytes>48*1024*1024
    ||typeof input.returnProofJson!=='string'||Buffer.byteLength(input.returnProofJson)>TREE_COHORT_LIMITS.bytes)return TREE_COHORT_LIMITS.bytes;
  let proof;try{proof=JSON.parse(input.returnProofJson);}catch{return TREE_COHORT_LIMITS.bytes;}
  if(proof?.schemaVersion===5&&input.history===undefined)return NOVEL_WORD_RETURN_BYTES;
  const apply=input.history?.applyPacket;
  if(proof?.schemaVersion===6&&apply?.plan?.kind==='word-mixed-return'&&same(apply.plan.input?.novelOrigin,origin)
    &&apply.plan.input.history===undefined&&typeof apply.plan.input.returnProofJson==='string'
    &&Buffer.byteLength(apply.plan.input.returnProofJson)<=TREE_COHORT_LIMITS.bytes) {
    try{if(JSON.parse(apply.plan.input.returnProofJson).schemaVersion===5)return NOVEL_WORD_RETURN_BYTES;}catch{/* Strict planner refuses below. */}
  }
  return TREE_COHORT_LIMITS.bytes;
}
const clone = x => JSON.parse(JSON.stringify(x));
const stable = x => Array.isArray(x) ? `[${x.map(stable).join(',')}]` : x && typeof x === 'object'
  ? `{${Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + stable(x[k])).join(',')}}` : JSON.stringify(x);
const sha = x => crypto.createHash('sha256').update(String(x), 'utf8').digest('hex');
const fail = code => { throw Object.assign(Error(code), { code }); };
const need = (ok, code = 'E_TREE_COHORT_INVALID') => { if (!ok) fail(code); };
const text = x => x === null ? null : Buffer.from(x, 'base64').toString('utf8');
const b64 = x => x === null ? null : Buffer.from(x).toString('base64');
const json = x => JSON.stringify(x, null, 2) + '\n';
const same = (a, b) => stable(a) === stable(b);
const frozen = value => { if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); } return value; };
export function treeRelativePath(value) {
  need(typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\\\x00-\x1f]/u.test(value)
    && !path.posix.isAbsolute(value) && value.split('/').every(p => p && p !== '.' && p !== '..'), 'E_TREE_COHORT_PATH');
  return value;
}
const matches = (value, base) => value === base || value.startsWith(base + '/');
const NOTE_PATH = 'notes.craftsman.json', COMMENT_PATH = '.yalken/word-review/non-text-return-state.v1.json';
const roles = new Set(['scene', 'sceneCommit', 'recoverySnapshot', 'backupSnapshot', 'backupMetadata', 'directory']);

export const DOCX_NOVEL_STRATEGY = 'word-novel-root-partitions';
export const DOCX_NOVEL_POLICY = Object.freeze({ targetParagraphs: 200, targetUtf16: 100000,
  maxSceneUtf16: 250000, maxSceneBytes: 4 * 1024 * 1024, maxScenes: 512 });
const novelHash = value => { let h = 2166136261; for (let i = 0; i < value.length; i++) h = ((h ^ value.charCodeAt(i)) * 16777619) >>> 0; return h.toString(16).padStart(8, '0'); };
// A storage boundary has no section meaning. This first profile accepts only
// the existing exporter's effective default; nondefault context cannot be
// represented on intermediate scenes without inventing a real section end.
const novelDefaultSection = { type: 'nextPage', pageSize: { widthTwips: 11906, heightTwips: 16838, orientation: 'portrait' },
  margins: { topTwips: 1440, rightTwips: 1440, bottomTwips: 1440, leftTwips: 1440, headerTwips: 720, footerTwips: 720, gutterTwips: 0 }, columns: { count: 1, spaceTwips: 720 } };
// Same scene grammar and complete canonical document, without JSON indentation.
// Keep the feature declaration verbatim; no metadata or trailing block may vanish.
export function compactDocxImportCandidateContent(content) {
  need(typeof content === 'string', 'E_DOCX_NOVEL_COMPACT_FRAME');
  const observed = parsedScene(content);
  if (!observed.doc) return content;
  const frame = /^\[doc-v2 length=(\d+)\]\n/u.exec(content);
  need(frame, 'E_DOCX_NOVEL_COMPACT_FRAME');
  const encoded = content.slice(frame[0].length);
  need(encoded.length === Number(frame[1]), 'E_DOCX_NOVEL_COMPACT_FRAME');
  const readable = envelope.serializeDocumentJson(observed.doc);
  const compact = JSON.stringify(JSON.parse(readable));
  const suffix = encoded.endsWith(readable) ? readable : encoded.endsWith(compact) ? compact : null;
  need(suffix !== null, 'E_DOCX_NOVEL_COMPACT_FRAME');
  const body = encoded.slice(0, -suffix.length) + compact;
  const result = `[doc-v2 length=${body.length}]\n${body}`;
  const checked = parsedScene(result);
  need(checked.text === observed.text && same(checked.doc, observed.doc), 'E_DOCX_NOVEL_COMPACT_CONSERVATION');
  return result;
}

export function partitionDocxImportCandidate(candidate, artifactSha256, requested = {}) {
  need(candidate?.mode === 'create-only'
    && candidate.entries?.length === 1 && candidate.entryCount === 1, 'E_DOCX_NOVEL_SOURCE');
  need(Object.keys(requested).every(k => Object.hasOwn(DOCX_NOVEL_POLICY, k)), 'E_DOCX_NOVEL_POLICY');
  const policy = { ...DOCX_NOVEL_POLICY, ...requested };
  for (const k of Object.keys(policy)) need(Number.isSafeInteger(policy[k]) && policy[k] > 0 && policy[k] <= DOCX_NOVEL_POLICY[k], 'E_DOCX_NOVEL_POLICY');
  const sourceCandidate = clone(candidate.entries[0]), parsed = parsedScene(sourceCandidate.content);
  const compactEncoding = Boolean(parsed.doc && !sourceCandidate.content.endsWith('\n}')
    && compactDocxImportCandidateContent(sourceCandidate.content) === sourceCandidate.content);
  const doc = parsed.doc || envelope.buildParagraphDocumentFromText(parsed.text), ledger = pending.readLedger(doc);
  if (sourceCandidate.notes?.length) notesModel.prepareImportedNoteScene({candidates:sourceCandidate.notes,sceneContent:sourceCandidate.content,projectId:'preview',importOperationId:'preview'});
  const source = ledger ? ledger.source : doc, leaves = bookmarks.paragraphs(source), leafTexts = leaves.map(bookmarks.textOf);
  const roots = source.content, metrics = [], prefix = [0];
  for (const root of roots) { const rows = bookmarks.paragraphs({ type: 'doc', content: [root] });
    need(rows.length > 0, 'E_DOCX_NOVEL_ROOT'); metrics.push(rows.length); prefix.push(prefix.at(-1) + rows.length); }
  need(leaves.length > 0 && leaves.length <= 10000 && prefix.at(-1) === leaves.length, 'E_DOCX_NOVEL_COVERAGE');
  if (leaves.length <= policy.targetParagraphs && leafTexts.join('\n').length <= policy.targetUtf16) return candidate;
  need(candidate.sceneStrategy === 'single-scene', 'E_DOCX_NOVEL_SOURCE');
  need(/^[a-f0-9]{64}$/u.test(artifactSha256), 'E_DOCX_NOVEL_ARTIFACT');
  need(sourceCandidate.candidateContentSha256 === sha(sourceCandidate.content), 'E_DOCX_NOVEL_SOURCE_SHA');
  const registry = sections.read(doc);
  need(!storyModel.read(doc), 'E_DOCX_NOVEL_STORIES_UNSUPPORTED');
  need(!registry || registry.boundaries.length === 0 && same(sections.withDefaults(registry.final, novelDefaultSection), novelDefaultSection), 'E_DOCX_NOVEL_SECTION_UNSUPPORTED');
  const marks = bookmarks.readRegistry(doc), protectedSpans = [];
  const protect = (a,b) => { need(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= a && b < leaves.length, 'E_DOCX_NOVEL_RANGE'); protectedSpans.push([a,b]); };
  for (const mark of marks?.bookmarks || []) if (mark.state !== 'deleted') protect(mark.start.paragraphIndex, mark.end.paragraphIndex);
  for (const c of sourceCandidate.comments || []) protect(c.paragraphIndex, c.endParagraphIndex ?? c.paragraphIndex);
  const groups = new Map();
  for (const r of ledger?.revisions || []) {
    protect(r.paragraphIndex, r.paragraphIndex + (r.boundary ? 1 : 0));
    if (r.groupId) { const values = groups.get(r.groupId) || []; values.push(r.paragraphIndex); groups.set(r.groupId, values); }
  }
  for (const group of groups.values()) protect(Math.min(...group), Math.max(...group));
  const numberingSpans = new Map();
  const numbering = (node, rootIndex) => {
    const attrs = node.attrs || {}, pattern = attrs.wordNumbering;
    const key = attrs.wordListId != null ? 'legacy:' + attrs.wordListId : pattern ? 'pattern:' + (pattern.lineageId || pattern.instanceId) : null;
    if (key) { const span = numberingSpans.get(key) || [prefix[rootIndex], prefix[rootIndex+1]-1];
      span[1] = prefix[rootIndex+1]-1; numberingSpans.set(key, span); }
    for (const child of node.content || []) numbering(child, rootIndex);
  };
  roots.forEach(numbering); for (const [a,b] of numberingSpans.values()) protect(a,b);
  const safe = cut => !protectedSpans.some(([a,b]) => a < prefix[cut] && prefix[cut] <= b);
  const cuts = [0]; let start = 0, count = 0, chars = 0;
  for (let i = 0; i < roots.length; i++) {
    const preferred = roots[i].type === 'heading' && roots[i].attrs?.level === 1;
    if (i > start && safe(i) && (preferred || count >= policy.targetParagraphs || chars >= policy.targetUtf16)) {
      cuts.push(i); start = i; count = 0; chars = 0;
    }
    count += metrics[i]; chars += leafTexts.slice(prefix[i], prefix[i+1]).reduce((n,t) => n+t.length+1,0);
    need(chars <= policy.maxSceneUtf16, 'E_DOCX_NOVEL_INDIVISIBLE_BUDGET');
  }
  cuts.push(roots.length); need(cuts.length - 1 <= policy.maxScenes, 'E_DOCX_NOVEL_SCENE_BUDGET');
  if (cuts.length === 2) need(chars <= policy.maxSceneUtf16, 'E_DOCX_NOVEL_INDIVISIBLE_BUDGET');
  const entries = [];
  for (let i = 0; i < cuts.length-1; i++) {
    const rootFrom = cuts[i], rootTo = cuts[i+1], leafFrom = prefix[rootFrom], leafTo = prefix[rootTo];
    let local = { ...clone({ ...doc, content: roots.slice(rootFrom, rootTo) }), attrs: { ...(clone(doc.attrs || {})) } };
    delete local.attrs.wordPendingRevisions; delete local.attrs.wordUserBookmarks; delete local.attrs.wordSections;
    if (registry && i === cuts.length-2) local = sections.bind(local, registry);
    if (marks) {
      const records = marks.bookmarks.filter(m => m.state === 'deleted' ? i === 0 : m.start.paragraphIndex >= leafFrom && m.start.paragraphIndex < leafTo).map(m => {
        const record = clone(m); if (m.state !== 'deleted') for (const key of ['start','end']) record[key].paragraphIndex -= leafFrom; return record; });
      local.attrs.wordUserBookmarks = { ...marks, bookmarks: records }; bookmarks.readRegistry(local);
    }
    const walkLinks = node => { for (const mark of node.marks || []) if (mark.type === 'link') bookmarks.inspectInternalLink(mark, bookmarks.readRegistry(local)); for (const n of node.content || []) walkLinks(n); };
    walkLinks(local); // A link whose target lives in another scene is refused.
    if (ledger) {
      need([ledger.undo,ledger.redo,ledger.roundUndo || [],ledger.roundRedo || [],ledger.returnReceipts || []].every(x => x.length === 0)
        && !ledger.noteSourcePoints, 'E_DOCX_NOVEL_PENDING_HISTORY');
      const revisions = ledger.revisions.filter(r => r.paragraphIndex >= leafFrom && r.paragraphIndex < leafTo).map(r => {
        const next = { ...clone(r), paragraphIndex: r.paragraphIndex-leafFrom };
        if (r.structure) next.structure.tableIndex -= roots.slice(0, rootFrom).filter(n => n.type === 'table').length;
        return next;
      });
      const localLedger = { ...clone(ledger), schemaVersion: ledger.schemaVersion === 1 && !revisions.length ? 2 : ledger.schemaVersion,
        source: { ...clone(source), attrs:clone(local.attrs), content: clone(roots.slice(rootFrom,rootTo)) }, revisions, undo: [], redo: [] };
      if (localLedger.schemaVersion >= 2) Object.assign(localLedger,{roundUndo:[],roundRedo:[],returnReceipts:[]});
      local = pending.bindLedger(localLedger);
    }
    const readableContent = envelope.composeObservablePayload({ doc: local });
    const content = compactEncoding ? compactDocxImportCandidateContent(readableContent) : readableContent;
    const observed = parsedScene(content).doc;
    need(same((pending.readLedger(observed)?.source || observed).content, roots.slice(rootFrom,rootTo)), 'E_DOCX_NOVEL_ROOT_CONSERVATION');
    need(Buffer.byteLength(content) <= policy.maxSceneBytes, 'E_DOCX_NOVEL_SCENE_BUDGET');
    const comments = (sourceCandidate.comments || []).filter(c => c.paragraphIndex >= leafFrom && c.paragraphIndex < leafTo).map(c => {
      const item = { ...clone(c), paragraphIndex:c.paragraphIndex-leafFrom };
      if (item.endParagraphIndex !== undefined) item.endParagraphIndex -= leafFrom;
      if (item.pendingUnionLocator) {
        const old = item.pendingUnionLocator, binding = pending.buildCommentExportBinding({document:local});
        const input = {paragraphIndex:item.paragraphIndex,startUtf16:item.startUtf16,selectedText:item.selectedText,
          ...(item.kind === commentRanges.MULTI ? {kind:item.kind,endParagraphIndex:item.endParagraphIndex,endUtf16:item.endUtf16} : item.kind === 'point' ? {kind:'point',affinity:'right'} : {})};
        const anchor = commentRanges.deriveCommentAnchor({sceneId:'generic-preview',paragraphs:commentAnchors.paragraphs(content),input});
        item.pendingUnionLocator = pending.createCommentUnionLocator({projection:binding.projection,anchor,
          unionStart:{...old.unionStart,paragraphIndex:old.unionStart.paragraphIndex-leafFrom},unionEnd:{...old.unionEnd,paragraphIndex:old.unionEnd.paragraphIndex-leafFrom}});
      }
      return item;
    });
    const notes = (sourceCandidate.notes || []).filter(n => n.paragraphIndex >= leafFrom && n.paragraphIndex < leafTo).map(n => ({...clone(n),paragraphIndex:n.paragraphIndex-leafFrom,
      ...(n.sourcePoint ? {sourcePoint:{...clone(n.sourcePoint),paragraphIndex:n.sourcePoint.paragraphIndex-leafFrom,
        originalParagraphIndex:n.sourcePoint.originalParagraphIndex-leafFrom}} : {})}));
    entries.push({sceneId:`docx-import-scene-${sha(`${artifactSha256}\n${i}\n${rootFrom}\n${rootTo}`)}`,kind:'scene',title:`${String(i+1).padStart(4,'0')} Imported DOCX`,content,
      contentTextHash:novelHash(content),candidateContentSha256:sha(content),source:{...clone(sourceCandidate.source),paragraphRange:{start:leafFrom,end:leafTo-1}},
      partition:{rootFrom,rootTo,leafFrom,leafTo},...(comments.length?{comments}:{}),...(notes.length?{notes}:{})});
  }
  if (ledger) for (const mode of ['current','original']) need(entries.map(e=>pending.projection(parsedScene(e.content).doc)[mode]).join('\n') === pending.projection(doc)[mode], 'E_DOCX_NOVEL_PENDING_CONSERVATION');
  else need(entries.flatMap(e=>bookmarks.paragraphs(parsedScene(e.content).doc).map(bookmarks.textOf)).join('\n') === leafTexts.join('\n'), 'E_DOCX_NOVEL_CONSERVATION');
  const result = {mode:'create-only',sceneStrategy:DOCX_NOVEL_STRATEGY,entryCount:entries.length,sourceCandidate,policy,entries};
  result.cohortDigest = sha(stable({artifactSha256,...result}));
  need(Buffer.byteLength(stable(result)) <= TREE_COHORT_LIMITS.bytes, 'E_DOCX_NOVEL_PROJECTION_BUDGET');
  return frozen(result);
}
function validateInventory(input) {
  need(Array.isArray(input) && input.length <= TREE_COHORT_LIMITS.files, 'E_TREE_COHORT_BUDGET');
  const found = new Map(); let size = 0;
  for (const item of input) {
    need(item && Object.keys(item).sort().join(',') === 'contentBase64,relativePath,role');
    const relative = treeRelativePath(item.relativePath);
    need(roles.has(item.role) && !found.has(relative), 'E_TREE_COHORT_INVENTORY');
    if (item.role === 'directory') need(item.contentBase64 === null);
    else {
      need(typeof item.contentBase64 === 'string' && Buffer.from(item.contentBase64, 'base64').toString('base64') === item.contentBase64, 'E_TREE_COHORT_ENCODING');
      const bytes = Buffer.from(item.contentBase64, 'base64');
      need(Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes), 'E_TREE_COHORT_UTF8');
      size += Buffer.from(item.contentBase64, 'base64').length;
      need(size <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
    }
    const basename = path.posix.basename(relative);
    if (item.role === 'scene') need(relative.startsWith('roman/') && /\.(?:txt|md)$/iu.test(relative)
      && (!basename.startsWith('.') || basename === '.index.txt'), 'E_TREE_COHORT_SCENE_PATH');
    if (item.role === 'sceneCommit') need(relative.startsWith('roman/') && /\.(?:txt|md)\.(?:wp201-)?commit\.json$/iu.test(relative), 'E_TREE_COHORT_COMPANION');
    if (item.role === 'recoverySnapshot') need(relative.startsWith('roman/') && /^\..+\.bak\.\d{13}$/u.test(basename), 'E_TREE_COHORT_COMPANION');
    if (item.role === 'backupMetadata') need(/^backups\/[a-f0-9]{64}\/meta\.json$/u.test(relative), 'E_TREE_COHORT_COMPANION');
    if (item.role === 'backupSnapshot') need(/^backups\/[a-f0-9]{64}\/\d{13}_.+$/u.test(relative), 'E_TREE_COHORT_COMPANION');
    if (item.role === 'directory') need(relative === 'roman' || relative.startsWith('roman/') || relative === 'backups' || /^backups\/[a-f0-9]{64}$/u.test(relative), 'E_TREE_COHORT_DIRECTORY');
    found.set(relative, clone(item));
  }
  return found;
}
function parsedScene(raw) {
  const parsed = envelope.parseObservablePayload(raw);
  need(!parsed.issue, 'E_TREE_COHORT_SCENE_INVALID');
  if (parsed.doc) { bookmarks.readRegistry(parsed.doc); pending.readLedger(parsed.doc); }
  return parsed;
}
function newId(prefix, input, original) { return prefix + sha(`${input.projectId}\n${input.operationId}\n${original}`).slice(0, 32); }
function forkScene(raw, input, sceneId, noteIds, occupiedNames, idMap) {
  const parsed = parsedScene(raw);
  if (!parsed.doc) return raw;
  const doc = clone(parsed.doc), registry = bookmarks.readRegistry(doc);
  if (registry) {
    const byId = new Map();
    for (const record of registry.bookmarks) {
      const originalId = record.id;
      record.id = newId('ubm-', input, `${sceneId}:${originalId}`);
      let name = `Copy_${sha(`${input.operationId}:${sceneId}:${originalId}`).slice(0, 32)}`;
      need(!occupiedNames.has(bookmarks.nameKey(name)), 'E_TREE_COHORT_BOOKMARK_COLLISION');
      occupiedNames.add(bookmarks.nameKey(name)); record.name = name;
      byId.set(originalId, record); idMap[originalId] = record.id;
    }
    const visit = node => {
      for (const mark of node.marks || []) if (mark.type === 'link' && mark.attrs?.wordBookmarkId) {
        const record = byId.get(mark.attrs.wordBookmarkId);
        need(record, 'E_TREE_COHORT_BOOKMARK_LINK');
        mark.attrs = { ...mark.attrs, ...bookmarks.linkAttrs(record) };
      }
      for (const child of node.content || []) visit(child);
    };
    doc.attrs.wordUserBookmarks = registry; visit(doc);
    bookmarks.validateRegistry(registry, doc);
    bookmarks.planSave({ beforeDoc: doc, workingDoc: doc });
  }
  const ledger = pending.readLedger(doc);
  if (ledger) {
    const forked = clone(ledger);
    for (const frame of [forked, ...(forked.roundUndo || []), ...(forked.roundRedo || [])]) {
      for (const point of frame.noteSourcePoints || []) {
        need(noteIds[point.noteId], 'E_TREE_COHORT_NOTE_HISTORY_UNKNOWN');
        point.noteId = noteIds[point.noteId];
      }
    }
    pending.validateLedger(forked); doc.attrs.wordPendingRevisions = forked; pending.readLedger(doc);
  }
  return envelope.composeObservablePayload({ ...parsed, doc, metaEnabled: parsed.hasMetaBlock });
}
function noteScene(note) { return note.manuscript?.reference?.sceneId || note.attachment?.sceneId || note.sceneId; }
function rebindNote(note, to, nodeIds, freshId) {
  const out = clone(note);
  if (freshId) out.id = freshId;
  if (out.manuscript) out.manuscript.reference.sceneId = to;
  if (out.sceneId !== undefined) out.sceneId = to;
  if (out.attachment?.sceneId !== undefined) out.attachment.sceneId = to;
  if (out.nodeId && nodeIds[out.nodeId]) out.nodeId = nodeIds[out.nodeId];
  if (out.attachment?.nodeId && nodeIds[out.attachment.nodeId]) out.attachment.nodeId = nodeIds[out.attachment.nodeId];
  return out;
}

// Structural ownership is derived from conserved root blocks, never a text diff.
function prepareTopology(input, files, identities, target, inventory) {
  if (!['split', 'merge'].includes(input.operation)) { need(input.topology === undefined, 'E_TREE_TOPOLOGY_INPUT'); return null; }
  const t = input.topology, split = input.operation === 'split';
  need(t && Object.keys(t).sort().join(',') === (split
    ? 'boundaryRootIndex,newRelativePath,sourceNodeId,sourceRelativePath'
    : 'leftNodeId,leftRelativePath,rightNodeId,rightRelativePath'), 'E_TREE_TOPOLOGY_INPUT');
  const paths = split ? [t.sourceRelativePath] : [t.leftRelativePath, t.rightRelativePath];
  paths.forEach(treeRelativePath);
  need(input.bindings.every(b => b.copy !== true && path.posix.dirname(b.fromRelativePath) === path.posix.dirname(paths[0])
    && path.posix.dirname(b.toRelativePath) === path.posix.dirname(paths[0])
    && (split || b.fromRelativePath !== paths[1])), 'E_TREE_TOPOLOGY_BINDINGS');
  need(paths.every(p => files.get(p)?.role === 'scene' && path.posix.basename(p) !== '.index.txt'), 'E_TREE_TOPOLOGY_SOURCE');
  need(split || path.posix.dirname(paths[0]) === path.posix.dirname(paths[1]), 'E_TREE_TOPOLOGY_PARENT');
  if (!split) {
    const siblings = [...inventory.values()].filter(item => path.posix.dirname(item.relativePath) === path.posix.dirname(paths[0])
      && !path.posix.basename(item.relativePath).startsWith('.') && (item.role === 'directory' || item.role === 'scene' && item.relativePath.endsWith('.txt')));
    const order = item => { const name = path.posix.basename(item.relativePath), prefix = name.match(/^(\d+)_/u);
      return { number: prefix ? Number(prefix[1]) : Number.MAX_SAFE_INTEGER, name: name.replace(/\.txt$/iu, '').replace(/^\d+_/u, '') }; };
    siblings.sort((a,b) => { const x = order(a), y = order(b); return x.number - y.number || x.name.localeCompare(y.name, 'ru'); });
    const index = siblings.findIndex(item => item.relativePath === paths[0]);
    need(index >= 0 && siblings[index + 1]?.relativePath === paths[1], 'E_TREE_TOPOLOGY_NOT_ADJACENT');
  }
  if (split) {
    treeRelativePath(t.newRelativePath);
    need(path.posix.dirname(target(paths[0])) === path.posix.dirname(t.newRelativePath), 'E_TREE_TOPOLOGY_PARENT');
  }
  const sources = paths.map((relativePath, i) => {
    const raw = text(files.get(relativePath).contentBase64), parsed = parsedScene(raw);
    const doc = parsed.doc || envelope.buildParagraphDocumentFromText(parsed.text);
    need(!pending.readLedger(doc), 'E_TREE_TOPOLOGY_PENDING_UNSUPPORTED');
    const leaves = bookmarks.paragraphs(doc), leafTexts = leaves.map(bookmarks.textOf);
    return { relativePath, raw, parsed, doc, leaves, leafTexts, visible: leafTexts.join('\n'),
      nodeId: split ? t.sourceNodeId : i ? t.rightNodeId : t.leftNodeId };
  });
  const left = sources[0], outputs = [], partitions = [];
  const rootLeaves = (doc, from, to) => {
    const result = [];
    const walk = node => { if (['paragraph','heading','codeBlock'].includes(node.type)) result.push(node); else for (const child of node.content || []) walk(child); };
    doc.content.slice(from, to).forEach(walk); return result.length;
  };
  const part = (source, from, to, output, rootOffset, leafOffset) => {
    const leafFrom = rootLeaves(source.doc, 0, from), leafTo = leafFrom + rootLeaves(source.doc, from, to);
    partitions.push({ sourceNodeId: source.nodeId, sourceRelativePath: source.relativePath,
      rootFrom: from, rootTo: to, targetNodeId: output.nodeId, targetRelativePath: output.relativePath,
      targetRootFrom: rootOffset, leafFrom, leafTo, targetLeafFrom: leafOffset });
  };
  if (split) {
    const cut = t.boundaryRootIndex;
    need(Number.isSafeInteger(cut) && cut > 0 && cut < left.doc.content.length
      && ['paragraph','heading'].includes(left.doc.content[cut]?.type), 'E_TREE_TOPOLOGY_BOUNDARY');
    outputs.push({ nodeId: left.nodeId, relativePath: target(left.relativePath), doc: { ...clone(left.doc), content: clone(left.doc.content.slice(0, cut)) }, parsed: left.parsed });
    outputs.push({ nodeId: identities.createdNodeIds[0], relativePath: t.newRelativePath, doc: { ...clone(left.doc), content: clone(left.doc.content.slice(cut)) }, parsed: { meta: envelope.createDefaultDocumentMeta(), cards: [], hasMetaBlock: true } });
    part(left, 0, cut, outputs[0], 0, 0); part(left, cut, left.doc.content.length, outputs[1], 0, 0);
  } else {
    const right = sources[1];
    const attrs = doc => { const a = { ...(doc.attrs || {}) }; delete a.wordUserBookmarks;
      if (a.wordPendingRevisions == null) delete a.wordPendingRevisions; return a; };
    need(same(attrs(left.doc), attrs(right.doc)), 'E_TREE_TOPOLOGY_DOCUMENT_ATTRS');
    const combineMeta = (a, b, defaults) => {
      if (same(a, b) || same(b, defaults)) return clone(a);
      if (same(a, defaults)) return clone(b);
      need(a && b && typeof a === 'object' && typeof b === 'object', 'E_TREE_TOPOLOGY_METADATA_CONFLICT');
      return Object.fromEntries(Object.keys(defaults).map(key => [key, combineMeta(a[key], b[key], defaults[key])]));
    };
    const parsed = { ...left.parsed, hasMetaBlock: left.parsed.hasMetaBlock || right.parsed.hasMetaBlock,
      meta: combineMeta(left.parsed.meta, right.parsed.meta, envelope.createDefaultDocumentMeta()), cards: [...left.parsed.cards, ...right.parsed.cards] };
    outputs.push({ nodeId: left.nodeId, relativePath: target(left.relativePath),
      doc: { ...clone(left.doc), content: clone([...left.doc.content, ...right.doc.content]) }, parsed });
    part(left, 0, left.doc.content.length, outputs[0], 0, 0);
    part(right, 0, right.doc.content.length, outputs[0], left.doc.content.length, left.leaves.length);
  }
  const locate = (relative, leaf) => partitions.find(p => p.sourceRelativePath === relative && leaf >= p.leafFrom && leaf < p.leafTo);
  for (const output of outputs) {
    const records = []; let revision = 0, hasRegistry = false;
    for (const source of sources) {
      const registry = bookmarks.readRegistry(source.doc); if (!registry) continue;
      hasRegistry = true; revision = Math.max(revision, registry.revision);
      for (const record of registry.bookmarks) {
        if (record.state === 'deleted') { if (output === outputs[0]) records.push(clone(record)); continue; }
        const start = locate(source.relativePath, record.start.paragraphIndex), end = locate(source.relativePath, record.end.paragraphIndex);
        need(start && end && start.targetRelativePath === end.targetRelativePath, 'E_TREE_TOPOLOGY_BOOKMARK_CROSSING');
        if (start.targetRelativePath !== output.relativePath) continue;
        const rebound = clone(record);
        for (const edge of ['start','end']) rebound[edge].paragraphIndex += start.targetLeafFrom - start.leafFrom;
        records.push(rebound);
      }
    }
    if (hasRegistry) output.doc.attrs = { ...(output.doc.attrs || {}), wordUserBookmarks: { schemaVersion: bookmarks.SCHEMA, revision, bookmarks: records } };
    const registry = bookmarks.readRegistry(output.doc);
    const walk = node => {
      for (const mark of node.marks || []) if (mark.type === 'link') bookmarks.inspectInternalLink(mark, registry);
      for (const child of node.content || []) walk(child);
    }; walk(output.doc);
    output.raw = envelope.composeObservablePayload({ ...output.parsed, metaEnabled: output.parsed.hasMetaBlock, doc: output.doc });
    validateInventory([{ relativePath: output.relativePath, role: 'scene', contentBase64: b64(output.raw) }]);
    output.leafTexts = bookmarks.paragraphs(output.doc).map(bookmarks.textOf); output.visible = output.leafTexts.join('\n');
  }
  const publication = source => {
    const output = outputs[0];
    return { beforeNodeId: source.nodeId, afterNodeId: output.nodeId, fromRelativePath: source.relativePath,
      toRelativePath: output.relativePath, beforeContent: source.raw, afterContent: output.raw, kind: input.operation };
  };
  return { sources, outputs, partitions, locate, publications: sources.map(publication),
    receipts: outputs.map(output => ({ targetRelativePath: output.relativePath,
      sourceRelativePaths: [...new Set(partitions.filter(p => p.targetRelativePath === output.relativePath).map(p => p.sourceRelativePath))] })) };
}
function topologyNote(note, topology, identityMap) {
  const source = topology.sources.find(s => s.relativePath === noteScene(note)); if (!source) return null;
  let partition = topology.partitions.find(p => p.sourceRelativePath === source.relativePath);
  if (note.manuscript && !note.deleted) {
    const reference = note.manuscript.reference;
    need(reference.sourceTextSha256 === notesModel.sha(source.visible) && notesModel.boundary(source.visible, reference.offsetUtf16), 'E_TREE_COHORT_NOTE_STALE');
    let start = 0, leaf = 0;
    for (; leaf < source.leafTexts.length - 1 && reference.offsetUtf16 > start + source.leafTexts[leaf].length; leaf++) start += source.leafTexts[leaf].length + 1;
    partition = topology.locate(source.relativePath, leaf); need(partition, 'E_TREE_TOPOLOGY_NOTE_OWNER');
  }
  const output = topology.outputs.find(o => o.relativePath === partition.targetRelativePath);
  const out = rebindNote(note, output.relativePath, { ...identityMap, [source.nodeId]: output.nodeId });
  if (note.manuscript && !note.deleted) {
    const prefix = (values, count) => values.slice(0, count).reduce((n, value) => n + value.length + 1, 0);
    out.manuscript.reference.offsetUtf16 += prefix(output.leafTexts, partition.targetLeafFrom) - prefix(source.leafTexts, partition.leafFrom);
    out.manuscript.reference.sourceTextSha256 = notesModel.sha(output.visible);
    need(notesModel.boundary(output.visible, out.manuscript.reference.offsetUtf16), 'E_TREE_TOPOLOGY_NOTE_OWNER');
  }
  return out;
}
function validateTreeCommentAnchor(thread, paragraphs) {
  const anchor = thread.anchor;
  need(anchor?.sceneId === thread.sceneId, 'E_TREE_COHORT_COMMENT_ANCHOR');
  const structuralHistory = thread.anchorEditHistory?.some(entry => entry.schemaVersion === 2);
  if (structuralHistory && thread.status === 'deleted') {
    const snapshot = commentAnchors.currentStructuralHistorySnapshot(thread);
    need(snapshot, 'E_TREE_COHORT_COMMENT_HISTORY_UNSUPPORTED');
    commentAnchors.validateStructuralSnapshot(snapshot, paragraphs);
    return;
  }
  if (anchor.kind === commentRanges.MULTI) {
    // Historical ranges need their own topology proof. Never infer an owner
    // for an old range from the current first leaf or resurrect a tombstone.
    need(thread.status !== 'deleted' && (structuralHistory || !(thread.anchorEditHistory?.length)), 'E_TREE_COHORT_COMMENT_HISTORY_UNSUPPORTED');
    commentRanges.validateCommentAnchor({ sceneId: thread.sceneId, paragraphs, anchor });
    return;
  }
  if (thread.status === 'deleted') return;
  const proof = commentsModel.exactAnchor({ paragraphIndex: anchor.sceneParagraphIndex,
    startUtf16: anchor.startUtf16, selectedText: anchor.selectedText,
    ...(anchor.kind === 'point' ? {kind: 'point', affinity: anchor.affinity} : {}) }, thread.sceneId,
  paragraphs.map(row => typeof row === 'string' ? row : row.text));
  need(proof.selectedTextSha256 === anchor.selectedTextSha256 && proof.blockTextSha256 === anchor.blockTextSha256,
    'E_TREE_COHORT_COMMENT_STALE');
}
function topologyComment(thread, topology) {
  const source = topology.sources.find(s => s.relativePath === thread.sceneId); if (!source) return null;
  const anchor = thread.anchor;
  validateTreeCommentAnchor(thread, commentAnchors.paragraphs(source.raw));
  let partition = topology.partitions.find(p => p.sourceRelativePath === source.relativePath);
  if (thread.status !== 'deleted') {
    partition = topology.locate(source.relativePath, anchor.sceneParagraphIndex); need(partition, 'E_TREE_TOPOLOGY_COMMENT_OWNER');
  }
  if (thread.anchorEditHistory?.some(entry => entry.schemaVersion === 2)) {
    // Retained local history has no historical scene-topology authority. A
    // whole-source zero-offset move leaves every old coordinate meaningful;
    // partitioning or shifting it cannot be inferred from the current anchor.
    need(topology.partitions.filter(p => p.sourceRelativePath === source.relativePath).length === 1
      && partition.leafFrom === 0 && partition.leafTo === source.leafTexts.length
      && partition.targetLeafFrom === 0, 'E_TREE_COHORT_COMMENT_HISTORY_UNSUPPORTED');
  }
  const out = clone(thread); out.sceneId = partition.targetRelativePath; out.anchor.sceneId = out.sceneId;
  if (anchor.kind === commentRanges.MULTI && thread.status !== 'deleted') {
    for (let index = anchor.sceneParagraphIndex; index <= anchor.endSceneParagraphIndex; index++) {
      need(topology.locate(source.relativePath, index) === partition, 'E_TREE_TOPOLOGY_COMMENT_RANGE_CROSSES_SCENES');
    }
    const output = topology.outputs.find(o => o.relativePath === partition.targetRelativePath);
    const delta = partition.targetLeafFrom - partition.leafFrom;
    const proved = commentRanges.deriveCommentAnchor({ sceneId: out.sceneId, paragraphs: commentAnchors.paragraphs(output.raw),
      input: { kind: commentRanges.MULTI, paragraphIndex: anchor.sceneParagraphIndex + delta, startUtf16: anchor.startUtf16,
        endParagraphIndex: anchor.endSceneParagraphIndex + delta, endUtf16: anchor.endUtf16, selectedText: anchor.selectedText } });
    need(proved.coveredParagraphsSha256 === anchor.coveredParagraphsSha256, 'E_TREE_COHORT_COMMENT_STALE');
    out.anchor = { ...out.anchor, ...proved };
  } else if (thread.status !== 'deleted') {
    out.anchor.sceneParagraphIndex += partition.targetLeafFrom - partition.leafFrom;
    out.anchor.paragraphIndex = out.anchor.sceneParagraphIndex;
  }
  return out;
}

// Recovery consumes one removed-copy beforeimage, never a caller-provided graph.
function recoveredCopySource(input) {
  const recovery = input.recoveredCopy;
  if (recovery === undefined) return null;
  const topologyRecovery = recovery && Object.hasOwn(recovery, 'sourceNodeId');
  const afterImage = topologyRecovery && recovery.sourceImage === 'after';
  need(recovery && Object.keys(recovery).sort().join(',') === (topologyRecovery
    ? afterImage ? 'receipt,retainedPacket,sourceImage,sourceNodeId,workingContent' : 'receipt,retainedPacket,sourceNodeId,workingContent'
    : 'receipt,removedNodeId,retainedPacket,workingContent'), 'E_TREE_RECOVERY_INPUT');
  const originNodeId = topologyRecovery ? recovery.sourceNodeId : recovery.removedNodeId;
  const { receipt, retainedPacket: packet } = recovery;
  let retained = packet, depth = 0;
  while (retained?.plan?.input?.recoveredCopy) {
    need(++depth <= 8, 'E_TREE_RECOVERY_CHAIN_BUDGET');
    retained = retained.plan.input.recoveredCopy.retainedPacket;
  }
  need(Buffer.byteLength(stable(packet)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  need(input.operation === 'copy' && input.bindings?.length === 1 && (input.bindings[0].copy === undefined || input.bindings[0].copy === true) && ['undo', 'copy', ...(topologyRecovery ? ['split', 'merge'] : [])].includes(receipt?.kind)
    && receipt.projectId === input.projectId && packet?.projectId === input.projectId
    && receipt.treeRevision === input.expectedTreeRevision && packet.transactionId === receipt.transactionId
    && sha(stable(packet)) === receipt.packetDigest && packet.plan?.kind === receipt.kind
    && packet.manifestPath === input.manifestPath, 'E_TREE_RECOVERY_BINDING');
  validateProjectTreeCohort(packet.plan);
  let sourcePath, livePath, graphOriginNodeId = originNodeId;
  if (receipt.kind === 'copy') {
    const previous = packet.plan.input.recoveredCopy, copied = packet.plan.pathBindings.filter(x => x.copy);
    need(previous && Object.hasOwn(previous, 'sourceNodeId') === topologyRecovery
      && (topologyRecovery ? previous.sourceNodeId : previous.removedNodeId) === originNodeId && copied.length === 1
      && copied[0].newNodeId === input.bindings[0].nodeId
      && copied[0].toRelativePath === input.bindings[0].fromRelativePath, 'E_TREE_RECOVERY_SOURCE');
    if (!afterImage) {
      const original = recoveredCopySource({ ...packet.plan.input,
        recoveredCopy: { ...previous, workingContent: recovery.workingContent } });
      return { ...original, livePath: copied[0].toRelativePath };
    }
    sourcePath = livePath = copied[0].toRelativePath; graphOriginNodeId = copied[0].newNodeId;
  } else if (topologyRecovery) {
    need(['split','merge'].includes(receipt.kind) || (receipt.kind === 'undo'
      && ['split','merge'].includes(packet.plan.input.retainedPacket?.plan?.kind)), 'E_TREE_RECOVERY_SOURCE');
    const rows = packet.plan.scenePublications?.filter(row => row.beforeNodeId === originNodeId) || [];
    need(rows.length === 1, 'E_TREE_RECOVERY_SOURCE');
    const row = rows[0];
    need(input.bindings[0].nodeId === row.afterNodeId && input.bindings[0].fromRelativePath === row.toRelativePath, 'E_TREE_RECOVERY_SOURCE');
    sourcePath = afterImage ? row.toRelativePath : row.fromRelativePath; livePath = row.toRelativePath;
    if (afterImage) graphOriginNodeId = row.afterNodeId;
  } else {
    const binding = packet.plan.pathBindings.find(x => x.removedCopy && x.nodeId === originNodeId);
    need(binding && input.bindings[0].nodeId === binding.newNodeId
      && input.bindings[0].fromRelativePath === binding.toRelativePath
      && input.bindings[0].toRelativePath !== binding.fromRelativePath, 'E_TREE_RECOVERY_SOURCE');
    sourcePath = binding.fromRelativePath; livePath = binding.toRelativePath;
  }
  const entry = packet.entries.find(x => x.role === 'scene' && x.relativePath === sourcePath);
  const side = afterImage ? 'afterBase64' : 'beforeBase64';
  need(entry && typeof entry[side] === 'string' && (topologyRecovery || entry.afterBase64 === null), 'E_TREE_RECOVERY_SOURCE');
  validateInventory([{ relativePath: entry.relativePath, role: 'scene', contentBase64: entry[side] }]);
  const raw = text(entry[side]), before = parsedScene(raw);
  need(typeof recovery.workingContent === 'string' && Buffer.byteLength(recovery.workingContent) <= TREE_COHORT_LIMITS.bytes
    && Buffer.from(recovery.workingContent).toString('utf8') === recovery.workingContent, 'E_TREE_RECOVERY_INPUT');
  const working = envelope.parseObservablePayload(recovery.workingContent);
  need(!working.issue, 'E_TREE_COHORT_SCENE_INVALID');
  const beforeDoc = before.doc || envelope.buildParagraphDocumentFromText(before.text);
  const workingDoc = working.doc || envelope.buildParagraphDocumentFromText(working.text);
  const saved = bookmarks.planSave({ beforeDoc, workingDoc });
  need(same(pending.readLedger(beforeDoc), pending.readLedger(saved.doc)), 'E_TREE_RECOVERY_LEDGER_CHANGED');
  need(same(mediaModel.mediaPlacements(beforeDoc), mediaModel.mediaPlacements(saved.doc)), 'E_TREE_RECOVERY_MEDIA_CHANGED');
  const content = envelope.composeObservablePayload({ ...working, metaEnabled: working.hasMetaBlock, doc: saved.doc });
  const retainedText = role => text(packet.entries.find(x => x.role === role)?.[side] ?? null);
  let notesText = retainedText('notes'), commentsText = retainedText('comments');
  const args = { projectId: input.projectId, sceneId: entry.relativePath, beforeContent: raw, afterContent: content };
  if (notesText !== null) notesText = notesModel.planManuscriptNoteAnchorSave({ ...args, beforeText: notesText })?.afterText || notesText;
  if (commentsText !== null) commentsText = commentAnchors.planCommentAnchorSave({ ...args, beforeText: commentsText })?.afterText || commentsText;
  return { relativePath: entry.relativePath, content, originalBase64: entry[side],
    commitBase64: packet.entries.find(x => x.role === 'sceneCommit' && x.relativePath === entry.relativePath + '.wp201-commit.json')?.[side] ?? null,
    notesText, commentsText, livePath, originNodeId: graphOriginNodeId };
}

export function planProjectTreeCohort(input) {
  need(input && typeof input === 'object');
  need(typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 128
    && typeof input.operationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(input.operationId), 'E_TREE_COHORT_IDENTITY');
  need(['rename', 'move', 'reorder', 'copy', 'split', 'merge'].includes(input.operation), 'E_TREE_COHORT_OPERATION');
  need(typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath) && typeof input.beforeManifestText === 'string');
  need(Number.isSafeInteger(input.expectedTreeRevision ?? 0) && (input.expectedTreeRevision ?? 0) >= 0, 'E_TREE_REVISION_CAS');
  const manifest = JSON.parse(input.beforeManifestText);
  need(manifest.projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  const registry = normalizeProjectTreeIdentity(manifest.treeIdentity); need(registry.ok, 'E_TREE_COHORT_IDENTITY');
  const recovery = recoveredCopySource(input);
  const inventory = validateInventory(input.inventory), files = new Map([...inventory].filter(([, x]) => x.role !== 'directory'));
  need(Array.isArray(input.bindings), 'E_TREE_COHORT_BINDINGS');
  const bindings = input.bindings.map(binding => {
    treeRelativePath(binding.fromRelativePath); treeRelativePath(binding.toRelativePath);
    need(binding.fromRelativePath.startsWith('roman/') && binding.toRelativePath.startsWith('roman/'), 'E_TREE_COHORT_SCOPE');
    return { ...binding, copy: binding.copy ?? input.operation === 'copy' };
  });
  const identities = planProjectTreeIdentityCohort({ ...input, registry: registry.value, bindings });
  need(identities.ok, identities.error?.code || 'E_TREE_COHORT_IDENTITY');
  const mapped = relative => bindings.find(b => matches(relative, b.fromRelativePath));
  const target = (relative, binding = mapped(relative)) => binding ? binding.toRelativePath + relative.slice(binding.fromRelativePath.length) : relative;
  const topology = prepareTopology(input, files, identities, target, inventory);
  for (const binding of bindings) need(inventory.has(binding.fromRelativePath), 'E_TREE_COHORT_SOURCE_MISSING');
  const scenes = [...files.values()].filter(x => x.role === 'scene');
  need(scenes.length <= TREE_COHORT_LIMITS.scenes, 'E_TREE_COHORT_BUDGET');
  const sceneMap = {}, affectedScenes = [], occupiedNames = new Set();
  for (const scene of scenes) {
    const parsed = parsedScene(text(scene.contentBase64));
    for (const mark of bookmarks.readRegistry(parsed.doc || { type: 'doc', content: [] })?.bookmarks || []) occupiedNames.add(bookmarks.nameKey(mark.name));
    if (topology?.sources.some(s => s.relativePath === scene.relativePath)) continue;
    const binding = mapped(scene.relativePath);
    if (!binding || (!binding.copy && scene.relativePath === target(scene.relativePath))) continue;
    const to = target(scene.relativePath);
    sceneMap[scene.relativePath] = { to, copy: binding.copy };
    affectedScenes.push({ from: scene.relativePath, to, copy: binding.copy });
  }
  const noteIds = {}, bookmarkIds = {}, threadIds = {}, messageIds = {};
  const notesBefore = input.notesText ?? null, commentsBefore = input.commentsText ?? null;
  need(notesBefore === null || typeof notesBefore === 'string'); need(commentsBefore === null || typeof commentsBefore === 'string');
  let notesAfter = notesBefore, commentsAfter = commentsBefore;
  if (notesBefore !== null || recovery?.notesText !== null && recovery?.notesText !== undefined) {
    const notes = notesBefore !== null ? JSON.parse(notesBefore) : { ...JSON.parse(recovery.notesText), notes: [] }; notesModel.validateManuscriptDocument(notes, input.projectId);
    const ids = new Set();
    for (const note of notes.notes) { need(typeof note.id === 'string' && !ids.has(note.id), 'E_TREE_COHORT_NOTE_ID'); ids.add(note.id); }
    const additions = [];
    const sourceNotes = recovery ? (recovery.notesText === null ? [] : notesModel.validateManuscriptDocument(JSON.parse(recovery.notesText), input.projectId).notes.filter(n => noteScene(n) === recovery.relativePath)) : notes.notes;
    const result = sourceNotes.map(note => {
      if (topology) { const rebound = topologyNote(note, topology, identities.identityMap); if (rebound) return rebound; }
      const mapping = sceneMap[recovery ? recovery.livePath : noteScene(note)]; if (!mapping) return note;
      if (note.manuscript && !note.deleted) {
        const sceneContent = recovery ? recovery.content : text(files.get(noteScene(note))?.contentBase64 ?? null);
        need(typeof sceneContent === 'string', 'E_TREE_COHORT_NOTE_OWNER');
        const visible = notesModel.sceneText(sceneContent), reference = note.manuscript.reference;
        need(reference.sourceTextSha256 === notesModel.sha(visible) && notesModel.boundary(visible, reference.offsetUtf16), 'E_TREE_COHORT_NOTE_STALE');
      }
      if (!mapping.copy) return rebindNote(note, mapping.to, identities.identityMap);
      const id = newId('note-', input, note.id); need(!ids.has(id), 'E_TREE_COHORT_NOTE_ID'); ids.add(id); noteIds[note.id] = id;
      additions.push(rebindNote(note, mapping.to, recovery ? { ...identities.identityMap, [recovery.originNodeId]: identities.identityMap[input.bindings[0].nodeId] } : identities.identityMap, id)); return note;
    });
    const next = { ...notes, notes: [...(recovery ? notes.notes : result), ...additions] }; notesModel.validateManuscriptDocument(next, input.projectId);
    if (!same(next, notes)) notesAfter = json(next);
  }
  if (commentsBefore !== null || recovery?.commentsText !== null && recovery?.commentsText !== undefined) {
    const before = commentsBefore !== null ? commentsModel.readState(commentsBefore, input.projectId) : { ...commentsModel.readState(recovery.commentsText, input.projectId), threads: [] };
    const next = clone(before), additions = [];
    const sourceThreads = recovery ? (recovery.commentsText === null ? [] : commentsModel.readState(recovery.commentsText, input.projectId).threads.filter(t => t.sceneId === recovery.relativePath)) : before.threads;
    for (let i = 0; i < sourceThreads.length; i++) {
      const thread = sourceThreads[i];
      if (topology) { const rebound = topologyComment(thread, topology); if (rebound) { next.threads[i] = rebound; continue; } }
      const mapping = sceneMap[recovery ? recovery.livePath : thread.sceneId]; if (!mapping) continue;
      validateTreeCommentAnchor(thread, commentAnchors.paragraphs(recovery ? recovery.content : text(files.get(thread.sceneId).contentBase64)));
      const changed = clone(thread); changed.sceneId = mapping.to; changed.anchor.sceneId = mapping.to;
      if (mapping.copy) {
        changed.threadId = newId('local-comment-', input, thread.threadId); threadIds[thread.threadId] = changed.threadId;
        for (const message of [...changed.messages, ...(changed.deletedMessages || [])]) {
          const old = message.commentId; message.commentId = newId('local-reply-', input, `${thread.threadId}:${old}`); messageIds[old] = message.commentId;
        }
        need(messageIds[thread.rootCommentId], 'E_TREE_COHORT_COMMENT_ROOT'); changed.rootCommentId = messageIds[thread.rootCommentId]; additions.push(changed);
      } else next.threads[i] = changed;
    }
    next.threads.push(...additions);
    if (!same(next, before)) { next.revision++; commentsAfter = json(next); commentsModel.readState(commentsAfter, input.projectId); }
  }
  // Rebind recognized history by owner, not by a global string replacement.
  const ownerOf = item => {
    if (item.role === 'sceneCommit') return item.relativePath.replace(/\.(?:wp201-)?commit\.json$/u, '');
    if (item.role === 'recoverySnapshot') {
      const base = path.posix.basename(item.relativePath).slice(1).replace(/\.bak\.\d{13}$/u, '');
      return path.posix.join(path.posix.dirname(item.relativePath), base);
    }
    if (['backupMetadata', 'backupSnapshot'].includes(item.role)) {
      const metadata = files.get(path.posix.dirname(item.relativePath) + '/meta.json'); need(metadata?.role === 'backupMetadata', 'E_TREE_COHORT_HISTORY_OWNER');
      const value = JSON.parse(text(metadata.contentBase64));
      need(typeof value.originalPath === 'string' && path.isAbsolute(value.originalPath), 'E_TREE_COHORT_HISTORY_OWNER');
      const relative = path.relative(path.dirname(input.manifestPath), value.originalPath).split(path.sep).join('/');
      treeRelativePath(relative); need(files.get(relative)?.role === 'scene'
        && path.posix.dirname(item.relativePath) === `backups/${sha(value.originalPath)}`, 'E_TREE_COHORT_HISTORY_OWNER');
      return relative;
    }
    return item.relativePath;
  };
  const afterFiles = new Map();
  const put = (relative, role, contentBase64) => {
    need(!afterFiles.has(relative), 'E_TREE_COHORT_COLLISION');
    afterFiles.set(relative, { relativePath: relative, role, contentBase64 });
  };
  for (const item of files.values()) {
    const owner = ownerOf(item);
    if (topology?.sources.some(s => s.relativePath === owner)) {
      const kept = topology.outputs.find(o => o.nodeId === topology.sources.find(s => s.relativePath === owner).nodeId);
      if (item.role === 'scene') continue;
      if (!kept) continue; // Beforeimages retain merged-away history for exact Undo.
      // Existing left-side history remains with its owner; content checkpoints are historical.
      if (kept.relativePath === owner) { put(item.relativePath, item.role, item.contentBase64); continue; }
    }
    const topologyOwner = topology?.sources.find(s => s.relativePath === owner);
    const mapping = sceneMap[owner] || (topologyOwner ? { to: topology.outputs.find(o => o.nodeId === topologyOwner.nodeId).relativePath, copy: false } : null), binding = mapped(item.relativePath);
    if (mapping?.copy || (!mapping && !binding)) put(item.relativePath, item.role, item.contentBase64);
    if (mapping?.copy && item.role !== 'scene') continue; // Fork has a fresh checkpoint, never source history.
    if (!mapping && !binding) continue;
    let to = target(item.relativePath), content = item.contentBase64;
    if (mapping) {
      if (item.role === 'scene') { to = mapping.to; if (mapping.copy) content = b64(forkScene(recovery ? recovery.content : text(content), input, recovery ? recovery.relativePath : owner, noteIds, occupiedNames, bookmarkIds)); }
      else if (item.role === 'sceneCommit') to = mapping.to + item.relativePath.slice(owner.length);
      else if (item.role === 'recoverySnapshot') to = path.posix.join(path.posix.dirname(mapping.to), '.' + path.posix.basename(mapping.to) + path.posix.basename(item.relativePath).match(/\.bak\.\d{13}$/u)[0]);
      else {
        const absolute = path.join(path.dirname(input.manifestPath), mapping.to), directory = `backups/${sha(absolute)}`;
        if (item.role === 'backupMetadata') { to = directory + '/meta.json'; content = b64(JSON.stringify({ ...JSON.parse(text(content)), originalPath: absolute, baseName: path.basename(absolute) }, null, 2)); }
        else to = directory + '/' + path.posix.basename(item.relativePath).slice(0, 14) + path.posix.basename(mapping.to);
      }
    }
    put(to, item.role, content);
  }
  if (topology) for (const output of topology.outputs) {
    put(output.relativePath, 'scene', b64(output.raw));
    affectedScenes.push(...topology.sources.filter(s => topology.partitions.some(p => p.sourceRelativePath === s.relativePath && p.targetRelativePath === output.relativePath)).map(s => ({ from: s.relativePath, to: output.relativePath, copy: false })));
  }
  const manifestText = identities.changed ? json({ ...manifest, treeIdentity: identities.value }) : input.beforeManifestText;
  // A destination starts at one current readable checkpoint. Imported Word
  // rounds in its ledger remain inert history, never copied local authority.
  const stamp = String(Date.parse(input.now || '')).padStart(13, '0');
  for (const item of affectedScenes.filter(x => x.copy)) {
    need(/^\d{13}$/u.test(stamp), 'E_TREE_COHORT_TIME');
    put(path.posix.join(path.posix.dirname(item.to), '.' + path.posix.basename(item.to) + '.bak.' + stamp), 'recoverySnapshot', afterFiles.get(item.to).contentBase64);
  }
  const beforeDirs = new Set([...inventory.values()].filter(x => x.role === 'directory').map(x => x.relativePath));
  const afterDirs = new Set();
  for (const relative of beforeDirs) { const binding = mapped(relative); if (!binding || binding.copy) afterDirs.add(relative); if (binding) afterDirs.add(target(relative)); }
  for (const relative of afterFiles.keys()) {
    let dir = path.posix.dirname(relative);
    while (dir !== '.') { afterDirs.add(dir); dir = path.posix.dirname(dir); }
  }
  // Historical backup directories follow the scene, including empty ownership
  // folders; remove only those emptied by this typed plan.
  for (const directory of [...afterDirs]) if (/^backups\/[a-f0-9]{64}$/u.test(directory)
    && ![...afterFiles.keys()].some(x => x.startsWith(directory + '/'))) afterDirs.delete(directory);
  const entries = [...new Set([...files.keys(), ...afterFiles.keys()])].sort().map(relativePath => ({ relativePath,
    role: (afterFiles.get(relativePath) || files.get(relativePath)).role,
    beforeBase64: files.get(relativePath)?.contentBase64 ?? null, afterBase64: afterFiles.get(relativePath)?.contentBase64 ?? null }));
  entries.push({ relativePath: NOTE_PATH, role: 'notes', beforeBase64: b64(notesBefore), afterBase64: b64(notesAfter) },
    { relativePath: COMMENT_PATH, role: 'comments', beforeBase64: b64(commentsBefore), afterBase64: b64(commentsAfter) });
  const changed = manifestText !== input.beforeManifestText || entries.some(x => x.beforeBase64 !== x.afterBase64);
  const plan = { ...(topology ? { scenePartitions: topology.partitions, scenePublications: topology.publications,
    sceneReceiptSources: topology.receipts, createdNodeIds: identities.createdNodeIds, removedNodeIds: identities.removedNodeIds } : {}), mode: TREE_COHORT_MODE, projectId: input.projectId, operationId: input.operationId,
    expectedTreeRevision: input.expectedTreeRevision ?? 0, kind: input.operation, changed,
    code: changed ? 'TREE_COHORT_READY' : 'TREE_COHORT_UNCHANGED', beforeManifestText: input.beforeManifestText, manifestText,
    entries, directories: [...new Set([...beforeDirs, ...afterDirs])].sort().map(relativePath => ({ relativePath, before: beforeDirs.has(relativePath), after: afterDirs.has(relativePath) })),
    ...(recovery ? { recoverySource: { relativePath: recovery.relativePath, originalBase64: recovery.originalBase64, commitBase64: recovery.commitBase64 } } : {}),
    affectedScenes, pathBindings: Object.entries(identities.identityMap).map(([nodeId, newNodeId]) => ({ nodeId, newNodeId,
      fromRelativePath: registry.value.nodes[nodeId].bindingKey.slice(5), toRelativePath: identities.value.nodes[newNodeId].bindingKey.slice(5),
      copy: mapped(registry.value.nodes[nodeId].bindingKey.slice(5))?.copy === true })),
    identityMap: { nodes: identities.identityMap, scenes: sceneMap, notes: noteIds, bookmarks: bookmarkIds, threads: threadIds, messages: messageIds },
    input: clone(input) };
  plan.planDigest = sha(stable(plan));
  need(Buffer.byteLength(stable(plan)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

// Reuses the existing journal/recovery writer. Story edits do not mutate tree
// identity, manuscript text, annotations, or the manifest.
export function planProjectStoryBodyCohort(input) {
  need(input && input.operation === 'story-bodies', 'E_STORY_COHORT_OPERATION');
  need(typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 128
    && typeof input.operationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(input.operationId), 'E_TREE_COHORT_IDENTITY');
  need(typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && typeof input.beforeManifestText === 'string' && JSON.parse(input.beforeManifestText).projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  need(Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0, 'E_TREE_REVISION_CAS');
  need(Array.isArray(input.changes) && input.changes.length > 0 && input.changes.length <= TREE_COHORT_LIMITS.scenes, 'E_STORY_COHORT_BUDGET');
  const entries = [], affectedScenes = [], seen = new Set(), storyAssets = new Map();
  for (const change of input.changes) {
    const relativePath = treeRelativePath(change.sceneId);
    need(relativePath.startsWith('roman/') && /\.(?:txt|md)$/iu.test(relativePath) && !seen.has(relativePath), 'E_STORY_COHORT_PATH'); seen.add(relativePath);
    need(typeof change.beforeContent === 'string' && typeof change.afterContent === 'string'
      && (change.commitText === null || typeof change.commitText === 'string'), 'E_STORY_COHORT_CONTENT');
    const before = parsedScene(change.beforeContent), after = parsedScene(change.afterContent);
    need((after.doc || change.beforeContent === change.afterContent) && same([before.meta,before.cards,before.hasMetaBlock],[after.meta,after.cards,after.hasMetaBlock]), 'E_STORY_COHORT_CONTENT');
    // Replay against authored plain paragraphs, not normalized display text.
    // Metadata and cards remain outside the manuscript projection.
    const beforeDoc=before.doc || envelope.buildParagraphDocumentFromText(!before.hasMetaBlock && !before.hasCardsBlock ? change.beforeContent : before.text);
    const afterDoc=after.doc || envelope.buildParagraphDocumentFromText(!after.hasMetaBlock && !after.hasCardsBlock ? change.afterContent : after.text);
    if(change.storyMutationReplay)need(same(replayDocumentStoryMutationSteps(beforeDoc,change.storyMutationReplay),afterDoc),'E_STORY_COHORT_INTENT');
    else storyModel.validateSave(beforeDoc, afterDoc);
    for (const asset of mediaData.documentMedia({type:'doc',content:storyModel.read(afterDoc)?.stories.flatMap(story=>story.body.content) || []}).assets) {
      const existing=storyAssets.get(asset.attrs.assetPath);
      need(!existing || existing===asset.attrs.dataBase64,'E_STORY_COHORT_ASSET_CONFLICT');
      storyAssets.set(asset.attrs.assetPath,asset.attrs.dataBase64);
    }
    const restored = clone(afterDoc);
    if(beforeDoc.attrs?.wordStories !== undefined) {restored.attrs={...restored.attrs,wordStories:clone(beforeDoc.attrs.wordStories)};}
    else if(restored.attrs)delete restored.attrs.wordStories;
    if(!change.storyMutationReplay)need(same(restored,beforeDoc), 'E_STORY_COHORT_BODY_ONLY');
    entries.push({relativePath,role:'scene',beforeBase64:b64(change.beforeContent),afterBase64:b64(change.afterContent)},
      {relativePath:relativePath+'.wp201-commit.json',role:'sceneCommit',beforeBase64:b64(change.commitText),afterBase64:b64(change.commitText)});
    if(!same(beforeDoc,afterDoc))affectedScenes.push({from:relativePath,to:relativePath,copy:false});
  }
  for (const [role,relativePath,value] of [['notes',NOTE_PATH,input.notesText],['comments',COMMENT_PATH,input.commentsText]]) {
    need(value === null || typeof value === 'string', 'E_STORY_COHORT_ANNOTATIONS');
    if(value!==null) { if(role==='notes')notesModel.validateManuscriptDocument(JSON.parse(value),input.projectId);else commentsModel.readState(value,input.projectId); }
    entries.push({relativePath,role,beforeBase64:b64(value),afterBase64:b64(value)});
  }
  need(input.mediaResources === undefined || Array.isArray(input.mediaResources),'E_STORY_COHORT_ASSETS');
  const mediaPaths = new Set();
  for (const resource of input.mediaResources || []) {
    need(resource && Object.keys(resource).every(key=>['relativePath','contentBase64'].includes(key))
      && typeof resource.relativePath === 'string' && typeof resource.contentBase64 === 'string'
      && storyAssets.get(resource.relativePath)===resource.contentBase64 && !mediaPaths.has(resource.relativePath),'E_STORY_COHORT_ASSET_BINDING');
    mediaPaths.add(resource.relativePath);
    entries.push({relativePath:treeRelativePath(resource.relativePath),role:'storyMedia',beforeBase64:null,afterBase64:resource.contentBase64});
  }
  need(affectedScenes.length>0,'E_STORY_COHORT_NO_CHANGE');
  const plan = {mode:TREE_COHORT_MODE,projectId:input.projectId,operationId:input.operationId,
    expectedTreeRevision:input.expectedTreeRevision,kind:'story-bodies',changed:true,code:'TREE_COHORT_READY',
    beforeManifestText:input.beforeManifestText,manifestText:input.beforeManifestText,entries,directories:[],
    affectedScenes,pathBindings:[],identityMap:{nodes:{},scenes:{},notes:{},bookmarks:{},threads:{},messages:{}},input:clone(input)};
  plan.planDigest=sha(stable(plan));need(Buffer.byteLength(stable(plan))<=TREE_COHORT_LIMITS.bytes,'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

// Fixed-topology book return: semantic output is regenerated from the signed
// source and one complete discussion proof, never accepted as caller-written bytes.
export function planProjectMixedWordReturnCohort(input) {
  need(input && Object.keys(input).every(key => ['operation','operationId','projectId','manifestPath','beforeManifestText','expectedTreeRevision','scenes','notesText','commentsText','returnProofJson','novelOrigin','history'].includes(key))
    && input.operation === 'word-mixed-return', 'E_WORD_BOOK_COHORT_OPERATION');
  need(typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 128
    && typeof input.operationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(input.operationId), 'E_TREE_COHORT_IDENTITY');
  need(typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && typeof input.beforeManifestText === 'string' && JSON.parse(input.beforeManifestText).projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  need(Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0, 'E_TREE_REVISION_CAS');
  need(Array.isArray(input.scenes) && input.scenes.length > 0 && input.scenes.length <= TREE_COHORT_LIMITS.scenes, 'E_WORD_BOOK_COHORT_BUDGET');
  let inputBytes=0;const byteLimit=mixedWordInputLimit(input);
  const count=value=>{need(value===null||typeof value==='string','E_WORD_BOOK_COHORT_SOURCE');if(value!==null)inputBytes+=Buffer.byteLength(value);need(inputBytes<=byteLimit,'E_TREE_COHORT_BUDGET');};
  [input.beforeManifestText,input.notesText,input.commentsText,input.returnProofJson].forEach(count);
  const seen = new Set();
  for (const scene of input.scenes) {
    need(scene && Object.keys(scene).sort().join(',') === 'beforeContent,commitText,sceneId', 'E_WORD_BOOK_COHORT_SOURCE');
    count(scene.beforeContent);count(scene.commitText);
    const relative = treeRelativePath(scene.sceneId);
    need(relative.startsWith('roman/') && /\.(?:txt|md)$/iu.test(relative) && !seen.has(relative), 'E_WORD_BOOK_COHORT_SOURCE'); seen.add(relative);
    need(typeof scene.beforeContent === 'string' && (scene.commitText === null || typeof scene.commitText === 'string'), 'E_WORD_BOOK_COHORT_SOURCE');
  }
  const proof=JSON.parse(input.returnProofJson);
  const semantic = proof.schemaVersion===6?planMixedWordHistory(input,proof):mixedReturn.planMixedBookReturn({beforeText:input.commentsText,projectId:input.projectId,
    scenes:input.scenes.map(({sceneId,beforeContent})=>({sceneId,beforeContent})),returnProofJson:input.returnProofJson,notesText:input.notesText});
  need(proof.schemaVersion===6||input.history===undefined,'E_WORD_BOOK_HISTORY_PROOF');
  if(input.novelOrigin!==undefined)need([5,6].includes(proof.schemaVersion)
    &&input.novelOrigin&&Object.keys(input.novelOrigin).sort().join(',')==='bytes,digest,path'
    &&typeof input.novelOrigin.path==='string'&&path.isAbsolute(input.novelOrigin.path)
    &&/^[a-f0-9]{64}$/u.test(input.novelOrigin.digest)&&Number.isSafeInteger(input.novelOrigin.bytes)&&input.novelOrigin.bytes>=0,'E_WORD_BOOK_COHORT_ORIGIN');
  const entries = [], affectedScenes = [];let notesAfter=semantic.notesAfterText??input.notesText;
  for (const change of semantic.scenes) {
    const scene = input.scenes.find(item=>item.sceneId===change.sceneId);
    entries.push({relativePath:scene.sceneId,role:'scene',beforeBase64:b64(scene.beforeContent),afterBase64:b64(change.content)},
      {relativePath:scene.sceneId+'.wp201-commit.json',role:'sceneCommit',beforeBase64:b64(scene.commitText),afterBase64:b64(scene.commitText)});
    if(change.changed) {
      affectedScenes.push({from:scene.sceneId,to:scene.sceneId,copy:false});
      if(notesAfter!==null && semantic.notesAfterText===undefined) {
        const active=notesModel.validateManuscriptDocument(JSON.parse(notesAfter),input.projectId).notes
          .some(note=>!note.deleted&&note.manuscript?.reference.sceneId===scene.sceneId);
        need(!active||proof.schemaVersion===4,'PENDING_NOTE_BOOK_CONTEXT_REQUIRED');
        notesAfter=notesModel.planManuscriptNoteAnchorSave({beforeText:notesAfter,projectId:input.projectId,sceneId:scene.sceneId,
          beforeContent:scene.beforeContent,afterContent:change.content})?.afterText||notesAfter;
      }
    }
  }
  for(const change of semantic.noteChanges||[]) {
    const owner=change.after?.reference.sceneId||change.before?.reference.sceneId;
    if(owner&&!affectedScenes.some(s=>s.to===owner))affectedScenes.push({from:owner,to:owner,copy:false});
  }
  if(proof.schemaVersion===6)for(const scene of input.history.applyPacket.plan.affectedScenes)
    if(!affectedScenes.some(item=>item.to===scene.to))affectedScenes.push(clone(scene));
  need(affectedScenes.length > 0, 'E_WORD_BOOK_COHORT_NO_CHANGE');
  need(input.notesText === null || typeof input.notesText === 'string', 'E_WORD_BOOK_COHORT_ANNOTATIONS');
  if(input.notesText !== null) notesModel.validateManuscriptDocument(JSON.parse(input.notesText),input.projectId);
  entries.push({relativePath:NOTE_PATH,role:'notes',beforeBase64:b64(input.notesText),afterBase64:b64(notesAfter)},
    {relativePath:COMMENT_PATH,role:'comments',beforeBase64:b64(input.commentsText),afterBase64:b64(semantic.afterText)});
  const plan = {mode:TREE_COHORT_MODE,projectId:input.projectId,operationId:input.operationId,
    expectedTreeRevision:input.expectedTreeRevision,kind:'word-mixed-return',changed:true,code:'TREE_COHORT_READY',
    beforeManifestText:input.beforeManifestText,manifestText:input.beforeManifestText,entries,directories:[],
    affectedScenes,pathBindings:[],identityMap:{nodes:{},scenes:{},notes:{},bookmarks:{},threads:{},messages:{}},input:clone(input)};
  plan.planDigest=sha(stable(plan));need(Buffer.byteLength(stable(plan))<=byteLimit,'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

// A Word Apply inverse is separate from generic structural Undo. Its complete
// targets come only from a rederived, retained typed Apply, never caller text.
function planMixedWordHistory(input,proof) {
  need(Object.keys(proof).sort().join(',')==='action,applyPacketDigest,applyTransactionId,schemaVersion'
    &&['undo','redo'].includes(proof.action)&&input.history
    &&Object.keys(input.history).sort().join(',')==='applyPacket,receipt','E_WORD_BOOK_HISTORY_PROOF');
  const packet=input.history.applyPacket,receipt=input.history.receipt;
  need(packet?.projectId===input.projectId&&packet.manifestPath===input.manifestPath
    &&packet.plan?.kind==='word-mixed-return'&&JSON.parse(packet.plan.input.returnProofJson).schemaVersion===5
    &&packet.transactionId===proof.applyTransactionId&&sha(stable(packet))===proof.applyPacketDigest
    &&receipt?.projectId===input.projectId&&receipt.treeRevision===input.expectedTreeRevision,'E_WORD_BOOK_HISTORY_BINDING');
  const original=validateProjectTreeCohort(packet.plan);
  need(same(original.input.novelOrigin,input.novelOrigin)&&input.beforeManifestText===original.manifestText
    &&original.manifestText===original.beforeManifestText,'E_WORD_BOOK_HISTORY_BINDING');
  const current=proof.action==='undo'?'afterBase64':'beforeBase64',target=proof.action==='undo'?'beforeBase64':'afterBase64';
  const source=original.entries.filter(entry=>entry.role==='scene');
  need(input.scenes.length===source.length&&input.scenes.every((scene,i)=>scene.sceneId===source[i].relativePath
    &&scene.beforeContent===text(source[i][current])),'E_WORD_BOOK_HISTORY_CAS');
  const annotation=role=>original.entries.find(entry=>entry.role===role);
  need(input.notesText===text(annotation('notes')[current])&&input.commentsText===text(annotation('comments')[current]),'E_WORD_BOOK_HISTORY_CAS');
  return {scenes:input.scenes.map((scene,i)=>({sceneId:scene.sceneId,beforeContent:scene.beforeContent,
    content:text(source[i][target]),changed:source[i][current]!==source[i][target]})),
    notesAfterText:text(annotation('notes')[target]),afterText:text(annotation('comments')[target]),changes:[]};
}

export function validateDocxNovelCandidate(candidate, artifactSha256) {
  need(candidate?.sceneStrategy === DOCX_NOVEL_STRATEGY, 'E_DOCX_NOVEL_STRATEGY');
  const regenerated = partitionDocxImportCandidate({mode:'create-only',sceneStrategy:'single-scene',entryCount:1,entries:[candidate.sourceCandidate]},artifactSha256,candidate.policy);
  need(same(regenerated,candidate), 'E_DOCX_NOVEL_PLAN_MISMATCH'); return candidate;
}
export function materializeDocxNovelCandidate(input) {
  const candidate=validateDocxNovelCandidate(input.candidate,input.artifactSha256);
  const instance = sha(stable([input.projectId,input.operationId,input.operationNonce,input.artifactSha256,candidate.cohortDigest]));
  const entries = [];
  let notesAfter = input.notesText, commentsAfter = input.commentsText;
  need(notesAfter === null || typeof notesAfter === 'string'); need(commentsAfter === null || typeof commentsAfter === 'string');
  if (notesAfter !== null) notesModel.validateManuscriptDocument(JSON.parse(notesAfter),input.projectId);
  if (commentsAfter !== null) commentsModel.readState(commentsAfter,input.projectId);
  const occupied = new Set(input.occupiedBookmarkNames || []);
  const createdScenes = [], affectedScenes = [], resources = new Map();
  for (let i=0;i<candidate.entries.length;i++) {
    const entry=candidate.entries[i], relativeFile=`roman/Imported/${String(i+1).padStart(4,'0')} Imported DOCX ${instance}.txt`;
    let content=entry.content, doc=parsedScene(content).doc; const registry=bookmarks.readRegistry(doc);
    if (registry) {
      need(registry.bookmarks.every(m=>m.state==='active'), 'E_DOCX_NOVEL_BOOKMARK_STATE');
      for (const m of registry.bookmarks) { const key=bookmarks.nameKey(m.name); need(!occupied.has(key),'E_DOCX_NOVEL_BOOKMARK_COLLISION'); occupied.add(key); }
      doc=clone(doc); delete doc.attrs.wordUserBookmarks;
      const strip=node=>{for(const mark of node.marks||[]) if(mark.type==='link' && mark.attrs?.href?.startsWith('#')) {delete mark.attrs.wordBookmarkId;delete mark.attrs.wordBookmarkName;} for(const child of node.content||[])strip(child);};strip(doc);
      doc=bookmarks.importInventory(doc,{bookmarks:registry.bookmarks.map(m=>({name:m.name,start:m.start,end:m.end}))},`${instance}:${i}`);
      content=envelope.composeObservablePayload({doc});
    }
    const bindingKey='file:'+relativeFile, nodeId=createDeterministicTreeNodeId(input.projectId,bindingKey);
    const publicSceneLocator={sceneId:entry.sceneId,nodeId,label:path.posix.basename(relativeFile,'.txt'),kind:'scene'};
    createdScenes.push({sceneId:entry.sceneId,kind:'scene',title:entry.title,bytesWritten:Buffer.byteLength(content),outputHash:sha(content),treeNodeId:nodeId,
      treeId:`yalken.scene.tree.root.${instance.slice(0,16)}`,relativeFile,partition:clone(entry.partition),publicSceneLocator});
    entries.push({relativePath:relativeFile,role:'scene',beforeBase64:null,afterBase64:b64(content)}); affectedScenes.push({from:relativeFile,to:relativeFile,copy:false});
    if (entry.notes?.length) notesAfter=notesModel.materializeImportedNotes({candidates:entry.notes,sceneContent:content,projectId:input.projectId,sceneId:relativeFile,importOperationId:`${instance}:${i}`,beforeText:notesAfter,createdAt:input.now}).afterText;
    if (entry.comments?.length) commentsAfter=materializeGenericComments({candidates:entry.comments,paragraphs:commentAnchors.paragraphs(content),pendingDocument:doc,
      projectId:input.projectId,sceneId:relativeFile,importOperationId:`${instance}:${i}`,beforeText:commentsAfter}).afterText;
    for(const item of mediaData.documentMedia(doc).assets) resources.set(item.attrs.assetPath,item.attrs.dataBase64);
    for(const note of entry.notes||[]) for(const item of mediaData.documentMedia(note.body).assets) resources.set(item.attrs.assetPath,item.attrs.dataBase64);
  }
  return {entries,createdScenes,affectedScenes,notesAfter,commentsAfter,resources:[...resources]};
}
export function planProjectDocxImportCohort(input) {
  need(input?.operation === 'word-generic-import' && typeof input.projectId === 'string' && input.projectId.length > 0
    && /^docx-import-op-[a-f0-9]{12}$/u.test(input.operationId), 'E_DOCX_NOVEL_IDENTITY');
  need(typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && typeof input.beforeManifestText === 'string' && Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0, 'E_DOCX_NOVEL_INPUT');
  need(Number.isSafeInteger(input.fencingGeneration) && input.fencingGeneration > 0
    && /^[a-f0-9]{64}$/u.test(input.previewPlanHash) && /^[a-f0-9]{8}$/u.test(input.previewHash)
    && typeof input.operationNonce === 'string' && input.operationNonce.length > 0
    && typeof input.now === 'string' && new Date(input.now).toISOString() === input.now, 'E_DOCX_NOVEL_BINDING');
  const proof = input.candidate; let candidate;
  if (proof && typeof proof === 'object' && !Array.isArray(proof)
    && Object.keys(proof).sort().join(',') === 'cohortDigest,policy,sourceCandidate') {
    need(proof.sourceCandidate && typeof proof.sourceCandidate.content === 'string'
      && proof.sourceCandidate.candidateContentSha256 === sha(proof.sourceCandidate.content), 'E_DOCX_NOVEL_SOURCE_SHA');
    need(proof.policy && typeof proof.policy === 'object' && !Array.isArray(proof.policy)
      && Object.keys(proof.policy).sort().join(',') === Object.keys(DOCX_NOVEL_POLICY).sort().join(','), 'E_DOCX_NOVEL_POLICY');
    candidate = partitionDocxImportCandidate({mode:'create-only',sceneStrategy:'single-scene',entryCount:1,entries:[proof.sourceCandidate]}, input.artifactSha256, proof.policy);
    need(candidate.sceneStrategy === DOCX_NOVEL_STRATEGY && /^[a-f0-9]{64}$/u.test(proof.cohortDigest)
      && candidate.cohortDigest === proof.cohortDigest && same(candidate.policy,proof.policy), 'E_DOCX_NOVEL_PLAN_MISMATCH');
  } else candidate = validateDocxNovelCandidate(proof, input.artifactSha256);
  const inventory = validateInventory(input.inventory);
  const manifest = JSON.parse(input.beforeManifestText); need(manifest.projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  const identity = normalizeProjectTreeIdentity(manifest.treeIdentity); need(identity.ok, 'E_TREE_COHORT_IDENTITY');
  // The v7 journal orders object keys. Materialize from that same derived order
  // so retained input regenerates byte-identical annotation and receipt files.
  input = JSON.parse(stable({...clone(input),candidate:{sourceCandidate:candidate.sourceCandidate,policy:candidate.policy,cohortDigest:candidate.cohortDigest}}));
  candidate = JSON.parse(stable(candidate));
  const next = clone(manifest); next.treeIdentity = clone(identity.value);
  const occupiedBookmarkNames=[];
  for(const entry of inventory.values()) if(entry.role==='scene') { const doc=parsedScene(text(entry.contentBase64)).doc;
    if(doc) for(const m of bookmarks.readRegistry(doc)?.bookmarks || []) occupiedBookmarkNames.push(bookmarks.nameKey(m.name)); }
  const materialized=materializeDocxNovelCandidate({...input,candidate,occupiedBookmarkNames});
  const {createdScenes,affectedScenes,notesAfter,commentsAfter}=materialized, resources=new Map(materialized.resources);
  const entries=[...inventory.values()].filter(x=>x.role!=='directory').map(x=>({relativePath:x.relativePath,role:x.role,beforeBase64:x.contentBase64,afterBase64:x.contentBase64}));
  entries.push(...materialized.entries);
  for(const scene of createdScenes) {
    need(!inventory.has(scene.relativeFile) && !inventory.has(scene.relativeFile+'.wp201-commit.json'),'E_TREE_COHORT_COLLISION');
    const bindingKey='file:'+scene.relativeFile,nodeId=scene.treeNodeId;
    need(!next.treeIdentity.nodes[nodeId] && !Object.values(next.treeIdentity.nodes).some(n=>n.present!==false && n.bindingKey===bindingKey),'E_TREE_COHORT_COLLISION');
    next.treeIdentity.nodes[nodeId]={bindingKey,kind:'scene',present:true};
  }
  need(inventory.size+createdScenes.length*2 <= TREE_COHORT_LIMITS.files && [...inventory.values()].filter(x=>x.role==='scene').length+createdScenes.length <= TREE_COHORT_LIMITS.scenes,'E_TREE_COHORT_BUDGET');
  need(Array.isArray(input.mediaBindings) && input.mediaBindings.length===resources.size,'E_DOCX_NOVEL_MEDIA');
  for(const [relativePath,afterBase64] of resources) { const matches=input.mediaBindings.filter(x=>x.relativePath===relativePath);
    need(matches.length===1 && Object.keys(matches[0]).sort().join(',')==='beforeBase64,relativePath' && (matches[0].beforeBase64===null || matches[0].beforeBase64===afterBase64),'E_DOCX_NOVEL_MEDIA');
    entries.push({relativePath,role:'importMedia',beforeBase64:matches[0].beforeBase64,afterBase64}); }
  next.lastCommandId=(Number.isSafeInteger(next.lastCommandId) && next.lastCommandId>=0?next.lastCommandId:0)+1;
  const manifestText=json(next), locators=createdScenes.map(s=>s.publicSceneLocator);
  const receipt={schemaVersion:'revision-bridge.docx-import-receipt.v3',type:'docx.import.safeCreate.receipt',reason:'DOCX_IMPORT_SAFE_CREATE_APPLIED',sceneStrategy:DOCX_NOVEL_STRATEGY,
    importOperationId:input.operationId,importOperationNonce:input.operationNonce,projectId:input.projectId,sourceArtifactSha256:input.artifactSha256,candidateContentSha256:candidate.cohortDigest,
    sourcePreviewHash:input.previewHash,inputHash:input.previewPlanHash,outputHash:sha(stable({createdScenes})),createdSceneIds:createdScenes.map(s=>s.sceneId),createdScenes,
    sceneTreeIdentities:createdScenes.map(({sceneId,treeNodeId,treeId})=>({sceneId,treeNodeId,treeId})),publicSceneLocators:locators,publicSceneLocator:locators[0],
    lossReport:clone(input.lossReport),carrierIgnored:clone(input.carrierIgnored),createdAt:input.now,manifestAuthority:{fencingGeneration:input.fencingGeneration,revision:String(input.fencingGeneration),previousHash:sha(input.beforeManifestText),nextHash:sha(manifestText),durablePublication:true}};
  const receiptRelativePath=`.yalken/docx-import/receipts/${input.operationId}.json`;
  entries.push({relativePath:NOTE_PATH,role:'notes',beforeBase64:b64(input.notesText),afterBase64:b64(notesAfter)},
    {relativePath:COMMENT_PATH,role:'comments',beforeBase64:b64(input.commentsText),afterBase64:b64(commentsAfter)},
    {relativePath:receiptRelativePath,role:'importReceipt',beforeBase64:null,afterBase64:b64(json(receipt))});
  const directories=[...inventory.values()].filter(x=>x.role==='directory').map(x=>({relativePath:x.relativePath,before:true,after:true}));
  if(!directories.some(x=>x.relativePath==='roman/Imported'))directories.push({relativePath:'roman/Imported',before:false,after:true});
  const plan={mode:TREE_COHORT_MODE,kind:'word-generic-import',projectId:input.projectId,operationId:input.operationId,expectedTreeRevision:input.expectedTreeRevision,changed:true,code:'TREE_COHORT_READY',
    beforeManifestText:input.beforeManifestText,manifestText,entries:entries.sort((a,b)=>a.relativePath.localeCompare(b.relativePath)),directories,affectedScenes,pathBindings:[],identityMap:{nodes:{},scenes:{},notes:{},bookmarks:{},threads:{},messages:{}},importReceipt:receipt,input:clone(input)};
  assertTreeCohortTargetsUnreserved(plan);
  plan.planDigest=sha(stable(plan));need(Buffer.byteLength(stable(plan))<=TREE_COHORT_LIMITS.bytes,'E_TREE_COHORT_BUDGET');return frozen(plan);
}

export function readManualMapScenePromotionSource(manifest, { projectId, mapId, nodeId }) {
  need(manifest?.projectId === projectId, 'E_MAP_PROMOTION_PROJECT');
  const maps = manifest.manualMaps?.schemaVersion === 'manualMap.author.v1' ? manifest.manualMaps.maps : null;
  const map = maps && Object.hasOwn(maps, mapId) ? maps[mapId] : null;
  const node = map?.nodes && Object.hasOwn(map.nodes, nodeId) ? map.nodes[nodeId] : null;
  need(node?.id === nodeId && node.nodeKind === 'note' && node.target?.kind === '' && node.target.id === '',
    'E_MAP_PROMOTION_SOURCE');
  const label = node.label;
  need(typeof label === 'string' && label.trim() && Buffer.byteLength(label) <= 64 * 1024, 'E_MAP_PROMOTION_TEXT');
  const content = envelope.composeObservablePayload({ doc: envelope.buildParagraphDocumentFromText(label) });
  const parsed = envelope.parseObservablePayload(content);
  need(!parsed.issue && parsed.text === label, 'E_MAP_PROMOTION_TEXT');
  return { label, content, sourceDigest: sha(stable(node)) };
}

export function planManualMapScenePromotion(input) {
  need(hasExactTrashFields(input, 'beforeManifestText,commentsText,expectedTreeRevision,manifestPath,mapId,nodeId,notesText,operationId,parentNodeId,projectId,relativePath,sourceDigest')
    && [input.projectId, input.mapId, input.nodeId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 1024)
    && typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && path.basename(input.manifestPath) === 'project.craftsman.json'
    && typeof input.operationId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(input.operationId)
    && Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0
    && typeof input.beforeManifestText === 'string'
    && [input.notesText, input.commentsText].every(value => value === null || typeof value === 'string'),
  'E_MAP_PROMOTION_INPUT');
  const manifest = JSON.parse(input.beforeManifestText);
  const source = readManualMapScenePromotionSource(manifest, input);
  need(source.sourceDigest === input.sourceDigest, 'E_MAP_PROMOTION_SOURCE_STALE');
  const registry = normalizeProjectTreeIdentity(manifest.treeIdentity);
  need(registry.ok, 'E_TREE_COHORT_IDENTITY');
  const parent = Object.hasOwn(registry.value.nodes, input.parentNodeId) ? registry.value.nodes[input.parentNodeId] : null;
  const relativePath = treeRelativePath(input.relativePath);
  need(parent?.present === true && parent.kind === 'chapter-folder'
    && parent.bindingKey === 'file:' + path.posix.dirname(relativePath)
    && relativePath.startsWith('roman/') && !relativePath.split('/').some(part => part.startsWith('.'))
    && /^\d+[_ ].+\.txt$/u.test(path.posix.basename(relativePath)), 'E_MAP_PROMOTION_PARENT');
  const bindingKey = 'file:' + relativePath;
  const targetKey = projectTreeTrashReservationKey(relativePath);
  const sceneId = createDeterministicTreeNodeId(input.projectId, bindingKey);
  need(sceneId && !Object.hasOwn(registry.value.nodes, sceneId)
    && !Object.values(registry.value.nodes).some(row => row.present && row.bindingKey.startsWith('file:')
      && projectTreeTrashReservationKey(row.bindingKey.slice(5)) === targetKey), 'E_MAP_PROMOTION_COLLISION');
  const priorSequence = manifest.lastCommandId ?? 0;
  need(Number.isSafeInteger(priorSequence) && priorSequence >= 0 && priorSequence < Number.MAX_SAFE_INTEGER,
    'E_MAP_PROMOTION_INPUT');

  const next = clone(manifest);
  next.treeIdentity.nodes[sceneId] = { bindingKey, kind: 'scene', present: true };
  next.manualMaps.maps[input.mapId].nodes[input.nodeId].target = { kind: 'scene', id: sceneId };
  next.lastCommandId = priorSequence + 1;
  const entries = [
    { relativePath, role: 'scene', beforeBase64: null, afterBase64: b64(source.content) },
    { relativePath: NOTE_PATH, role: 'notes', beforeBase64: b64(input.notesText), afterBase64: b64(input.notesText) },
    { relativePath: COMMENT_PATH, role: 'comments', beforeBase64: b64(input.commentsText), afterBase64: b64(input.commentsText) },
  ];
  const plan = {
    mode: TREE_COHORT_MODE, kind: MANUAL_MAP_SCENE_PROMOTION_KIND, projectId: input.projectId,
    operationId: input.operationId, expectedTreeRevision: input.expectedTreeRevision, changed: true,
    code: 'TREE_COHORT_READY', beforeManifestText: input.beforeManifestText, manifestText: json(next),
    entries, directories: [], affectedScenes: [], pathBindings: [],
    identityMap: { nodes: {}, scenes: {}, notes: {}, bookmarks: {}, threads: {}, messages: {} },
    createdNodeIds: [sceneId], input: clone(input),
  };
  assertTreeCohortTargetsUnreserved(plan);
  plan.planDigest = sha(stable(plan));
  need(Buffer.byteLength(stable(plan)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

export function planLegacySceneCreate(input) {
  const invalid = 'E_TREE_LEGACY_CREATE_INPUT';
  need(hasExactTrashFields(input, 'beforeManifestText,commentsText,expectedTreeRevision,inventory,manifestPath,name,notesText,operationId,parentNodeId,projectId')
    && typeof input.name === 'string' && input.name === input.name.trim() && input.name.length > 0
    && !input.name.startsWith('.') && !/[\\/\u0000-\u001f\u007f]/u.test(input.name)
    && Buffer.from(input.name).toString('utf8') === input.name, invalid);
  const chapter = 'roman/Imported';
  const original = chapter + '/01 Начало.txt';
  const manifest = JSON.parse(input.beforeManifestText);
  const registry = normalizeProjectTreeIdentity(manifest.treeIdentity);
  need(registry.ok, 'E_TREE_COHORT_IDENTITY');
  const nodes = registry.value.nodes;
  const parent = Object.hasOwn(nodes, input.parentNodeId) && nodes[input.parentNodeId];
  need(parent?.present === true && parent.kind === 'chapter-folder' && parent.bindingKey === 'file:' + chapter,
    'E_TREE_LEGACY_CREATE_PARENT');
  const inventory = validateInventory(input.inventory);
  need(inventory.get(chapter)?.role === 'directory' && inventory.get(original)?.role === 'scene', invalid);
  const registered = new Map(Object.entries(nodes).filter(([, node]) => node.present
    && ['scene', 'chapter-file'].includes(node.kind) && node.bindingKey.startsWith('file:')
    && path.posix.dirname(node.bindingKey.slice(5)) === chapter)
    .map(([id, node]) => [node.bindingKey.slice(5), { id, kind: node.kind }]));
  need(registered.get(original)?.kind === 'scene'
    && [...registered.keys()].every(relative => relative.endsWith('.txt') && inventory.get(relative)?.role === 'scene'),
    'E_TREE_LEGACY_CREATE_SOURCE');
  const trailing = [];
  let last = 0;
  for (const item of inventory.values()) {
    if (path.posix.dirname(item.relativePath) !== chapter || item.role === 'sceneCommit' || item.role === 'recoverySnapshot') continue;
    const owner = registered.get(item.relativePath);
    need(item.role === 'scene' && owner, 'E_TREE_LEGACY_CREATE_SOURCE');
    if (owner.kind === 'chapter-file') continue;
    const basename = path.posix.basename(item.relativePath);
    const prefix = /^(\d+)_/u.exec(basename);
    if (prefix) {
      const ordinal = Number(prefix[1]);
      need(Number.isSafeInteger(ordinal), 'E_TREE_LEGACY_CREATE_SOURCE');
      last = Math.max(last, ordinal);
    } else {
      need(!basename.startsWith('.') && basename.endsWith('.txt'), 'E_TREE_LEGACY_CREATE_SOURCE');
      trailing.push({ relativePath: item.relativePath, label: basename.slice(0, -4) });
    }
  }
  // Match the stock ordering of unprefixed labels, leaving numbered scenes in place.
  const compareLabels = (a, b) => a.label.localeCompare(b.label, 'ru');
  trailing.sort(compareLabels);
  need(trailing.every((row, i) => i === 0 || compareLabels(trailing[i - 1], row) < 0)
    && last <= Number.MAX_SAFE_INTEGER - trailing.length - 2, 'E_TREE_LEGACY_CREATE_SOURCE');
  const leaf = (ordinal, label) => treeRelativePath(chapter + '/' + String(ordinal).padStart(2, '0') + '_' + label + '.txt');
  const bindings = trailing.map(({ relativePath, label }, i) => ({
    nodeId: registered.get(relativePath).id, fromRelativePath: relativePath, toRelativePath: leaf(last + i + 1, label),
  }));
  const newPath = leaf(last + bindings.length + 1, input.name);
  const occupancy = new Set([...inventory.keys(), ...Object.values(nodes).filter(node => node.bindingKey.startsWith('file:'))
    .map(node => node.bindingKey.slice(5))].map(projectTreeTrashReservationKey));
  for (const target of [...bindings.map(binding => binding.toRelativePath), newPath]) {
    for (const relativePath of [target, target + '.wp201-commit.json']) {
      need(!occupancy.has(projectTreeTrashReservationKey(relativePath)), 'E_TREE_COHORT_COLLISION');
    }
  }
  const { parentNodeId, name, ...before } = input;
  const moved = planProjectTreeCohort({ ...before, operation: 'reorder', bindings });
  const next = JSON.parse(moved.manifestText);
  const bindingKey = 'file:' + newPath;
  const newId = createDeterministicTreeNodeId(input.projectId, bindingKey);
  need(newId && !Object.hasOwn(next.treeIdentity.nodes, newId), 'E_TREE_COHORT_COLLISION');
  next.treeIdentity.nodes[newId] = { bindingKey, kind: 'scene', present: true };
  const plan = { ...moved, kind: LEGACY_SCENE_CREATE_KIND, input: clone(input), createdNodeIds: [newId],
    manifestText: json(next), entries: [...moved.entries,
      { relativePath: newPath, role: 'scene', beforeBase64: null, afterBase64: '' }] };
  delete plan.planDigest;
  assertTreeCohortTargetsUnreserved(plan);
  plan.planDigest = sha(stable(plan));
  need(Buffer.byteLength(stable(plan)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

function hasExactTrashFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === fields;
}

function planSceneTrash(input) {
  const continuedMarkerFormat = input?.schemaVersion === 'PROJECT_TREE_SCENE_TRASH_V2';
  const reservationFormat = input?.schemaVersion === 'PROJECT_TREE_SCENE_TRASH_V3';
  need(hasExactTrashFields(input, 'beforeManifestText,expectedTreeRevision,inventory,manifestPath,now,operationId,projectId,schemaVersion,source')
    && (input.schemaVersion === 'PROJECT_TREE_SCENE_TRASH_V1' || continuedMarkerFormat || reservationFormat)
    && typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 128
    && typeof input.operationId === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.operationId)
    && typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && path.basename(input.manifestPath) === 'project.craftsman.json'
    && typeof input.beforeManifestText === 'string'
    && Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0
    && typeof input.now === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(input.now)
    && Number.isFinite(Date.parse(input.now)) && new Date(input.now).toISOString() === input.now,
  'E_TREE_TRASH_INPUT');
  const { source } = input;
  need(hasExactTrashFields(source, 'nodeId,parentNodeId,relativePath')
    && [source.nodeId, source.parentNodeId].every(id => typeof id === 'string' && /^tree-node-[a-f0-9]{32}$/u.test(id)),
  'E_TREE_TRASH_SOURCE');
  const relative = treeRelativePath(source.relativePath);
  const basename = path.posix.basename(relative);
  const parent = path.posix.dirname(relative);
  need(parent.startsWith('roman/') && !relative.split('/').some(segment => segment.startsWith('.'))
    && /\.txt$/u.test(basename), 'E_TREE_TRASH_SOURCE');
  const manifest = JSON.parse(input.beforeManifestText);
  need(manifest?.projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  const registry = normalizeProjectTreeIdentity(manifest.treeIdentity);
  need(registry.ok, 'E_TREE_COHORT_IDENTITY');
  const node = registry.value.nodes[source.nodeId];
  const parentNode = registry.value.nodes[source.parentNodeId];
  need(node?.present === true && node.kind === 'scene' && node.bindingKey === `file:${relative}`
    && parentNode?.present === true && parentNode.kind === 'chapter-folder' && parentNode.bindingKey === `file:${parent}`,
  'E_TREE_TRASH_SOURCE');

  const inventory = validateInventory(input.inventory);
  const scene = inventory.get(relative);
  const markerPath = relative + '.wp201-commit.json';
  const marker = inventory.get(markerPath);
  need(scene?.role === 'scene' && marker?.role === 'sceneCommit', 'E_TREE_TRASH_SOURCE');
  const physicalScene = path.join(path.dirname(input.manifestPath), relative);
  const record = JSON.parse(text(marker.contentBase64));
  const currentManifestDigest = sha(input.beforeManifestText);
  // V2 retains the old marker as data. It does not prove a live manifest continuation or admit a write.
  need(hasExactTrashFields(record, 'manifestDigest,manifestPath,revision,sceneDigest,scenePath,schemaVersion,transactionId')
    && record.schemaVersion === 'yalken.project-transaction.commit.v1'
    && record.manifestPath === input.manifestPath && record.scenePath === physicalScene
    && typeof record.transactionId === 'string' && /^[a-f0-9]{64}$/u.test(record.transactionId)
    && record.sceneDigest === sha(text(scene.contentBase64))
    && (continuedMarkerFormat || reservationFormat
      ? typeof record.manifestDigest === 'string' && /^[a-f0-9]{64}$/u.test(record.manifestDigest)
        && (reservationFormat || record.manifestDigest !== currentManifestDigest)
      : record.manifestDigest === currentManifestDigest)
    && Number.isSafeInteger(record.revision) && record.revision >= 0, 'E_TREE_TRASH_MARKER');
  const backupDirectory = `backups/${sha(physicalScene)}`;
  const metadataPath = backupDirectory + '/meta.json';
  const metadata = inventory.get(metadataPath);
  if (metadata) {
    const owner = JSON.parse(text(metadata.contentBase64));
    need(metadata.role === 'backupMetadata' && owner?.originalPath === physicalScene
      && owner.baseName === basename, 'E_TREE_TRASH_COMPANION');
  }
  for (const item of inventory.values()) {
    if (item === scene || item === marker || item === metadata) continue;
    const leaf = path.posix.basename(item.relativePath);
    const directory = path.posix.dirname(item.relativePath);
    const snapshot = item.role === 'recoverySnapshot' && directory === parent
      && leaf.startsWith(`.${basename}.bak.`) && /^\d{13}$/u.test(leaf.slice(basename.length + 6));
    const backup = item.role === 'backupSnapshot' && Boolean(metadata) && directory === backupDirectory
      && /^\d{13}_/u.test(leaf) && leaf.slice(14) === basename;
    need(snapshot || backup, 'E_TREE_TRASH_COMPANION');
  }
  const tag = `virtual:trashed:${source.nodeId}`;
  need(!Object.values(registry.value.nodes).some(existing => existing.bindingKey === tag), 'E_TREE_TRASH_SOURCE');
  registry.value.nodes[source.nodeId] = {
    ...node, present: false, bindingKey: tag,
    ...(reservationFormat ? { trashReservation: {
      schemaVersion: PROJECT_TREE_SCENE_PATH_RESERVATION, relativePath: relative,
    } } : {}),
  };
  if (reservationFormat) readProjectTreeTrashReservations(registry.value);
  const afterManifest = applyFreeEditProDataInvalidation({ ...manifest, treeIdentity: registry.value }, {
    deletedSceneIds: [relative], staleReason: 'FREE_SCENE_DELETED', nowIso: input.now,
  }).manifest;
  const target = treeRelativePath(`trash/${input.operationId}_${basename}`);
  const entries = [...inventory.values()].map(({ relativePath, role, contentBase64 }) =>
    ({ relativePath, role, beforeBase64: contentBase64, afterBase64: null }));
  entries.push({ relativePath: target, role: 'trashScene', beforeBase64: null, afterBase64: scene.contentBase64 });
  entries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const plan = {
    mode: TREE_COHORT_MODE, projectId: input.projectId, operationId: input.operationId,
    expectedTreeRevision: input.expectedTreeRevision, kind: 'trash-scene', changed: true, code: 'TREE_COHORT_READY',
    beforeManifestText: input.beforeManifestText, manifestText: json(afterManifest),
    entries, directories: [], affectedScenes: [], pathBindings: [],
    identityMap: { nodes: {}, scenes: {}, notes: {}, bookmarks: {}, threads: {}, messages: {} }, input: clone(input),
  };
  plan.planDigest = sha(stable(plan));
  need(Buffer.byteLength(stable(plan)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}


export const RETAINED_SCENE_DELETE_KIND = 'retained-scene-delete';
export const RETAINED_SCENE_UNDO_KIND = 'retained-scene-undo';
export const RETAINED_SCENE_HEAD = 'retainedSceneHeadV1';
export const RETAINED_SCENE_PLAN_SCHEMA = 'yalken.project-tree.retained-scene-plan.v1';

const retainedDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function isRetainedSceneMutation(kind) {
  return kind === RETAINED_SCENE_DELETE_KIND || kind === RETAINED_SCENE_UNDO_KIND;
}

export function readRetainedSceneHead(manifest) {
  if (!Object.hasOwn(manifest || {}, RETAINED_SCENE_HEAD)) return null;
  const head = manifest[RETAINED_SCENE_HEAD];
  need(hasExactTrashFields(head, 'operationId,phase,treeRevision')
    && retainedDigest(head.operationId) && isRetainedSceneMutation(head.phase)
    && Number.isSafeInteger(head.treeRevision) && head.treeRevision > 0, 'E_TREE_RETAINED_HEAD');
  return head;
}

export function retainedSceneMemberRole(relative, scene, logicalManifestPath) {
  if (relative === scene) return 'scene';
  if (relative === scene + '.wp201-commit.json') return 'sceneCommit';
  const base = path.posix.basename(scene), parent = path.posix.dirname(scene);
  const leaf = path.posix.basename(relative), directory = path.posix.dirname(relative);
  const backupDirectory = 'backups/' + sha(path.join(path.dirname(logicalManifestPath), scene));
  if (directory === parent && leaf.startsWith('.' + base + '.bak.')
    && /^\d{13}$/u.test(leaf.slice(base.length + 6))) return 'recoverySnapshot';
  if (directory === backupDirectory && leaf === 'meta.json') return 'backupMetadata';
  if (directory === backupDirectory && /^\d{13}_/u.test(leaf) && leaf.slice(14) === base) return 'backupSnapshot';
  return null;
}

function retainedNativeIdentity(value, leaf = false) {
  const keys = leaf ? 'birthtimeNs,ctimeNs,dev,ino,mode,mtimeNs,nlink,size,uid' : 'birthtimeNs,dev,ino';
  return hasExactTrashFields(value, keys) && Object.values(value).every(field => typeof field === 'string'
    && /^-?(?:0|[1-9]\d{0,31})$/u.test(field))
    && value.ino !== '0' && (!leaf || value.nlink === '1' && (Number(value.mode) & 0o170000) === 0o100000);
}

function retainedSceneSource(manifest, source) {
  const nodeId = value => typeof value === 'string' && /^tree-node-[a-f0-9]{32}$/u.test(value);
  need(hasExactTrashFields(source, 'nodeId,parentNodeId,relativePath') && nodeId(source.nodeId)
    && nodeId(source.parentNodeId), 'E_TREE_RETAINED_SOURCE');
  const relative = treeRelativePath(source.relativePath), parent = path.posix.dirname(relative);
  need(parent.startsWith('roman/') && relative === relative.normalize('NFC') && relative.endsWith('.txt')
    && relative.split('/').every(part => !part.startsWith('.')), 'E_TREE_RETAINED_SOURCE');
  const registry = normalizeProjectTreeIdentity(manifest.treeIdentity);
  need(registry.ok, 'E_TREE_COHORT_IDENTITY');
  const node = registry.value.nodes[source.nodeId], owner = registry.value.nodes[source.parentNodeId];
  const occupied = readProjectTreeTrashReservations(registry.value);
  need(node?.present === true && node.kind === 'scene' && node.bindingKey === 'file:' + relative
    && owner?.present === true && ['chapter-folder','part'].includes(owner.kind) && owner.bindingKey === 'file:' + parent
    && !occupied.has(projectTreeTrashReservationKey(relative)), 'E_TREE_RETAINED_SOURCE');
  return node;
}

function validateRetainedSceneCohort(input) {
  const { location, source, members, parentIdentity } = input;
  const code = 'E_TREE_RETAINED_COHORT';
  need(hasExactTrashFields(location, 'bindingDigest,logicalManifestPath,physicalManifestPath,rootIdentity')
    && location.logicalManifestPath === input.manifestPath && path.isAbsolute(location.physicalManifestPath)
    && path.basename(location.physicalManifestPath) === path.basename(input.manifestPath)
    && retainedNativeIdentity(location.rootIdentity) && retainedNativeIdentity(parentIdentity)
    && (retainedDigest(location.bindingDigest)
      || (location.bindingDigest === null && location.physicalManifestPath === input.manifestPath)), code);
  need(Array.isArray(members) && members.length <= TREE_COHORT_LIMITS.files, code);
  const values = validateInventory(members.map(item => {
    need(hasExactTrashFields(item, 'contentBase64,digest,identity,relativePath,role')
      && typeof item.contentBase64 === 'string' && retainedNativeIdentity(item.identity,true)
      && retainedDigest(item.digest)
      && item.role === retainedSceneMemberRole(item.relativePath, source.relativePath, input.manifestPath), code);
    const bytes = Buffer.from(item.contentBase64,'base64');
    need(String(bytes.length) === item.identity.size && sha(bytes.toString('utf8')) === item.digest, code);
    return { relativePath:item.relativePath, role:item.role, contentBase64:item.contentBase64 };
  }));
  need(members.every((row,i) => i === 0 || members[i-1].relativePath < row.relativePath), code);
  const scene = values.get(source.relativePath), marker = values.get(source.relativePath + '.wp201-commit.json');
  need(scene?.role === 'scene' && marker?.role === 'sceneCommit', 'E_TREE_RETAINED_MARKER');
  const record = JSON.parse(text(marker.contentBase64));
  const scenePath = path.join(path.dirname(input.manifestPath),source.relativePath);
  need(typeof record?.schemaVersion === 'string' && /^yalken\.project-transaction\.commit\.v[1-7]$/u.test(record.schemaVersion)
    && record.manifestPath === input.manifestPath && record.scenePath === scenePath
    && retainedDigest(record.transactionId) && retainedDigest(record.manifestDigest)
    && record.sceneDigest === sha(text(scene.contentBase64))
    && Number.isSafeInteger(record.revision) && record.revision >= 0, 'E_TREE_RETAINED_MARKER');
  const metadata = [...values.values()].find(item => item.role === 'backupMetadata');
  if (metadata) {
    const owner = JSON.parse(text(metadata.contentBase64));
    need(owner?.originalPath === scenePath && owner.baseName === path.posix.basename(scenePath), code);
  }
  need(metadata || ![...values.values()].some(item => item.role === 'backupSnapshot'), code);
  return record;
}

function retainedReceiptInput(raw, projectId, expectedRevision = null) {
  if (raw === null) {
    need(expectedRevision === null || expectedRevision === 0, 'E_TREE_RETAINED_PREDECESSOR');
    return null;
  }
  need(typeof raw === 'string' && Buffer.byteLength(raw) <= 4096, 'E_TREE_RETAINED_PREDECESSOR');
  const receipt = JSON.parse(raw);
  need(hasExactTrashFields(receipt, 'kind,packetDigest,projectId,schemaVersion,transactionId,treeRevision')
    && receipt.projectId === projectId && retainedDigest(receipt.transactionId) && retainedDigest(receipt.packetDigest)
    && typeof receipt.kind === 'string' && receipt.kind.length > 0
    && receipt.schemaVersion === (isRetainedSceneMutation(receipt.kind)
      ? 'yalken.project-transaction.retained-scene-receipt.v1'
      : 'yalken.project-transaction.tree-receipt.v1')
    && raw === stable(receipt) + '\n'
    && Number.isSafeInteger(receipt.treeRevision) && receipt.treeRevision > 0
    && (expectedRevision === null || receipt.treeRevision === expectedRevision), 'E_TREE_RETAINED_PREDECESSOR');
  return receipt;
}

function retainedPlanInput(input, fields) {
  need(hasExactTrashFields(input, fields) && input.schemaVersion === RETAINED_SCENE_PLAN_SCHEMA
    && typeof input.projectId === 'string' && input.projectId.length > 0 && input.projectId.length <= 128
    && retainedDigest(input.operationId) && typeof input.manifestPath === 'string' && path.isAbsolute(input.manifestPath)
    && path.basename(input.manifestPath) === 'project.craftsman.json'
    && typeof input.beforeManifestText === 'string' && Buffer.byteLength(input.beforeManifestText) <= TREE_COHORT_LIMITS.bytes
    && Number.isSafeInteger(input.expectedTreeRevision) && input.expectedTreeRevision >= 0
    && input.expectedTreeRevision < Number.MAX_SAFE_INTEGER, 'E_TREE_RETAINED_INPUT');
  const manifest = JSON.parse(input.beforeManifestText);
  need(manifest?.projectId === input.projectId, 'E_TREE_COHORT_PROJECT');
  const last = retainedReceiptInput(input.previousReceiptText, input.projectId, input.expectedTreeRevision);
  const head = readRetainedSceneHead(manifest);
  const prior = retainedReceiptInput(input.previousHeadReceiptText, input.projectId);
  need(head === null ? prior === null : prior?.transactionId === head.operationId && prior.kind === head.phase
    && prior.treeRevision === head.treeRevision && prior.treeRevision <= input.expectedTreeRevision
    && (prior.treeRevision !== input.expectedTreeRevision || same(last, prior)), 'E_TREE_RETAINED_PREDECESSOR');
  need(last?.transactionId !== input.operationId && prior?.transactionId !== input.operationId,
    'E_TREE_RETAINED_PREDECESSOR');
  return manifest;
}

function retainedPlan(input, kind, manifest, members) {
  manifest[RETAINED_SCENE_HEAD] = { operationId:input.operationId, phase:kind, treeRevision:input.expectedTreeRevision + 1 };
  const entries = members.map(({ relativePath, role, contentBase64 }) =>
    ({ relativePath, role, beforeBase64:contentBase64, afterBase64:contentBase64 }));
  const plan = { mode:TREE_COHORT_MODE, projectId:input.projectId, operationId:input.operationId,
    expectedTreeRevision:input.expectedTreeRevision, kind, changed:true, code:'TREE_COHORT_READY',
    beforeManifestText:input.beforeManifestText, manifestText:json(manifest), entries, directories:[],
    affectedScenes:[], pathBindings:[], input:clone(input) };
  plan.planDigest = sha(stable(plan));
  need(Buffer.byteLength(stable(plan)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(plan);
}

export function planRetainedSceneDelete(input) {
  const manifest = retainedPlanInput(input,
    'beforeManifestText,expectedTreeRevision,location,manifestPath,members,operationId,parentIdentity,previousHeadReceiptText,previousReceiptText,projectId,saveFence,schemaVersion,source');
  retainedSceneSource(manifest, input.source);
  validateRetainedSceneCohort(input);
  need(retainedDigest(input.saveFence), 'E_TREE_RETAINED_SOURCE');
  const { nodeId, relativePath } = input.source;
  const record = manifest.treeIdentity.nodes[nodeId];
  manifest.treeIdentity.nodes[nodeId] = { ...record, present:false, bindingKey:'virtual:trashed:' + nodeId,
    trashReservation:{ schemaVersion:PROJECT_TREE_SCENE_PATH_RESERVATION, relativePath } };
  readProjectTreeTrashReservations(manifest.treeIdentity);
  return retainedPlan(input, RETAINED_SCENE_DELETE_KIND, manifest, input.members);
}

export function planRetainedSceneUndo(input) {
  retainedPlanInput(input,
    'beforeManifestText,deletePacket,expectedTreeRevision,manifestPath,operationId,previousHeadReceiptText,previousReceiptText,projectId,schemaVersion');
  const packet = input.deletePacket, plan = packet?.plan;
  const receipt = retainedReceiptInput(input.previousReceiptText, input.projectId, input.expectedTreeRevision);
  need(plan?.kind === RETAINED_SCENE_DELETE_KIND && packet.manifestPath === input.manifestPath
    && packet.projectId === input.projectId && packet.transactionId === plan.operationId
    && receipt?.transactionId === packet.transactionId && receipt.kind === plan.kind
    && receipt.packetDigest === sha(stable(packet)) && input.previousHeadReceiptText === input.previousReceiptText
    && plan.expectedTreeRevision + 1 === input.expectedTreeRevision && plan.manifestText === input.beforeManifestText,
  'E_TREE_RETAINED_UNDO_STALE');
  need(same(planRetainedSceneDelete(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH');
  return retainedPlan(input, RETAINED_SCENE_UNDO_KIND, JSON.parse(plan.beforeManifestText), plan.input.members);
}

function treeCohortAffectedPaths(plan) {
  return [
    ...(plan.pathBindings || []).flatMap(binding => [binding.fromRelativePath, binding.toRelativePath]),
    ...(plan.affectedScenes || []).flatMap(scene => [scene.from, scene.to]),
    ...plan.directories.filter(directory => directory.before !== directory.after).map(directory => directory.relativePath),
  ].filter(value => typeof value === 'string').map(projectTreeTrashReservationKey);
}

export function assertTreeCohortTargetsUnreserved(plan) {
  const manifest = JSON.parse(plan.beforeManifestText);
  const reserved = readProjectTreeTrashReservations(manifest.treeIdentity);
  if (reserved.size === 0) return;
  const affected = treeCohortAffectedPaths(plan);
  for (const reservedPath of reserved.keys()) {
    need(!affected.some(target => matches(reservedPath, target)), 'E_TREE_SCENE_PATH_RESERVED');
  }
  for (const entry of plan.entries) {
    const owner = projectTreeTrashCompanionOwner(entry.relativePath);
    need(!reserved.has(projectTreeTrashReservationKey(owner)), 'E_TREE_SCENE_PATH_RESERVED');
  }
}

// Reserved occupants are external to an otherwise complete unchanged roster.
// They are neither inventoried content nor replaceable transaction resources.
export function unclaimedTreeReservationLeaves(plan) {
  const before = JSON.parse(plan.beforeManifestText);
  const after = JSON.parse(plan.manifestText);
  if (before.projectId !== plan.projectId || after.projectId !== plan.projectId) return new Set();
  const initial = readProjectTreeTrashReservations(before.treeIdentity);
  if (initial.size === 0) return new Set();
  const final = readProjectTreeTrashReservations(after.treeIdentity);
  const affected = treeCohortAffectedPaths(plan);
  const claimed = new Set([...plan.entries, ...plan.directories]
    .map(entry => projectTreeTrashReservationKey(projectTreeTrashCompanionOwner(entry.relativePath))));
  return new Set([...initial].flatMap(([key, value]) => {
    const retained = final.get(key);
    if (retained?.nodeId !== value.nodeId || JSON.stringify(retained.marker) !== JSON.stringify(value.marker)
      || claimed.has(key) || affected.some(target => matches(key, target))) return [];
    return [value.marker.relativePath];
  }));
}

export function validateProjectTreeCohort(plan) {
  need(plan?.mode === TREE_COHORT_MODE, 'E_TREE_COHORT_MODE');
  if (plan.kind === LEGACY_SCENE_CREATE_KIND) {
    need(same(planLegacySceneCreate(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH');
    return plan;
  }
  if (plan.kind === 'trash-scene') { need(same(planSceneTrash(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH'); return plan; }
  if (isRetainedSceneMutation(plan.kind)) {
    const replay = plan.kind === RETAINED_SCENE_DELETE_KIND ? planRetainedSceneDelete : planRetainedSceneUndo;
    need(same(replay(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH');
    return plan;
  }
  if (plan.kind === MANUAL_MAP_SCENE_PROMOTION_KIND) {
    need(same(planManualMapScenePromotion(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH');
    return plan;
  }
  if (plan.kind === 'word-generic-import') { need(same(planProjectDocxImportCohort(plan.input),plan),'E_TREE_COHORT_PLAN_MISMATCH'); return plan; }
  // Structural equality avoids canonical-string copies for ordinary JSON. The
  // complete old comparison preserves canonical -0 and prototype semantics.
  if (plan.kind === 'word-mixed-return') { const regenerated=planProjectMixedWordReturnCohort(plan.input); need(isDeepStrictEqual(regenerated,plan)||same(regenerated,plan),'E_TREE_COHORT_PLAN_MISMATCH'); return plan; }
  if (plan.kind === 'story-bodies') { need(same(planProjectStoryBodyCohort(plan.input),plan),'E_TREE_COHORT_PLAN_MISMATCH'); return plan; }
  if (plan.kind === 'undo') {
    const regenerated = planProjectTreeUndo(plan.input); need(same(regenerated, plan), 'E_TREE_COHORT_PLAN_MISMATCH');
  } else need(same(planProjectTreeCohort(plan.input), plan), 'E_TREE_COHORT_PLAN_MISMATCH');
  return plan;
}

export function planProjectTreeUndo(input) {
  const { receipt, retainedPacket: packet } = input;
  need(receipt?.projectId === input.projectId && packet?.projectId === input.projectId
    && !isRetainedSceneMutation(receipt.kind)
    && !['undo','word-mixed-return','word-generic-import',LEGACY_SCENE_CREATE_KIND].includes(receipt.kind) && receipt.transactionId === input.lastMutation
    && receipt.treeRevision === input.expectedTreeRevision, 'E_TREE_UNDO_UNAVAILABLE');
  need(packet.plan?.kind !== 'undo' && packet.transactionId === receipt.transactionId
    && sha(stable(packet)) === receipt.packetDigest, 'E_TREE_UNDO_PACKET');
  const original = validateProjectTreeCohort(packet.plan);
  need(original.kind !== LEGACY_SCENE_CREATE_KIND && !isRetainedSceneMutation(original.kind), 'E_TREE_UNDO_UNAVAILABLE');
  need(input.currentManifestText === original.manifestText, 'E_TREE_UNDO_CAS');
  if (original.kind === 'trash-scene') {
    const target = original.entries.find(entry => entry.role === 'trashScene');
    need(hasExactTrashFields(input, 'currentInventory,currentManifestText,expectedTreeRevision,lastMutation,operationId,projectId,receipt,retainedPacket')
      && typeof input.operationId === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(input.operationId)
      && hasExactTrashFields(receipt, 'kind,packetDigest,projectId,schemaVersion,transactionId,treeRevision')
      && receipt.schemaVersion === 'yalken.project-transaction.tree-receipt.v1'
      && receipt.kind === 'trash-scene' && receipt.treeRevision === original.expectedTreeRevision + 1
      && same(packet.entries, original.entries)
      && same(input.currentInventory, [{ relativePath: target.relativePath, role: 'trashScene', contentBase64: target.afterBase64 }]),
    'E_TREE_UNDO_CAS');
  } else {
    const current = validateInventory(input.currentInventory);
    for (const entry of packet.entries.filter(x => !['notes', 'comments'].includes(x.role))) need((current.get(entry.relativePath)?.contentBase64 ?? null) === entry.afterBase64, 'E_TREE_UNDO_CAS');
    for (const dir of original.directories) need((current.get(dir.relativePath)?.role === 'directory') === dir.after, 'E_TREE_UNDO_CAS');
  }
  const inverse = { mode: TREE_COHORT_MODE, projectId: input.projectId, operationId: input.operationId,
    expectedTreeRevision: input.expectedTreeRevision, kind: 'undo', changed: true, code: 'TREE_COHORT_READY',
    beforeManifestText: original.manifestText, manifestText: original.beforeManifestText,
    entries: packet.entries.map(x => ({ ...x, beforeBase64: x.afterBase64, afterBase64: x.beforeBase64 })),
    directories: original.directories.map(x => ({ ...x, before: x.after, after: x.before })),
    affectedScenes: original.affectedScenes.map(x => ({ from: x.to, to: x.from, copy: false, removedCopy: x.copy })),
    pathBindings: original.pathBindings.map(x => ({ nodeId: x.newNodeId, newNodeId: x.nodeId, fromRelativePath: x.toRelativePath, toRelativePath: x.fromRelativePath, copy: false, removedCopy: x.copy })),
    identityMap: { nodes: Object.fromEntries(Object.entries(original.identityMap.nodes).map(([a,b])=>[b,a])), scenes: {}, notes: {}, bookmarks: {}, threads: {}, messages: {} },
    input: clone(input) };
  if (original.kind === MANUAL_MAP_SCENE_PROMOTION_KIND) inverse.removedNodeIds = original.createdNodeIds;
  if (original.scenePartitions) {
    inverse.scenePartitions = original.scenePartitions.map(p => ({ sourceNodeId: p.targetNodeId,
      sourceRelativePath: p.targetRelativePath, rootFrom: p.targetRootFrom,
      rootTo: p.targetRootFrom + p.rootTo - p.rootFrom, targetNodeId: p.sourceNodeId,
      targetRelativePath: p.sourceRelativePath, targetRootFrom: p.rootFrom,
      leafFrom: p.targetLeafFrom, leafTo: p.targetLeafFrom + p.leafTo - p.leafFrom, targetLeafFrom: p.leafFrom }));
    inverse.scenePublications = [...new Set(original.scenePartitions.map(p => p.targetNodeId))].map(id => {
      const p = inverse.scenePartitions.find(row => row.sourceNodeId === id);
      const before = inverse.entries.find(e => e.role === 'scene' && e.relativePath === p.sourceRelativePath);
      const after = inverse.entries.find(e => e.role === 'scene' && e.relativePath === p.targetRelativePath);
      need(before?.beforeBase64 !== null && after?.afterBase64 !== null, 'E_TREE_UNDO_PACKET');
      return { beforeNodeId: id, afterNodeId: p.targetNodeId, fromRelativePath: p.sourceRelativePath,
        toRelativePath: p.targetRelativePath, beforeContent: text(before.beforeBase64), afterContent: text(after.afterBase64), kind: `undo-${original.kind}` };
    });
    inverse.createdNodeIds = original.removedNodeIds;
    inverse.removedNodeIds = original.createdNodeIds;
    inverse.sceneReceiptSources = []; // Exact original receipts are restored, never regenerated.
  }
  inverse.planDigest = sha(stable(inverse));
  need(Buffer.byteLength(stable(inverse)) <= TREE_COHORT_LIMITS.bytes, 'E_TREE_COHORT_BUDGET');
  return frozen(inverse);
}

export const projectTreeCohortDigest = value => sha(stable(value));
