'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const format = import('../../src/export/markdown/v1/index.mjs');

const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] });

function manuscript(lines) {
  return { type: 'doc', content: lines.map(paragraph) };
}

function serializeBoth(markdown, lines) {
  return [
    markdown.documentToMarkdownSceneV1(manuscript(lines)),
    markdown.legacyTextToMarkdownSceneV1(lines.join('\n\n')),
  ].map(markdown.serializeMarkdownV1WithLossReport);
}

function importDocument(markdown, text) {
  const scene = markdown.parseMarkdownV1(text);
  const { doc, lossReport } = markdown.markdownSceneV1ToDocument(scene);
  assert.equal(scene.lossReport.count, 0);
  assert.equal(lossReport.count, 0);
  return doc;
}

test('indented paragraph markers stay literal text when a scene is exported and imported', async () => {
  const markdown = await format;
  const lines = [
    '  # Literal heading',
    '  - Literal bullet',
    '  12. Literal number',
    '  > Literal quote',
    '  ---',
    '  ordinary words',
  ];
  const expected = manuscript(lines.map(line => line.trimStart()));
  const expectedBytes = [
    '  \\# Literal heading',
    '  \\- Literal bullet',
    '  12\\. Literal number',
    '  \\> Literal quote',
    '  \\---',
    '  ordinary words',
  ].join('\n\n') + '\n';

  for (const artifact of serializeBoth(markdown, lines)) {
    assert.equal(artifact.lossReport.count, 0);
    // The supported paragraph import already normalizes leading whitespace.
    assert.deepEqual(importDocument(markdown, artifact.markdown), expected);
    assert.equal(artifact.markdown, expectedBytes);
  }
});

test('a paragraph containing only a list marker does not turn into an empty list item', async () => {
  const markdown = await format;
  const lines = ['-', '+', '*', '1.', '12.', '  -', '  12.'];
  const expectedBytes = ['\\-', '\\+', '\\*', '1\\.', '12\\.', '  \\-', '  12\\.'].join('\n\n') + '\n';

  for (const artifact of serializeBoth(markdown, lines)) {
    assert.equal(artifact.lossReport.count, 0);
    assert.deepEqual(importDocument(markdown, artifact.markdown), manuscript(lines.map(line => line.trimStart())));
    assert.equal(artifact.markdown, expectedBytes);
  }
});

test('legacy escapes and ordinary non-marker text keep their existing meaning and exported bytes', async () => {
  const markdown = await format;
  const lines = [
    '\\# Literal heading', '\\\\- Literal bullet', '12\\\\\\. Literal number',
    '\\path\\notes', 'Text with \\# inside', '12.words', '-- text', '# Plain heading text',
  ];
  const oldExportBytes = [
    '\\\\# Literal heading', '\\\\\\\\- Literal bullet', '12\\\\\\\\\\\\. Literal number',
    '\\\\path\\\\notes', 'Text with \\\\# inside', '12.words', '-- text', '\\# Plain heading text',
  ].join('\n\n') + '\n';

  for (const artifact of serializeBoth(markdown, lines)) {
    assert.equal(artifact.markdown, oldExportBytes);
    assert.deepEqual(importDocument(markdown, artifact.markdown), manuscript(lines));
  }

  const inputs = ['\\# Escaped heading', '\\- Escaped bullet', '12\\. Escaped ordinal', '\\\\# Literal slash'];
  const expected = ['# Escaped heading', '- Escaped bullet', '12. Escaped ordinal', '\\# Literal slash'];
  assert.deepEqual(importDocument(markdown, inputs.join('\n\n')), manuscript(expected));
});

test('incoming Markdown and exported structured blocks still keep their formatting', async () => {
  const markdown = await format;
  const raw = ['  # A chapter', '  - A bullet', '  3. An item', '  > A quotation', '  ---', '  ```txt\n- unchanged\n  ```'].join('\n\n');
  const blocks = [
    { type: 'heading', level: 1, text: 'A chapter' },
    { type: 'list', ordered: false, items: [{ text: 'A bullet' }] },
    { type: 'list', ordered: true, items: [{ text: 'An item' }] },
    { type: 'blockquote', text: 'A quotation' },
    { type: 'thematicBreak' },
    { type: 'codeFence', language: 'txt', code: '- unchanged' },
  ];
  assert.deepEqual(markdown.parseMarkdownV1(raw).blocks, blocks);
  const structured = importDocument(markdown, raw);
  const { markdown: artifact, lossReport } = markdown.serializeMarkdownV1WithLossReport(markdown.documentToMarkdownSceneV1(structured));
  assert.equal(lossReport.count, 0);
  assert.deepEqual(importDocument(markdown, artifact), structured);
  assert.deepEqual(markdown.parseMarkdownV1('-\n\n1.\n').blocks, [
    { type: 'list', ordered: false, items: [{ text: '' }] },
    { type: 'list', ordered: true, items: [{ text: '' }] },
  ]);
});
