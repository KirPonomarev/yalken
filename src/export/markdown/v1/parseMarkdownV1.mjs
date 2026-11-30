import { appendLoss, createLossReport, finalizeLossReport } from './lossReport.mjs';
import { findUnescapedSequence, inlineCodeSpans, pairedAngleOpeners } from './documentIr.mjs';
import {
  createMarkdownTransformError,
  normalizeLimits,
  normalizeMarkdownInput,
} from './types.mjs';

function assertTimeBudget(startMs, limits) {
  if (Date.now() - startMs > limits.maxMillis) {
    throw createMarkdownTransformError('E_MD_LIMIT_TIMEOUT', 'parse_time_budget_exceeded', {
      maxMillis: limits.maxMillis,
    });
  }
}

function assertNodeBudget(nodeCount, limits) {
  if (nodeCount > limits.maxNodes) {
    throw createMarkdownTransformError('E_MD_LIMIT_NODES', 'max_nodes_exceeded', {
      maxNodes: limits.maxNodes,
      nodeCount,
    });
  }
}

function assertInputBudget(markdown, limits) {
  const byteLen = Buffer.byteLength(markdown, 'utf8');
  if (byteLen > limits.maxInputBytes) {
    throw createMarkdownTransformError('E_MD_LIMIT_SIZE', 'max_input_bytes_exceeded', {
      maxInputBytes: limits.maxInputBytes,
      byteLen,
    });
  }
}

function validateUriTarget(target) {
  const trimmed = String(target || '').trim();
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (!schemeMatch) return;
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme === 'javascript' || scheme === 'data') {
    throw createMarkdownTransformError('E_MD_SECURITY_URI_SCHEME_DENIED', 'unsafe_uri_scheme', {
      scheme,
      target: trimmed,
    });
  }
}

function keepRawLinkDestinations(text, escaped) {
  // Use the inline parser's unescaped delimiters. Examine every destination
  // suffix so earlier label-like text cannot hide one in the raw HTML scan.
  const destinationBackslashes = new Set();
  let labelEnd = findUnescapedSequence(text, '](', 0);
  while (labelEnd !== -1) {
    const targetStart = labelEnd + 2;
    const targetEnd = findUnescapedSequence(text, ')', targetStart);
    if (targetEnd === -1) break;
    for (let offset = targetStart; offset < targetEnd; offset += 1) {
      if (text[offset] === '\\') destinationBackslashes.add(offset);
    }
    labelEnd = findUnescapedSequence(text, '](', targetEnd + 1);
  }
  const count = escaped.size;
  for (const [opening, closing] of escaped) {
    if (destinationBackslashes.has(opening) || destinationBackslashes.has(closing)) escaped.delete(opening);
  }
  return escaped.size !== count;
}

function refuseRawHtml(text) {
  throw createMarkdownTransformError('E_MD_SECURITY_RAW_HTML', 'raw_html_not_allowed', {
    evidence: text.slice(0, 140),
  });
}

function scanTextSecurity(text, inline = text, codeSpans = inlineCodeSpans(inline), offset = 0) {
  const escaped = pairedAngleOpeners(inline);
  if (escaped.size) keepRawLinkDestinations(inline, escaped);
  let code = 0;
  const htmlText = escaped.size || codeSpans.length ? inline.replace(/</gu, (angle, index) => {
    const position = offset + index;
    while (codeSpans[code]?.end <= position) code += 1;
    // Leave raw openers and every closer visible, including across code boundaries.
    return escaped.has(index - 1) || codeSpans[code]?.start <= position ? ' ' : angle;
  }) : inline;
  if (/<[^>\n]+>/u.test(htmlText)) refuseRawHtml(text);
  const linkRe = /\[[^\]]+]\(([^)]+)\)/g;
  let match;
  while ((match = linkRe.exec(text)) !== null) {
    validateUriTarget(match[1]);
  }
}

function normalizeFenceLanguage(raw) {
  return String(raw || '').trim().toLowerCase();
}

