'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const openMain = require('../support/atlas-reader-main.cjs');
const { sha256Hex } = require('../../src/core/browser-safe-hash.cjs');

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

const previewCommand = 'cmd.project.edit.replaceMassPreview';
const applyCommand = 'cmd.project.edit.replaceMassApply';

function bulkReplaceRenderer(projectId, results, invoke) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.style = {};
    }

    append(...children) {
      for (const child of children) child.parent = this;
      this.children.push(...children);
    }

    get isConnected() { return this.tag === 'body' || Boolean(this.parent?.isConnected); }
    getClientRects() { return this.isConnected ? [{}] : []; }
    setAttribute(name, value) { this.attributes[name] = value; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    remove() {
      this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    focus() { document.activeElement = this; }
    select() { this.selection = this.value; }
  }

  const body = new Element('body');
  const input = new Element('input');
  const trigger = new Element('button');
  input.value = 'alpha';
  body.append(input, trigger);
  const document = {
    body, activeElement: trigger,
    createElement: tag => new Element(tag),
    querySelector: () => body.children.find(child => child.tag === 'dialog' && child.open),
  };
  const calls = [];
  const statuses = [];
  const refreshes = [];
  let schedulePublicationRefresh = true;
  const vmContext = vm.createContext({
    COMMAND_BUS_ROUTE: 'command.bus',
    EXTRA_COMMAND_IDS: { EDIT_REPLACE_MASS_PREVIEW: previewCommand, EDIT_REPLACE_MASS_APPLY: applyCommand },
    projectSearchState: { projectId, results, sequence: 1, state: 'ready', stale: false },
    currentProjectId: projectId, currentDocumentId: results[0].source.nodeId,
    currentTreeContentPublicationId: 'original-publication', atlasPublicationEpoch: 0, localEditGeneration: 1,
    currentLeftTab: 'search', projectSearchWorkspace: { hidden: false }, projectSearchRefreshTimer: null,
    document, leftSearchInput: input, sha256Hex, crypto: webcrypto, TextEncoder,
    invalidateAtlasPublications() { vmContext.atlasPublicationEpoch += 1; },
    clearProjectSearchSaveFailureStatus() {},
    renderProjectSearchResults() {},
    showEditorPanelFor() { vmContext.projectSearchWorkspace.hidden = true; },
    renderTree() {
      if (!schedulePublicationRefresh) return;
      vmContext.projectSearchRefreshTimer = () => {
        vmContext.projectSearchRefreshTimer = null;
        return vmContext.refreshProjectSearchResults(input.value);
      };
    },
    async refreshProjectSearchResults(query) { refreshes.push(query); },
    updateStatusText: message => statuses.push(message),
    window: {
      electronAPI: { async invokeUiCommandBridge(request) {
        const { commandId, payload } = structuredClone(request);
        calls.push({ commandId, payload });
        return invoke(commandId, payload);
      } },
    },
  });
  const renderer = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
  for (const [start, end] of [
    ['async function invokePreloadUiCommandBridge(', 'async function invokeWorkspaceQueryBridge('],
    ['let projectSearchReplacePending = null;', 'function applyLeftTab('],
  ]) {
    const from = renderer.indexOf(start);
    const to = renderer.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    vm.runInContext(renderer.slice(from, to), vmContext);
  }

  const publicationStart = renderer.indexOf('    const replaceSearch = projectSearchReplacePending?.observePublication ?',
    renderer.indexOf('window.electronAPI.onEditorSetText('));
  const publicationEnd = renderer.indexOf('    renderProjectSearchResults();', publicationStart);
  const renderStart = renderer.indexOf("    const resolvedTitle = title || '';", publicationEnd);
  const renderEnd = renderer.indexOf("    updateSaveStateText('loaded');", renderStart);
  assert.ok(publicationStart >= 0 && publicationEnd > publicationStart
    && renderStart > publicationEnd && renderEnd > renderStart);
  const click = (dialog, label) => {
    const button = dialog.children.at(-1).children.find(item => item.textContent === label);
    assert.ok(button, label);
    button.dispatchEvent(new Event('click'));
  };
  return {
    calls, statuses, refreshes, document, trigger, vmContext,
    open() {
      const done = vmContext.replaceVisibleProjectSearchResults(trigger);
      const dialog = document.querySelector();
      assert.equal(dialog?.children[0].textContent, 'Заменить показанные совпадения');
      const [label, field, actions] = dialog.children[1].children;
      assert.equal(label.htmlFor, field.id);
      assert.equal(document.activeElement, field);
      assert.equal(field.value, '');
      const press = name => {
        const button = actions.children.find(item => item.textContent === name);
        assert.ok(button, name);
        button.dispatchEvent(new Event('click'));
      };
      return { done, dialog, field, press, request(value) { field.value = value; press('Предпросмотр'); } };
    },
    review() {
      const dialog = document.querySelector();
      assert.equal(dialog?.children[0].textContent, 'Предпросмотр массовой замены');
      assert.equal(document.activeElement.textContent, 'Отмена');
      const [, summary, replacement, list] = dialog.children;
      assert.equal(dialog.attributes['aria-describedby'], summary.id);
      return {
        summary: summary.textContent, replacement: replacement.textContent,
        rows: list.children.map(row => row.textContent),
        cancel: () => click(dialog, 'Отмена'), apply: () => click(dialog, 'Применить замену'),
      };
    },
    newerSearch() {
      vmContext.projectSearchState = { ...vmContext.projectSearchState, sequence: vmContext.projectSearchState.sequence + 1, state: 'loading' };
    },
    publish(content, refresh = true) {
      schedulePublicationRefresh = refresh;
      vmContext.nextProjectId = projectId;
      vmContext.nextDocumentId = vmContext.currentDocumentId;
      vmContext.currentTreeContentPublicationId = '';
      vmContext.content = content;
      vmContext.title = 'Current scene';
      vmContext.shouldRevealActiveDocument = false;
      vm.runInContext(`{${renderer.slice(publicationStart, publicationEnd)}${renderer.slice(renderStart, renderEnd)}}`, vmContext);
    },
  };
}

