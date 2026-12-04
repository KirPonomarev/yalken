'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vm = require('node:vm');
const { test } = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const { getProductCommandRecord } = require('../../src/shared/productCommandRegistry.cjs');
const {
  createWriterAuthoredAlternativeProfileProjection, createWriterRevisionPassProfileProjection,
  evaluateWriterLocalCommandAccess,
} = require('../../src/core/writer-local-profile-v1.cjs');

const copy = 'manualMap.group.copy';
const undo = 'manualMap.group.copyUndo';
const queryId = 'query.manualMapWorkbench';
const mapId = 'routes';
const groupId = 'walkers';
const bookName = 'Synthetic group copy';
const profileSettings = { isPackaged: true, platform: 'darwin' };

function invokeCommand(host, id, payload) {
  return host.invoke('ui:command-bridge', id, payload);
}
function mustSucceed(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.value;
}
function assertApplied(reply) {
  const value = mustSucceed(reply);
  assert.equal(value.receipt.status, 'APPLIED');
  assert.equal(value.receipt.storageWritten, true);
  return value;
}
function errorCodes(value) {
  return [value?.error?.code, value?.error?.reason, value?.error?.details?.innerCode,
    value?.value?.error?.code, value?.value?.error?.reason, value?.value?.error?.details?.innerCode];
}
function assertRefused(reply, code) {
  assert.equal(reply.ok, false);
  assert.ok(errorCodes(reply).includes(code), JSON.stringify({ expected: code, reason: reply.reason, codes: errorCodes(reply) }));
}
function readStartup(host) {
  assert.equal(host.startup.receiveCount, 1);
  assert.deepEqual(host.startup.events.map(event => event.channel), ['load-file-fulfilled', 'editor:set-text', 'set-dirty']);
  assert.equal(host.startup.events[1].payload.content, '');
  assert.deepEqual(host.startup.events[2].payload, { state: false, ack: null });
}
function loadHostForReopen(profileRoot, transformMain = source => source) {
  const file = path.resolve('test/support/atlas-reader-main.cjs');
  let source = fs.readFileSync(file, 'utf8');
  for (const [before, after] of [
    ["const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));",
      "const root = arguments[1].profileRoot;"],
    ['fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });'],
    ["+ fs.readFileSync(mainPath, 'utf8'), mainPath);", "+ options.transformMain(fs.readFileSync(mainPath, 'utf8')), mainPath);"],
  ]) {
    assert.equal(source.split(before).length, 2, before);
    source = source.replace(before, after);
  }
  const hostModule = new Module(file, module);
  hostModule.filename = file;
  hostModule.paths = Module._nodeModulePaths(path.dirname(file));
  hostModule._compile(source, file);
  return t => hostModule.exports(t, { completeStartup: true, profileRoot, transformMain });
}

function workbench(host, projectId, requestedMapId) {
  return host.invoke('ui:workspace-query-bridge', queryId, { projectId, mapId: requestedMapId });
}
function preview(host, intent) {
  return host.invoke('ui:workspace-query-bridge', queryId, { groupCopyPreview: intent });
}
function readPreview(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.groupCopyPreview;
}

