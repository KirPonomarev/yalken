'use strict';

const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { mountRenderer } = require('../support/search-publication-renderer.cjs');

const projectId = 'synthetic-book';
const sceneText = { first: 'alpha beta alpha', second: 'Next alpha scene' };

async function createHarness({ openReply } = {}) {
  const { buildProjectSearchReadModel } = await import('../../src/derived/projectSearchReadModel.mjs');
  const projection = buildProjectSearchReadModel({
    projectId, options: { query: 'alpha' },
    sources: Object.entries(sceneText).map(([nodeId, text]) => ({
      nodeId, text, kind: 'scene', field: 'body', contentHash: createHash('sha256').update(text).digest('hex'),
    })),
  });
  const ipc = new EventEmitter();
  const effects = [];
  const statusMessages = [];
  const commandTargets = [];
  const opening = [];
  const digests = [];
  const frames = new Map();
  let nextFrame = 0;
  let nextTree = null;
  ipc.send = () => {};
  ipc.invoke = async (channel, request) => {
    if (channel === 'ui:workspace-query-bridge' && request.queryId === 'query.projectSearch') return projection;
    if (channel === 'ui:workspace-query-bridge' && request.queryId === 'query.projectTree') {
      const result = nextTree;
      nextTree = null;
      return result;
    }
    if (channel === 'ui:command-bridge' && request.commandId === 'cmd.project.document.open') {
      commandTargets.push({ projectId: request.payload.projectId, nodeId: request.payload.nodeId });
      if (openReply) return openReply;
      return new Promise(resolve => opening.push({ nodeId: request.payload.nodeId, resolve }));
    }
    return null;
  };
  const { renderer, status } = mountRenderer({
    ipc,
    crypto: { subtle: { digest(algorithm, bytes) {
      const digest = webcrypto.subtle.digest(algorithm, bytes);
      digests.push(digest);
      return digest;
    } } },
    requestFrame(callback) { frames.set(++nextFrame, callback); return nextFrame; },
    cancelFrame(id) { frames.delete(id); },
    onFocus() { effects.push('focus'); },
    onRange(from, to, text) {
      if (from === to) return;
      const { projectId: book, documentId } = renderer.composeEditorSnapshot();
      effects.push({ book, documentId, from, to, text });
    },
    onStatus(message) { statusMessages.push(message); },
  });
  assert.equal(ipc.listenerCount('editor:set-text'), 1);
  function publish(nodeId, content = sceneText[nodeId], bookId = projectId, liveText = content) {
    ipc.emit('editor:set-text', {}, { documentId: nodeId, projectId: bookId, content, kind: 'scene' });
    if (liveText !== content) renderer.setPlainText(liveText);
  }
  function click(nodeId, matchIndex) {
    const result = projection.results.filter(item => item.source.nodeId === nodeId)[matchIndex];
    assert.ok(result);
    return renderer.activateProjectSearchResult(result.id);
  }
  publish('first');
  renderer.applyLeftTab('search');
  await renderer.refreshProjectSearchResults('alpha');
  effects.length = 0;
  statusMessages.length = 0;
  return {
    effects, commandTargets, statusMessages,
    get status() { return status.textContent; },
    get statusVisibility() { return status.style.visibility || 'hidden'; },
    get pendingNodeId() { return renderer.pendingProjectSearchJump?.nodeId ?? null; },
    get draft() {
      const snapshot = renderer.composeEditorSnapshot();
      return { projectId: snapshot.projectId, documentId: snapshot.documentId, text: snapshot.plainText,
        generation: snapshot.generation, selection: { ...snapshot.selectionRange } };
    },
    setCaret(offset) { renderer.setSelectionRange(offset, offset); },
    notifyStatus(message) { ipc.emit('status-update', {}, message); },
    visibleStatus(text) { renderer.updateStatusText(text, { visible: true }); },
    clearSearchSaveFailure: renderer.clearProjectSearchSaveFailureStatus,
    acknowledge() { ipc.emit('set-dirty', {}, { state: false, ack: { kind: 'SAVED', savedGeneration: renderer.composeEditorSnapshot().generation } }); },
    leaveSearch() { renderer.applyLeftTab('project'); },
    changeQuery() { return renderer.refreshProjectSearchResults(''); },
    publish,
    activate: renderer.activateProjectSearchResult,
    getSearchRow(id) {
      const state = renderer.projectSearchState;
      const row = id ? renderer.getProjectSearchResultById(id) : state.results[0];
      return row && { book: state.projectId, nodeId: row.source.nodeId, id: row.id };
    },
    async loadBookTree(book) {
      nextTree = { ok: true, projectId: book, treeRevision: 0, lastMutation: null,
        root: { kind: 'roman-root', nodeId: 'roman', label: 'Рукопись', children: [] } };
      await renderer.loadTree();
      assert.equal(nextTree, null, 'the renderer must consume the new project tree');
    },
    async refresh() { renderer.applyLeftTab('search'); await renderer.refreshProjectSearchResults('alpha'); },
    async start(nodeId, matchIndex = 0) {
      const completed = click(nodeId, matchIndex);
      await new Promise(resolve => setImmediate(resolve));
      const request = opening.shift();
      assert.equal(request?.nodeId, nodeId);
      return { completed, reply: (answer = { ok: true, documentId: nodeId }) => request.resolve(answer) };
    },
    publishWithoutIdentity(content) { ipc.emit('editor:set-text', {}, { content }); },
    edit(text) { renderer.setPlainText(text); renderer.markAsModified(); },
    async flushDigests() { await Promise.all(digests.splice(0)); },
    async paint() {
      await this.flushDigests();
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback();
      }
    },
  };
}

