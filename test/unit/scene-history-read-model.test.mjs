import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSceneHistoryReadModel } from '../../src/derived/sceneHistoryReadModel.mjs';

function sceneHistoryDiff(snapshotText, currentText) {
  const { selectedSnapshot } = buildSceneHistoryReadModel({
    projectId: 'synthetic-project',
    nodeId: 'synthetic-scene',
    currentText,
    snapshots: [{ stamp: 1700000000000, text: snapshotText }],
  });
  assert.equal(selectedSnapshot.snapshotId, 'recovery-snapshot-1700000000000');
  return selectedSnapshot.diff;
}

function assertReconstructsText(diff, snapshotText, currentText) {
  const prefix = (text) => text.slice(0, diff.prefixLength);
  const suffix = (text) => text.slice(text.length - diff.suffixLength);
  assert.equal(prefix(currentText) + diff.removedText + suffix(currentText), snapshotText);
  assert.equal(prefix(snapshotText) + diff.insertedText + suffix(snapshotText), currentText);
}

test('scene history comparison keeps the whole emoji at the left preview boundary', () => {
  const context = `😀${'a'.repeat(159)}`;
  const snapshot = `Z${context}X`;
  const current = `Z${context}Y`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, `${context}X`);
  assert.equal(diff.insertedPreview, `${context}Y`);
  assert.equal(diff.removedText, 'X');
  assert.equal(diff.insertedText, 'Y');
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison keeps the whole emoji at the right preview boundary', () => {
  const context = ` ${'a'.repeat(158)}😀`;
  const snapshot = `X${context}Z`;
  const current = `Y${context}Z`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, `X${context}`);
  assert.equal(diff.insertedPreview, `Y${context}`);
  assert.equal(diff.removedText, 'X');
  assert.equal(diff.insertedText, 'Y');
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison treats emoji with a shared UTF-16 high surrogate as whole replacements', () => {
  const snapshot = '😀 😀 moon';
  const current = '😀 😁 moon';
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedText, '😀');
  assert.equal(diff.insertedText, '😁');
  assert.equal(diff.prefixLength, 3);
  assert.equal(diff.suffixLength, 5);
  assert.equal(diff.removedLength, 2);
  assert.equal(diff.insertedLength, 2);
  assert.equal(diff.removedPreview, snapshot);
  assert.equal(diff.insertedPreview, current);
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison keeps whole replacements with a shared UTF-16 low surrogate', () => {
  const before = String.fromCodePoint(0x1f600);
  const after = String.fromCodePoint(0x1fa00);
  const snapshot = `${before} moon`;
  const current = `${after} moon`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedText, before);
  assert.equal(diff.insertedText, after);
  assert.equal(diff.suffixLength, 5);
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison preserves the ASCII diff and whitespace suffix rule', () => {
  const snapshot = 'Blue moon';
  const current = 'Black moon';
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.prefixLength, 2);
  assert.equal(diff.suffixLength, 5);
  assert.equal(diff.removedText, 'ue');
  assert.equal(diff.insertedText, 'ack');
  assert.equal(diff.removedPreview, snapshot);
  assert.equal(diff.insertedPreview, current);
  assertReconstructsText(diff, snapshot, current);

  const wordDiff = sceneHistoryDiff('foxtail', 'boxtail');
  assert.equal(wordDiff.suffixLength, 0);
  assert.equal(wordDiff.removedText, 'foxtail');
  assert.equal(wordDiff.insertedText, 'boxtail');
  assertReconstructsText(wordDiff, 'foxtail', 'boxtail');
});

test('scene history comparison leaves identical scene text unchanged', () => {
  const text = 'Same 😀 text';
  const diff = sceneHistoryDiff(text, text);

  assert.equal(diff.changed, false);
  assert.equal(diff.prefixLength, text.length);
  assert.equal(diff.removedPreview, '');
  assert.equal(diff.insertedPreview, '');
  assertReconstructsText(diff, text, text);
});

for (const [label, symbol, leftPadding, rightPadding] of [
  ['a ZWJ emoji', '👩‍💻', 157, 157],
  ['a combining sequence', 'e\u0301', 159, 158],
]) {
  test(`scene history comparison keeps ${label} at the left preview boundary`, () => {
    const context = `${symbol}${'a'.repeat(leftPadding)}`;
    const snapshot = `Z${context}X`;
    const current = `Z${context}Y`;
    const diff = sceneHistoryDiff(snapshot, current);

    assert.equal(diff.removedPreview, `${context}X`);
    assert.equal(diff.insertedPreview, `${context}Y`);
    assert.equal(diff.removedText, 'X');
    assert.equal(diff.insertedText, 'Y');
    assertReconstructsText(diff, snapshot, current);
  });

  test(`scene history comparison keeps ${label} at the right preview boundary`, () => {
    const context = ` ${'a'.repeat(rightPadding)}${symbol}`;
    const snapshot = `X${context}Z`;
    const current = `Y${context}Z`;
    const diff = sceneHistoryDiff(snapshot, current);

    assert.equal(diff.removedPreview, `X${context}`);
    assert.equal(diff.insertedPreview, `Y${context}`);
    assert.equal(diff.removedText, 'X');
    assert.equal(diff.insertedText, 'Y');
    assertReconstructsText(diff, snapshot, current);
  });
}

test('scene history comparison keeps a short grapheme-safe preview of a long scene', () => {
  const padding = 'z'.repeat(100_000);
  const left = `👩‍💻${'a'.repeat(157)}`;
  const right = ` ${'a'.repeat(158)}e\u0301`;
  const snapshot = `${padding}${left}X${right}${padding}`;
  const current = `${padding}${left}Y${right}${padding}`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, `${left}X${right}`);
  assert.equal(diff.insertedPreview, `${left}Y${right}`);
  assert.equal(diff.prefixLength, padding.length + left.length);
  assert.equal(diff.suffixLength, padding.length + right.length);
  assert.equal(diff.removedLength, 1);
  assert.equal(diff.insertedLength, 1);
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison omits oversized graphemes in unchanged context', () => {
  const oversized = `e${'\u0301'.repeat(400)}`;
  const snapshot = `${oversized} left X right ${oversized}`;
  const current = `${oversized} left Y right ${oversized}`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, ' left X right ');
  assert.equal(diff.insertedPreview, ' left Y right ');
  assert.equal(diff.removedText, 'X');
  assert.equal(diff.insertedText, 'Y');
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison keeps a changed mark inside an oversized grapheme on the left', () => {
  const prefix = `e${'\u0301'.repeat(400)}`;
  const snapshot = `${prefix}\u0300 tail`;
  const current = `${prefix}\u0302 tail`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, `${prefix.slice(-160)}\u0300 tail`);
  assert.equal(diff.insertedPreview, `${prefix.slice(-160)}\u0302 tail`);
  assert.equal(diff.removedText, '\u0300');
  assert.equal(diff.insertedText, '\u0302');
  assertReconstructsText(diff, snapshot, current);
});

test('scene history comparison keeps a changed prepend character inside an oversized grapheme on the right', () => {
  const suffix = ` ${'\u0301'.repeat(400)}`;
  const snapshot = `\u0600${suffix}`;
  const current = `\u0601${suffix}`;
  const diff = sceneHistoryDiff(snapshot, current);

  assert.equal(diff.removedPreview, `\u0600${suffix.slice(0, 160)}`);
  assert.equal(diff.insertedPreview, `\u0601${suffix.slice(0, 160)}`);
  assert.equal(diff.removedText, '\u0600');
  assert.equal(diff.insertedText, '\u0601');
  assertReconstructsText(diff, snapshot, current);
});