function bulkFixture(includeSibling = false) {
  const projectId = 'synthetic-project';
  const nodeId = 'synthetic-scene';
  const source = { type: 'document', kind: 'scene', field: 'body', title: 'Сцена A', nodeId, contentHash: sha256Hex('alpha and alpha') };
  const results = [
    { id: 'hit-1', source, preview: { text: 'alpha and', matchText: 'alpha', from: 0, to: 5 } },
    { id: 'hit-2', source, preview: { text: 'and alpha', matchText: 'alpha', from: 10, to: 15 } },
  ];
  if (includeSibling) {
    results.push({
      id: 'hit-3',
      source: { ...source, nodeId: 'synthetic-sibling', title: 'Сцена B', contentHash: sha256Hex('alpha') },
      preview: { text: 'alpha', matchText: 'alpha', from: 0, to: 5 },
    });
  }
  return { projectId, results };
}

function previewReply(payload) {
  const operations = payload.results.map(result => ({
    searchResultId: result.searchResultId, nodeId: result.source.nodeId, sourceHashBefore: result.source.contentHash,
    range: result.range, expectedText: result.expectedText,
  }));
  const affectedScenes = Array.from(new Map(payload.results.map(result => [result.source.nodeId, result.source])).values(), source => ({
    nodeId: source.nodeId, title: source.title,
    operationCount: operations.filter(operation => operation.nodeId === source.nodeId).length,
    contentHashBefore: source.contentHash,
    contentHashAfter: sha256Hex(source.nodeId === 'synthetic-scene'
      ? payload.replacementText + ' and ' + payload.replacementText : payload.replacementText),
  }));
  return {
    ok: true, value: { ok: true, preview: true, ready: true, plan: {
      schemaVersion: 'replace-mass-plan.v1', commandId: previewCommand, planId: 'synthetic-plan',
      projectId: payload.projectId, planHash: sha256Hex('plan'), replacementTextHash: sha256Hex(payload.replacementText),
      operations, affectedScenes, totals: { scenes: affectedScenes.length, operations: operations.length },
    } },
  };
}

test('Bulk Preview input keeps composing Enter and cancel outside the bridge', async () => {
  const { projectId, results } = bulkFixture();
  const ui = bulkReplaceRenderer(projectId, results, () => assert.fail('Unexpected IPC'));
  const opened = ui.open();
  const composingEnter = new Event('keydown', { cancelable: true });
  Object.defineProperties(composingEnter, {
    target: { value: opened.field }, key: { value: 'Enter' }, isComposing: { value: true },
  });
  opened.dialog.dispatchEvent(composingEnter);
  assert.equal(opened.dialog.open, true);
  opened.dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  await opened.done;
  assert.deepEqual(ui.calls, []);
  assert.equal(ui.document.activeElement, ui.trigger);
});