const cancelledOpen = {
  ok: false,
  reason: 'COMMAND_EXECUTION_FAILED',
  value: { ok: false, cancelled: true },
  code: 'COMMAND_EXECUTION_FAILED',
};
const unavailableOpen = {
  ok: false,
  reason: 'E_PROJECT_DOCUMENT_OPEN_TARGET_CHANGED',
  value: { ok: false, error: 'E_PROJECT_DOCUMENT_OPEN_TARGET_CHANGED' },
  code: 'E_PROJECT_DOCUMENT_OPEN_TARGET_CHANGED',
};

test('a cancelled Search jump keeps the pre-switch Save error and the active draft', async () => {
  const h = await createHarness();
  h.edit('Черновик 🧭 в первой сцене');
  h.setCaret(4);
  const draft = h.draft;
  assert.deepEqual(draft.selection, { start: 4, end: 4 });
  const opening = await h.start('second');
  assert.equal(h.pendingNodeId, 'second');
  h.notifyStatus('Ошибка сохранения');
  assert.equal(h.statusVisibility, 'hidden');
  opening.reply(cancelledOpen);
  await opening.completed;
  await h.paint();

  assert.deepEqual(h.commandTargets, [{ projectId, nodeId: 'second' }]);
  assert.deepEqual(h.draft, draft);
  assert.deepEqual(h.effects, []);
  assert.equal(h.pendingNodeId, null);
  assert.equal(h.status, 'Ошибка сохранения');
  assert.equal(h.statusVisibility, 'visible');
  assert.deepEqual(h.statusMessages, ['Изменено', 'Ошибка сохранения', 'Ошибка сохранения']);
});

test('an earlier or missing Save message cannot make an ordinary Search cancellation visible', async () => {
  for (const priorStatus of ['', 'Ошибка сохранения']) {
    const h = await createHarness();
    h.edit('Unsaved text');
    if (priorStatus) h.notifyStatus(priorStatus);
    const opening = await h.start('second');
    opening.reply(cancelledOpen);
    await opening.completed;

    assert.equal(h.statusVisibility, 'hidden');
    assert.deepEqual(h.effects, []);
  }
});