async function setup(t, addFixture = {}) {
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  readStartup(host);
  const command = async (id, payload) => mustSucceed(await invokeCommand(host, id, payload));
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: bookName });
  const base = { projectId, mapId, editorMode: 'tiptap' };
  const hostIntent = { projectId, mapId, groupId };
  const manuscript = 'Тестовая рукопись. Группа на карте не меняет эту сцену.\n';
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, documentId, content: manuscript, plainText: manuscript, generation };
  mustSucceed(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  await command('cmd.project.save', {});
  await command('manualMap.create', { ...base, title: 'Пути' });
  for (const [index, nodeId] of ['shore', 'bridge', 'hill'].entries()) {
    await command('manualMap.node.add', { ...base, nodeId, nodeKind: 'note', label: nodeId,
      position: { x: index * 13, y: -index } });
  }
  for (const [edgeId, toNodeId] of [['inside', 'bridge'], ['outside', 'hill']]) {
    await command('manualMap.edge.add', { ...base, edgeId, edgeKind: 'link', fromNodeId: 'shore', toNodeId, label: edgeId });
  }
  await command('manualMap.group.create', { ...base, groupId: 'other', label: 'Другая группа', nodeIds: ['shore', 'hill'] });
  await command('manualMap.group.create', { ...base, groupId, label: 'Путь к мосту', nodeIds: ['shore', 'bridge'] });
  if (addFixture.secondMap) {
    await command('manualMap.create', { ...base, mapId: 'second', title: 'Вторая карта' });
    await command('manualMap.node.add', { ...base, mapId: 'second', nodeId: 'neighbor', nodeKind: 'note',
      label: 'Сосед', position: { x: 1, y: 1 } });
  }
  const book = path.join(host.documents, 'craftsman', bookName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const bytes = () => fs.readFileSync(manifestPath);
  const maps = () => JSON.parse(bytes()).manualMaps.maps;
  function protectedBytes() {
    return Object.fromEntries(fs.readdirSync(book, { recursive: true }).sort().flatMap(relative => {
      const file = path.join(book, relative);
      return fs.statSync(file).isFile() && (/\.txt$/u.test(relative) || /wp201|tree/i.test(relative))
        ? [[relative, fs.readFileSync(file)]] : [];
    }));
  }
  const protectedBefore = protectedBytes();
  assert.ok(Object.values(protectedBefore).some(value => value.toString() === manuscript));
  assert.ok(Object.keys(protectedBefore).length > 1, 'WP201 or tree evidence must be present');
  return { host, projectId, command, base, hostIntent, book, bytes, maps, protectedBytes, protectedBefore };
}

async function openWorkbenchDraft(fixture, state, selectedId = null) {
  const { reduceManualMapListKeyboardIntent } = await import('../../src/derived/mindmap/manualMapListKeyboardParity.mjs');
  const source = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  const section = (start, end) => {
    const from = source.indexOf(start), to = source.indexOf('\n' + end, from);
    assert.ok(from >= 0 && to > from, start);
    return source.slice(from, to);
  };
  const elements = [];
  let confirmFocus = 0, listFocus = 0;
  let finish;
  let commandReply;
  const completion = new Promise(resolve => { finish = resolve; });
  const packets = [];
  const commands = [];
  const document = { createElement: () => ({ dataset: {}, isConnected: true, addEventListener(_type, click) { this.click = click; } }) };
  class List {
    isConnected = true;
    closest(selector) {
      if (selector.includes('data-manual-map-plan-host')) return host;
      if (selector.includes('listbox')) return this;
      return null;
    }
    focus() { document.activeElement = this; listFocus++; }
  }
  let list = new List();
  let visibleResult;
  document.activeElement = list;
  const form = {
    manualMapControlCurrent: () => true,
    get dataset() { return { manualMapCommandId: scope.manualMapCommandDraft.commandId }; },
    querySelector(selector) {
      if (selector === '[data-manual-map-selection-target]') {
        return { dataset: { manualMapSelectionTarget: scope.manualMapCommandDraft.targetId } };
      }
      return selector === '[data-manual-map-operation-result]' ? visibleResult : null;
    },
    querySelectorAll: () => [],
    insertBefore(result) {
      visibleResult = result;
      result.remove = () => { visibleResult = undefined; };
    },
  };
  class WorkbenchHost {
    querySelector(selector) { return selector === '[role="listbox"]' ? list : { focus() { confirmFocus++; } }; }
    querySelectorAll() { return [form]; }
  }
  const host = new WorkbenchHost();
  const otherRow = state.listParity.rows.find(row => row.rowKind === 'group' && row.rowId !== selectedId);
  if (selectedId) assert.ok(otherRow);
  const plain = value => JSON.parse(JSON.stringify(value));
  const scope = vm.createContext({
    host, state, runtime: { listParity: state.listParity, sourceGraph: state.graph },
    parent: { appendChild(button) { elements.push(button); } },
    currentProjectId: fixture.projectId, manualMapListState: { activeRowId: otherRow?.rowId || '' }, manualMapTransientViewState: {},
    manualMapDraftEffect: null, manualMapDraftOwnership: 0, manualMapDraftRevision: 0,
    manualMapCommandDraft: null, manualMapDraftContext: null, manualMapWorkbenchState: state,
    atlasCommandPublicationSequence: 0, MANUAL_MAP_DEFAULT_VIEWPORT: {}, manualMapPinnedNodeIds: new Set(), manualMapDragState: null,
    manualMapWorkbenchHost: null, manualMapPlanHost: host, HTMLElement: WorkbenchHost,
    normalizeManualMapViewState: view => view,
    captureAtlasPublication: () => () => true,
    captureManualMapControlContext: () => () => true,
    document, Element: List, reduceManualMapListKeyboardIntent, getManualMapEventGraph: () => state.graph,
    renderManualMapWorkbenchState() {
      list.isConnected = false; list = new List();
      if (scope.manualMapCommandDraft) {
        scope.syncManualMapCommandDraftControls();
        finish(plain(scope.manualMapCommandDraft));
      }
    },
    isNavigatorContextCommandAvailable: id => [copy, undo].includes(id),
    updateStatusText: message => finish({ message }),
    refreshManualMapWorkbench: async () => {
      const result = await workbench(fixture.host, fixture.projectId, scope.manualMapWorkbenchState.mapId);
      assert.equal(result.ok, true);
      scope.manualMapWorkbenchState = result.manualMapWorkbench;
    },
    async runProductJourneyCommand(id, payload) {
      const request = { ...plain(payload), editorMode: 'tiptap' };
      commands.push({ id, request });
      commandReply = await invokeCommand(fixture.host, id, request);
      return commandReply;
    },
    MANUAL_MAP_WORKBENCH_QUERY_ID: queryId,
    invokeWorkspaceQueryBridge(id, payload) {
      assert.equal(id, queryId);
      const request = plain(payload);
      packets.push(request);
      return preview(fixture.host, request.groupCopyPreview);
    },
  });
  vm.runInContext([
    section('function renderManualMapGroupCopyActions(', 'function renderManualMapWorkbenchInto('),
    section('function handleManualMapWorkbenchKeydown(', 'function handleManualMapWorkbenchWheel('),
    section('function manualMapText(', 'function invalidateAtlasPublications('),
    section('function manualMapHasRetainedDraft(', 'function setManualMapNavigationState('),
    section('function createManualMapCommandDraft(', 'function cancelManualMapCommandDraft('),
    section('function syncManualMapCommandDraftControls(', 'function updateManualMapCommandDraftField('),
    section('function setManualMapCommandDraftConfirmation(', 'function makeManualMapAuthorId('),
    section('function unwrapManualMapProductCommandReceipt(', 'async function runManualMapExportCommand('),
    section('async function applyManualMapCommandDraft(', 'function makeManualMapDraftButton('),
  ].join('\n'), scope);
  for (const key of selectedId ? ['End', 'Enter'] : []) {
    let prevented = false;
    scope.handleManualMapWorkbenchKeydown({ target: document.activeElement, key, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(document.activeElement, list);
    assert.equal(scope.manualMapListState.activeRowId, selectedId);
  }
  assert.equal(listFocus, selectedId ? 2 : 0);
  vm.runInContext('renderManualMapGroupCopyActions(parent, host, state, runtime);', scope);
  assert.equal(elements.length, 1);
  assert.match(elements[0].textContent, selectedId ? /Предпросмотр/u : /Отменить создание/u);
  elements[0].click();
  const draft = await completion;
  assert.equal(confirmFocus, 1);
  return {
    draft, packets, commands,
    readDraft: () => plain(scope.manualMapCommandDraft),
    statusText: () => visibleResult?.textContent,
    activeMap: () => scope.manualMapWorkbenchState.mapId,
    async apply(confirmed) {
      if (confirmed) scope.setManualMapCommandDraftConfirmation(true);
      await scope.applyManualMapCommandDraft();
      return commandReply;
    },
  };
}

async function assertAlternateIngressRefused(fixture, origin) {
  const loadJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const local = path.join(fixture.book, '.stage10-local');
  const userData = path.join(fixture.host.root, 'userData');
  const entries = fs.readdirSync(userData, { recursive: true });
  const anchor = name => loadJson(path.join(userData, entries.find(file => file.endsWith('/' + name))));
  const bundle = {
    session: loadJson(path.join(local, 'product-session.v2.json')),
    authorityStore: loadJson(path.join(local, 'command-receipt-authority-store.v2.json')),
    integrityAnchor: anchor('integrity-anchor.v1.json'),
    previousIntegrityAnchor: anchor('integrity-anchor.recovery.v1.json'),
  };
  const { reopenStage10ProductRuntime, STAGE10_ACTIVATION_MODES, STAGE10_PRODUCT_COMMAND_IDS } =
    await import('../../src/product/stage10ProductWiring.mjs');
  const { hashCoreState } = await import('../../src/core/runtime.mjs');
  const unexpected = () => assert.fail('Alternate command ingress tried to persist');
  const runtime = await reopenStage10ProductRuntime({ projectId: fixture.projectId, persistencePort: {
    readStage10State: () => structuredClone(bundle), commitStage10State: unexpected,
    writeRecoverySnapshot: unexpected, readRecoverySnapshot: () => null,
  } });
  const session = runtime.getSession();
  const authority = runtime.getCommandReceiptAuthorityHead();
  const activation = controlId => ({ mode: STAGE10_ACTIVATION_MODES.DOM_VISIBLE_CONTROL_LISTENER_FALLBACK, controlId });
  const mapId = origin.operationEnvelope.payload.ids.mapId;
  for (const [commandId, payload] of [[copy, origin.operationEnvelope.payload], [undo, { projectId: fixture.projectId, mapId }]]) {
    const report = await runtime.dispatchVisibleCommand(STAGE10_PRODUCT_COMMAND_IDS.COLLAB_EVENT_LOG_APPLY, {
      events: [{ eventId: 'side-' + commandId, opId: 'o-' + commandId, actorId: 'synthetic-peer',
        ts: '2026-01-01T00:00:00.000Z', commandId, payload, prevHash: hashCoreState(session.coreState) }],
    }, activation('stage10-collab-apply-event-log'));
    assert.equal(report.ok, false);
    assert.equal(report.report.appliedCount, 0);
    assert.deepEqual(report.report.rejected.map(event => event.details.innerCode), ['E_MAP_GROUP_COPY_AUTHORITY']);
  }
  assert.deepEqual(runtime.getSession(), session);
  assert.deepEqual(runtime.getCommandReceiptAuthorityHead(), authority);
}

test('group copy admission keeps the registered Workbench and old profile boundary', async () => {
  const { YALKEN_ATLAS_FEATURE_INTEGRATION_MANIFEST_V1 } =
    await import('../../src/renderer/design-os/atlasFeatureIntegrationManifest.mjs');
  const manifest = JSON.stringify(YALKEN_ATLAS_FEATURE_INTEGRATION_MANIFEST_V1);
  assert.ok(manifest.includes(queryId));
  for (const id of [copy, undo]) {
    const record = getProductCommandRecord(id);
    assert.equal(record.capabilityId, 'cap.manualMap.edit');
    assert.equal(record.domain, 'manualMap');
    assert.ok(manifest.includes(id));
    const evaluate = (profile, productCommandRecord = record) =>
      evaluateWriterLocalCommandAccess({ profile, commandId: id, productCommandRecord });
    const packaged = createWriterAuthoredAlternativeProfileProjection(profileSettings);
    assert.equal(evaluate(packaged).allowed, true);
    assert.equal(evaluate(packaged, { ...record, capabilityId: 'cap.smuggled' }).allowed, false);
    assert.equal(evaluate(createWriterRevisionPassProfileProjection(profileSettings)).allowed, false);
  }
  for (const id of ['manualMap.group.create', 'manualMap.group.update', 'manualMap.group.delete']) {
    assert.ok(getProductCommandRecord(id));
  }
});

test('the exact group row previews an independent map and only that map can be undone after reopen', async t => {
  const f = await setup(t);
  const sourceBefore = f.maps()[mapId];
  const before = f.bytes();
  const state = (await workbench(f.host, f.projectId, mapId)).manualMapWorkbench;
  const row = state.listParity.rows.find(item => item.rowKind === 'group' && item.itemId === groupId);
  assert.ok(row);
  const workbenchDraft = await openWorkbenchDraft(f, state, row.rowId);
  const { draft, packets, commands } = workbenchDraft;
  assert.deepEqual(packets, [{ groupCopyPreview: f.hostIntent }]);
  assert.match(draft.title, /Путь к мосту/u);
  assert.match(draft.impactPreview, /bridge.*shore/u);
  assert.match(draft.impactPreview, /Внешние связи, остающиеся в источнике \(1\):.*hill/u);
  assert.deepEqual(f.bytes(), before);
  const payload = { ...draft.payload, editorMode: 'tiptap' };
  await workbenchDraft.apply(false);
  assert.equal(workbenchDraft.readDraft().result.reason, 'CONFIRMATION_REQUIRED');
  assert.deepEqual(commands, []);
  const made = assertApplied(await workbenchDraft.apply(true));
  assert.deepEqual(commands, [{ id: copy, request: payload }]);
  const createdId = made.mapId;
  assert.match(createdId, /^group-copy-/u);
  assert.equal(workbenchDraft.activeMap(), createdId);
  assert.equal(workbenchDraft.readDraft().state, 'applied');
  const sessionFile = path.join(f.book, '.stage10-local/product-session.v2.json');
  const storedEvents = () => JSON.parse(fs.readFileSync(sessionFile, 'utf8')).eventLog.events;
  const origin = storedEvents().at(-1);
  assert.equal(origin.commandId, copy);
  assert.equal(origin.opId, made.receipt.operationId);
  assert.equal(origin.operationEnvelope.payload.ids.mapId, createdId);
  assert.equal(origin.operationEnvelope.payload.groupId, groupId);
  await assertAlternateIngressRefused(f, origin);
  const added = f.maps()[createdId];
  assert.equal(added.title, 'Путь к мосту');
  assert.equal(Object.keys(added.nodes).length, 2);
  assert.ok(Object.keys(added.nodes).every(key => !Object.hasOwn(sourceBefore.nodes, key)));
  const byLabel = Object.fromEntries(Object.values(added.nodes).map(node => [node.label, node]));
  assert.deepEqual(Object.keys(byLabel).sort(), ['bridge', 'shore']);
  assert.deepEqual(byLabel.bridge.position, sourceBefore.nodes.bridge.position);
  const [edge] = Object.values(added.edges);
  assert.equal(Object.keys(added.edges).length, 1);
  assert.equal(edge.label, 'inside');
  assert.equal(edge.fromNodeId, byLabel.shore.id);
  assert.equal(edge.toNodeId, byLabel.bridge.id);
  assert.deepEqual(f.maps()[mapId], sourceBefore);
  let held = f.bytes();
  assertRefused(await invokeCommand(f.host, copy, payload), 'E_MAP_GROUP_COPY_PREVIEW_REQUIRED');
  assert.deepEqual(f.bytes(), held);
  const reopen = await loadHostForReopen(f.host.root)(t);
  await reopen.startup.ready;
  const opened = mustSucceed(await invokeCommand(reopen, 'cmd.project.lifecycle.open', { projectId: f.projectId }));
  assert.equal(opened.stage10Bootstrap.ok, true);
  const reopened = (await workbench(reopen, f.projectId, createdId)).manualMapWorkbench;
  assert.equal(reopened.mapId, createdId);
  assert.equal(reopened.groupCopyUndoAvailable, true);
  assert.deepEqual(storedEvents().at(-1), origin);
  assert.deepEqual(f.bytes(), held);
  const undoPayload = { projectId: f.projectId, mapId: createdId, editorMode: 'tiptap' };
  const undoDraft = await openWorkbenchDraft({ ...f, host: reopen }, reopened);
  assert.deepEqual(undoDraft.packets, []);
  assertApplied(await undoDraft.apply(true));
  assert.deepEqual(undoDraft.commands, [{ id: undo, request: undoPayload }]);
  assert.equal(undoDraft.activeMap(), mapId);
  const inverse = storedEvents().at(-1);
  assert.equal(inverse.commandId, undo);
  assert.equal(inverse.operationEnvelope.payload.createOperationId, origin.opId);
  assert.equal(inverse.operationEnvelope.payload.createdMapHash, origin.operationEnvelope.payload.createdMapHash);
  assert.deepEqual(f.maps(), { [mapId]: sourceBefore });
  held = f.bytes();
  assertRefused(await invokeCommand(reopen, undo, undoPayload), 'E_MAP_GROUP_COPY_UNDO_STALE');
  assert.deepEqual(f.bytes(), held);
  assert.deepEqual(f.protectedBytes(), f.protectedBefore);
});

test('stale preview, injected intent, dirty and late references cannot write map truth', async t => {
  const f = await setup(t, { secondMap: true });
  const send = (id, data) => invokeCommand(f.host, id, data);
  let before = f.bytes();
  assert.equal((await preview(f.host, { ...f.hostIntent, mapId: 'absent' })).error, 'E_MAP_GROUP_COPY_SOURCE_MISSING');
  assert.equal((await preview(f.host, { ...f.hostIntent, projectId: 'other-book' })).error, 'E_MAP_GROUP_COPY_PROJECT');
  assert.equal((await preview(f.host, { ...f.hostIntent, opId: 'renderer-selected' })).error, 'E_MAP_GROUP_COPY_INPUT');
  assert.deepEqual(f.bytes(), before);
  const first = readPreview(await preview(f.host, f.hostIntent));
  const view = (await workbench(f.host, f.projectId, mapId)).manualMapWorkbench;
  const row = view.listParity.rows.find(item => item.rowKind === 'group' && item.itemId === groupId);
  const staleDraft = await openWorkbenchDraft(f, view, row.rowId);
  const second = staleDraft.draft.payload;
  assertRefused(await send(copy, { ...f.hostIntent, previewRef: first.previewRef }), 'E_MAP_GROUP_COPY_PREVIEW_REQUIRED');
  assertRefused(await send(copy, { ...f.hostIntent, previewRef: second.previewRef, ids: {} }), 'E_MAP_GROUP_COPY_INPUT');
  await f.command('manualMap.group.update', { ...f.base, groupId, nodeIds: ['shore', 'hill'] });
  before = f.bytes();
  assertRefused(await staleDraft.apply(true), 'E_MAP_GROUP_COPY_STALE');
  assert.match(staleDraft.statusText(), /FAILED: Карта не создана.*откройте предпросмотр заново/u);
  assert.deepEqual(f.bytes(), before);
  assert.equal(f.maps()[mapId].groups[groupId].nodeIds.includes('hill'), true);
  const fresh = readPreview(await preview(f.host, f.hostIntent));
  const { mapId: copied } = assertApplied(await send(copy, { ...f.hostIntent, previewRef: fresh.previewRef }));
  const target = { projectId: f.projectId, mapId: copied };
  assertRefused(await send(undo, { ...target, createOperationId: 'renderer-selected' }), 'E_MAP_GROUP_COPY_INPUT');
  const secondCopy = readPreview(await preview(f.host, f.hostIntent));
  const { mapId: changed } = assertApplied(await send(copy, { ...f.hostIntent, previewRef: secondCopy.previewRef }));
  await f.command('manualMap.node.add', { ...target, mapId: changed, nodeId: 'added', nodeKind: 'note', label: 'Хранить',
    editorMode: 'tiptap', position: { x: 4, y: 5 } });
  assertRefused(await send(undo, { ...target, mapId: changed }), 'E_MAP_GROUP_COPY_UNDO_STALE');
  await f.command('manualMap.portal.add', { ...f.base, mapId: 'second', fromNodeId: 'neighbor',
    portalId: 'incoming', targetMapId: copied, label: 'Ссылка с другой карты' });
  const visible = (await workbench(f.host, f.projectId, copied)).manualMapWorkbench;
  assert.equal(visible.groupCopyUndoAvailable, false);
  before = f.bytes();
  assertRefused(await send(undo, target), 'E_MAP_GROUP_COPY_UNDO_STALE');
  assert.deepEqual(f.bytes(), before);
  await f.command('manualMap.portal.add', { ...f.base, mapId: 'second', fromNodeId: 'neighbor',
    portalId: 'source-incoming', targetMapId: mapId, targetNodeId: 'shore', label: 'Ссылка на участника' });
  before = f.bytes();
  assert.equal((await preview(f.host, f.hostIntent)).error, 'E_MAP_GROUP_COPY_UNSUPPORTED');
  const generation = f.host.editor.generation + 1;
  mustSucceed(await f.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  assert.equal((await preview(f.host, f.hostIntent)).error, 'E_MAP_GROUP_COPY_DIRTY');
  assertRefused(await send(undo, target), 'E_MAP_GROUP_COPY_DIRTY');
  assert.deepEqual(f.bytes(), before);
  assert.deepEqual(f.protectedBytes(), f.protectedBefore);
});

async function interruptGroupCopy(intent, profileRoot, point) {
  const transformMain = source => {
    const anchor = 'transactionAuthority,\n    ...(options.importCopyIntent';
    assert.equal(source.split(anchor).length, 2);
    const hook = `onKillpoint: point => {
      if (point === globalThis.groupCopyInterruption) {
        fsSync.writeSync(1, 'REACHED ' + point + '\\n');
        process.kill(process.pid, 'SIGKILL');
      }
    },`;
    return source.replace(anchor, `transactionAuthority,\n    ${hook}\n    ...(options.importCopyIntent`);
  };
  const host = await loadHostForReopen(profileRoot, transformMain)({ after() {}, diagnostic() {} });
  await host.startup.ready;
  const opened = await invokeCommand(host, 'cmd.project.lifecycle.open', { projectId: intent.projectId });
  assert.equal(opened.ok, true, opened.error?.code);
  const ready = await preview(host, intent);
  assert.equal(ready.ok, true, ready.error);
  globalThis.groupCopyInterruption = point;
  const result = await invokeCommand(host, 'manualMap.group.copy', { ...intent, previewRef: ready.groupCopyPreview.previewRef });
  throw new Error('Expected process interruption before command reply: ' + result.reason);
}

test('an interrupted journal or manifest publication recovers the prior map and receipt head', async t => {
  const f = await setup(t);
  const before = f.bytes();
  const sessionFile = path.join(f.book, '.stage10-local/product-session.v2.json');
  const authorityFile = path.join(f.book, '.stage10-local/command-receipt-authority-store.v2.json');
  const sessionBefore = fs.readFileSync(sessionFile);
  const authorityBefore = fs.readFileSync(authorityFile);
  const transaction = () => fs.readdirSync(path.join(f.host.root, 'userData'), { recursive: true })
    .find(file => file.endsWith('/pending-transaction.v1.json'));
  const child = [
    "const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module');",
    `const queryId = ${JSON.stringify(queryId)};`,
    loadHostForReopen, invokeCommand, preview, interruptGroupCopy,
    'interruptGroupCopy(...JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; });',
  ].join('\n');
  for (const point of ['after-transaction-write', 'after-project-truth-write']) {
    const result = spawnSync(process.execPath, ['-e', child, JSON.stringify([f.hostIntent, f.host.root, point])],
      { encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.signal, 'SIGKILL', result.stderr);
    assert.match(result.stdout, new RegExp('REACHED ' + point));
    const journal = transaction();
    assert.ok(journal);
    const pending = JSON.parse(fs.readFileSync(path.join(f.host.root, 'userData', journal), 'utf8'));
    const proposed = pending.nextBundle.session.eventLog.events.at(-1);
    assert.equal(proposed.commandId, copy);
    assert.equal(proposed.operationEnvelope.payload.groupId, groupId);
    const target = proposed.operationEnvelope.payload.ids.mapId;
    assert.equal(Object.hasOwn(f.maps(), target), point === 'after-project-truth-write');
    const profile = path.join(f.host.root, 'userData');
    const leaseOwner = fs.readdirSync(profile, { recursive: true }).find(file => file.endsWith('/project-transaction.lease/owner.v3.json'));
    assert.ok(leaseOwner);
    const owner = JSON.parse(fs.readFileSync(path.join(profile, leaseOwner), 'utf8'));
    assert.equal(owner.ownerPid, result.pid);
    const heartbeat = JSON.parse(fs.readFileSync(path.join(profile, path.dirname(path.dirname(leaseOwner)),
      'lease-heartbeat.' + owner.ownerTokenDigest + '.v2.json'), 'utf8'));
    const wait = heartbeat.monotonicExpiresAtMs - Number(process.hrtime.bigint() / 1_000_000n);
    assert.ok(Number.isFinite(wait) && wait <= 15_000);
    if (wait >= 0) await delay(wait + 25);
    const recovered = await loadHostForReopen(f.host.root)(t);
    await recovered.startup.ready;
    const opened = mustSucceed(await invokeCommand(recovered, 'cmd.project.lifecycle.open', { projectId: f.projectId }));
    assert.equal(opened.stage10Bootstrap.ok, true);
    assert.equal(transaction(), undefined);
    assert.deepEqual(f.bytes(), before);
    assert.deepEqual(fs.readFileSync(sessionFile), sessionBefore);
    assert.deepEqual(fs.readFileSync(authorityFile), authorityBefore);
    assert.deepEqual(f.protectedBytes(), f.protectedBefore);
    const view = (await workbench(recovered, f.projectId, mapId)).manualMapWorkbench;
    assert.deepEqual(view.mapRows.map(row => row.mapId), [mapId]);
  }
});
