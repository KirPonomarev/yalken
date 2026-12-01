import crypto from 'node:crypto';

export const PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION = 'project-search-read-model.v1';
export const PROJECT_SEARCH_MAX_QUERY_LENGTH = 256;
export const PROJECT_SEARCH_MAX_RESULTS = 100;
export const PROJECT_SEARCH_MAX_PREVIEW_CONTEXT = 56;

const MAX_SOURCE_TEXT_LENGTH = 262144;
const leadingWordCharacter = /^[\p{L}\p{M}\p{N}_]/u;

const previewSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

const VALID_SCOPES = new Set([
  'project',
  'manuscript',
  'current',
  'selected',
  'structure',
  'notes',
  'annotations',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSearchText(value) {
  return typeof value === 'string' ? value.replaceAll('\r\n', '\n').replaceAll('\r', '\n') : '';
}

function normalizeOptionalString(value, maxLength = 512) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function normalizeBoolean(value) {
  return value === true;
}

function normalizeResultLimit(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 50;
  return Math.max(1, Math.min(PROJECT_SEARCH_MAX_RESULTS, Math.floor(number)));
}

function stableHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function resultIdFor(parts) {
  return `search-result-${stableHash(parts).slice(0, 32)}`;
}

export function normalizeProjectSearchOptions(options = {}) {
  const source = isPlainObject(options) ? options : {};
  const query = normalizeOptionalString(source.query, PROJECT_SEARCH_MAX_QUERY_LENGTH);
  const scopeInput = normalizeOptionalString(source.scope, 64).toLowerCase();
  const scope = VALID_SCOPES.has(scopeInput) ? scopeInput : 'project';
  return {
    query,
    scope,
    caseSensitive: normalizeBoolean(source.caseSensitive),
    wholeWord: normalizeBoolean(source.wholeWord),
    limit: normalizeResultLimit(source.limit),
    activeNodeId: normalizeOptionalString(source.activeNodeId, 128),
    scopeNodeId: normalizeOptionalString(source.scopeNodeId, 128),
    selectedNodeIds: Array.isArray(source.selectedNodeIds)
      ? source.selectedNodeIds
        .map((value) => normalizeOptionalString(value, 128))
        .filter(Boolean)
        .slice(0, 100)
      : [],
  };
}

function normalizeSearchSource(source = {}, index = 0) {
  const value = isPlainObject(source) ? source : {};
  const type = normalizeOptionalString(value.type, 64) || 'document';
  const sourceId = normalizeOptionalString(value.sourceId || value.nodeId || value.noteId || value.annotationId, 128)
    || `source-${index}`;
  const sourceText = normalizeSearchText(value.text);
  return {
    type,
    sourceId,
    nodeId: normalizeOptionalString(value.nodeId, 128),
    noteId: normalizeOptionalString(value.noteId, 128),
    annotationId: normalizeOptionalString(value.annotationId, 128),
    kind: normalizeOptionalString(value.kind, 64),
    title: normalizeOptionalString(value.title, 256) || 'Без названия',
    scope: normalizeOptionalString(value.scope, 64) || type,
    contentHash: normalizeOptionalString(value.contentHash, 128),
    field: normalizeOptionalString(value.field, 64) || 'body',
    text: sourceText.slice(0, MAX_SOURCE_TEXT_LENGTH),
    sourceText,
    sourceTextTruncated: sourceText.length > MAX_SOURCE_TEXT_LENGTH,
  };
}

function wholeWordMatches(text, from, to) {
  // A neighboring code point can occupy two UTF-16 units.
  const before = text.slice(Math.max(0, from - 2), from);
  const after = text.slice(to, to + 2);
  return !/[\p{L}\p{M}\p{N}_]$/u.test(before) && !leadingWordCharacter.test(after);
}

// Only the first non-ignorable code point can settle the right context of Σ.
function hasFollowingCasedCharacter(text, offset) {
  while (offset < text.length) {
    const character = String.fromCodePoint(text.codePointAt(offset));
    if (!/\p{Case_Ignorable}/u.test(character)) return /\p{Cased}/u.test(character);
    offset += character.length;
  }
  return false;
}

// Lowercasing in Lithuanian distinguishes canonical combining class 230
// (above) from a starter and from every other nonzero class. Use the same
// native casing engine as the matcher rather than keeping a separate table.
function firstLowercaseContextMark(text, offset) {
  while (offset < text.length) {
    const character = String.fromCodePoint(text.codePointAt(offset));
    if (character.charCodeAt(0) < 0x300
      || !('J' + character + '\u0301').toLocaleLowerCase('lt').startsWith('j\u0307')) return '';
    if (('J' + character).toLocaleLowerCase('lt').startsWith('j\u0307')) {
      return character === '\u0307' ? character : '\u0301';
    }
    offset += character.length;
  }
  return '';
}

function foldSearchPrefix(text, sourceText) {
  if (text.length === sourceText.length) {
    const haystack = text.toLocaleLowerCase();
    return { haystack, baseLength: haystack.length, insertedDot: -1 };
  }

  // Read a split code point from the original text for context, but keep the
  // original searchable UTF-16 window, including its retained code unit.
  const contextStart = sourceText.codePointAt(text.length - 1) > 0xffff
    ? text.length - 1 : text.length;
  const retainedUnit = text.slice(contextStart);
  let prefix = text.slice(0, contextStart);
  const sigma = prefix.lastIndexOf('Σ');
  if (sigma >= 0 && /^\p{Case_Ignorable}*$/u.test(prefix.slice(sigma + 1))
    && hasFollowingCasedCharacter(sourceText, contextStart)) {
    prefix = prefix.slice(0, sigma) + 'σ' + prefix.slice(sigma + 1);
  }

  const folded = prefix.toLocaleLowerCase();
  const baseLength = folded.length + retainedUnit.length;
  if (/[IJĮ]/u.test(prefix)) {
    const lithuanian = 'J\u0301'.toLocaleLowerCase() === 'j\u0307\u0301';
    const turkic = !lithuanian && 'I\u0307'.toLocaleLowerCase() === 'i';
    if (lithuanian || turkic) {
      const mark = firstLowercaseContextMark(sourceText, contextStart);
      if (lithuanian && mark) {
        const adjusted = (prefix + '\u0301').toLocaleLowerCase().slice(0, -1);
        if (adjusted.length !== folded.length) {
          // More_Above can add one dot to the last base character. Map it
          // to that retained character instead of borrowing a source unit.
          let insertedDot = 0;
          while (insertedDot < folded.length && folded[insertedDot] === adjusted[insertedDot]) insertedDot += 1;
          return { haystack: adjusted + retainedUnit, baseLength, insertedDot };
        }
      } else if (turkic && mark === '\u0307') {
        // Before_Dot changes I to i without changing its width. After_I
        // may remove the synthetic dot, so clip to the original fold width.
        const adjusted = (prefix + mark).toLocaleLowerCase().slice(0, folded.length);
        return { haystack: adjusted + retainedUnit, baseLength, insertedDot: -1 };
      }
    }
  }
  return { haystack: folded + retainedUnit, baseLength, insertedDot: -1 };
}

function buildFoldedRangeMapper(text, foldedLength) {
  const starts = new Uint32Array(foldedLength);
  const ends = new Uint32Array(foldedLength);
  let foldedOffset = 0;

  function setSpan(from, to, foldedFrom, foldedTo) {
    starts.fill(from, foldedFrom, foldedTo);
    ends.fill(to, foldedFrom, foldedTo);
  }

  function mapCharacters(characters, from) {
    for (const character of characters) {
      const to = from + character.length;
      const nextOffset = foldedOffset + character.toLocaleLowerCase().length;
      setSpan(from, to, foldedOffset, nextOffset);
      foldedOffset = nextOffset;
      from = to;
    }
  }

  function mapContextualSegment(segment, index, folded, widthChange) {
    const dotAbove = '\u0307';
    let sourceEnd = segment.length;
    let targetEnd = folded.length;
    let removedDotEnd = 0;

    // Align from the end to preserve original spans when casing inserts or
    // removes a dot above next to another dot. Other characters keep their spans.
    for (const character of Array.from(segment).reverse()) {
      const from = sourceEnd - character.length;
      const lower = character.toLocaleLowerCase();
      let targetWidth = lower.length;
      if (!folded.endsWith(lower, targetEnd)) {
        if (widthChange < 0 && character === dotAbove) {
          removedDotEnd = sourceEnd;
          widthChange += 1;
          sourceEnd = from;
          continue;
        }
        if (widthChange > 0 && folded[targetEnd - 1] === dotAbove && folded.endsWith(lower, targetEnd - 1)) {
          targetWidth += 1;
          widthChange -= 1;
        }
      }
      // Turkish and Azerbaijani lowercase consume the dot together with I.
      const consumesDot = removedDotEnd > 0 && character === 'I';
      const to = consumesDot ? removedDotEnd : sourceEnd;
      const targetFrom = targetEnd - targetWidth;
      setSpan(index + from, index + to, foldedOffset + targetFrom, foldedOffset + targetEnd);
      if (consumesDot) removedDotEnd = 0;
      sourceEnd = from;
      targetEnd = targetFrom;
    }
    foldedOffset += folded.length;
  }

  mapCharacters(text, 0);
  if (foldedOffset !== foldedLength) {
    foldedOffset = 0;
    for (const { segment, index } of new Intl.Segmenter().segment(text)) {
      const start = foldedOffset;
      const folded = segment.toLocaleLowerCase();
      mapCharacters(segment, index);
      const widthChange = start + folded.length - foldedOffset;
      if (widthChange !== 0) {
        foldedOffset = start;
        mapContextualSegment(segment, index, folded, widthChange);
      }
    }
  }

  return ({ from, to }) => {
    let sourceFrom = starts[from];
    let sourceTo = ends[from];
    for (let offset = from + 1; offset < to; offset += 1) {
      sourceFrom = Math.min(sourceFrom, starts[offset]);
      sourceTo = Math.max(sourceTo, ends[offset]);
    }
    return { from: sourceFrom, to: sourceTo };
  };
}

function findMatches(source, query, options) {
  if (!query) return [];
  const { text, sourceText, sourceTextTruncated } = source;
  const { haystack, baseLength, insertedDot } = options.caseSensitive
    ? { haystack: text, baseLength: text.length, insertedDot: -1 }
    : foldSearchPrefix(text, sourceText);
  const needle = options.caseSensitive ? query : query.toLocaleLowerCase();
  const baseOffset = offset => insertedDot >= 0 && offset >= insertedDot ? offset - 1 : offset;
  const matches = [];
  let mapRange;
  let cursor = 0;
  while (cursor <= haystack.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index === -1) break;
    const to = index + needle.length;
    if (!options.wholeWord || wholeWordMatches(haystack, index, to)) {
      const range = { from: baseOffset(index), to: baseOffset(to - 1) + 1 };
      if (baseLength !== text.length) mapRange ??= buildFoldedRangeMapper(text, baseLength);
      const match = mapRange ? mapRange(range) : range;
      const atSourceBoundary = sourceTextTruncated && match.to + 2 > text.length;
      if (!options.wholeWord || !atSourceBoundary
        || !leadingWordCharacter.test(sourceText.slice(match.to, match.to + 2))) {
        matches.push(match);
      }
    }
    cursor = Math.max(to, index + 1);
    if (matches.length >= PROJECT_SEARCH_MAX_RESULTS) break;
  }
  return matches;
}

function collapseWhitespace(text) {
  return String(text || '').replace(/\s+/gu, ' ').trim();
}

function buildPreview(text, match, graphemes) {
  let from = Math.max(0, match.from - PROJECT_SEARCH_MAX_PREVIEW_CONTEXT);
  let to = Math.min(text.length, match.to + PROJECT_SEARCH_MAX_PREVIEW_CONTEXT);
  if (from > 0) {
    const { index, segment } = graphemes.containing(from);
    if (index < from) from = Math.min(match.from, index + segment.length);
  }
  if (to < text.length) {
    const { index } = graphemes.containing(to);
    if (index < to) to = Math.max(match.to, index);
  }
  const prefix = from > 0 ? '...' : '';
  const suffix = to < text.length ? '...' : '';
  const before = text.slice(from, match.from);
  const hit = text.slice(match.from, match.to);
  const after = text.slice(match.to, to);
  return {
    text: `${prefix}${collapseWhitespace(before)}${before ? ' ' : ''}${hit}${after ? ' ' : ''}${collapseWhitespace(after)}${suffix}`,
    matchText: hit,
    from: match.from,
    to: match.to,
  };
}

function resultFromMatch(projectId, source, match, index, graphemes) {
  const sourcePayload = {
    type: source.type,
    sourceId: source.sourceId,
    nodeId: source.nodeId,
    noteId: source.noteId,
    annotationId: source.annotationId,
    kind: source.kind,
    title: source.title,
    scope: source.scope,
    field: source.field,
    contentHash: source.contentHash,
  };
  return {
    id: resultIdFor([projectId, source.sourceId, source.field, match.from, match.to, index]),
    source: sourcePayload,
    title: source.title,
    kind: source.kind || source.type,
    preview: buildPreview(source.text, match, graphemes),
    score: Math.max(1, 1000 - index),
  };
}

export function buildProjectSearchReadModel(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const options = normalizeProjectSearchOptions(source.options);
  const projectId = normalizeOptionalString(source.projectId, 128);
  if (!options.query) {
    return {
      ok: true,
      schemaVersion: PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION,
      projectId,
      state: 'empty',
      options,
      results: [],
      counts: { total: 0, returned: 0, sources: 0 },
      stale: false,
      cancelled: false,
    };
  }

  const documents = Array.isArray(source.sources) ? source.sources : [];
  const results = [];
  let scannedSources = 0;
  let sourceTextTruncated = false;
  for (const rawSource of documents) {
    if (source.signal?.aborted === true) {
      return {
        ok: true,
        schemaVersion: PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION,
        projectId,
        state: 'cancelled',
        options,
        results,
        counts: { total: results.length, returned: results.length, sources: scannedSources },
        stale: true,
        cancelled: true,
      };
    }
    const searchSource = normalizeSearchSource(rawSource, scannedSources);
    scannedSources += 1;
    sourceTextTruncated ||= searchSource.sourceTextTruncated;
    if (!searchSource.text) continue;
    const matches = findMatches(searchSource, options.query, options);
    let graphemes;
    for (const match of matches) {
      if (!graphemes && (match.from > PROJECT_SEARCH_MAX_PREVIEW_CONTEXT
        || match.to + PROJECT_SEARCH_MAX_PREVIEW_CONTEXT < searchSource.text.length)) {
        graphemes = previewSegmenter.segment(searchSource.text);
      }
      results.push(resultFromMatch(projectId, searchSource, match, results.length, graphemes));
      if (results.length >= options.limit) {
        return {
          ok: true,
          schemaVersion: PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION,
          projectId,
          state: 'ready',
          options,
          results,
          counts: { total: results.length, returned: results.length, sources: scannedSources },
          truncated: true,
          sourceTextTruncated,
          stale: false,
          cancelled: false,
        };
      }
    }
  }

  return {
    ok: true,
    schemaVersion: PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION,
    projectId,
    state: results.length > 0 ? 'ready' : 'no-results',
    options,
    results,
    counts: { total: results.length, returned: results.length, sources: scannedSources },
    truncated: false,
    sourceTextTruncated,
    stale: false,
    cancelled: false,
  };
}