test('Bulk Preview renders the exact registered plan and cancel never sends Apply', async () => {
  const { projectId, results } = bulkFixture();
  const ui = bulkReplaceRenderer(projectId, results, (id, payload) => {
    assert.equal(id, previewCommand);
    return previewReply(payload);
  });
  const opened = ui.open();
  opened.request('🧩');
  await new Promise(setImmediate);
  const review = ui.review();
  assert.equal(review.summary, 'Сцен для замены — 1. Совпадений — 2.');
  assert.equal(review.replacement, 'Текст замены: 🧩');
  assert.deepEqual(review.rows, ['Сцена A — alpha and', 'Сцена A — and alpha']);
  assert.deepEqual(ui.calls.map(call => call.payload.replacementText), ['🧩']);
  review.cancel();
  await opened.done;
  assert.deepEqual(ui.calls.map(call => call.commandId), [previewCommand]);
  assert.deepEqual(ui.refreshes, []);
  assert.equal(ui.document.activeElement, ui.trigger);
});

test('Bulk Preview drops both delayed outcomes after a same-query search starts', async () => {
  for (const success of [true, false]) {
    const { projectId, results } = bulkFixture();
    const deferred = Promise.withResolvers();
    const ui = bulkReplaceRenderer(projectId, results, () => deferred.promise);
    const opened = ui.open();
    opened.request('');
    await new Promise(setImmediate);
    assert.deepEqual(ui.calls.map(call => call.payload.replacementText), ['']);
    ui.newerSearch();
    deferred.resolve(success ? previewReply(ui.calls[0].payload) : { ok: false, reason: 'STALE' });
    await opened.done;
    assert.equal(ui.document.querySelector(), undefined);
    assert.deepEqual(ui.calls.map(call => call.commandId), [previewCommand]);
    assert.deepEqual(ui.statuses, []);
    assert.deepEqual(ui.refreshes, []);
  }
});

test('Bulk Preview refuses a stale confirmation and a mismatched reply plan', async () => {
  const { projectId, results } = bulkFixture();
  const stale = bulkReplaceRenderer(projectId, results, (id, payload) => previewReply(payload));
  const pending = stale.open();
  pending.request('delta');
  await new Promise(setImmediate);
  const review = stale.review();
  stale.newerSearch();
  review.apply();
  await pending.done;
  assert.deepEqual(stale.calls.map(call => call.commandId), [previewCommand]);
  assert.deepEqual(stale.statuses, []);
  assert.deepEqual(stale.refreshes, []);

  const broken = bulkReplaceRenderer(projectId, results, (id, payload) => {
    const reply = previewReply(payload);
    reply.value.plan.operations[1].range = { from: 0, to: 5 };
    return reply;
  });
  const opened = broken.open();
  opened.request('delta');
  await opened.done;
  assert.equal(broken.document.querySelector(), undefined);
  assert.deepEqual(broken.calls.map(call => call.commandId), [previewCommand]);
  assert.deepEqual(broken.statuses, ['Массовая замена заблокирована: результаты устарели']);
});

function applyReply(plan) {
  return {
    ok: true, value: { ok: true, applied: true, receipt: {
      schemaVersion: 'replace-mass-receipt.v1', commandId: applyCommand, operation: 'replaceMassApply',
      receiptId: 'synthetic-receipt', projectId: plan.projectId, planId: plan.planId, planHash: plan.planHash,
      replacementTextHash: plan.replacementTextHash, applied: true, totals: plan.totals,
      scenes: plan.affectedScenes.map(scene => ({ ...scene, recovery: { snapshotCreated: true } })),
    } },
  };
}

async function startBulkApply(includeSibling = false) {
  const { projectId, results } = bulkFixture(includeSibling);
  const deferred = Promise.withResolvers();
  let plan;
  const ui = bulkReplaceRenderer(projectId, results, (id, payload) => {
    if (id === previewCommand) {
      const reply = previewReply(payload);
      plan = reply.value.plan;
      return reply;
    }
    assert.equal(id, applyCommand);
    assert.deepEqual(payload.previewPlan, plan);
    assert.equal(payload.confirmed, true);
    return deferred.promise;
  });
  const opened = ui.open();
  opened.request('delta');
  await new Promise(setImmediate);
  ui.review().apply();
  await new Promise(setImmediate);
  assert.deepEqual(ui.calls.map(call => call.commandId), [previewCommand, applyCommand]);
  return { ui, done: opened.done, plan, resolve: deferred.resolve };
}

test('Bulk Apply drops old success, partial and failure after a same-query search starts', async () => {
  for (const outcome of ['applied', 'partial', 'failure']) {
    const { ui, plan, resolve, done } = await startBulkApply();
    ui.newerSearch();
    const newerSearch = ui.vmContext.projectSearchState;
    const value = outcome === 'partial' ? { code: 'E_REPLACE_MASS_APPLY_PARTIAL' } : null;
    resolve(outcome === 'applied' ? applyReply(plan) : { ok: false, reason: 'STALE', value });
    await done;
    assert.equal(ui.vmContext.projectSearchState, newerSearch);
    assert.deepEqual(ui.statuses, []);
    assert.deepEqual(ui.refreshes, []);
  }
});

