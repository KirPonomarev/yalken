'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');

const original = 'alpha beta alpha';
const secondText = 'alpha second alpha';
const newerText = 'A newer version of this scene.';
const newerDraft = 'A newer unsaved draft.';
const queryChannel = 'ui:workspace-query-bridge';
const digest = content => createHash('sha256').update(content).digest('hex');

async function setDraft(host, content, generation) {
  host.editor = { ...host.editor, content, generation };
  const result = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
}

async function startFixture(t, twoScenes = false) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload) => host.invoke('ui:command-bridge', `cmd.project.${id}`, payload);
  const created = await invoke('lifecycle.create', { projectName: 'Synthetic Mass Rollback' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const projectId = created.value.projectId;
  await setDraft(host, original, 1);
  assert.equal((await invoke('save', {})).ok, true);

  const directory = path.join(host.documents, 'craftsman');
  const sceneFiles = () => fs.readdirSync(directory, { recursive: true })
    .filter(file => file.endsWith('.txt')).map(file => path.join(directory, file));
  if (twoScenes) {
    const tree = await host.invoke(queryChannel, 'query.projectTree', { projectId, tab: 'roman' });
    assert.equal(tree.ok, true, JSON.stringify(tree));
    const chapter = tree.root.children.find(node => node.kind === 'roman-root')
      .children.find(node => node.kind === 'chapter-folder');
    const name = 'Synthetic Second Scene';
    const createdScene = await invoke('tree.createNode', { projectId, parentNodeId: chapter.nodeId, kind: 'scene', name });
    assert.equal(createdScene.value?.ok, true, JSON.stringify(createdScene));
    const secondPath = sceneFiles().find(file => file.endsWith(`${name}.txt`));
    assert.ok(secondPath);
    fs.writeFileSync(secondPath, secondText);
  }

  const query = await host.invoke(queryChannel, 'query.projectSearch', { projectId, query: 'alpha' });
  assert.equal(query.results?.length, twoScenes ? 4 : 2, JSON.stringify(query));
  const batchPayload = {
    projectId, replacementText: 'delta', results: query.results.map(result => ({
      id: result.id, source: result.source, expectedText: result.preview.matchText,
      range: { from: result.preview.from, to: result.preview.to },
    })),
  };
  const preview = await invoke('edit.replaceMassPreview', batchPayload);
  assert.equal(preview.value?.ready, true, JSON.stringify(preview));
  const applied = await invoke('edit.replaceMassApply', {
    ...batchPayload, confirmed: true, previewPlan: preview.value.plan,
  });
  assert.equal(applied.value?.applied, true, JSON.stringify(applied));
  const receipt = applied.value.receipt;
  assert.equal(receipt.scenes.length, twoScenes ? 2 : 1);
  const scenes = receipt.scenes.map(record => {
    const file = sceneFiles().find(candidate => digest(fs.readFileSync(candidate)) === record.contentHashAfter);
    assert.ok(file);
    const snapshot = fs.readFileSync(record.recovery.snapshotPath, 'utf8');
    assert.equal(digest(snapshot), record.contentHashBefore);
    return { ...record, file, before: snapshot, applied: fs.readFileSync(file, 'utf8') };
  });
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  const rollbackPayload = { receiptId: receipt.receiptId };
  return {
    host, scenes, sends,
    async rollback() { return (await invoke('edit.replaceMassRollback', rollbackPayload)).value; },
    rollbackWith(options) { return host.main.handleReplaceMassRollbackCommand(rollbackPayload, options); },
  };
}

function assertRefused(result, reason) {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.notEqual(result?.rolledBack, true);
  assert.equal(result?.reason, reason, JSON.stringify(result));
}

function assertNoPublication(sends) {
  assert.equal(sends.some(({ channel, message }) => channel === 'editor:set-text' || message.state === false), false);
}

test('explicit rollback restores an unchanged scene through the registered command and consumes its receipt', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  const result = await f.rollback();
  assert.equal(result.rolledBack, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(scene.file, 'utf8'), scene.before);
  assert.equal(f.host.editor.content, scene.before);
  assertRefused(await f.rollback(), 'REPLACE_MASS_ROLLBACK_RECEIPT_NOT_FOUND');
});

test('one newer saved scene blocks rollback for the whole set before writing either scene', async t => {
  const f = await startFixture(t, true);
  const [first, late] = f.scenes;
  fs.writeFileSync(late.file, newerText);
  assertRefused(await f.rollback(), 'REPLACE_MASS_ROLLBACK_STALE_SOURCE_HASH');
  assert.equal(fs.readFileSync(first.file, 'utf8'), first.applied);
  assert.equal(fs.readFileSync(late.file, 'utf8'), newerText);
  assertNoPublication(f.sends);
});

test('explicit rollback protects a newer unsaved draft and does not change the scene on disk', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  await setDraft(f.host, newerDraft, 2);
  assertRefused(await f.rollback(), 'REPLACE_MASS_ROLLBACK_DIRTY_EDITOR_BLOCKED');
  assert.equal(fs.readFileSync(scene.file, 'utf8'), scene.applied);
  assert.equal(f.host.editor.content, newerDraft);
  assert.equal(f.host.editor.generation, 2);
  assertNoPublication(f.sends);
});