test('a stale Search cancellation cannot reveal a Save message over a changed draft or newer context', async () => {
  for (const supersede of [
    h => h.edit('new revision'),
    h => h.publish('first'),
    h => h.acknowledge(),
    h => h.leaveSearch(),
    h => h.changeQuery(),
  ]) {
    const h = await createHarness();
    h.edit('Unsaved text');
    const opening = await h.start('second');
    h.notifyStatus('Ошибка сохранения');
    supersede(h);
    opening.reply(cancelledOpen);
    await opening.completed;

    assert.equal(h.statusVisibility, 'hidden');
    assert.deepEqual(h.effects, []);
  }

  const h = await createHarness();
  h.edit('Unsaved text');
  const older = await h.start('first');
  h.notifyStatus('Ошибка сохранения');
  const newer = await h.start('second');
  h.publish('second');
  newer.reply();
  await newer.completed;
  await h.paint();
  older.reply(cancelledOpen);
  await older.completed;

  assert.equal(h.status, 'Источник открыт');
  assert.equal(h.statusVisibility, 'hidden');
  assert.deepEqual(h.effects, ['focus', { book: projectId, documentId: 'second', from: 5, to: 10, text: 'alpha' }]);
});

test('a Search Save message can clear its own status and leaves another visible owner intact', async () => {
  for (const replaceStatus of [false, true]) {
    const h = await createHarness();
    h.edit('Unsaved text');
    const opening = await h.start('second');
    h.notifyStatus('Ошибка сохранения');
    opening.reply(cancelledOpen);
    await opening.completed;
    assert.equal(h.statusVisibility, 'visible');

    if (replaceStatus) h.visibleStatus('Чужое сообщение');
    h.clearSearchSaveFailure('Сохранено');

    assert.equal(h.status, replaceStatus ? 'Чужое сообщение' : 'Сохранено');
    assert.equal(h.statusVisibility, replaceStatus ? 'visible' : 'hidden');
  }

  const h = await createHarness();
  h.edit('Unsaved text');
  const opening = await h.start('second');
  h.notifyStatus('Ошибка сохранения');
  h.visibleStatus('Чужое сообщение');
  opening.reply(cancelledOpen);
  await opening.completed;

  assert.equal(h.status, 'Чужое сообщение');
  assert.equal(h.statusVisibility, 'visible');
  h.clearSearchSaveFailure('Сохранено');
  assert.equal(h.status, 'Чужое сообщение');
});

test('search locate focuses the exact match in the current scene or a newly opened scene', async () => {
  for (const [nodeId, from, to] of [['first', 0, 5], ['second', 5, 10]]) {
    const h = await createHarness();
    const opening = await h.start(nodeId);
    if (nodeId === 'first') h.publish(nodeId);
    opening.reply();
    await opening.completed;
    if (nodeId === 'second') h.publish(nodeId);
    await h.paint();
    assert.deepEqual(h.effects, ['focus', { book: projectId, documentId: nodeId, from, to, text: 'alpha' }]);
    assert.deepEqual(h.draft.selection, { start: from, end: to });
  }
});

test('search locate refuses a revised scene even when the original range still spells the query', async () => {
  const h = await createHarness();
  const opening = await h.start('first');
  h.publish('first', 'alpha revised beta alpha');
  opening.reply();
  await opening.completed;
  await h.paint();
  assert.deepEqual(h.effects, []);
});

test('search locate does not focus or select after an edit or document switch before the frame', async () => {
  for (const interrupt of [
    h => h.edit('New alpha beta alpha'),
    h => h.publish('second'),
    h => h.publish('first', sceneText.first, 'another-book'),
  ]) {
    const h = await createHarness();
    const opening = await h.start('first');
    h.publish('first');
    opening.reply();
    await opening.completed;
    await h.flushDigests();
    interrupt(h);
    await h.paint();
    assert.deepEqual(h.effects, []);
  }
});

test('search locate checks the live editor text even when the raw scene revision matches', async () => {
  for (const liveText of ['wrong beta alpha', 'a']) {
    const h = await createHarness();
    const opening = await h.start('first');
    h.publish('first', sceneText.first, projectId, liveText);
    opening.reply();
    await opening.completed;
    await h.paint();
    assert.deepEqual(h.effects, []);
  }
});