test('Bulk Apply reports current failure or partial without refreshing Search', async () => {
  for (const [value, status] of [
    [{ code: 'E_REPLACE_MASS_APPLY_PARTIAL' }, 'Массовая замена завершилась частично. Проверьте затронутые сцены.'],
    [null, 'Массовая замена отклонена или откатана'],
  ]) {
    const { ui, resolve, done } = await startBulkApply();
    resolve({ ok: false, reason: 'STALE', value });
    await done;
    assert.deepEqual(ui.statuses, [status]);
    assert.deepEqual(ui.refreshes, []);
  }
});

test('Bulk Apply reports current success with a single Search refresh', async () => {
  for (const publication of ['none', 'without-timer', 'with-timer']) {
    const { ui, plan, resolve, done } = await startBulkApply();
    if (publication !== 'none') ui.publish('delta and delta', publication === 'with-timer');
    resolve(applyReply(plan));
    await done;
    assert.deepEqual(ui.statuses, ['Массовая замена применена: 2']);
    const hasStockTimer = publication === 'with-timer';
    assert.deepEqual(ui.refreshes, hasStockTimer ? [] : ['alpha']);
    if (hasStockTimer) await ui.vmContext.projectSearchRefreshTimer();
    assert.deepEqual(ui.refreshes, ['alpha']);
  }
});

test('Bulk Apply rejects a foreign publication or mismatched Main receipt', async () => {
  for (const mismatch of ['publication-hash', 'plan-id', 'scene-hash']) {
    const { ui, plan, resolve, done } = await startBulkApply();
    ui.publish(mismatch === 'publication-hash' ? 'foreign bytes' : 'delta and delta', false);
    const reply = applyReply(plan);
    if (mismatch === 'plan-id') reply.value.receipt.planId = 'different-plan';
    if (mismatch === 'scene-hash') reply.value.receipt.scenes[0].contentHashAfter = sha256Hex('foreign bytes');
    resolve(reply);
    await done;
    assert.deepEqual(ui.statuses, []);
    assert.deepEqual(ui.refreshes, []);
  }
});

test('Bulk Apply does not publish late status or a second refresh after its timer fires during hashing', async () => {
  const { ui, plan, resolve, done } = await startBulkApply();
  const hashingStarted = Promise.withResolvers();
  const digest = Promise.withResolvers();
  ui.vmContext.crypto = { subtle: { digest() {
    hashingStarted.resolve();
    return digest.promise;
  } } };
  ui.publish('delta and delta');
  resolve(applyReply(plan));
  await hashingStarted.promise;
  await ui.vmContext.projectSearchRefreshTimer();
  digest.resolve(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('delta and delta')));
  await done;
  assert.deepEqual(ui.statuses, []);
  assert.deepEqual(ui.refreshes, ['alpha']);
});

function rollbackReply(plan, partial) {
  const [active, sibling] = plan.affectedScenes;
  assert.equal(plan.affectedScenes.length, 2);
  const completed = scene => ({
    nodeId: scene.nodeId,
    snapshotPath: '/synthetic/snapshot',
    ok: true,
    contentHashAfterRollback: scene.contentHashBefore,
  });
  const reason = partial ? 'REPLACE_MASS_APPLY_PARTIAL' : 'REPLACE_MASS_APPLY_ROLLED_BACK';
  return { ok: false, reason, value: {
    ok: false, code: 'E_' + reason, op: applyCommand, reason, details: {
      message: 'Synthetic Apply failure', appliedBeforeFailure: 2,
      rollback: [
        partial ? { nodeId: sibling.nodeId, snapshotPath: '/synthetic/snapshot', ok: false, reason: 'E_REPLACE_MASS_STALE' }
          : completed(sibling),
        completed(active),
      ],
    },
  } };
}

test('Bulk Apply preserves only the matching rollback status after its restored-scene publication', async () => {
  for (const [partial, status] of [
    [true, 'Массовая замена завершилась частично. Проверьте затронутые сцены.'],
    [false, 'Массовая замена отклонена или откатана'],
  ]) {
    const { ui, plan, resolve, done } = await startBulkApply(true);
    ui.publish('alpha and alpha');
    assert.equal(ui.vmContext.projectSearchState.sequence, 2);
    resolve(rollbackReply(plan, partial));
    await done;
    assert.deepEqual(ui.statuses, [status]);
    assert.deepEqual(ui.refreshes, []);
    await ui.vmContext.projectSearchRefreshTimer();
    assert.deepEqual(ui.refreshes, ['alpha']);
  }
});

