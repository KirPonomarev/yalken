'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const openMain = require('../support/atlas-reader-main.cjs');

const firstText = 'alpha first alpha';
const secondText = 'alpha second alpha';
const newerEdit = ' plus a newer edit';
const newerDraft = 'A newer unsaved draft.';
const queryChannel = 'ui:workspace-query-bridge';

async function setDraft(host, content, generation) {
  host.editor = { ...host.editor, content, generation };
  const result = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
}

function coldRead(file) {
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '../../src/io/markdown/index.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { readMarkdownWithTransactionRecovery } = await import(process.argv[1]);
    process.stdout.write((await readMarkdownWithTransactionRecovery(process.argv[2])).text);
  `, moduleUrl, file], { encoding: 'utf8', timeout: 10000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload) => host.invoke('ui:command-bridge', `cmd.project.${id}`, payload);
  const created = await invoke('lifecycle.create', { projectName: 'Synthetic Mass Apply' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const projectId = created.value.projectId;
  await setDraft(host, firstText, 1);
  assert.equal((await invoke('save', {})).ok, true);
  const query = (id, payload) => host.invoke(queryChannel, id, { projectId, ...payload });
  const tree = await query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree));
  const chapter = tree.root.children.find(node => node.kind === 'roman-root')
    .children.find(node => node.kind === 'chapter-folder');
  const name = 'Synthetic Second Scene';
  const added = await invoke('tree.createNode', { projectId, parentNodeId: chapter.nodeId, kind: 'scene', name });
  assert.equal(added.value?.ok, true, JSON.stringify(added));

  const directory = path.join(host.documents, 'craftsman');
  const files = fs.readdirSync(directory, { recursive: true }).filter(file => file.endsWith('.txt'))
    .map(file => path.join(directory, file));
  const first = files.find(file => fs.readFileSync(file, 'utf8') === firstText);
  const second = files.find(file => file.endsWith(`${name}.txt`));
  assert.ok(first && second);
  fs.writeFileSync(second, secondText);
  const before = new Map([[first, firstText], [second, secondText]]);

  const found = await query('query.projectSearch', { query: 'alpha' });
  assert.equal(found.results?.length, 4, JSON.stringify(found));
  const payload = {
    projectId, replacementText: 'delta', results: found.results.map(result => ({
      id: result.id, source: result.source, expectedText: result.preview.matchText,
      range: { from: result.preview.from, to: result.preview.to },
    })),
  };
  const preview = await invoke('edit.replaceMassPreview', payload);
  assert.equal(preview.value?.ready, true, JSON.stringify(preview));
  const applyPayload = { ...payload, confirmed: true, previewPlan: preview.value.plan };
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  return {
    host, first, second, before, sends, projectId, results: found.results,
    other: file => file === first ? second : first,
    async apply() { return (await invoke('edit.replaceMassApply', applyPayload)).value; },
    applyWith(options) { return host.main.handleReplaceMassApplyCommand(applyPayload, options); },
  };
}

function assertFailed(result, code) {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.equal(result?.code, code, JSON.stringify(result));
  assert.notEqual(result.applied, true);
}

function assertNoPublication(sends) {
  assert.equal(sends.some(({ channel, message }) => channel === 'editor:set-text' || message.state === false), false);
}

test('ordinary explicit project-wide replacement applies two reviewed scenes through the bridge', async t => {
  const f = await fixture(t);
  const result = await f.apply();
  assert.equal(result?.applied, true, JSON.stringify(result));
  assert.equal(result.receipt.scenes.length, 2);
  assert.equal(coldRead(f.first), 'delta first delta');
  assert.equal(coldRead(f.second), 'delta second delta');
  assert.equal(f.host.editor.content, 'delta first delta');
});

test('a newer scene before the disk queue blocks the whole batch without invoking the writer', async t => {
  const f = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let writes = 0;
  const result = await f.applyWith({
    afterApplyPlanReady() { fs.appendFileSync(f.second, newerEdit); },
    async loadMarkdownIoModule() { return {
      ...markdown,
      writeMarkdownWithTransactionRecovery(...args) { writes += 1; return markdown.writeMarkdownWithTransactionRecovery(...args); },
    }; },
  });
  assertFailed(result, 'E_REPLACE_MASS_STALE');
  assert.equal(writes, 0);
  assert.equal(coldRead(f.first), firstText);
  assert.equal(coldRead(f.second), secondText + newerEdit);
  assertNoPublication(f.sends);
});

test('a later scene edited after a first commit is refused before the second write begins', async t => {
  const f = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let changed;
  let writes = 0;
  const result = await f.applyWith({
    afterSceneWrite({ sceneRecord, appliedCount }) {
      if (appliedCount === 1) {
        changed = f.other(sceneRecord.nodePath);
        fs.appendFileSync(changed, newerEdit);
      }
    },
    async loadMarkdownIoModule() { return {
      ...markdown,
      writeMarkdownWithTransactionRecovery(...args) { writes += 1; return markdown.writeMarkdownWithTransactionRecovery(...args); },
    }; },
  });
  assertFailed(result, 'E_REPLACE_MASS_APPLY_ROLLED_BACK');
  assert.equal(writes, 1);
  assert.equal(result.details.appliedBeforeFailure, 1);
  assert.equal(coldRead(changed), f.before.get(changed) + newerEdit);
  assert.equal(coldRead(f.other(changed)), f.before.get(f.other(changed)));
});

test('a second scene changed after staging aborts before rename and reopens with the newer edit', async t => {
  const f = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let changed;
  let writes = 0;
  const result = await f.applyWith({ async loadMarkdownIoModule() { return {
    ...markdown,
    writeMarkdownWithTransactionRecovery(file, text, options) {
      writes += 1;
      if (writes !== 2) return markdown.writeMarkdownWithTransactionRecovery(file, text, options);
      return markdown.writeMarkdownWithTransactionRecovery(file, text, {
        ...options,
        async afterTempWrite() {
          const intent = await markdown.readTransactionIntent(file);
          assert.equal(intent.state, 'SNAPSHOT_CREATED');
          changed = file;
          fs.appendFileSync(file, newerEdit);
        },
      });
    },
  }; } });
  assertFailed(result, 'E_REPLACE_MASS_APPLY_ROLLED_BACK');
  assert.equal(result.details.appliedBeforeFailure, 1);
  assert.equal(await markdown.readTransactionIntent(changed), null);
  assert.equal(coldRead(changed), f.before.get(changed) + newerEdit);
  assert.equal(coldRead(f.other(changed)), f.before.get(f.other(changed)));
});

test('a failed second write does not compensate over newer bytes in the first scene', async t => {
  const f = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let changed;
  let latest;
  let writes = 0;
  const result = await f.applyWith({
    afterSceneWrite({ sceneRecord, appliedCount }) {
      if (appliedCount === 1) {
        changed = sceneRecord.nodePath;
        fs.appendFileSync(changed, newerEdit);
        latest = fs.readFileSync(changed, 'utf8');
      }
    },
    async loadMarkdownIoModule() { return {
      ...markdown,
      async writeMarkdownWithTransactionRecovery(...args) {
        if (++writes === 2) throw new Error('Synthetic second write failure');
        return markdown.writeMarkdownWithTransactionRecovery(...args);
      },
    }; },
  });
  assertFailed(result, 'E_REPLACE_MASS_APPLY_PARTIAL');
  assert.equal(result.details.appliedBeforeFailure, 1);
  assert.equal(result.details.rollback[0]?.ok, false);
  assert.equal(result.details.rollback[0]?.reason, 'E_REPLACE_MASS_STALE');
  assert.equal(coldRead(changed), latest);
  assert.equal(coldRead(f.other(changed)), f.before.get(f.other(changed)));
  assertNoPublication(f.sends);
});

test('a known durable rename interrupted before completion can still be safely compensated', async t => {
  const f = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await f.applyWith({ async loadMarkdownIoModule() { return {
    ...markdown,
    writeMarkdownWithTransactionRecovery(file, text, options) {
      return markdown.writeMarkdownWithTransactionRecovery(file, text, {
        ...options,
        async afterRename(details) {
          await options.afterRename?.(details);
          throw new Error('Synthetic interruption after durable rename');
        },
      });
    },
  }; } });
  assertFailed(result, 'E_REPLACE_MASS_APPLY_ROLLED_BACK');
  assert.equal(result.details.appliedBeforeFailure, 1);
  assert.equal(result.details.rollback[0]?.ok, true);
  for (const [file, base] of f.before) {
    assert.equal(await markdown.readTransactionIntent(file), null);
    assert.equal(coldRead(file), base);
  }
});

for (const [label, expectedReason] of [
  ['before staging', 'RECOVERY_PENDING'], ['after rename without a durability signal', 'DURABILITY_UNCONFIRMED'],
]) {
  test(`an interrupted write ${label} keeps the exact pending intent without claiming rollback`, async t => {
    const f = await fixture(t);
    const markdown = await import('../../src/io/markdown/index.mjs');
    let interrupted;
    const result = await f.applyWith({ async loadMarkdownIoModule() { return {
      ...markdown,
      writeMarkdownWithTransactionRecovery(file, text, options) {
        interrupted = file;
        return markdown.writeMarkdownWithTransactionRecovery(file, text, {
          ...options,
          async afterStage(event) {
            await options.afterStage?.(event);
            if (label === 'before staging' && event.stage === 'INTENT_CREATED') throw Error('Synthetic staging interruption');
          },
          afterRename() { throw Error('Synthetic interruption before the durability signal'); },
        });
      },
    }; } });
    assertFailed(result, 'E_REPLACE_MASS_APPLY_PARTIAL');
    assert.equal(result.details.appliedBeforeFailure, 0);
    assert.equal(result.details.unconfirmedScene?.reason, expectedReason);
    assert.deepEqual(result.details.rollback, []);
    const intent = await markdown.readTransactionIntent(interrupted);
    assert.equal(intent?.state, label === 'before staging' ? 'INTENT_CREATED' : 'SNAPSHOT_CREATED');
    const prior = f.before.get(interrupted);
    assert.equal(fs.readFileSync(interrupted, 'utf8'), label === 'before staging' ? prior : prior.replaceAll('alpha', 'delta'));
    assert.equal(coldRead(f.other(interrupted)), f.before.get(f.other(interrupted)));
    assertNoPublication(f.sends);
  });
}

test('a completed batch does not replace a newer active draft or emit a false clean update', async t => {
  const f = await fixture(t);
  const result = await f.applyWith({
    async afterSceneWrite({ appliedCount }) {
      if (appliedCount === 2) await setDraft(f.host, newerDraft, 2);
    },
  });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(coldRead(f.first), 'delta first delta');
  assert.equal(coldRead(f.second), 'delta second delta');
  assert.equal(f.host.editor.content, newerDraft);
  assertNoPublication(f.sends);
});

test('the renderer reports a partial mass replacement from the registered command bridge', async t => {
  const f = await fixture(t);
  const renderer = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
  const messages = [];
  let changed;
  let applied;
  const EXTRA_COMMAND_IDS = {
    EDIT_REPLACE_MASS_PREVIEW: 'cmd.project.edit.replaceMassPreview',
    EDIT_REPLACE_MASS_APPLY: 'cmd.project.edit.replaceMassApply',
  };
  const sandbox = vm.createContext({
    COMMAND_BUS_ROUTE: 'command.bus', EXTRA_COMMAND_IDS,
    projectSearchState: { results: f.results }, currentProjectId: f.projectId,
    leftSearchInput: null,
    async refreshProjectSearchResults() {},
    updateStatusText: message => messages.push(message),
    window: {
      prompt: () => 'delta', confirm: () => true,
      electronAPI: { async invokeUiCommandBridge({ commandId, payload }) {
        const reply = await f.host.invoke('ui:command-bridge', commandId, structuredClone(payload));
        if (commandId === EXTRA_COMMAND_IDS.EDIT_REPLACE_MASS_APPLY) applied = reply;
        return reply;
      } },
    },
  });
  for (const [start, end] of [
    ['async function invokePreloadUiCommandBridge(', 'async function invokeWorkspaceQueryBridge('],
    ['function getReplaceableProjectSearchResults(', 'function applyLeftTab('],
  ]) {
    const from = renderer.indexOf(start);
    const to = renderer.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    vm.runInContext(renderer.slice(from, to), sandbox);
  }

  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    await rename(from, to);
    if (!changed && f.before.has(to)) {
      changed = to;
      fs.appendFileSync(to, newerEdit);
      fs.appendFileSync(f.other(to), newerEdit);
    }
  };
  try {
    await sandbox.replaceVisibleProjectSearchResults();
  } finally {
    fs.promises.rename = rename;
  }
  assert.ok(changed, 'the registered apply did not reach a scene rename');
  assert.equal(applied?.ok, false, JSON.stringify(applied));
  assert.equal(applied.value?.code, 'E_REPLACE_MASS_APPLY_PARTIAL', JSON.stringify(applied));
  assert.deepEqual(messages, ['Массовая замена завершилась частично. Проверьте затронутые сцены.']);
  assert.ok(coldRead(changed).endsWith(newerEdit));
  assert.ok(coldRead(f.other(changed)).endsWith(newerEdit));
});
