'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const mapId = 'edge-map';
const edgeId = 'trail';
const otherId = 'crossing';
const update = 'manualMap.edge.update';
const conflict = 'E_MANUAL_MAP_EDGE_REVISION_CONFLICT';
const invalid = 'E_MANUAL_MAP_EDGE_EDIT_INTENT_INVALID';
const schemaVersion = 'manualMap.edgeEditIntent.v1';
const initial = { label: 'Тропа 🧭', edgeKind: 'link', fromNodeId: 'shore', toNodeId: 'bridge' };
const newer = { label: 'Свежая связь 🌉', edgeKind: 'reference', fromNodeId: 'island', toNodeId: 'hill' };
const draftLabel = 'Старый текст связи 🗺️';
const plain = value => JSON.parse(JSON.stringify(value));
const errorCode = wire => wire?.error?.code || wire?.value?.error?.code;

function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}

const renderer = [
  section('function normalizeManualMapWorkbench(', '\nfunction beginAtlasQueryPublication('),
  section('function createManualMapCommandDraft(', '\nfunction cancelManualMapCommandDraft('),
  section('function updateManualMapCommandDraftField(', '\nfunction setManualMapCommandDraftConfirmation('),
  section('async function applyManualMapCommandDraft(', '\nfunction renderManualMapToolbar('),
  section('async function runProductJourneyCommand(', '\nfunction renderAtlasJourneyState('),
  section('function withEditorModeCommandPayload(', '\nasync function invokePreloadUiCommandBridge('),
  section("  actionBar.appendChild(makeManualMapDraftButton('Edit edge'", "  actionBar.appendChild(makeManualMapDraftButton('Delete edge'"),
].join('\n');

function edgeFields(edge) {
  const { label, edgeKind, fromNodeId, toNodeId } = edge;
  return { label, edgeKind, fromNodeId, toNodeId };
}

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
    const wire = await invoke(id, payload);
    assert.equal(wire.ok, true, JSON.stringify(wire));
    return wire.value;
  }
  const { projectId, documentId } = await success('cmd.project.lifecycle.create', { projectName: 'Atlas Edge Book' });
  const manifest = path.join(host.documents, 'craftsman', 'Atlas Edge Book', 'project.craftsman.json');
  const mapPayload = { projectId, editorMode: 'tiptap', mapId };
  await success('manualMap.create', { ...mapPayload, title: 'Карта' });
  for (const [index, nodeId] of ['shore', 'bridge', 'island', 'hill'].entries()) {
    await success('manualMap.node.add', { ...mapPayload, nodeId, nodeKind: 'note', label: nodeId, position: { x: index, y: 0 } });
  }
  for (const id of [edgeId, otherId]) {
    await success('manualMap.edge.add', { ...mapPayload, edgeId: id, ...initial });
  }
  const workbench = async () => {
    const wire = await host.invoke('ui:workspace-query-bridge', 'query.manualMapWorkbench', { projectId, mapId });
    assert.equal(wire.ok, true);
    assert.equal(wire.manualMapWorkbench.state, 'ready');
    return wire.manualMapWorkbench;
  };
  return {
    host, projectId, documentId, invoke, workbench,
    manifest: () => fs.readFileSync(manifest, 'utf8'),
    stored: (id = edgeId) => JSON.parse(fs.readFileSync(manifest, 'utf8')).manualMaps.maps[mapId].edges[id],
    direct: payload => invoke(update, { ...mapPayload, ...payload }),
    async reopen() {
      const opened = await success('cmd.project.lifecycle.open', { projectId });
      assert.equal(opened.opened, true);
      assert.equal(opened.stage10Bootstrap.ok, true);
      return (await workbench()).graph.edges.find(edge => edge.id === edgeId);
    },
  };
}

