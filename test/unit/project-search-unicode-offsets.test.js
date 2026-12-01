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

test('search reports the source limit independently of the result limit', async t => {
  const needle = 'BOUNDARY_NEEDLE';
  const options = { caseSensitive: true, limit: 8 };
  const inside = `${'a'.repeat(262128)} ${needle}${'b'.repeat(17)}`;
  const outside = `${'a'.repeat(262144)} ${needle}!`;
  const exactAfterLineEndingNormalization = '\r\n' + inside.slice(1, 262144);
  const insideRange = [[262129, 262144, needle]];
  for (const [name, text, searchOptions, state, expectedRanges, sourceTextTruncated, truncated] of [
    ['hit before the source limit', inside, options, 'ready', insideRange, true, false],
    ['hit after the source limit', outside, options, 'no-results', [], true, false],
    ['exact source limit after CRLF normalization', exactAfterLineEndingNormalization, options, 'ready', insideRange, false, false],
    ['result limit only', `${needle} ${needle}`, { ...options, limit: 1 }, 'ready', [[0, 15, needle]], false, true],
    ['both limits', inside, { ...options, limit: 1 }, 'ready', insideRange, true, true],
  ]) {
    await t.test(name, async () => {
      const result = await search(text, needle, searchOptions);
      assert.deepEqual(ranges(result), expectedRanges);
      assert.equal(result.state, state);
      assert.equal(result.sourceTextTruncated === true, sourceTextTruncated);
      assert.equal(result.truncated, truncated);
    });
  }
});

test('whole-word search uses the original neighbor across the source limit', async t => {
  const needle = 'chapter';
  const options = { wholeWord: true, caseSensitive: true };
  const throughLimit = `${'a'.repeat(262136)} ${needle}`;
  assert.equal(throughLimit.length, 262144);
  const atLimitRange = [[262137, 262144, needle]];
  for (const [name, text, expected, partial] of [
    ['short whole word', 'chapter ', [[0, 7, needle]], false],
    ['short word suffix', 'chapters ', [], false],
    ['space just after the source limit', throughLimit + ' ', atLimitRange, true],
    ['letter just after the source limit', throughLimit + 's', [], true],
    ['supplementary letter split by the source limit', throughLimit.slice(1) + '𐐀', [], true],
  ]) {
    await t.test(name, async () => {
      const result = await search(text, needle, options);
      assert.deepEqual(ranges(result), expected);
      assert.equal(result.state, expected.length ? 'ready' : 'no-results');
      assert.equal(result.sourceTextTruncated === true, partial);
      assert.equal(result.truncated, false);
    });
  }
});

test('case-insensitive search returns the original UTF-16 offsets after lowercase expansion', async () => {
  assert.deepEqual(ranges(await search('İ alpha', 'alpha')), [[2, 7, 'alpha']]);
  assert.deepEqual(ranges(await search('İ alpha', 'İ')), [[0, 1, 'İ']]);
});

test('whole-word search keeps the original range across astral characters and expansion', async () => {
  assert.deepEqual(ranges(await search('𐐀 İ xALPHA ALPHA', 'alpha', { wholeWord: true })), [[12, 17, 'ALPHA']]);
  assert.deepEqual(ranges(await search('İ 𐐀', '𐐨')), [[2, 4, '𐐀']]);
});

test('whole-word search treats attached combining marks as part of the word', async () => {
  const text = 'cafe\u0301';
  assert.deepEqual(ranges(await search(text, 'cafe', { wholeWord: true })), []);
  assert.deepEqual(ranges(await search(text, text, { wholeWord: true })), [[0, 5, text]]);
  assert.deepEqual(ranges(await search(text, 'cafe')), [[0, 4, 'cafe']]);
});

test('whole-word search checks supplementary letters on both sides of a hit', async () => {
  const text = '𐐀alpha alpha𐐀';
  assert.deepEqual(ranges(await search(text, 'alpha', { wholeWord: true })), []);
  assert.deepEqual(ranges(await search(text, 'alpha')), [[2, 7, 'alpha'], [8, 13, 'alpha']]);
});

test('whole-word search keeps ASCII word characters and accepts emoji and line separators', async () => {
  const options = { wholeWord: true };
  assert.deepEqual(ranges(await search('alpha_ _alpha alpha2 2alpha', 'alpha', options)), []);
  assert.deepEqual(ranges(await search('alpha beta', 'alpha', options)), [[0, 5, 'alpha']]);
  assert.deepEqual(ranges(await search('beta\nalpha', 'alpha', options)), [[5, 10, 'alpha']]);
  assert.deepEqual(ranges(await search('alpha\n😀ALPHA😀', 'alpha', options)), [[0, 5, 'alpha'], [8, 13, 'ALPHA']]);
});

