'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const update = 'manualMap.node.update';
const conflict = 'E_MANUAL_MAP_NODE_REVISION_CONFLICT';
const invalid = 'E_MANUAL_MAP_NODE_EDIT_INTENT_INVALID';
const schemaVersion = 'manualMap.nodeEditIntent.v1';
const mapId = 'atlas-map';
const nodeId = 'target';
const initial = { label: 'Река 🌊 — берег', position: { x: 17, y: -4 } };
const newer = { label: 'Новый мост 🧭', position: { x: -28, y: 51 } };

function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}

const renderer = [
  section('function normalizeManualMapWorkbench(', '\nfunction beginAtlasQueryPublication('),
  section('function manualMapNumber(', '\nfunction cloneManualMapJson('),
  section('function getManualMapNodeById(', '\nfunction setManualMapViewIntent('),
  section('function createManualMapCommandDraft(', '\nfunction cancelManualMapCommandDraft('),
  section('function updateManualMapCommandDraftField(', '\nfunction setManualMapCommandDraftConfirmation('),
  section('async function applyManualMapCommandDraft(', '\nfunction renderManualMapToolbar('),
  section('async function runProductJourneyCommand(', '\nfunction renderAtlasJourneyState('),
  section('function withEditorModeCommandPayload(', '\nasync function invokePreloadUiCommandBridge('),
  section('function handleManualMapWorkbenchPointerDown(', '\nasync function refreshManualMapWorkbench('),
  section("  actionBar.appendChild(makeManualMapDraftButton('Edit node'", "  actionBar.appendChild(makeManualMapDraftButton('Delete node'"),
].join('\n');

const plain = value => JSON.parse(JSON.stringify(value));
const position = node => ({ label: node.label, position: node.position });
const refusal = wire => wire?.error?.code || wire?.value?.error?.code;

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const filename = path.join(root, relative);
    const stat = fs.lstatSync(filename, { bigint: true });
    return [relative, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.mode,
      stat.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(filename)).digest('hex')];
  });
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function success(id, payload) {
    const result = await invoke(id, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  }
  const neighbor = await success('cmd.project.lifecycle.create', { projectName: 'Neighbor Map Book' });
  const { projectId, documentId } = await success('cmd.project.lifecycle.create', { projectName: 'Atlas Map Book' });
  const library = path.join(host.documents, 'craftsman');
  const bookRoot = path.join(library, 'Atlas Map Book');
  const neighborRoot = path.join(library, 'Neighbor Map Book');
  const command = (id, payload) => invoke(id, { projectId, editorMode: 'tiptap', ...payload });
  const legacyUpdate = async (id, fields) => {
    const wire = await command(update, { mapId, nodeId: id, ...fields });
    assert.equal(wire.ok, true, JSON.stringify(wire));
    assert.equal(wire.value.receipt?.status, 'APPLIED');
  };
  await success('manualMap.create', { projectId, editorMode: 'tiptap', mapId, title: 'Карта' });
  for (const [id, fields] of [[nodeId, initial], ['other', { label: 'Соседний узел', position: { x: 0, y: 1 } }]]) {
    await success('manualMap.node.add', { projectId, editorMode: 'tiptap', mapId, nodeId: id, nodeKind: 'note', ...fields });
  }
  const workbench = async () => {
    const reply = await host.invoke('ui:workspace-query-bridge', 'query.manualMapWorkbench', { projectId, mapId });
    assert.equal(reply.ok, true);
    const state = reply.manualMapWorkbench;
    assert.equal(state.state, 'ready');
    return state;
  };
  const saved = () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(bookRoot, 'project.craftsman.json'), 'utf8'));
    return position(manifest.manualMaps.maps[mapId].nodes[nodeId]);
  };
  return { host, projectId, documentId, neighbor, bookRoot, neighborRoot, invoke, command, legacyUpdate, workbench, saved,
    reopen: async () => {
      const opened = await success('cmd.project.lifecycle.open', { projectId });
      assert.equal(opened.opened, true);
      assert.equal(opened.stage10Bootstrap.ok, true);
      return position((await workbench()).graph.nodes.find(n => n.id === nodeId));
    } };
}