async function openDraft(f, label) {
  let button;
  const replies = [];
  const packets = [];
  const projection = await f.workbench();
  const context = vm.createContext({
    projection, mapId, selectedEdgeId: edgeId, label,
    renderManualMapWorkbenchState() {}, syncManualMapCommandDraftControls() {},
    document: { createElement: () => ({
      dataset: {}, setAttribute() {},
      addEventListener(name, handler) { this[name] = handler; },
    }) },
    actionBar: { appendChild(element) { button = element; } },
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    window: { __PRODUCT_PROFILE: new URL(f.host.url).searchParams.get('PRODUCT_PROFILE') },
    manualMapDraftOwnership: 0, manualMapDraftRevision: 0,
    currentProjectId: f.projectId, currentDocumentId: f.documentId, localEditGeneration: 0,
    currentTreeContentPublicationId: 'current', atlasPublicationEpoch: 1, atlasJourneyDraftRevision: 0,
    manualMapWorkbenchState: null, manualMapCommandDraft: null, manualMapDraftContext: null, manualMapDraftEffect: null,
    atlasJourneyState: { commandSeq: 0 }, atlasCommandPublicationSequence: 0, isTiptapMode: true,
    COMMAND_BUS_ROUTE: 'fixture', METADATA_UPDATE_COMMAND_ID: 'unused', runCommand() {},
    updateStatusText() {}, renderAtlasJourneyState() {}, refreshAtlasCurrentScene: async () => {},
    refreshAtlasProductSurfaces: async () => {},
    mapCommandErrorToUi: () => ({ severity: 'WARN', userMessage: 'Rejected' }),
    refreshManualMapWorkbench: async () => { context.manualMapWorkbenchState = await f.workbench(); },
    runCommandThroughBus: async (_run, id, payload) => {
      assert.equal(id, update);
      const packet = plain(payload);
      packets.push(packet);
      const reply = await f.invoke(id, packet);
      replies.push(reply);
      return reply;
    },
  });
  vm.runInContext(`
    const state = normalizeManualMapWorkbench(projection);
    const selectedEdge = state.graph.edges.find(edge => edge.id === selectedEdgeId);
    manualMapWorkbenchState = state;
    ` + renderer, context);
  button.click();
  vm.runInContext('updateManualMapCommandDraftField("label", label)', context);
  return {
    packets, replies,
    apply: () => vm.runInContext('applyManualMapCommandDraft()', context),
    draft: () => plain(context.manualMapCommandDraft),
    removeIntent: () => vm.runInContext('delete manualMapCommandDraft.payload.edgeEditIntent', context),
  };
}

function assertApplied(wire) {
  assert.equal(wire.ok, true, JSON.stringify(wire));
  assert.equal(wire.value.receipt.status, 'APPLIED');
  assert.equal(wire.value.receipt.storageWritten, true);
}

test('held Edit edge refuses a newer label, kind and endpoints without a write or lost draft', async t => {
  const f = await fixture(t);
  const pane = await openDraft(f, draftLabel);
  assertApplied(await f.direct({ edgeId, ...newer }));
  const before = snapshot(f.host.root);
  await pane.apply();
  const [reply] = pane.replies;
  assert.equal(errorCode(reply), conflict, JSON.stringify(reply?.value?.receipt || reply?.error));
  assert.equal(reply.ok, false);
  assert.equal(reply.value?.receipt, undefined);
  assert.deepEqual(snapshot(f.host.root), before);
  assert.equal(pane.draft().state, 'failed');
  assert.equal(pane.draft().payload.label, draftLabel);
  assert.deepEqual(edgeFields(f.stored()), newer);
  const { label, kind, from, to } = await f.reopen();
  assert.deepEqual({ label, edgeKind: kind, fromNodeId: from, toNodeId: to }, newer);
});

test('a current Edit edge applies after an unrelated same-map edit and strips its intent', async t => {
  const f = await fixture(t);
  const pane = await openDraft(f, 'Исследовать тропу 🗺️');
  assertApplied(await f.direct({ edgeId: otherId, label: 'Другой переход 🌊' }));
  await pane.apply();
  assertApplied(pane.replies[0]);
  assert.equal(pane.draft().state, 'applied');
  assert.equal(pane.packets[0].edgeEditIntent?.schemaVersion, schemaVersion);
  assert.match(pane.packets[0].edgeEditIntent.expectedEdgeRevision, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(edgeFields(f.stored()), { ...initial, label: 'Исследовать тропу 🗺️' });
  assert.equal(f.stored(otherId).label, 'Другой переход 🌊');
  assert.doesNotMatch(f.manifest(), /edgeEditIntent|expectedEdgeRevision/u);
});

test('an edge that changes and returns to its original values still invalidates the held draft', async t => {
  const f = await fixture(t);
  const pane = await openDraft(f, draftLabel);
  assertApplied(await f.direct({ edgeId, ...newer }));
  assertApplied(await f.direct({ edgeId, ...initial }));
  assert.deepEqual(edgeFields(f.stored()), initial);
  const before = f.manifest();
  await pane.apply();
  assert.equal(errorCode(pane.replies[0]), conflict);
  assert.equal(f.manifest(), before);
  assert.equal(pane.draft().payload.label, draftLabel);
});

test('missing UI intent and malformed marked direct intent both fail closed', async t => {
  const f = await fixture(t);
  const pane = await openDraft(f, draftLabel);
  const before = snapshot(f.host.root);
  pane.removeIntent();
  await pane.apply();
  assert.equal(pane.packets.length, 0);
  assert.equal(pane.draft().result.reason, invalid);
  assert.equal(pane.draft().payload.label, draftLabel);
  const marked = await f.direct({ edgeId, label: draftLabel, edgeEditIntent: { schemaVersion } });
  assert.equal(errorCode(marked), invalid);
  assert.equal(marked.ok, false);
  assert.deepEqual(snapshot(f.host.root), before);
});