test('rollback rejects snapshot bytes that no longer match the receipt before modifying the scene', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  fs.writeFileSync(scene.recovery.snapshotPath, 'Unexpected snapshot');
  assertRefused(await f.rollback(), 'REPLACE_MASS_ROLLBACK_STALE_SNAPSHOT');
  assert.equal(fs.readFileSync(scene.file, 'utf8'), scene.applied);
  assertNoPublication(f.sends);
});

test('the explicit rollback refuses a late scene change between write staging and rename', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  const markdown = await import('../../src/io/markdown/index.mjs');
  let staged = false;
  const result = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      atomicWriteFile(target, content, options) {
        return markdown.atomicWriteFile(target, content, {
          ...options,
          afterTempWrite() { staged = true; fs.writeFileSync(scene.file, newerText); },
        });
      },
    };
  } });
  assert.equal(staged, true);
  assertRefused(result, 'REPLACE_MASS_ROLLBACK_STALE_SOURCE_HASH');
  assert.equal(fs.readFileSync(scene.file, 'utf8'), newerText);
  assertNoPublication(f.sends);
});

test('a partial rollback reports what committed and retries only the remaining matching scene', async t => {
  const f = await startFixture(t, true);
  const [second, first] = f.scenes;
  const markdown = await import('../../src/io/markdown/index.mjs');
  const attempted = [];
  const interrupt = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      async atomicWriteFile(target, content, options) {
        attempted.push(target);
        if (attempted.length === 2) throw Object.assign(new Error('Synthetic interruption'), { code: 'E_TEST_INTERRUPTED' });
        return markdown.atomicWriteFile(target, content, options);
      },
    };
  } });
  assert.deepEqual(attempted, [first.file, second.file]);
  assertRefused(interrupt, 'REPLACE_MASS_ROLLBACK_PARTIAL');
  assert.equal(interrupt.rollback.find(item => item.nodeId === first.nodeId)?.ok, true);
  assert.equal(interrupt.rollback.find(item => item.nodeId === second.nodeId)?.ok, false);
  assert.equal(fs.readFileSync(first.file, 'utf8'), first.before);
  assert.equal(fs.readFileSync(second.file, 'utf8'), second.applied);

  fs.writeFileSync(second.file, newerText);
  assertRefused(await f.rollback(), 'REPLACE_MASS_ROLLBACK_STALE_SOURCE_HASH');
  assert.equal(fs.readFileSync(second.file, 'utf8'), newerText);

  fs.writeFileSync(second.file, second.applied);
  const retried = [];
  const result = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      atomicWriteFile(target, content, options) {
        retried.push(target);
        return markdown.atomicWriteFile(target, content, options);
      },
    };
  } });
  assert.deepEqual(retried, [second.file]);
  assert.equal(result.rolledBack, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(first.file, 'utf8'), first.before);
  assert.equal(fs.readFileSync(second.file, 'utf8'), second.before);
});

test('a rollback that committed on disk does not clear a newer draft before editor publication', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      atomicWriteFile(target, content, options) {
        return markdown.atomicWriteFile(target, content, {
          ...options,
            async afterRename(details) {
              await options.afterRename(details);
              await setDraft(f.host, newerDraft, 2);
            },
        });
      },
    };
  } });
  assert.equal(result.rolledBack, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(scene.file, 'utf8'), scene.before);
  assert.equal(f.host.editor.content, newerDraft);
  assertNoPublication(f.sends);
});

test('an error after rename reports bytes on disk without a success receipt or a repeated write', async t => {
  const f = await startFixture(t);
  const [scene] = f.scenes;
  const markdown = await import('../../src/io/markdown/index.mjs');
  const interrupted = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      atomicWriteFile(target, content, options) {
        return markdown.atomicWriteFile(target, content, {
          ...options,
          async afterRename(details) {
            await options.afterRename(details);
            throw new Error('Synthetic error after rename');
          },
        });
      },
    };
  } });
  assertRefused(interrupted, 'REPLACE_MASS_ROLLBACK_PARTIAL');
  assert.equal(interrupted.rollback[0]?.durablyRestored, true);
  assert.equal(interrupted.rollback[0]?.matchesSnapshotOnDisk, true);
  assert.equal(fs.readFileSync(scene.file, 'utf8'), scene.before);
  assertNoPublication(f.sends);

  let writes = 0;
  const retry = await f.rollbackWith({ async loadMarkdownIoModule() {
    return {
      ...markdown,
      atomicWriteFile(...args) { writes += 1; return markdown.atomicWriteFile(...args); },
    };
  } });
  assert.equal(retry.rolledBack, true, JSON.stringify(retry));
  assert.equal(retry.rollback[0]?.alreadyRestored, true);
  assert.equal(writes, 0);
  assert.equal(f.host.editor.content, scene.before);
});
