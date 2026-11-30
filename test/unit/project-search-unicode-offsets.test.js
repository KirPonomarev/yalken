'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

async function search(text, query, options = {}) {
  const { buildProjectSearchReadModel } = await import('../../src/derived/projectSearchReadModel.mjs');
  return buildProjectSearchReadModel({
    projectId: 'synthetic-book',
    options: { ...options, query },
    sources: [{ nodeId: 'synthetic-scene', text }],
  });
}

function ranges(result) {
  assert.equal(result.ok, true);
  return result.results.map(({ preview: { from, to, matchText } }) => [from, to, matchText]);
}

test('case-insensitive search returns the original UTF-16 offsets after lowercase expansion', async () => {
  assert.deepEqual(ranges(await search('İ alpha', 'alpha')), [[2, 7, 'alpha']]);
  assert.deepEqual(ranges(await search('İ alpha', 'İ')), [[0, 1, 'İ']]);
});

test('whole-word search keeps the original range across astral characters and expansion', async () => {
  assert.deepEqual(ranges(await search('𐐀 İ xALPHA ALPHA', 'alpha', { wholeWord: true })), [[12, 17, 'ALPHA']]);
  assert.deepEqual(ranges(await search('İ 𐐀', '𐐨')), [[2, 4, '𐐀']]);
});

test('ASCII, case-sensitive, and contextual lowercase matching keep their existing behavior', async () => {
  assert.deepEqual(ranges(await search('Alpha alpha', 'alpha', { limit: 1 })), [[0, 5, 'Alpha']]);
  assert.deepEqual(ranges(await search('İ Alpha alpha', 'alpha', { caseSensitive: true })), [[8, 13, 'alpha']]);
  assert.deepEqual(ranges(await search('İ ΟΣ', 'ος')), [[2, 4, 'ΟΣ']]);
  assert.deepEqual(ranges(await search('ΟΣ', 'οσ')), []);
});

test('contextual lowercase width changes map back to the original combining sequence', async t => {
  const lower = String.prototype.toLocaleLowerCase;
  for (const [locale, text, query] of [
    ['lt', 'I\u0301 alpha', 'i\u0307\u0301'],
    ['tr', 'I\u0307 alpha', 'i'],
  ]) {
    await t.test(locale, async localeTest => {
      // Select a locale explicitly through the native implementation, even
      // when the host does not install this locale as its system default.
      localeTest.mock.method(String.prototype, 'toLocaleLowerCase', function (requestedLocale) {
        return lower.call(this, requestedLocale ?? locale);
      });
      assert.deepEqual(ranges(await search(text, 'alpha')), [[3, 8, 'alpha']]);
      assert.deepEqual(ranges(await search(text, query)), [[0, 2, text.slice(0, 2)]]);
    });
  }
});