async function openWorkbench(f) {
  const state = await f.workbench();
  const packets = [];
  let reply, button;
  class Element {
    constructor() { this.dataset = {}; }
    setAttribute() {}
    addEventListener(type, fn) { this[type] = fn; }
    closest() { return this; }
    getAttribute() { return nodeId; }
  }
  const context = vm.createContext({
    window: { __PRODUCT_PROFILE: new URL(f.host.url).searchParams.get('PRODUCT_PROFILE') },
    document: { createElement: () => new Element() }, Element,
    actionBar: { appendChild: element => { button = element; } },
    mapId, selectedNodeId: nodeId, selectedNode: state.graph.nodes.find(node => node.id === nodeId), state,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    manualMapWorkbenchState: state, manualMapDraftOwnership: 0, manualMapDraftRevision: 0,
    manualMapCommandDraft: null, manualMapDraftContext: null, manualMapDraftEffect: null,
    manualMapDragState: null, manualMapLayoutMode: 'manual', MANUAL_MAP_LAYOUT_MODES: { HIERARCHY: 'hierarchy' },
    manualMapTransientViewState: { viewport: { zoom: 1 } }, MANUAL_MAP_VIEW_INTENT: { SELECT_NODE: 'select' },
    setManualMapViewIntent() {}, getManualMapEventGraph: () => context.manualMapWorkbenchState.graph,
    currentProjectId: f.projectId, currentDocumentId: f.documentId, localEditGeneration: 0,
    currentTreeContentPublicationId: 'current', atlasPublicationEpoch: 1, atlasJourneyDraftRevision: 0,
    atlasJourneyState: { commandSeq: 0 }, atlasCommandPublicationSequence: 0,
    isTiptapMode: true, updateStatusText() {}, renderManualMapWorkbenchState() {}, renderAtlasJourneyState() {},
    syncManualMapCommandDraftControls() {}, refreshAtlasCurrentScene: async () => {}, refreshAtlasProductSurfaces: async () => {},
    refreshManualMapWorkbench: async () => { context.manualMapWorkbenchState = await f.workbench(); },
    COMMAND_BUS_ROUTE: 'fixture', METADATA_UPDATE_COMMAND_ID: 'unused',
    mapCommandErrorToUi: () => ({ severity: 'WARN', userMessage: 'Rejected' }),
    runCommand() {},
    runCommandThroughBus: async (_run, id, payload) => {
      const request = plain(payload);
      packets.push(request);
      reply = await f.invoke(id, request);
      return reply;
    },
  });
  vm.runInContext(renderer, context);
  const event = (clientX, clientY) => ({ target: new Element(), clientX, clientY });
  return {
    context, packets, reply: () => reply,
    edit(label) {
      button.click();
      context.labelToEdit = label;
      vm.runInContext('updateManualMapCommandDraftField("label", labelToEdit)', context);
    },
    startMove: () => context.handleManualMapWorkbenchPointerDown(event(0, 0)),
    endMove: () => context.handleManualMapWorkbenchPointerUp(event(8, 12)),
    apply: () => vm.runInContext('applyManualMapCommandDraft()', context),
    draft: () => plain(context.manualMapCommandDraft),
  };
}

test('a held Edit refuses the newer node and retains the draft and the saved book', async t => {
  const f = await fixture(t);
  const neighborBefore = snapshot(f.neighborRoot);
  const pane = await openWorkbench(f);
  pane.edit('Старый черновик 🧭');
  const draft = pane.draft();
  await f.legacyUpdate(nodeId, newer);
  const before = snapshot(f.host.root);
  await pane.apply();
  assert.equal(refusal(pane.reply()), conflict, JSON.stringify(pane.reply()));
  assert.equal(pane.reply().ok, false);
  assert.equal(pane.reply().value?.receipt, undefined);
  assert.equal(pane.draft().state, 'failed');
  assert.equal(pane.draft().result.status, 'FAILED');
  assert.equal(pane.draft().result.mutationDispatched, false);
  assert.deepEqual(pane.draft().payload, draft.payload);
  assert.deepEqual(snapshot(f.host.root), before);
  assert.deepEqual(f.saved(), newer);
  assert.deepEqual(await f.reopen(), newer);
  assert.deepEqual(snapshot(f.neighborRoot), neighborBefore);

  const refreshed = await openWorkbench(f);
  refreshed.edit('Осознанная правка после обновления');
  await refreshed.apply();
  assert.equal(refreshed.reply().ok, true);
  assert.notEqual(refreshed.packets[0].nodeEditIntent.expectedNodeRevision, draft.payload.nodeEditIntent.expectedNodeRevision);
  assert.deepEqual(f.saved(), { label: 'Осознанная правка после обновления', position: newer.position });
});