test('Locate leaves a foreign publication unselected even when its text and offsets match', async () => {
  for (const [book, node] of [[projectId, 'third'], ['another-book', 'second']]) {
    const h = await createHarness();
    const opening = await h.start('second');
    opening.reply();
    await opening.completed;
    h.publish(node, sceneText.second, book);
    await h.paint();

    assert.deepEqual(h.commandTargets, [{ projectId, nodeId: 'second' }]);
    const draft = h.draft;
    assert.equal(draft.projectId, book);
    assert.equal(draft.documentId, node);
    assert.equal(draft.text.slice(5, 10), 'alpha');
    assert.deepEqual(h.effects, [], 'Locate must not focus or select inside the foreign publication');
    assert.deepEqual(draft.selection, { start: 0, end: 0 });
  }
});

test('a result from a different project cannot dispatch an open in the active project', async () => {
  const h = await createHarness({ openReply: cancelledOpen });
  const result = h.getSearchRow();
  assert.ok(result?.id);
  assert.equal(result.book, projectId);
  assert.equal(result.nodeId, 'first');

  // A tree reply can change the active book before Search refreshes its rows.
  await h.loadBookTree('another-book');
  assert.equal(h.draft.projectId, 'another-book');
  assert.deepEqual(h.getSearchRow(result.id), result);
  await h.activate(result.id);
  assert.deepEqual(h.commandTargets, [], 'a retained Search result cannot open a node in another book');
});

test('leaving and returning to the target cannot revive the jump while its old reply is pending', async () => {
  for (const navigateAway of [h => h.publish('first', sceneText.first, 'another-book'), h => h.publish('second')]) {
    const h = await createHarness();
    const opening = await h.start('first');
    h.publish('first');
    navigateAway(h);
    h.publish('first');
    opening.reply();
    await opening.completed;
    await h.paint();
    assert.deepEqual(h.effects, []);
  }
});

test('an editor publication without explicit project and document identity cannot authorize a search jump', async () => {
  const h = await createHarness();
  const opening = await h.start('first');
  h.publishWithoutIdentity(sceneText.first);
  opening.reply();
  await opening.completed;
  await h.paint();
  assert.deepEqual(h.effects, []);
});

test('a cancelled open cannot select and an old failed reply cannot clear a later search jump', async () => {
  const h = await createHarness();
  const cancelled = await h.start('first');
  h.publish('first');
  cancelled.reply({ ok: false, cancelled: true });
  await cancelled.completed;
  await h.paint();
  assert.deepEqual(h.effects, []);

  for (const oldReply of [cancelledOpen, unavailableOpen]) {
    const current = await createHarness();
    const older = await current.start('first');
    const newer = await current.start('second');
    current.notifyStatus('Готово');
    older.reply(oldReply);
    await older.completed;
    assert.equal(current.pendingNodeId, 'second');
    assert.equal(current.status, 'Готово');
    assert.deepEqual(current.statusMessages, ['Готово']);
    current.publish('second');
    newer.reply();
    await newer.completed;
    await current.paint();
    assert.deepEqual(current.effects, ['focus', { book: projectId, documentId: 'second', from: 5, to: 10, text: 'alpha' }]);
  }
});

test('a current Search jump still reports a genuine Open refusal', async () => {
  const h = await createHarness();
  const opening = await h.start('second');
  opening.reply(unavailableOpen);
  await opening.completed;
  await h.paint();

  assert.equal(h.pendingNodeId, null);
  assert.deepEqual(h.effects, []);
  assert.equal(h.status, 'Команда завершилась с ошибкой');
  assert.equal(h.statusVisibility, 'visible');
  assert.deepEqual(h.statusMessages, ['Команда завершилась с ошибкой']);
});

test('a later click supersedes an already queued selection in the same scene', async () => {
  const h = await createHarness();
  const first = await h.start('first');
  h.publish('first');
  first.reply();
  await first.completed;
  await h.flushDigests();

  await h.refresh();
  const latest = await h.start('first', 1);
  h.publish('first');
  latest.reply();
  await latest.completed;
  await h.paint();
  assert.deepEqual(h.effects, ['focus', { book: projectId, documentId: 'first', from: 11, to: 16, text: 'alpha' }]);
});
