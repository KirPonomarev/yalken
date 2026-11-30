'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const mapId = 'routes';
const groupId = 'walkers';
const initialMembers = ['bridge', 'shore'];
const freshMembers = ['hill', 'shore'];
const groupUpdate = 'manualMap.group.update';
const plain = value => JSON.parse(JSON.stringify(value));

function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}

const renderer = [
  section('function normalizeManualMapWorkbench(', '\nfunction beginAtlasQueryPublication('),
  section('function getManualMapGroupByNodeId(', '\nfunction setManualMapViewIntent('),
  section('function createManualMapCommandDraft(', '\nfunction cancelManualMapCommandDraft('),
  section('function updateManualMapCommandDraftField(', '\nfunction makeManualMapAuthorId('),
  section('async function applyManualMapCommandDraft(', '\nfunction renderManualMapToolbar('),
  section('async function runProductJourneyCommand(', '\nfunction renderAtlasJourneyState('),
  section('function withEditorModeCommandPayload(', '\nasync function invokePreloadUiCommandBridge('),
  section("  actionBar.appendChild(makeManualMapDraftButton('Edit group'", "  actionBar.appendChild(makeManualMapDraftButton('Delete group'"),
].join('\n');

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.ino, stat.mtimeNs, stat.ctimeNs,
      stat.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

async function openDraft(host, ids, workbench, invoke) {
  let button, reply;
  const packets = [];
  const context = vm.createContext({
    projection: await workbench(), mapId, selectedNodeId: 'shore',
    window: { __PRODUCT_PROFILE: new URL(host.url).searchParams.get('PRODUCT_PROFILE') },
    document: { createElement: () => ({ dataset: {}, setAttribute() {}, addEventListener(name, handler) { this[name] = handler; } }) },
    actionBar: { appendChild(element) { button = element; } },
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    currentProjectId: ids.projectId, currentDocumentId: ids.documentId, currentTreeContentPublicationId: 'current',
    localEditGeneration: 0, atlasPublicationEpoch: 1, atlasJourneyDraftRevision: 0, atlasJourneyState: { commandSeq: 0 },
    atlasCommandPublicationSequence: 0, isTiptapMode: true,
    manualMapDraftOwnership: 0, manualMapDraftRevision: 0, manualMapWorkbenchState: null,
    manualMapCommandDraft: null, manualMapDraftContext: null, manualMapDraftEffect: null,
    COMMAND_BUS_ROUTE: 'fixture', METADATA_UPDATE_COMMAND_ID: 'unused', runCommand() {},
    updateStatusText() {}, renderManualMapWorkbenchState() {}, renderAtlasJourneyState() {}, syncManualMapCommandDraftControls() {},
    refreshAtlasCurrentScene: async () => {}, refreshAtlasProductSurfaces: async () => {},
    mapCommandErrorToUi: () => ({ severity: 'WARN', userMessage: 'Rejected' }),
    refreshManualMapWorkbench: async () => { context.manualMapWorkbenchState = await workbench(); },
    runCommandThroughBus: async (_run, id, payload) => {
      assert.equal(id, groupUpdate);
      const request = plain(payload);
      packets.push(request);
      reply = await invoke(id, request);
      return reply;
    },
  });
  vm.runInContext(`
    const state = normalizeManualMapWorkbench(projection);
    manualMapWorkbenchState = state;
    const selectedGroup = getManualMapGroupByNodeId(state.graph, selectedNodeId);
  ` + renderer, context);
  assert.equal(button.disabled, false);
  button.click();
  return {
    edit(label, colorTag) {
      context.editLabel = label;
      context.editColor = colorTag;
      vm.runInContext('updateManualMapCommandDraftField("label", editLabel); updateManualMapCommandDraftField("colorTag", editColor);', context);
    },
    confirm: () => vm.runInContext('setManualMapCommandDraftConfirmation(true)', context),
    apply: () => vm.runInContext('applyManualMapCommandDraft()', context),
    draft: () => plain(context.manualMapCommandDraft),
    packets, reply: () => reply,
  };
}

function assertApplied(wire) {
  assert.equal(wire.ok, true);
  assert.equal(wire.value.receipt.status, 'APPLIED');
  assert.equal(wire.value.receipt.storageWritten, true);
}

