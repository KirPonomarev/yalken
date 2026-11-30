const { buildDocxParagraphMarkTypographyXml } = require('./docxInlineTypography.js');
const { buildDocxWordParagraphLayoutXml, buildDocxWordParagraphSpacingXml } = require('./docxPendingRevisions.js');
const { buildDocxWordLanguageXml } = require('./docxInlineTypography.js');
'use strict';

const crypto = require('node:crypto');
const { buildMediaPackage, mergeMediaParts, mergeMediaTypes } = require('./docxMedia.js');
const { buildDocxRunContentXml, segmentDocxTextForSerialization, escapeXml } = require('./docxTextXml.js');
const manuscriptModel = require('../../core/word-manuscript-notes-v1.cjs');
const referenceTypography = require('../../core/word-note-reference-typography-v1.cjs');
const { renderTableParagraphs } = require('../../io/documentTables.js');

const DOCUMENT_NOTES_SCHEMA = 'yalken.rtk.word.document-notes.v1';
// Owned transport fallback, not canonical manuscript typography. Only closed
// book and fresh editable single-scene exports use it; authored properties remain direct.
const BOOK_NOTE_EMISSION_V2 = { schemaVersion: 2, fontSize: '12pt', fontFamily: 'Times New Roman',
  wordLanguage: { val: 'en-US', eastAsia: 'en-US', bidi: 'en-US' },
  paragraphSpacing: { before: 0, after: 0, line: 240, lineRule: 'auto' } };
const BOOK_NOTE_EMISSION_V3 = { ...BOOK_NOTE_EMISSION_V2, schemaVersion: 3, bodyParagraphDefaults: {
  wordParagraphSpacing: { before: 0, after: 0, line: 240, lineRule: 'auto' },
  wordParagraphMarkLanguage: { val: 'en-US', eastAsia: 'en-US', bidi: 'en-US' } } };
