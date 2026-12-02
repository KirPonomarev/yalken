'use strict';

const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const editorSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const projectId = 'synthetic-book';
const sceneText = { first: 'alpha beta alpha', second: 'Next alpha scene' };

function sourceBetween(start, end) {
  const first = editorSource.indexOf(start);
  const last = editorSource.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return editorSource.slice(first, last);
}

async function createHarness() {
  const { buildProjectSearchReadModel } = await import('../../src/derived/projectSearchReadModel.mjs');
  const { sha256Hex } = await import('../../src/core/browser-safe-hash.mjs');
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { COMMAND_BUS_ROUTE, runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { registerProjectCommands, EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const projection = buildProjectSearchReadModel({
    projectId,
    options: { query: 'alpha' },
    sources: Object.entries(sceneText).map(([nodeId, text]) => ({
      nodeId, text, kind: 'scene', field: 'body', contentHash: createHash('sha256').update(text).digest('hex'),
    })),
  });
  const frames = [];
  const effects = [];
  const statusMessages = [];
  const statusElement = { textContent: '', style: {} };
  const opening = [];
  const commandTargets = [];
  const digests = [];
  const registry = createCommandRegistry();
  registerProjectCommands(registry, {
    electronAPI: {
      invokeUiCommandBridge({ commandId, payload }) {
        assert.equal(commandId, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
        commandTargets.push({ projectId: payload.projectId, nodeId: payload.nodeId });
        return new Promise(resolve => opening.push({ nodeId: payload.nodeId, resolve }));
      },
    },
  });
  const runCommand = createCommandRunner(registry, {
    capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' },
  });
  let liveText = sceneText.first;
  let liveSelection = { from: 4, to: 4 };
  let notifyStatus;
  const sandbox = vm.createContext({
    projectSearchState: { sequence: 0 },
    pendingProjectSearchJump: null,
    currentProjectId: projectId,
    currentDocumentId: 'first',
    currentDocumentKind: 'scene',
    currentRightTab: '',
    currentLeftTab: 'search',
    atlasPublicationEpoch: 0,
    localEditGeneration: 0,
    lastAckedGeneration: 0,
    localDirty: false,
    activeDocumentRevealRequested: false,
    metaEnabled: false,
    EXTRA_COMMAND_IDS,
    COMMAND_BUS_ROUTE,
    runCommand,
    runCommandThroughBus,
    isTiptapMode: true,
    statusElement,
    initialDocumentFailureStatus: null,
    heldCommandStatusMessage: false,
    uiErrorMapDoc: require('../../src/runtime-governance/renderer/ui-errors.json'),
    window: { electronAPI: { onStatusUpdate(listener) { notifyStatus = listener; } } },
    sha256Hex,
    TextEncoder,
    crypto: { subtle: { digest(algorithm, bytes) {
      const digest = webcrypto.subtle.digest(algorithm, bytes);
      digests.push(digest);
      return digest;
    } } },
    getEffectiveDocumentId: node => node.nodeId,
    getEffectiveDocumentKind: node => node.kind,
    normalizeProjectId: value => typeof value === 'string' ? value.trim() : '',
    invalidateAtlasPublications() { sandbox.atlasPublicationEpoch += 1; },
    requestAnimationFrame: callback => frames.push(callback),
    getPlainText: () => liveText,
    focusEditorSurface: () => effects.push('focus'),
    setSelectionRange(from, to) {
      liveSelection = { from, to };
      effects.push({ from, to, text: liveText.slice(from, to) });
    },
    updateMetaVisibility() {},
    updateInspectorSnapshot() {},
    refreshMetadataInspector() {},
    applyLeftTab() {},
    updateWarningStateText() {},
    updatePerfHintText() {},
  });
  vm.runInContext([
    sourceBetween('const UI_ERROR_MAP_SCHEMA_VERSION =', 'const ZOOM_DEFAULT ='),
    sourceBetween('function sanitizeUiErrorMap(', 'async function invokePreloadUiCommandBridge('),
    sourceBetween('function updateStatusText(', 'function holdInitialDocumentFailure('),
    sourceBetween('  window.electronAPI.onStatusUpdate(', '  window.electronAPI.onSetDirty('),
  ].join('\n'), sandbox);
  const updateStatusText = sandbox.updateStatusText;
  sandbox.updateStatusText = (message, options) => {
    if (message) statusMessages.push(message);
    updateStatusText(message, options);
  };
  vm.runInContext(sourceBetween('async function openDocumentNode(', 'function captureNodeNameTarget('), sandbox);
  vm.runInContext(sourceBetween('function normalizeProjectSearchReadModel(', 'function setProjectSearchStatus('), sandbox);
  vm.runInContext(sourceBetween('function getProjectSearchResultById(', 'async function replaceProjectSearchResult('), sandbox);
  sandbox.projectSearchState = sandbox.normalizeProjectSearchReadModel(projection);
  const applyPublication = new vm.Script(sourceBetween(
    '    applyPendingProjectSearchJump(', '    if (previousProjectId !== currentProjectId)',
  ));

  function click(nodeId, matchIndex) {
    const result = projection.results.filter(item => item.source.nodeId === nodeId)[matchIndex];
    assert.ok(result);
    return sandbox.activateProjectSearchResult(result.id);
  }

  return {
    effects,
    commandTargets,
    statusMessages,
    get status() { return statusElement.textContent; },
    get statusVisibility() { return statusElement.style.visibility || 'hidden'; },
    get pendingNodeId() { return sandbox.pendingProjectSearchJump?.nodeId ?? null; },
    get draft() {
      return { projectId: sandbox.currentProjectId, documentId: sandbox.currentDocumentId,
        text: liveText, generation: sandbox.localEditGeneration, selection: liveSelection };
    },
    notifyStatus,
    visibleStatus(text) { sandbox.updateStatusText(text, { visible: true }); },
    clearSearchSaveFailure(text) { sandbox.clearProjectSearchSaveFailureStatus(text); },
    acknowledge() {
      sandbox.lastAckedGeneration = sandbox.localEditGeneration;
      sandbox.localDirty = false;
    },
    leaveSearch() { sandbox.currentLeftTab = 'project'; },
    changeQuery() { sandbox.projectSearchState.sequence += 1; },
    click,
    async start(nodeId, matchIndex = 0) {
      const completed = click(nodeId, matchIndex);
      await new Promise(resolve => setImmediate(resolve));
      const request = opening.shift();
      assert.equal(request?.nodeId, nodeId);
      return { completed, reply: (answer = { ok: true, documentId: nodeId }) => request.resolve(answer) };
    },
    publish(nodeId, content = sceneText[nodeId], bookId = projectId, text = content) {
      sandbox.currentProjectId = bookId;
      sandbox.currentDocumentId = nodeId;
      sandbox.invalidateAtlasPublications();
      liveText = text;
      Object.assign(sandbox, { hasProjectId: true, projectId: bookId, documentId: nodeId, content });
      applyPublication.runInContext(sandbox);
    },
    publishWithoutIdentity(content) {
      sandbox.invalidateAtlasPublications();
      liveText = content;
      Object.assign(sandbox, { hasProjectId: false, projectId: '', documentId: '', content });
      applyPublication.runInContext(sandbox);
    },
    edit(text) {
      liveText = text;
      sandbox.localEditGeneration += 1;
      sandbox.localDirty = true;
    },
    async flushDigests() { await Promise.allSettled(digests.splice(0)); },
    async paint() {
      await this.flushDigests();
      for (const frame of frames.splice(0)) frame();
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
  const draft = h.draft;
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
  assert.deepEqual(h.statusMessages, ['Ошибка сохранения', 'Ошибка сохранения']);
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
  assert.deepEqual(h.effects, ['focus', { from: 5, to: 10, text: 'alpha' }]);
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
  const h = await createHarness();
  for (const [nodeId, from, to] of [['first', 0, 5], ['second', 5, 10]]) {
    const opening = await h.start(nodeId);
    if (nodeId === 'first') h.publish(nodeId);
    opening.reply();
    await opening.completed;
    if (nodeId === 'second') h.publish(nodeId);
    await h.paint();
    assert.deepEqual(h.effects.splice(0), ['focus', { from, to, text: 'alpha' }]);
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

test('a result from a different project cannot dispatch an open in the active project', async () => {
  const h = await createHarness();
  h.publish('first', sceneText.first, 'another-book');
  const click = h.click('first', 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.commandTargets, []);
  await click;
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
    assert.deepEqual(current.effects, ['focus', { from: 5, to: 10, text: 'alpha' }]);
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
  assert.deepEqual(h.statusMessages, ['Команда завершилась с ошибкой', 'Источник недоступен']);
});

test('a later click supersedes an already queued selection in the same scene', async () => {
  const h = await createHarness();
  const first = await h.start('first');
  h.publish('first');
  first.reply();
  await first.completed;
  await h.flushDigests();

  const latest = await h.start('first', 1);
  h.publish('first');
  latest.reply();
  await latest.completed;
  await h.paint();
  assert.deepEqual(h.effects, ['focus', { from: 11, to: 16, text: 'alpha' }]);
});
