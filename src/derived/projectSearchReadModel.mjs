import crypto from 'node:crypto';

export const PROJECT_SEARCH_READ_MODEL_SCHEMA_VERSION = 'project-search-read-model.v1';
export const PROJECT_SEARCH_MAX_QUERY_LENGTH = 256;
export const PROJECT_SEARCH_MAX_RESULTS = 100;
export const PROJECT_SEARCH_MAX_PREVIEW_CONTEXT = 56;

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

function normalizeText(value, maxLength = 16384) {
  if (typeof value !== 'string') return '';
  const text = value.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return text.length > maxLength ? text.slice(0, maxLength) : text;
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
    text: normalizeText(value.text, 262144),
  };
}

function wholeWordMatches(text, from, to) {
  // A neighboring code point can occupy two UTF-16 units.
  const before = text.slice(Math.max(0, from - 2), from);
  const after = text.slice(to, to + 2);
  return !/[\p{L}\p{M}\p{N}_]$/u.test(before) && !/^[\p{L}\p{M}\p{N}_]/u.test(after);
}

function remapFoldedMatches(text, foldedLength, matches) {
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

  return matches.map(({ from, to }) => {
    let sourceFrom = starts[from];
    let sourceTo = ends[from];
    for (let offset = from + 1; offset < to; offset += 1) {
      sourceFrom = Math.min(sourceFrom, starts[offset]);
      sourceTo = Math.max(sourceTo, ends[offset]);
    }
    return { from: sourceFrom, to: sourceTo };
  });
}

function findMatches(text, query, options) {
  if (!query) return [];
  const haystack = options.caseSensitive ? text : text.toLocaleLowerCase();
  const needle = options.caseSensitive ? query : query.toLocaleLowerCase();
  const matches = [];
  let cursor = 0;
  while (cursor <= haystack.length) {
    const index = haystack.indexOf(needle, cursor);
    if (index === -1) break;
    const to = index + needle.length;
    if (!options.wholeWord || wholeWordMatches(haystack, index, to)) {
      matches.push({ from: index, to });
    }
    cursor = Math.max(to, index + 1);
    if (matches.length >= PROJECT_SEARCH_MAX_RESULTS) break;
  }
  // Match against the whole folded string to retain contextual casing.
  return matches.length && haystack.length !== text.length
    ? remapFoldedMatches(text, haystack.length, matches)
    : matches;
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
    if (!searchSource.text) continue;
    const matches = findMatches(searchSource.text, options.query, options);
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
    stale: false,
    cancelled: false,
  };
}
