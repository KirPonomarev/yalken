'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const markdown = import('../../src/export/markdown/v1/index.mjs');

function text(value, marks) {
  return { type: 'text', text: value, ...(marks ? { marks } : {}) };
}

function paragraph(...content) {
  return { type: 'paragraph', content };
}

function doc(...content) {
  return { type: 'doc', content };
}

const codeMark = [{ type: 'code' }];
const tick = '`';
const span = (value, delimiter = tick) => delimiter + value + delimiter;

function importDocument(format, source) {
  const parsed = format.parseMarkdownV1(source);
  const result = format.markdownSceneV1ToDocument(parsed);
  assert.equal(parsed.lossReport.count, 0);
  assert.equal(result.lossReport.count, 0);
  return result.doc;
}

test('author inline code roundtrips exact text and code marks through the scene adapters', async () => {
  const format = await markdown;
  const values = ['<chapter>', 'A ' + tick + ' note <chapter>', ' <chapter> ', '\\<chapter>', 'chapter'];
  const source = doc(...values.map(value => paragraph(text(value, codeMark))));
  const exported = format.serializeMarkdownV1WithLossReport(format.documentToMarkdownSceneV1(source));
  assert.equal(exported.lossReport.count, 0);
  assert.equal(exported.markdown, [
    span(values[0]), span(values[1], tick.repeat(2)), span(' ' + values[2] + ' '), span(values[3]), span(values[4]),
  ].join('\n\n') + '\n');
  assert.deepEqual(importDocument(format, exported.markdown), source);
});

test('inline code pads odd trailing backslashes without changing the text or mark', async t => {
  const format = await markdown;
  const slash = '\\';
  const cases = [
    ['one trailing backslash', 'notes' + slash, ' notes' + slash + ' '],
    ['three trailing backslashes', 'notes' + slash.repeat(3), ' notes' + slash.repeat(3) + ' '],
    ['five trailing backslashes', 'notes' + slash.repeat(5), ' notes' + slash.repeat(5) + ' '],
    ['backslash alone', slash, ' ' + slash + ' '],
    ['even trailing backslashes', 'notes' + slash.repeat(2), 'notes' + slash.repeat(2)],
    ['interior backslash', 'notes' + slash + 'book', 'notes' + slash + 'book'],
    ['existing leading space', ' notes' + slash, '  notes' + slash + ' '],
    ['existing trailing space', 'notes' + slash + ' ', ' notes' + slash + '  '],
    ['existing edge backtick', 'notes' + tick, ' notes' + tick + ' ', tick.repeat(2)],
    ['interior backtick and trailing backslash', 'notes' + tick + slash, ' notes' + tick + slash + ' ', tick.repeat(2)],
    ['angle brackets and trailing backslash', '<chapter>' + slash, ' <chapter>' + slash + ' '],
  ];

  for (const [name, value, encoded, delimiter = tick] of cases) {
    await t.test(name, () => {
      const source = doc(paragraph(text('Use '), text(value, codeMark), text(' here.')));
      const artifact = format.serializeMarkdownV1WithLossReport(format.documentToMarkdownSceneV1(source));
      assert.equal(artifact.lossReport.count, 0);
      assert.deepEqual(importDocument(format, artifact.markdown), source);
      assert.equal(artifact.markdown, 'Use ' + span(encoded, delimiter) + ' here.\n');
    });
  }
});

test('a same-line code span remains code in a wrapped paragraph and a safe link label', async () => {
  const format = await markdown;
  const opened = span('<chapter>');
  const href = 'https://example.test/book';
  assert.deepEqual(importDocument(format, 'Intro words\n' + opened + ' at the end.'), doc(
    paragraph(text('Intro words '), text('<chapter>', codeMark), text(' at the end.')),
  ));
  assert.deepEqual(importDocument(format, '[' + opened + '](' + href + ')'), doc(
    paragraph(text('<chapter>', [...codeMark, { type: 'link', attrs: { href } }])),
  ));
});

test('closed spans work in headings, list items and quotes', async () => {
  const format = await markdown;
  const opened = span('<chapter>');
  const value = importDocument(format, ['# ' + opened, '- ' + opened, '> ' + opened].join('\n\n'));
  assert.deepEqual(value, doc(
    { type: 'heading', attrs: { level: 1 }, content: [text('<chapter>', codeMark)] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('<chapter>', codeMark))] }] },
    { type: 'blockquote', content: [paragraph(text('<chapter>', codeMark))] },
  ));
});

test('raw openers outside complete code spans still refuse', async () => {
  const format = await markdown;
  const apparent = span('<chapter>');
  for (const source of [
    'Raw <chapter>.',
    span('chapter') + ' then <chapter>.',
    '<chapter> then ' + span('chapter'),
    '<chapter ' + span('detail>'),
    'Unclosed ' + tick + '<chapter>.',
    'Escaped \\' + apparent,
    tick + apparent,
    apparent + tick,
    '**' + apparent + '**',
    '*' + apparent + '*',
    '**lead words\n' + apparent + '**',
    '[label](https://example.test/' + apparent + ')',
    '[label](\nhttps://example.test/' + apparent + ')',
    'Paragraph ' + tick + '<chapter>\ncontinued' + tick,
  ]) {
    assert.throws(() => format.parseMarkdownV1(source), { code: 'E_MD_SECURITY_RAW_HTML' }, source);
  }
});

test('literal bold text and URL checks keep their prior behavior', async () => {
  const format = await markdown;
  const bold = [{ type: 'bold' }];
  const source = doc(paragraph(text('<chapter>', bold)));
  const exported = format.serializeMarkdownV1WithLossReport(format.documentToMarkdownSceneV1(source));
  assert.deepEqual(importDocument(format, exported.markdown), source);
  const href = 'https://example.test/book';
  assert.deepEqual(importDocument(format, '[chapter](' + href + ')'), doc(
    paragraph(text('chapter', [{ type: 'link', attrs: { href } }])),
  ));
  const denied = '[sample](data:text/plain,sample)';
  for (const contents of [denied, span(denied), span('<chapter>') + ' ' + denied]) {
    assert.throws(() => format.parseMarkdownV1(contents), { code: 'E_MD_SECURITY_URI_SCHEME_DENIED' }, contents);
  }
});