test('fresh Edit and Move save, including after another node changes', async t => {
  const f = await fixture(t);
  const edit = await openWorkbench(f);
  edit.edit('Новый берег 🗺️');
  await f.legacyUpdate('other', { label: 'Другая правка' });
  await edit.apply();
  assert.equal(edit.reply().ok, true);
  assert.equal(edit.packets[0].nodeEditIntent?.schemaVersion, schemaVersion);
  assert.deepEqual(f.saved(), { label: 'Новый берег 🗺️', position: initial.position });

  const move = await openWorkbench(f);
  move.startMove();
  move.endMove();
  await move.apply();
  assert.equal(move.reply().ok, true);
  assert.equal(move.packets[0].nodeEditIntent?.schemaVersion, schemaVersion);
  assert.equal(move.reply().value?.receipt?.storageWritten, true);
  assert.deepEqual(await f.reopen(), { label: 'Новый берег 🗺️', position: { x: 25, y: 8 } });
  const manifest = fs.readFileSync(path.join(f.bookRoot, 'project.craftsman.json'), 'utf8');
  assert.doesNotMatch(manifest, /nodeEditIntent|expectedNodeRevision/u);
});

test('an ABA change refuses the held Edit and a refreshed graph cannot rebind a held Move', async t => {
  const f = await fixture(t);
  const before = await f.workbench();
  const edit = await openWorkbench(f);
  edit.edit('Удержанный текст');
  await f.legacyUpdate(nodeId, newer);
  await f.legacyUpdate(nodeId, initial);
  const after = await f.workbench();
  assert.equal(after.graph.meta.graphHash, before.graph.meta.graphHash);
  await edit.apply();
  assert.equal(refusal(edit.reply()), conflict);

  const move = await openWorkbench(f);
  move.startMove();
  await f.legacyUpdate(nodeId, newer);
  move.context.manualMapWorkbenchState = await f.workbench();
  move.endMove();
  const beforeApply = snapshot(f.host.root);
  await move.apply();
  assert.equal(refusal(move.reply()), conflict);
  assert.deepEqual(snapshot(f.host.root), beforeApply);
  assert.deepEqual(f.saved(), newer);
});

test('lost UI witness stays local, malformed marked payload is refused, legacy stays operational', async t => {
  const f = await fixture(t);
  const pane = await openWorkbench(f);
  pane.edit('Не отправлять');
  delete pane.context.manualMapCommandDraft.payload.nodeEditIntent;
  await pane.apply();
  assert.equal(pane.packets.length, 0);
  assert.equal(pane.draft().result.reason, invalid);
  assert.equal(pane.draft().payload.label, 'Не отправлять');

  const before = snapshot(f.host.root);
  const malformed = await f.command(update, { mapId, nodeId, label: 'Не записывать', nodeEditIntent: { schemaVersion } });
  assert.equal(refusal(malformed), invalid);
  assert.deepEqual(snapshot(f.host.root), before);
  await f.legacyUpdate(nodeId, newer);
  assert.deepEqual(f.saved(), newer);
});

test('selecting another book invalidates the held map draft before publication', async t => {
  const f = await fixture(t);
  const pane = await openWorkbench(f);
  pane.edit('Чужая сцена не принимает правку');
  const opened = await f.invoke('cmd.project.lifecycle.open', { projectId: f.neighbor.projectId });
  assert.equal(opened.ok, true);
  pane.context.currentProjectId = opened.value.projectId;
  pane.context.currentDocumentId = opened.value.documentId;
  const before = snapshot(f.host.root);
  await pane.apply();
  assert.equal(pane.packets.length, 0);
  assert.deepEqual(snapshot(f.host.root), before);
});