const MAX_NOTES = 256;
const MAX_TEXT_BYTES = 1024 * 1024;
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : plain(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const demand = (ok, code) => { if (!ok) throw new Error(code); };
const clone = value => JSON.parse(JSON.stringify(value));
const boundary = (text, offset) => Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length
  && !(offset > 0 && offset < text.length && /[\uD800-\uDBFF]/u.test(text[offset - 1]) && /[\uDC00-\uDFFF]/u.test(text[offset]));

function normalizeDocumentNoteSelections(value) {
  if (value === undefined) return [];
  demand(Array.isArray(value) && value.length <= MAX_NOTES, 'DOCX_NOTES_SELECTION_INVALID');
  const seen = new Set();
  return value.map(item => {
    demand(plain(item) && Object.keys(item).sort().join(',') === 'kind,noteId'
      && typeof item.noteId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/u.test(item.noteId)
      && ['footnote', 'endnote'].includes(item.kind) && !seen.has(item.noteId), 'DOCX_NOTES_SELECTION_INVALID');
    seen.add(item.noteId);
    return { noteId: item.noteId, kind: item.kind };
  });
}

function notesStateDigest(document) { return sha(stable(document)); }

function resolveNoteAnchor(note, blocks) {
  if (note.manuscript) {
    const value = manuscriptModel.validateManuscriptPayload(note.manuscript);
    const candidates = blocks.filter(block => block.sceneId === value.reference.sceneId);
    const text = candidates.map(block => block.text).join('\n');
    demand(candidates.length && sha(text) === value.reference.sourceTextSha256
      && boundary(text, value.reference.offsetUtf16), 'DOCX_NOTE_ANCHOR_STALE');
    let start = 0;
    for (const block of candidates) {
      if (value.reference.offsetUtf16 <= start + block.text.length) {
        return { block, offsetUtf16: value.reference.offsetUtf16 - start };
      }
      start += block.text.length + 1;
    }
    throw Error('DOCX_NOTE_ANCHOR_STALE');
  }
  demand(['inbox', 'project', 'manuscript', 'scene', 'selection'].includes(note.scope), 'DOCX_NOTE_SCOPE_INVALID');
  let candidates = blocks;
  if (['scene', 'selection'].includes(note.scope)) {
    demand(plain(note.attachment) && typeof note.attachment.sceneId === 'string' && note.attachment.sceneId,
      'DOCX_NOTE_SCENE_REQUIRED');
    candidates = blocks.filter(block => block.sceneId === note.attachment.sceneId);
  }
  demand(candidates.length > 0, 'DOCX_NOTE_SCENE_MISSING');
  if (note.scope !== 'selection') return { block: candidates[0], offsetUtf16: 0 };
  const anchor = note.attachment.anchor;
  demand(plain(anchor) && anchor.kind === 'text-range' && Number.isSafeInteger(anchor.start)
    && Number.isSafeInteger(anchor.end) && anchor.start >= 0 && anchor.end > anchor.start
    && typeof anchor.quoteHash === 'string' && /^[a-f0-9]{64}$/u.test(anchor.quoteHash), 'DOCX_NOTE_ANCHOR_INVALID');
  let start = 0;
  for (const block of candidates) {
    const end = start + block.text.length;
    if (anchor.start >= start && anchor.end <= end) {
      const a = anchor.start - start, b = anchor.end - start;
      demand(boundary(block.text, a) && boundary(block.text, b)
        && sha(block.text.slice(a, b)) === anchor.quoteHash, 'DOCX_NOTE_ANCHOR_STALE');
      return { block, offsetUtf16: b };
    }
    start = end + 1;
  }
  throw Object.defineProperty(new Error('DOCX_NOTE_ANCHOR_UNSUPPORTED_OR_STALE'), 'diagnosticId', {
    value: 'YD1-f0138ba8a81e9d88dc55b0b87cdad80f',
  });
}

function buildCanonicalNotesExport(document, selectionsRaw, blocks, projectId, options = {}) {
  const selections = normalizeDocumentNoteSelections(selectionsRaw);
  const selected = new Set(selections.map(item => item.noteId));
  for (const note of document?.notes || []) {
    if (note.manuscript && !note.deleted && blocks.some(block => block.sceneId === note.manuscript.reference?.sceneId)
      && !selected.has(note.id)) selections.push({ noteId: note.id, kind: note.manuscript.kind });
  }
  if (!selections.length && !(options.editableReturn === true && document)) return null;
  demand(plain(document) && document.schemaVersion === 1 && document.projectId === projectId
    && Array.isArray(document.notes), 'DOCX_NOTES_STATE_INVALID');
  manuscriptModel.validateManuscriptDocument(document, projectId);
  const byId = new Map();
  for (const note of document.notes) {
    demand(plain(note) && typeof note.id === 'string' && !byId.has(note.id), 'DOCX_NOTES_STATE_INVALID');
    byId.set(note.id, note);
  }
  let textBytes = 0;
  const sourceBindings = selections.map(({ noteId, kind }, selectionOrdinal) => {
    const note = byId.get(noteId);
    demand(note && note.deleted !== true && note.tombstone !== true, 'DOCX_NOTE_SELECTED_SOURCE_MISSING');
    demand(typeof note.title === 'string' && note.title.length <= 512
      && typeof note.body === 'string' && note.body.length <= 200000, 'DOCX_NOTE_TEXT_INVALID');
    for (const value of [note.title, note.body]) {
      segmentDocxTextForSerialization(value);
      demand(!value.includes('\r') && !value.includes('\f'), 'DOCX_NOTE_TEXT_NON_CANONICAL');
      textBytes += Buffer.byteLength(value, 'utf8');
    }
    demand(textBytes <= MAX_TEXT_BYTES, 'DOCX_NOTES_TEXT_BUDGET');
    const { block, offsetUtf16 } = resolveNoteAnchor(note, blocks);
    if (note.manuscript) demand(kind === note.manuscript.kind, 'DOCX_NOTE_KIND_MISMATCH');
    const richBody = note.manuscript ? manuscriptModel.validateNoteBody(note.manuscript.body).body : null;
    return { noteId, kind, selectionOrdinal, scope: note.scope, attachment: clone(note.attachment || {}),
      sceneId: block.sceneId, blockId: block.blockId, documentParagraphIndex: block.documentParagraphIndex,
      offsetUtf16, blockTextSha256: sha(block.text),
      ...(note.manuscript?.referenceTypography ? { referenceTypography: referenceTypography.validate(note.manuscript.referenceTypography) } : {}),
      paragraphs: richBody ? manuscriptModel.validateNoteBody(richBody).paragraphs.map(({ paragraph }) => (paragraph.content || []).map(node => node.type === 'hardBreak' ? '\n' : node.text).join('')) : [note.title, note.body],
      ...(richBody ? { richBody, ...(options.editableReturn === true ? { transportIdentity: `_YALKEN_NOTE_${sha(projectId + "\n" + noteId).slice(0, 24)}` } : {}) } : {}) };
  }).sort((a, b) => a.documentParagraphIndex - b.documentParagraphIndex || a.offsetUtf16 - b.offsetUtf16
    || a.selectionOrdinal - b.selectionOrdinal);
  const ordinalByKind = { footnote: 0, endnote: 0 };
  const notes = sourceBindings.map(binding => ({ kind: binding.kind, paragraphIndex: binding.documentParagraphIndex,
    offsetUtf16: binding.offsetUtf16, paragraphs: [...binding.paragraphs] }));
  sourceBindings.forEach(binding => { binding.nativeId = String(++ordinalByKind[binding.kind]); });
  return { schemaVersion: DOCUMENT_NOTES_SCHEMA, projectId, selections, stateDigest: notesStateDigest(document),
    ...(options.pinnedSingleSceneNoteProfile === true && options.editableReturn === true && sourceBindings.length
      ? { breakEmission: clone(BOOK_NOTE_EMISSION_V2) }
      : options.closedBookBreakEmission === true && sourceBindings.length ? { breakEmission: options.pinnedBookNoteProfile === true
        ? clone(BOOK_NOTE_EMISSION_V3) : clone(BOOK_NOTE_EMISSION_V2) } : {}),
    sourceBindings, notes, protectedDigest: `sha256:${sha(stable({ schemaVersion: DOCUMENT_NOTES_SCHEMA, notes }))}`,
    policy: options.editableReturn === true ? 'MANUSCRIPT_NOTES_EXPLICIT_RETURN_V1' : 'EXPLICIT_SELECTION_NATIVE_NOTES_SIGNED_READ_ONLY_RETURN_V1' };
}

function noteMarkersForBlock(projection, block) {
  const markers = new Map();
  for (const binding of projection?.sourceBindings || []) {
    if (binding.blockId !== block.blockId) continue;
    demand(binding.sceneId === block.sceneId && binding.blockTextSha256 === sha(block.text)
      && boundary(block.text, binding.offsetUtf16), 'DOCX_NOTE_ANCHOR_STALE');
    const style = binding.kind === 'footnote' ? 'FootnoteReference' : 'EndnoteReference';
    const typography = binding.referenceTypography === undefined ? null : referenceTypography.validate(binding.referenceTypography);
    const fonts = typography?.fontSlots ? `<w:rFonts${Object.entries(typography.fontSlots).map(([key, value]) => ` w:${key}="${escapeXml(value)}"`).join('')}/>` : '';
    const language = buildDocxWordLanguageXml(typography?.wordLanguage);
    const xml = `<w:r><w:rPr><w:rStyle w:val="${style}"/>${fonts}${language}</w:rPr><w:${binding.kind}Reference w:id="${binding.nativeId}"/></w:r>`;
    markers.set(binding.offsetUtf16, (markers.get(binding.offsetUtf16) || '') + xml);
  }
  return markers;
}

function notePackageParts(projection, { firstNumId = 1 } = {}) {
  if (!projection) return { entries: [], contentTypes: '', relationships: '', numberings: [], mediaParts: [], mediaTypes: '', stylesXml: '' };
  demand(projection.schemaVersion === DOCUMENT_NOTES_SCHEMA, 'DOCX_NOTES_EXPORT_SCHEMA_INVALID');
  const pinned = [2, 3].includes(projection.breakEmission?.schemaVersion);
  if (Object.hasOwn(projection, 'breakEmission')) demand(stable(projection.breakEmission) === stable(BOOK_NOTE_EMISSION_V3)
    || stable(projection.breakEmission) === stable(BOOK_NOTE_EMISSION_V2)
    || stable(projection.breakEmission) === stable({ schemaVersion: 1, fontSize: '12pt' }), 'DOCX_NOTE_EMISSION_INVALID');
  const entries = [], types = [], relationships = [], numberings = [], mediaParts = [], mediaTypes = [], styles = [];
  demand(Number.isSafeInteger(firstNumId) && firstNumId > 0 && firstNumId <= 2147483647, 'DOCX_NOTE_NUMBERING_ID');
  let nextNumId = firstNumId;
  for (const kind of ['footnote', 'endnote']) {
    const bindings = projection.sourceBindings.filter(binding => binding.kind === kind);
    if (!bindings.length) continue;
    const style = kind === 'footnote' ? 'Footnote' : 'Endnote';
    // Pin paragraph inheritance as well as text runs: macOS Word can remove
    // break rPr on save. A per-run fallback alone does not survive that rewrite.
    const profileRun = pinned ? require('./docxMinBuilder.js').buildDocxMarkedRunXml({ text: 'x',
      marks: [{ type: 'textStyle', attrs: { fontFamily: BOOK_NOTE_EMISSION_V2.fontFamily,
        fontSize: BOOK_NOTE_EMISSION_V2.fontSize, wordLanguage: BOOK_NOTE_EMISSION_V2.wordLanguage } }] }, true, true) : '';
    const profile = pinned ? `<w:pPr><w:jc w:val="left"/>${buildDocxWordParagraphSpacingXml(BOOK_NOTE_EMISSION_V2.paragraphSpacing)}</w:pPr>`
      + profileRun.match(/^<w:r>(<w:rPr>[\s\S]*?<\/w:rPr>)/u)[1] : '';
    styles.push(`<w:style w:type="paragraph" w:styleId="${style}Text"><w:name w:val="${style} Text"/>${profile}</w:style>`,
      `<w:style w:type="character" w:styleId="${style}Reference"><w:name w:val="${style} Reference"/></w:style>`);
    const links = new Map();
    const media = buildMediaPackage({ type: 'doc', content: bindings.flatMap(binding => binding.richBody?.content || []) },
      { firstPlacementId: kind === 'footnote' ? 1000000 : 2000000 });
    mediaParts.push(...media.parts); mediaTypes.push(media.contentTypes);
    const separator = `<w:${kind} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${kind}>`
      + `<w:${kind} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${kind}>`;
    const body = bindings.map(binding => {
      const rows = binding.richBody ? manuscriptModel.validateNoteBody(binding.richBody).paragraphs : [];
      const ids = new Map();
      for (const { list } of rows) {
        if (!list || ids.has(list.numId)) continue;
        demand(nextNumId <= 2147483647, 'DOCX_NOTE_NUMBERING_ID');
        ids.set(list.numId, nextNumId);
        numberings.push({ ...list, numId: nextNumId++ });
      }
      return `<w:${kind} w:id="${binding.nativeId}">${renderTableParagraphs(binding.paragraphs, (_value, index) => rows[index]?.table, (value, index) => {
      const { paragraph, list } = rows[index] || {};
      const numPr = list ? `<w:numPr><w:ilvl w:val="${list.level}"/><w:numId w:val="${ids.get(list.numId)}"/></w:numPr>` : '';
      const runs = paragraph ? (paragraph.content || []).map(node => {
        if (node.type === 'image') return media.drawing(node.attrs);
        const xml = node.type === 'hardBreak' && node.attrs===undefined && node.marks===undefined
          ? '<w:r><w:br/></w:r>' : require('./docxMinBuilder.js').buildDocxMarkedRunXml(node.type === 'hardBreak'
            ? { text: '\n', marks: node.marks, wordBreakType: node.attrs?.wordBreakType } : node, true, true);
        const href = node.marks?.find(mark => mark.type === 'link')?.attrs?.href;
        if (!href) return xml;
        if (!links.has(href)) links.set(href, `noteLink${links.size + 1}`);
        return `<w:hyperlink r:id="${links.get(href)}">${xml}</w:hyperlink>`;
      }).join('') : `<w:r>${buildDocxRunContentXml(value)}</w:r>`;
      const align = paragraph?.attrs?.textAlign;
      const spacing = buildDocxWordParagraphSpacingXml(paragraph?.attrs?.wordParagraphSpacing)+buildDocxWordParagraphLayoutXml(paragraph?.attrs);
      const language = buildDocxParagraphMarkTypographyXml(paragraph?.attrs?.wordParagraphMarkTypography)+buildDocxWordLanguageXml(paragraph?.attrs?.wordParagraphMarkLanguage);
      return `<w:p><w:pPr><w:pStyle w:val="${style}Text"/>${numPr}${align ? `<w:jc w:val="${align === 'justify' ? 'both' : align}"/>` : ''}${spacing}${language ? `<w:rPr>${language}</w:rPr>` : ''}</w:pPr>${index === 0 ? `<w:r><w:rPr><w:rStyle w:val="${style}Reference"/></w:rPr><w:${kind}Ref/></w:r>` : ''}${index === 0 && binding.transportIdentity ? `<w:bookmarkStart w:id="${100000 + binding.selectionOrdinal}" w:name="${binding.transportIdentity}"/><w:bookmarkEnd w:id="${100000 + binding.selectionOrdinal}"/>` : ''}${runs}</w:p>`;
    })}</w:${kind}>`; }).join('');
    const name = `${kind}s.xml`;
    entries.push({ name: `word/${name}`, data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${kind}s xmlns:w="${W_NS}" xmlns:r="${REL_NS.slice(0, -1)}">${separator}${body}</w:${kind}s>` });
    if (links.size || media.relationships) entries.push({ name: `word/_rels/${name}.rels`, data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${[...links].map(([href, id]) => `<Relationship Id="${id}" Type="${REL_NS}hyperlink" Target="${escapeXml(href)}" TargetMode="External"/>`).join('')}${media.relationships}</Relationships>` });
    types.push(`<Override PartName="/word/${name}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}s+xml"/>`);
    relationships.push(`<Relationship Id="rIdYalken${style}s" Type="${REL_NS}${kind}s" Target="${name}"/>`);
  }
  return { entries, contentTypes: types.join(''), relationships: relationships.join(''), numberings, mediaParts: mergeMediaParts(mediaParts), mediaTypes: mergeMediaTypes(...mediaTypes), stylesXml: styles.join('') };
}

function validateDocumentNotesReturn({ expected, returned, signedDigest } = {}) {
  if (!expected) return { ok: !returned?.notes?.length && !signedDigest, applicable: false,
    status: 'DOCUMENT_NOTES_NOT_APPLICABLE', mismatches: returned?.notes?.length || signedDigest ? ['unexpectedNotes'] : [] };
  const mismatches = [];
  if (!returned && expected.notes.length === 0 && signedDigest === expected.protectedDigest) return { ok: true, applicable: true, status: 'VERIFIED_PROTECTED_DOCUMENT_NOTES', mismatches,
    proof: { authority: 'ADVISORY_ONLY_NO_CANONICAL_NOTE_WRITE', protectedDigest: expected.protectedDigest, notes: [], sourceBindings: [], policy: expected.policy } };
  if (returned?.schemaVersion !== DOCUMENT_NOTES_SCHEMA) mismatches.push('schemaVersion');
  if (stable(returned?.notes || []) !== stable(expected.notes)) mismatches.push('notes');
  if (returned?.protectedDigest !== expected.protectedDigest) mismatches.push('protectedDigest');
  if (signedDigest !== expected.protectedDigest) mismatches.push('signedDigest');
  for (const [index, binding] of (expected.sourceBindings || []).entries()) if (binding.referenceTypography !== undefined) {
    try {
      if (stable(referenceTypography.validate(binding.referenceTypography)) !== stable(referenceTypography.validate(returned?.references?.[index]?.referenceTypography))) mismatches.push('referenceTypography');
    } catch { mismatches.push('referenceTypography'); }
  }
  return { ok: mismatches.length === 0, applicable: true,
    status: mismatches.length ? 'DOCUMENT_NOTES_MISMATCH' : 'VERIFIED_PROTECTED_DOCUMENT_NOTES', mismatches,
    ...(mismatches.length ? {} : { proof: { schemaVersion: DOCUMENT_NOTES_SCHEMA,
      authority: 'ADVISORY_ONLY_NO_CANONICAL_NOTE_WRITE', protectedDigest: expected.protectedDigest,
      notes: clone(expected.notes), sourceBindings: clone(expected.sourceBindings), policy: expected.policy,
      lossLedger: clone(returned.lossLedger || {}) } }) };
}

module.exports = { DOCUMENT_NOTES_SCHEMA, normalizeDocumentNoteSelections, notesStateDigest,
  buildCanonicalNotesExport, noteMarkersForBlock, notePackageParts, validateDocumentNotesReturn };