test('Edit group saves its label and color while keeping currently saved members', async t => {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function success(id, payload) {
    const wire = await invoke(id, payload);
    assert.equal(wire.ok, true, JSON.stringify(wire.error));
    return wire.value;
  }
  const ids = await success('cmd.project.lifecycle.create', { projectName: 'Atlas Group Book' });
  const { projectId } = ids;
  const base = { projectId, editorMode: 'tiptap', mapId };
  const group = { ...base, groupId };
  await success('manualMap.create', { ...base, title: 'Маршруты 🗺️' });
  for (const [i, nodeId] of ['shore', 'bridge', 'hill', 'unrelated'].entries()) {
    await success('manualMap.node.add', { ...base, nodeId, nodeKind: 'note', label: nodeId, position: { x: i * 13, y: -i } });
  }
  await success('manualMap.edge.add', {
    ...base, edgeId: 'path', edgeKind: 'link', label: 'Берег', fromNodeId: 'shore', toNodeId: 'bridge',
  });
  await success('manualMap.group.create', { ...group, label: 'Тропа 🌿', colorTag: 'neutral', nodeIds: initialMembers });
  const manifest = path.join(host.documents, 'craftsman', 'Atlas Group Book', 'project.craftsman.json');
  const stored = () => JSON.parse(fs.readFileSync(manifest, 'utf8')).manualMaps.maps[mapId];
  const workbench = async () => {
    const wire = await host.invoke('ui:workspace-query-bridge', 'query.manualMapWorkbench', { projectId, mapId });
    assert.equal(wire.ok, true);
    assert.equal(wire.manualMapWorkbench.state, 'ready');
    return wire.manualMapWorkbench;
  };
  const first = stored();
  assert.deepEqual(first.groups[groupId].nodeIds, initialMembers);
  assert.ok(first.nodes.unrelated);
  const held = await openDraft(host, ids, workbench, invoke);
  const changed = { label: 'Группа прогулки 🧭', colorTag: 'blue' };
  held.edit(changed.label, changed.colorTag);
  assertApplied(await invoke(groupUpdate, { ...group, nodeIds: freshMembers }));
  assert.deepEqual(stored().groups[groupId].nodeIds, freshMembers);

  const beforeRefusals = snapshot(host.root);
  await held.apply();
  assert.equal(held.packets.length, 0);
  assert.equal(held.draft().result.reason, 'CONFIRMATION_REQUIRED');
  const bad = await invoke(groupUpdate, { ...group, nodeIds: ['missing', 'shore'] });
  assert.equal(bad.ok, false);
  const error = bad.error || bad.value?.error;
  assert.equal(error?.code, 'E_COLLAB_EVENTLOG_APPLY_COMMAND_FAILED');
  assert.equal(error?.details?.innerCode, 'E_MANUAL_MAP_GROUP_NODE_IDS_INVALID');
  assert.deepEqual(snapshot(host.root), beforeRefusals);
  assert.equal(held.draft().payload.label, changed.label);

  held.confirm();
  await held.apply();
  assertApplied(held.reply());
  assert.equal(held.draft().state, 'applied');
  assert.deepEqual(stored().groups[groupId].nodeIds, freshMembers);
  assert.equal(Object.hasOwn(held.packets[0], 'nodeIds'), false);
  assert.equal(held.packets[0].groupId, groupId);
  assert.equal(held.packets[0].mapId, mapId);

  const opened = await success('cmd.project.lifecycle.open', { projectId });
  assert.equal(opened.opened, true);
  assert.equal(opened.stage10Bootstrap.ok, true);
  const restored = (await workbench()).graph.groups.find(item => item.id === groupId);
  assert.deepEqual(restored, { id: groupId, ...changed, nodeIds: freshMembers });

  const current = await openDraft(host, ids, workbench, invoke);
  current.edit('Новая подпись 🌱', 'green');
  current.confirm();
  await current.apply();
  assertApplied(current.reply());
  const final = stored();
  assert.equal(final.groups[groupId].label, 'Новая подпись 🌱');
  assert.equal(final.groups[groupId].colorTag, 'green');
  assert.deepEqual(final.groups[groupId].nodeIds, freshMembers);
  assert.deepEqual(final.nodes, first.nodes);
  assert.deepEqual(final.edges, first.edges);
});