for (const [label, cluster, leftCount, rightCount] of [
  ['supplementary emoji', '😀', 55, 55],
  ['ZWJ emoji', '👩‍🔬', 53, 54],
  ['letter with a combining mark', 'e\u0301', 55, 55],
]) {
  test(`search context drops a partial ${label} at the leading edge`, async () => {
    const kept = 'a'.repeat(leftCount);
    const text = `${cluster}${kept}HIT`;
    const result = await search(text, 'HIT');
    const from = cluster.length + kept.length;
    assert.deepEqual(ranges(result), [[from, from + 3, 'HIT']]);
    assert.equal(result.results[0].preview.text, `...${kept} HIT`);
  });

  test(`search context drops a partial ${label} at the trailing edge`, async () => {
    const kept = 'b'.repeat(rightCount);
    const result = await search(`HIT${kept}${cluster}`, 'HIT');
    assert.deepEqual(ranges(result), [[0, 3, 'HIT']]);
    assert.equal(result.results[0].preview.text, `HIT ${kept}...`);
  });
}

test('oversized graphemes can leave no context without changing the exact hit', async () => {
  const cluster = `e${'\u0301'.repeat(80)}`;
  const leading = await search(`${cluster}HIT`, 'HIT');
  assert.deepEqual(ranges(leading), [[cluster.length, cluster.length + 3, 'HIT']]);
  assert.equal(leading.results[0].preview.text, '...HIT');

  const partialHit = await search(cluster, 'e');
  assert.deepEqual(ranges(partialHit), [[0, 1, 'e']]);
  assert.equal(partialHit.results[0].preview.text, 'e...');
});

test('search context preserves complete graphemes that fit and keeps its ASCII size and ellipses', async () => {
  const before = `👩‍🔬${'a'.repeat(51)}`;
  const after = `${'b'.repeat(51)}👩‍🔬`;
  const emoji = await search(`${before}HIT${after}end`, 'HIT');
  assert.deepEqual(ranges(emoji), [[56, 59, 'HIT']]);
  assert.equal(emoji.results[0].preview.text, `${before} HIT ${after}...`);

  const ascii = await search(`${'a'.repeat(57)}HIT${'b'.repeat(57)}`, 'HIT');
  assert.deepEqual(ranges(ascii), [[57, 60, 'HIT']]);
  assert.equal(ascii.results[0].preview.text, `...${'a'.repeat(56)} HIT ${'b'.repeat(56)}...`);
});

test('ASCII, case-sensitive, and contextual lowercase matching keep their existing behavior', async () => {
  assert.deepEqual(ranges(await search('Alpha alpha', 'alpha', { limit: 1 })), [[0, 5, 'Alpha']]);
  assert.deepEqual(ranges(await search('İ Alpha alpha', 'alpha', { caseSensitive: true })), [[8, 13, 'alpha']]);
  assert.deepEqual(ranges(await search('İ ΟΣ', 'ος')), [[2, 4, 'ΟΣ']]);
  assert.deepEqual(ranges(await search('ΟΣ', 'οσ')), []);
});

test('contextual lowercase sees past combining marks at the source limit', async t => {
  const options = { caseSensitive: false, wholeWord: false };
  for (const [name, prefixLength, suffix, isFinal] of [
    ['short final sigma', 3, ' ', true],
    ['short nonfinal sigma', 3, 'Α', false],
    ['final sigma at the source limit', 262142, ' ', true],
    ['nonfinal sigma at the source limit', 262142, 'Α', false],
  ]) {
    await t.test(name, async () => {
      const text = `${' '.repeat(prefixLength)}ΟΣ${'\u0301'.repeat(4)}${suffix}`;
      const match = [[prefixLength, prefixLength + 2, 'ΟΣ']];
      const partial = prefixLength === 262142;
      for (const [query, expected] of [['ος', isFinal ? match : []], ['οσ', isFinal ? [] : match]]) {
        const result = await search(text, query, options);
        assert.deepEqual(ranges(result), expected, query);
        assert.equal(result.state, expected.length ? 'ready' : 'no-results', query);
        assert.equal(result.truncated, false);
        assert.equal(result.sourceTextTruncated === true, partial);
      }
    });
  }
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

      const accented = locale === 'lt' ? 'I\u0301 alpha' : 'I\u0307\u0301 alpha';
      const accent = accented.indexOf('\u0301');
      assert.deepEqual(ranges(await search(accented, '\u0301')), [[accent, accent + 1, '\u0301']]);
      if (locale === 'tr') {
        assert.deepEqual(ranges(await search('I\u0323\u0307', 'i\u0323')), [[0, 3, 'I\u0323\u0307']]);
        assert.deepEqual(ranges(await search('I\u0323\u0307', '\u0323')), [[1, 2, '\u0323']]);
        assert.deepEqual(ranges(await search('I\u0307\u0307', '\u0307')), [[2, 3, '\u0307']]);
      } else {
        assert.deepEqual(ranges(await search('I\u0307', '\u0307')), [[0, 1, 'I'], [1, 2, '\u0307']]);
        const prepended = '\u0600I\u0301';
        assert.deepEqual(ranges(await search(prepended, '\u0600')), [[0, 1, '\u0600']]);
        assert.deepEqual(ranges(await search(prepended, 'i')), [[1, 2, 'I']]);
        assert.deepEqual(ranges(await search(prepended, '\u0301')), [[2, 3, '\u0301']]);
      }
    });
  }
});
