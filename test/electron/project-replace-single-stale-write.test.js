'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const openMain = require('../support/atlas-reader-main.cjs');

const replaceId = 'cmd.project.edit.replaceSingleSafe';
const original = 'alpha beta';
const replacement = 'delta beta';
const newer = 'alpha beta with a newer edit';
const queryChannel = 'ui:workspace-query-bridge';
const signalChannel = 'ui:save-lifecycle-signal-bridge';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function edit(host, content, generation) {
  host.editor = { ...host.editor, content, generation };
  const signal = await host.invoke(signalChannel, 'signal.localDirty.set', { state: true, generation });
  assert.equal(signal.ok, true, JSON.stringify(signal));
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const created = await host.invoke('ui:command-bridge', 'cmd.project.lifecycle.create', { projectName: 'Synthetic Search Replace' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const projectId = created.value.projectId;
  await edit(host, original, 1);
  const saved = await host.invoke('ui:command-bridge', 'cmd.project.save', {});
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const query = async term => host.invoke(queryChannel, 'query.projectSearch', { projectId, query: term });
  const found = await query('alpha');
  assert.equal(found.projectId, projectId);
  assert.equal(found.results?.length, 1, JSON.stringify(found));
  const [result] = found.results;
  assert.equal(result.preview.matchText, 'alpha');
  assert.equal(result.source.contentHash, digest(original));
  const root = path.join(host.documents, 'craftsman');
  const relative = fs.readdirSync(root, { recursive: true }).filter(file => file.endsWith('.txt'))
    .find(file => fs.readFileSync(path.join(root, file), 'utf8') === original);
  assert.ok(relative, 'Save did not publish the search source');
  const scenePath = path.join(root, relative);
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  return {
    host, scenePath, query, sends,
    payload: {
      projectId, searchResultId: result.id, source: result.source,
      range: { from: result.preview.from, to: result.preview.to },
      expectedText: result.preview.matchText, replacementText: 'delta',
    },
  };
}

function assertRefused(result, reason) {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.equal(result?.reason, reason, JSON.stringify(result));
  assert.notEqual(result?.applied, true);
}

function assertNoPublication(sends) {
  assert.equal(sends.some(({ channel, message }) => channel === 'editor:set-text' || message.state === false), false);
}

function coldReadScene(scenePath) {
  const markdownUrl = pathToFileURL(path.resolve(__dirname, '../../src/io/markdown/index.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { readMarkdownWithTransactionRecovery } = await import(process.argv[1]);
    const result = await readMarkdownWithTransactionRecovery(process.argv[2]);
    process.stdout.write(result.text);
  `, markdownUrl, scenePath], { encoding: 'utf8', timeout: 10000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test('ordinary project search replacement commits through the registered command and remains readable', async t => {
  const { host, scenePath, payload, query, sends } = await fixture(t);
  const bridge = await host.invoke('ui:command-bridge', replaceId, payload);
  const result = bridge.value;
  assert.equal(result?.applied, true, JSON.stringify(bridge));
  assert.equal(result.receipt.contentHashBefore, digest(original));
  assert.equal(result.receipt.contentHashAfter, digest(replacement));
  assert.equal(result.receipt.recovery.snapshotCreated, true);
  assert.equal(fs.readFileSync(result.receipt.recovery.snapshotPath, 'utf8'), original);
  const markdown = await import('../../src/io/markdown/index.mjs');
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, replacement);
  assert.equal((await query('delta')).results[0]?.preview.matchText, 'delta');
  assert.ok(sends.some(({ channel, message }) => channel === 'editor:set-text' && message.content === replacement));
});

test('an already stale search hash refuses replacement without disk or editor changes', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  fs.writeFileSync(scenePath, newer);
  const bridge = await host.invoke('ui:command-bridge', replaceId, payload);
  assertRefused(bridge.value, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), newer);
  assertNoPublication(sends);
});

test('a newer scene before the disk queue refuses replacement before recovery staging', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let wrote = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      fs.writeFileSync(scenePath, newer);
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(...args) {
          wrote = true;
          return markdown.writeMarkdownWithTransactionRecovery(...args);
        },
      };
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(wrote, false);
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, newer);
  assertNoPublication(sends);
});

test('an existing unresolved or corrupt recovery intent is preserved without starting a replacement write', async t => {
  const { host, scenePath, payload, query, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const intentPath = markdown.buildTransactionIntentPath(scenePath);
  const unresolved = JSON.stringify({
    schemaVersion: 'markdown-transaction-intent.v1', transactionId: 'existing-transaction',
    targetPath: scenePath, state: 'SNAPSHOT_CREATED', nextTextHash: digest(newer),
  });
  for (const intentBytes of [unresolved, '{incomplete-intent']) {
    fs.writeFileSync(intentPath, intentBytes);
    assert.equal((await query('alpha')).results[0]?.id, payload.searchResultId);
    let written = 0;
    const result = await host.main.handleReplaceSingleSafeCommand(payload, {
      async loadMarkdownIoModule() {
        return {
          ...markdown,
          writeMarkdownWithTransactionRecovery(...args) {
            written += 1;
            return markdown.writeMarkdownWithTransactionRecovery(...args);
          },
        };
      },
    });
    assertRefused(result, 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING');
    assert.equal(written, 0);
    assert.equal(fs.readFileSync(intentPath, 'utf8'), intentBytes);
    assert.equal(fs.readFileSync(scenePath, 'utf8'), original);
    assertNoPublication(sends);
  }
});

test('a scene changed after staging aborts before rename and remains readable with its snapshot', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let staged;
  let renamed = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          assert.equal(target, scenePath);
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            async afterTempWrite() {
              staged = await markdown.readTransactionIntent(scenePath);
              assert.equal(staged?.state, 'SNAPSHOT_CREATED');
              fs.writeFileSync(scenePath, newer);
            },
            afterRename() { renamed = true; },
          });
        },
      };
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(renamed, false);
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal(coldReadScene(scenePath), newer);
  assert.equal(fs.readFileSync(staged.snapshotPath, 'utf8'), original);
  assertNoPublication(sends);
});

for (const [label, currentScene, reason] of [
  ['a revised scene', newer, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH'],
  ['an unchanged scene', original, 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING'],
]) {
  test(`late replacement preserves a different transaction intent with ${label}`, async t => {
    const { host, scenePath, payload, sends } = await fixture(t);
    const markdown = await import('../../src/io/markdown/index.mjs');
    let otherIntent;
    const result = await host.main.handleReplaceSingleSafeCommand(payload, {
      async loadMarkdownIoModule() {
        return {
          ...markdown,
          writeMarkdownWithTransactionRecovery(target, content, options) {
            return markdown.writeMarkdownWithTransactionRecovery(target, content, {
              ...options,
              async afterTempWrite() {
                const staged = await markdown.readTransactionIntent(scenePath);
                otherIntent = { ...staged, transactionId: `${staged.transactionId}-other` };
                fs.writeFileSync(staged.intentPath, JSON.stringify(otherIntent));
                if (currentScene !== original) fs.writeFileSync(scenePath, currentScene);
              },
            });
          },
        };
      },
    });
    assertRefused(result, reason);
    assert.deepEqual(await markdown.readTransactionIntent(scenePath), otherIntent);
    assert.equal(fs.readFileSync(scenePath, 'utf8'), currentScene);
    assertNoPublication(sends);
  });
}

test('a scene edited during the transaction ownership read is not replaced', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let changed = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        async readTransactionIntent(target) {
          const intent = await markdown.readTransactionIntent(target);
          if (!changed && intent?.state === 'SNAPSHOT_CREATED') {
            fs.writeFileSync(scenePath, newer);
            changed = true;
          }
          return intent;
        },
      };
    },
  });
  assert.equal(changed, true);
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal(coldReadScene(scenePath), newer);
  assertNoPublication(sends);
});

test('a dirty draft before the queue blocks replacement without a write or a clean acknowledgement', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      await edit(host, newer, 2);
      return markdown;
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_DIRTY_EDITOR_BLOCKED');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), original);
  assert.equal(host.editor.content, newer);
  assert.equal(host.editor.generation, 2);
  assertNoPublication(sends);
});

test('a committed replacement preserves a draft edited before post-commit publication', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            async afterRename() { await edit(host, newer, 2); },
          });
        },
      };
    },
  });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, replacement);
  assert.equal(host.editor.content, newer);
  assert.equal(host.editor.generation, 2);
  assertNoPublication(sends);
});

test('a later durable edit is not replaced in the editor by an older successful receipt', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            afterRename() { fs.writeFileSync(scenePath, newer); },
          });
        },
      };
    },
  });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(result.receipt.contentHashAfter, digest(replacement));
  assert.equal(coldReadScene(scenePath), newer);
  assertNoPublication(sends);
});