test('Bulk Apply ignores rollback publications without a matching restored stable ID and hash', async () => {
  for (const mismatch of ['foreign-bytes', 'wrong-hash', 'failed-entry', 'duplicate-entry', 'wrong-stable-id']) {
    const { ui, plan, resolve, done } = await startBulkApply(true);
    const reply = rollbackReply(plan, true);
    const entries = reply.value.details.rollback;
    const active = entries[1];
    if (mismatch === 'wrong-hash') active.contentHashAfterRollback = sha256Hex('different bytes');
    if (mismatch === 'failed-entry') active.ok = false;
    if (mismatch === 'duplicate-entry') entries.push(active);
    if (mismatch === 'wrong-stable-id') active.nodeId = 'different-scene';
    ui.publish(mismatch === 'foreign-bytes' ? 'different bytes' : 'alpha and alpha');
    resolve(reply);
    await done;
    assert.deepEqual(ui.statuses, []);
    assert.deepEqual(ui.refreshes, []);
    await ui.vmContext.projectSearchRefreshTimer();
    assert.deepEqual(ui.refreshes, ['alpha']);
  }
});

test('Bulk Apply cannot attach its own rollback warning to a newer Search with the same query', async () => {
  for (const partial of [true, false]) {
    const { ui, plan, resolve, done } = await startBulkApply(true);
    ui.publish('alpha and alpha');
    await ui.vmContext.projectSearchRefreshTimer();
    ui.newerSearch();
    const newerSearch = ui.vmContext.projectSearchState;
    assert.equal(newerSearch.sequence, 3);
    resolve(rollbackReply(plan, partial));
    await done;
    assert.equal(ui.vmContext.projectSearchState, newerSearch);
    assert.deepEqual(ui.statuses, []);
    assert.deepEqual(ui.refreshes, ['alpha']);
  }
});

test('Bulk Apply rechecks the stock refresh timer after hashing a restored scene', async () => {
  const { ui, plan, resolve, done } = await startBulkApply(true);
  const hashingStarted = Promise.withResolvers();
  const digest = Promise.withResolvers();
  ui.vmContext.crypto = { subtle: { digest() {
    hashingStarted.resolve();
    return digest.promise;
  } } };
  ui.publish('alpha and alpha');
  resolve(rollbackReply(plan, true));
  await hashingStarted.promise;
  await ui.vmContext.projectSearchRefreshTimer();
  digest.resolve(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('alpha and alpha')));
  await done;
  assert.deepEqual(ui.statuses, []);
  assert.deepEqual(ui.refreshes, ['alpha']);
});

test('the renderer reports a partial mass replacement from the registered command bridge', async t => {
  const f = await fixture(t);
  const inspectedPreview = Promise.withResolvers();
  let changed;
  let applied;
  const ui = bulkReplaceRenderer(f.projectId, f.results, async (id, payload) => {
    const reply = await f.host.invoke('ui:command-bridge', id, payload);
    if (id === previewCommand) inspectedPreview.resolve({ reply, payload });
    if (id === applyCommand) applied = reply;
    return reply;
  });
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
    const opened = ui.open();
    opened.request('delta');
    const { reply } = await inspectedPreview.promise;
    await new Promise(setImmediate);
    const review = ui.review();
    assert.equal(review.summary, 'Сцен для замены — 2. Совпадений — 4.');
    assert.deepEqual(ui.calls.map(call => call.commandId), [previewCommand]);
    review.apply();
    await opened.done;
    assert.deepEqual(ui.calls.map(call => call.commandId), [previewCommand, applyCommand]);
    assert.deepEqual(ui.calls[1].payload, {
      ...ui.calls[0].payload, confirmed: true, previewPlan: reply.value.plan,
    });
  } finally {
    fs.promises.rename = rename;
  }
  assert.ok(changed, 'the registered apply did not reach a scene rename');
  assert.equal(applied?.ok, false, JSON.stringify(applied));
  assert.equal(applied.value?.code, 'E_REPLACE_MASS_APPLY_PARTIAL', JSON.stringify(applied));
  assert.deepEqual(ui.statuses, ['Массовая замена завершилась частично. Проверьте затронутые сцены.']);
  assert.ok(coldRead(changed).endsWith(newerEdit));
  assert.ok(coldRead(f.other(changed)).endsWith(newerEdit));
});