function normalizeListLine(line) {
  const unordered = /^(\s*)[-*+](?:\s+(.*))?$/u.exec(line);
  if (unordered) return { ordered: false, indent: unordered[1].length, text: unordered[2] || '' };
  const ordered = /^(\s*)\d+\.(?:\s+(.*))?$/u.exec(line);
  if (ordered) return { ordered: true, indent: ordered[1].length, text: ordered[2] || '' };
  return null;
}

function joinParagraphLines(lines) {
  const ranges = [];
  let out = '';
  let previousHardBreak = false;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = String(lines[index] ?? '');
    const hardBreak = / {2,}$/u.test(rawLine);
    let text = rawLine.trim();
    if (!hardBreak && index + 1 < lines.length && text.includes('\\<')) {
      // Joining lines must not turn a previous isolated literal into an escape.
      const escaped = pairedAngleOpeners(text);
      text = text.replace(/\\[\\<]/gu, (token, offset) => token === '\\<' && !escaped.has(offset) ? '\\\\<' : token);
    }
    if (index > 0) out += previousHardBreak ? '\n' : ' ';
    ranges.push({ start: out.length, end: out.length + text.length });
    out += text;
    previousHardBreak = hardBreak;
  }
  return { text: out, ranges };
}

function decodeEscapedParagraphBlockMarker(line) {
  const value = String(line ?? '');
  if (/^\\(?:#{1,6}\s|[-+*]\s|>\s?|`{3,}|(?:-{3,}|\*{3,}|_{3,})\s*$)/u.test(value)) {
    return value.slice(1);
  }
  return value.replace(/^(\d+)\\\.(\s)/u, '$1.$2');
}

function parseBlocks(lines, limits, lossReport, startMs) {
  const blocks = [];
  let nodes = 0;
  let i = 0;

  const pushBlock = (block) => {
    blocks.push(block);
    nodes += 1;
    assertNodeBudget(nodes, limits);
  };

  while (i < lines.length) {
    assertTimeBudget(startMs, limits);
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    if (/^\[\^[^\]]+]:/.test(trimmed) || /\[\^[^\]]+]/.test(trimmed)) {
      appendLoss(lossReport, {
        kind: 'FOOTNOTE_UNSUPPORTED',
        path: `line:${i + 1}`,
        note: 'Footnotes are unsupported in Markdown v1.',
        evidence: trimmed,
      });
    }

    const headingMatch = /^#{1,6}\s+/.exec(trimmed);
    if (headingMatch) {
      scanTextSecurity(trimmed);
      const level = headingMatch[0].trim().length;
      const text = trimmed.slice(headingMatch[0].length).trimEnd();
      pushBlock({ type: 'heading', level, text });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      pushBlock({ type: 'thematicBreak' });
      i += 1;
      continue;
    }

    const fenceOpen = /^(`{3,})(.*)$/u.exec(trimmed);
    if (fenceOpen) {
      const fence = fenceOpen[1];
      const rawLanguage = normalizeFenceLanguage(fenceOpen[2]);
      const language = /^[a-z0-9][a-z0-9_+.-]{0,63}$/u.test(rawLanguage)
        ? rawLanguage
        : '';
      if (rawLanguage && !language) {
        appendLoss(lossReport, {
          kind: 'CODE_FENCE_INFO_UNSUPPORTED',
          reasonCode: 'MDV1_CODE_FENCE_INFO_UNSUPPORTED',
          path: `line:${i + 1}`,
          note: 'Unsupported code-fence info string was omitted.',
          evidence: rawLanguage,
        });
      }
      const codeLines = [];
      i += 1;
      while (i < lines.length && lines[i].trim() !== fence) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim() === fence) i += 1;
      pushBlock({ type: 'codeFence', language, code: codeLines.join('\n') });
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length) {
        const q = lines[i].trim();
        if (!q.startsWith('>')) break;
        const text = q.replace(/^>\s?/, '');
        scanTextSecurity(text);
        quoteLines.push(text);
        i += 1;
      }
      pushBlock({ type: 'blockquote', text: quoteLines.join('\n') });
      continue;
    }

    const listCandidate = normalizeListLine(line);
    if (listCandidate) {
      const depth = Math.floor(listCandidate.indent / 2) + 1;
      if (depth > limits.maxDepth) {
        throw createMarkdownTransformError('E_MD_LIMIT_DEPTH', 'max_depth_exceeded', {
          maxDepth: limits.maxDepth,
          depth,
          line: i + 1,
        });
      }
      const items = [];
      const ordered = listCandidate.ordered;
      while (i < lines.length) {
        const parsed = normalizeListLine(lines[i]);
        if (!parsed || parsed.ordered !== ordered) break;
        const itemDepth = Math.floor(parsed.indent / 2) + 1;
        if (itemDepth > limits.maxDepth) {
          throw createMarkdownTransformError('E_MD_LIMIT_DEPTH', 'max_depth_exceeded', {
            maxDepth: limits.maxDepth,
            depth: itemDepth,
            line: i + 1,
          });
        }
        let text = parsed.text;
        if (/^\[[xX ]]\s+/.test(text)) {
          appendLoss(lossReport, {
            kind: 'TASK_LIST_UNSUPPORTED',
            path: `line:${i + 1}`,
            note: 'Task list markers are downgraded to plain list items.',
            evidence: text,
          });
          text = text.replace(/^\[[xX ]]\s+/, '');
        }
        scanTextSecurity(text);
        items.push({ text: text.trimEnd() });
        nodes += 1;
        assertNodeBudget(nodes, limits);
        i += 1;
      }
      pushBlock({ type: 'list', ordered, items });
      continue;
    }

    const next = i + 1 < lines.length ? lines[i + 1] : '';
    if (trimmed.includes('|') && /^[:\-\s|]+$/.test(String(next).trim())) {
      appendLoss(lossReport, {
        kind: 'TABLE_UNSUPPORTED',
        path: `line:${i + 1}`,
        note: 'Table syntax is downgraded to plain paragraph.',
        evidence: trimmed,
      });
    }

    const paragraphLines = [];
    while (i < lines.length) {
      const current = lines[i];
      const currentTrim = current.trim();
      if (currentTrim.length === 0) break;
      if (/^#{1,6}\s+/.test(currentTrim)) break;
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(currentTrim)) break;
      if (/^`{3,}/u.test(currentTrim)) break;
      if (currentTrim.startsWith('>')) break;
      if (normalizeListLine(current)) break;
      const paragraphLine = decodeEscapedParagraphBlockMarker(current.trimStart());
      paragraphLines.push(paragraphLine);
      i += 1;
    }
    const { text, ranges } = joinParagraphLines(paragraphLines);
    const spans = inlineCodeSpans(text);
    let nextSpan = 0;
    for (const [index, { start, end }] of ranges.entries()) {
      // Use consumed spans from the real paragraph. A code-looking fragment
      // cannot opt out of the check on a partial source line.
      const lineSpans = [];
      while (spans[nextSpan]?.start < end) {
        const span = spans[nextSpan++];
        if (span.start >= start && span.end <= end) lineSpans.push(span);
      }
      const source = paragraphLines[index].trim();
      scanTextSecurity(source, lineSpans.length ? text.slice(start, end) : source, lineSpans, start);
    }
    if (paragraphLines.length > 1 && text.includes('\\<')) {
      // A destination can span source lines even though the raw scan runs per line.
      const escaped = pairedAngleOpeners(text);
      if (escaped.size && keepRawLinkDestinations(text, escaped)) refuseRawHtml(text);
    }
    pushBlock({ type: 'paragraph', text });
  }

  return { blocks, nodes };
}

export function parseMarkdownV1(markdownInput, options = {}) {
  const limits = normalizeLimits(options.limits);
  const markdown = normalizeMarkdownInput(markdownInput);
  assertInputBudget(markdown, limits);

  const startMs = Date.now();
  const lossReport = createLossReport();
  const lines = markdown.split('\n');
  const { blocks, nodes } = parseBlocks(lines, limits, lossReport, startMs);

  return {
    kind: 'scene.v1',
    blocks,
    nodeCount: nodes,
    lossReport: finalizeLossReport(lossReport),
  };
}
