'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');

const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const refusal = 'E_REPLACE_MASS_GRAPHEME_BOUNDARY';

async function openSearch(t, text, query, wholeWord = false) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (command, payload) => host.invoke('ui:command-bridge', `cmd.project.${command}`, payload);
  const created = await invoke('lifecycle.create', { projectName: 'Synthetic Graphemes' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const projectId = created.value.projectId;
  host.editor = { ...host.editor, content: text, generation: 1 };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 1 });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const saved = await invoke('save', {});
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const model = await host.invoke('ui:workspace-query-bridge', 'query.projectSearch', { projectId, query, wholeWord });
  assert.equal(model.results?.length, 2, JSON.stringify(model));
  assert.ok(model.results.every(hit => hit.preview.matchText === query));

  const directory = path.join(host.documents, 'craftsman');
  const scene = fs.readdirSync(directory, { recursive: true }).filter(file => file.endsWith('.txt'))
    .map(file => path.join(directory, file)).find(file => fs.readFileSync(file, 'utf8') === text);
  assert.ok(scene);
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  const payload = {
    projectId, replacementText: 'X', results: model.results.map(result => ({
      id: result.id, source: result.source, expectedText: result.preview.matchText,
      range: { from: result.preview.from, to: result.preview.to },
    })),
  };
  return {
    host, scene, payload, sends,
    async preview() { return (await invoke('edit.replaceMassPreview', payload)).value; },
    async apply(previewPlan) { return (await invoke('edit.replaceMassApply', { ...payload, confirmed: true, previewPlan })).value; },
  };
}

// The old valid plan for this one plain-text scene. The RED run compares it
// with the registered Preview before sending it through registered Apply.
function legacyPlan(payload, sourceText) {
  const { projectId, replacementText, results } = payload;
  const matches = [...results].sort((a, b) => a.range.from - b.range.from);
  const { nodeId, title, contentHash: contentHashBefore } = matches[0].source;
  const operations = matches.map(match => ({
    operationId: `replace-mass-op-${digest(`${match.id}:${nodeId}:${match.range.from}:${match.range.to}`).slice(0, 16)}`,
    searchResultId: match.id, nodeId, range: match.range, expectedText: match.expectedText,
    expectedTextHash: digest(match.expectedText), sourceHashBefore: contentHashBefore,
  }));
  const replacementTextHash = digest(replacementText);
  const planId = digest(JSON.stringify({
    projectId, replacementTextHash, operations: operations.map(operation => ({
      searchResultId: operation.searchResultId, nodeId,
      from: operation.range.from, to: operation.range.to,
      expectedTextHash: operation.expectedTextHash, sourceHashBefore: contentHashBefore,
    })),
  })).slice(0, 24);
  const nextText = [...matches].reverse().reduce((text, { range }) =>
    text.slice(0, range.from) + replacementText + text.slice(range.to), sourceText);
  const plan = {
    schemaVersion: 'replace-mass-plan.v1', planId, projectId, replacementTextHash, operations,
    affectedScenes: [{ nodeId, title, operationCount: operations.length, contentHashBefore, contentHashAfter: digest(nextText) }],
    totals: { scenes: 1, operations: operations.length },
  };
  return { ...plan, commandId: 'cmd.project.edit.replaceMassPreview', planHash: digest(JSON.stringify(plan)) };
}

test('a split ZWJ grapheme is refused by Preview and by Apply with its formerly valid plan', async t => {
  const text = '👩‍🔬 and 👩‍🔬';
  const f = await openSearch(t, text, '👩');
  assert.deepEqual(f.payload.results.map(hit => hit.range), [{ from: 0, to: 2 }, { from: 10, to: 12 }]);
  const originalFiles = fs.readdirSync(path.dirname(f.scene), { recursive: true }).sort();
  const oldPlan = legacyPlan(f.payload, text);
  const preview = await f.preview();
  if (preview?.ready) assert.equal(preview.plan.planHash, oldPlan.planHash, 'the legacy fixture must match the live old Preview');
  const result = await f.apply(oldPlan);
  assert.equal(preview?.code, refusal, JSON.stringify({ preview, result }));
  assert.notEqual(preview?.ready, true);
  assert.equal(result?.code, refusal, JSON.stringify(result));
  assert.notEqual(result?.applied, true);
  assert.equal(fs.readFileSync(f.scene, 'utf8'), text);
  assert.deepEqual(fs.readdirSync(path.dirname(f.scene), { recursive: true }).sort(), originalFiles);
  assert.deepEqual(f.sends, []);
});

for (const [name, text, query] of [
  ['the base letter without its combining mark', 'Cafe\u0301 and Cafe\u0301', 'Cafe'],
  ['the combining mark without its base letter', 'Cafe\u0301 and Cafe\u0301', '\u0301'],
  ['one UTF-16 unit of a supplementary character', '😀 and 😀', '\ud83d'],
]) {
  test(`mass preview rejects ${name}`, async t => {
    const f = await openSearch(t, text, query);
    const result = await f.preview();
    assert.equal(result?.code, refusal, JSON.stringify(result));
    assert.notEqual(result?.ready, true);
    assert.equal(fs.readFileSync(f.scene, 'utf8'), text);
    assert.deepEqual(f.sends, []);
  });
}

for (const [name, text, query, expected, wholeWord] of [
  ['complete ZWJ graphemes', '👩‍🔬 and 👩‍🔬', '👩‍🔬', 'X and X'],
  ['complete combining graphemes', 'Cafe\u0301 and Cafe\u0301', 'Cafe\u0301', 'X and X'],
  ['ordinary substrings', 'alpha xalpha', 'alpha', 'X xX'],
  ['ordinary whole words', 'alpha xalpha alpha', 'alpha', 'X xalpha X', true],
]) {
  test(`mass replacement continues to accept ${name}`, async t => {
    const f = await openSearch(t, text, query, wholeWord);
    const preview = await f.preview();
    assert.equal(preview?.ready, true, JSON.stringify(preview));
    const result = await f.apply(preview.plan);
    assert.equal(result?.applied, true, JSON.stringify(result));
    assert.equal(fs.readFileSync(f.scene, 'utf8'), expected);
    assert.equal(f.host.editor.content, expected);
  });
}
