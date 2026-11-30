'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const format = import('../../src/export/markdown/v1/index.mjs');

const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const paragraph = (...content) => ({ type: 'paragraph', content });
const manuscript = (...content) => ({ type: 'doc', content });

function importDocument(markdown, source) {
  const scene = markdown.parseMarkdownV1(source);
  const result = markdown.markdownSceneV1ToDocument(scene);
  assert.equal(scene.lossReport.count, 0);
  assert.equal(result.lossReport.count, 0);
  return result.doc;
}

function assertRoundtrip(markdown, scene, expectedDoc, exported) {
  const artifact = markdown.serializeMarkdownV1WithLossReport(scene);
  assert.equal(artifact.lossReport.count, 0);
  assert.deepEqual(importDocument(markdown, artifact.markdown), expectedDoc);
  assert.equal(artifact.markdown, exported);
}

test('literal angle brackets roundtrip through both authoring adapters as text', async () => {
  const markdown = await format;
  const values = [
    'A scene tag <chapter> in the manuscript.',
    'Read <<section>> now.',
    'Keep \\<chapter> and <>.',
  ];
  const doc = manuscript(...values.map(value => paragraph(text(value))));
  const expected = [
    'A scene tag \\<chapter\\> in the manuscript.',
    'Read \\<\\<section\\>\\> now.',
    'Keep \\\\\\<chapter\\> and \\<\\>.',
  ].join('\n\n') + '\n';

  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(doc), doc, expected);
  assertRoundtrip(markdown, markdown.legacyTextToMarkdownSceneV1(values.join('\n\n')), doc, expected);
});

test('angle bracket text keeps its marks and can enclose a marked span', async () => {
  const markdown = await format;
  const bold = [{ type: 'bold' }];
  const doc = manuscript(
    paragraph(text('A <'), text('chapter', bold), text('> begins.')),
    paragraph(text('<chapter>', bold)),
    paragraph(text('<', bold), text('chapter'), text('>', bold)),
  );
  const expected = 'A \\<**chapter**\\> begins.\n\n**\\<chapter\\>**\n\n**\\<**chapter**\\>**\n';

  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(doc), doc, expected);
});

test('older entity spellings, isolated backslashes and ordinary text keep their previous meaning', async () => {
  const markdown = await format;
  const values = [
    'A scene tag (chapter) in the manuscript.',
    'Named &lt;chapter&gt; and numeric &#60;chapter&#62;.',
    'Comparisons 5 < 8.',
    'An isolated \\< character.',
    'A literal \\&lt; spelling.',
  ];
  const doc = manuscript(...values.map(value => paragraph(text(value))));
  const exported = [
    values[0], values[1], values[2],
    'An isolated \\\\< character.',
    'A literal \\\\&lt; spelling.',
  ].join('\n\n') + '\n';

  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(doc), doc, exported);
  assertRoundtrip(markdown, markdown.legacyTextToMarkdownSceneV1(values.join('\n\n')), doc, exported);
  assert.deepEqual(importDocument(markdown, values.join('\n\n')), doc);
  assert.deepEqual(
    importDocument(markdown, 'Literal \\<> followed by \\>.\nAn earlier \\< here\nthen \\> on the next line.'),
    manuscript(paragraph(text('Literal \\<> followed by >. An earlier \\< here then > on the next line.'))),
  );
});

test('raw markup still refuses in paragraphs, headings, lists and quotes', async () => {
  const markdown = await format;
  for (const source of [
    'Text <chapter>.', '# <chapter>', '- <chapter>', '1. <chapter>', '> <chapter>',
    'Only the opening bracket escaped: \\<chapter>',
    'Only the closing bracket escaped: <chapter\\>',
    'Even slash count: \\\\<chapter\\>',
    'Mixed openers: \\<<chapter\\>',
    'One escaped tag \\<chapter\\> beside <chapter>.',
    'A raw opener < inside \\<chapter\\>.',
  ]) {
    assert.throws(() => markdown.parseMarkdownV1(source), { code: 'E_MD_SECURITY_RAW_HTML' }, source);
  }
  assert.throws(() => markdown.parseMarkdownV1('[sample](data:text/plain,example)'), { code: 'E_MD_SECURITY_URI_SCHEME_DENIED' });
});

test('paired angles are allowed in link text and do not escape validation of the destination', async () => {
  const markdown = await format;
  for (const source of [
    '[label](https://example.test/part\\<chapter\\>)',
    '[label](https://example.test/part\\)\\<chapter\\>)',
    '[label\\]](https://example.test/part\\)\\<chapter\\>)',
    '[label](https://example.test/part\\<chapter) outside \\>',
    '[\\<chapter](https://example.test/part/\\>)',
    '[label](\nhttps://example.test/part\\<chapter\\>)',
    '`[example](` [label) text](https://example.test/part\\<chapter\\>)',
  ]) {
    assert.throws(() => markdown.parseMarkdownV1(source), { code: 'E_MD_SECURITY_RAW_HTML' }, source);
  }

  const target = 'https://example.test/part)name';
  const source = '[\\<chapter\\>](https://example.test/part\\)name)\n';
  const doc = manuscript(paragraph(text('<chapter>', [{ type: 'link', attrs: { href: target } }])));
  assert.deepEqual(importDocument(markdown, source), doc);
  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(doc), doc, source);
  const around = manuscript(paragraph(text('<'), text('chapter', [{ type: 'link', attrs: { href: target } }]), text('>')));
  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(around), around,
    '\\<[chapter](https://example.test/part\\)name)\\>\n');
});

test('genuine Markdown structures and fenced code keep their existing meaning', async () => {
  const markdown = await format;
  const source = ['# A chapter', '- A bullet', '> A quotation', '```txt\n<chapter>\n```'].join('\n\n') + '\n';
  const doc = importDocument(markdown, source);
  assert.deepEqual(doc.content.map(block => block.type), ['heading', 'bulletList', 'blockquote', 'codeBlock']);
  assert.deepEqual(doc.content.at(-1).content, [text('<chapter>')]);
  assertRoundtrip(markdown, markdown.documentToMarkdownSceneV1(doc), doc, source);
});
