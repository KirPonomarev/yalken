'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const selectedKnowledgeActualMain = require('../support/atlas-reader-main.cjs');
const {
  composeObservablePayload, createDefaultDocumentMeta, parseObservablePayload,
} = require('../../src/core/document-content-envelope-v1.cjs');
const { SCHEMA: bookmarkSchema } = require('../../src/core/word-user-bookmarks-v1.cjs');

const mapId = 'own-map';
const nodeId = 'own-free-text';
const label = '🧪 Авторский текст [cards]';
const promotionId = 'manualMap.node.promote';
const legacyDefaultSnapshot = composeObservablePayload({ metaEnabled: true });
const richEmptyDoc = {
  type: 'doc',
  attrs: { wordPendingRevisions: null, wordUserBookmarks: null },
  content: [{ type: 'paragraph', attrs: { textAlign: null } }],
};
const richEmptySnapshot = composeObservablePayload({ doc: richEmptyDoc, metaEnabled: true });

function physical(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    return [relative, stat.isDirectory() ? 'directory' : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

async function setup(t) {
  const host = await selectedKnowledgeActualMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  let timer;
  try {
    await Promise.race([host.startup.ready, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Stock startup publication and clean signal were not observed')), 3500);
    })]);
  } finally {
    clearTimeout(timer);
  }
  const blank = {
    content: '', title: '', documentId: '', kind: 'empty', metaEnabled: false, projectId: '', bookProfile: null,
  };
  const expectedStartup = [
    { channel: 'load-file-fulfilled' },
    { channel: 'editor:set-text', payload: blank },
    { channel: 'set-dirty', payload: { state: false, ack: null } },
  ];
  assert.equal(host.startup.receiveCount, 1);
  assert.deepEqual(host.startup.events, expectedStartup);
  assert.deepEqual(host.editor, { ...blank, generation: 0 });
  assert.equal(host.startup.receiveCount, 1);
  t.diagnostic('MAIN_EMPTY_STARTUP');
  let sequence = 0;
  const invoke = async (channel, id, payload) => {
    const number = ++sequence;
    const phase = payload?.promotion?.phase;
    t.diagnostic(JSON.stringify({ kind: 'start', number, id, phase }));
    const result = await host.invoke(channel, id, payload);
    t.diagnostic(JSON.stringify({ kind: 'reply', number, id, ok: result?.ok, code: result?.value?.error?.code ?? result?.code }));
    return result;
  };
  const command = (id, payload) => invoke('ui:command-bridge', id, payload);
  const query = (id, payload) => invoke('ui:workspace-query-bridge', id, payload);
  const ok = async (id, payload) => {
    const response = await command(id, payload);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.value;
  };
  const bookName = 'Synthetic promotion book';
  const neighbor = await ok('cmd.project.lifecycle.create', { projectName: 'Synthetic other book' });
  assert.equal(host.editor.documentId, neighbor.documentId);
  assert.equal(host.startup.receiveCount, 2);
  assert.deepEqual(host.startup.events, expectedStartup);
  const { projectId, documentId } = await ok('cmd.project.lifecycle.create', { projectName: bookName });
  const book = path.join(host.documents, 'craftsman', bookName);
  const tree = () => query('query.projectTree', { tab: 'roman' });
  const initialTree = await tree();
  assert.equal(initialTree.ok, true, JSON.stringify(initialTree));
  const chapter = initialTree.root.children.find(child => child.kind === 'roman-root')
    .children.find(child => child.kind === 'chapter-folder' && child.children.some(row => row.nodeId === documentId));
  assert.ok(chapter, JSON.stringify(initialTree));
  const mapCommand = (id, fields) => ok(id, { projectId, mapId, editorMode: 'legacy', ...fields });
  await mapCommand('manualMap.create', { title: 'Map' });
  await mapCommand('manualMap.node.add', { nodeId, nodeKind: 'note', label, position: { x: 17, y: -4 } });
  await mapCommand('manualMap.node.add', { nodeId: 'other-note', nodeKind: 'note', label: 'Adjacent' });
  await mapCommand('manualMap.edge.add', { edgeId: 'link', fromNodeId: nodeId, toNodeId: 'other-note', label: 'Link' });
  const owned = { projectId, mapId };
  const prepare = overrides => query('query.manualMapWorkbench', { ...owned,
    promotion: { phase: 'prepare', nodeId, parentNodeId: chapter.nodeId, name: 'Promoted', ...overrides } });
  const confirm = (previewRef, overrides) => command(promotionId, { ...owned, nodeId, editorMode: 'legacy', previewRef, ...overrides });
  const undo = projection => command('cmd.project.tree.undoLastMutation', { projectId,
    expectedTreeRevision: projection.treeRevision, mutationId: projection.lastMutation.id });
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return { host, projectId, documentId, neighbor, book, chapter, tree, ok, query, prepare, confirm, undo, owned, mapCommand, manifest, manifestPath };
}

function refusal(wire) {
  return wire.value?.error?.code || wire.code || wire.error?.code || wire.reason;
}

test('Atlas reader host defaults to pending startup and forwards its stock snapshot', async t => {
  const host = await selectedKnowledgeActualMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.startup, undefined);
  assert.deepEqual(host.editor, { content: '', generation: 0 });

  const responseChannel = 'editor:snapshot-response';
  const originalResponse = host.listeners.get(responseChannel);
  assert.equal(typeof originalResponse, 'function');
  const snapshot = { content: 'Pending startup snapshot', generation: 3 };
  host.editor = snapshot;
  const received = [];
  const requestId = 'startup-pilot-default-snapshot';
  host.listeners.set(responseChannel, (event, payload) => {
    received.push({ event, payload });
    originalResponse(event, payload);
  });
  try {
    host.window.webContents.send('editor:snapshot-request', { requestId });
    await Promise.resolve();
  } finally {
    host.listeners.set(responseChannel, originalResponse);
  }
  assert.deepEqual(received, [{ event: host.event(), payload: { requestId, snapshot } }]);
  assert.equal(received[0].payload.snapshot, snapshot);
});

test('registered Preview, Cancel and Confirm own one recoverable scene and Undo protects the editor', async t => {
  const f = await setup(t);
  const previous = physical(f.host.root);
  const initial = f.manifest();
  const startPath = path.join(f.book, 'roman/Imported/01 Начало.txt');
  const start = fs.readFileSync(startPath);
  assert.equal(start.length, 0);
  assert.equal(f.host.editor.content, '');
  // The Legacy inspector renders default metadata even before the first Save.
  f.host.editor.content = legacyDefaultSnapshot;
  const attempt = await f.prepare();
  assert.equal(attempt.ok, true, JSON.stringify(attempt));
  const preview = attempt.promotionPreview;
  assert.equal(preview.initialText, label);
  assert.deepEqual(physical(f.host.root), previous);
  const cancel = await f.query('query.manualMapWorkbench', { ...f.owned,
    promotion: { phase: 'cancel', nodeId, previewRef: preview.previewRef } });
  assert.equal(cancel.ok, true, JSON.stringify(cancel));
  assert.equal(refusal(await f.confirm(preview.previewRef)), 'E_MAP_PROMOTION_PREVIEW_REQUIRED');
  assert.equal(refusal(await f.confirm(preview.previewRef, { projectId: f.neighbor.projectId })), 'E_MAP_PROMOTION_PROJECT');
  assert.deepEqual(physical(f.host.root), previous);

  const fresh = await f.prepare();
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const applied = await f.confirm(fresh.promotionPreview.previewRef);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const result = applied.value;
  assert.equal(result.events[0].type, 'MapNodePromoted');
  assert.equal(result.events[0].payload.targetId, result.sceneId);
  assert.equal(f.host.editor.documentId, f.documentId);
  const next = f.manifest();
  const afterMap = next.manualMaps.maps[mapId];
  const beforeMap = initial.manualMaps.maps[mapId];
  assert.deepEqual(afterMap.nodes[nodeId], { ...beforeMap.nodes[nodeId], target: { kind: 'scene', id: result.sceneId } });
  assert.deepEqual(afterMap.nodes['other-note'], beforeMap.nodes['other-note']);
  assert.deepEqual(afterMap.edges, beforeMap.edges);
  const target = next.treeIdentity.nodes[result.sceneId].bindingKey.slice('file:'.length);
  assert.equal(target, 'roman/Imported/02 Promoted.txt');
  assert.deepEqual(fs.readFileSync(startPath), start);
  assert.equal(fs.existsSync(startPath + '.wp201-commit.json'), false);
  const imported = (await f.tree()).root.children.find(child => child.kind === 'roman-root')
    .children.find(child => child.kind === 'chapter-folder' && child.children.some(row => row.nodeId === f.documentId));
  assert.deepEqual(imported.children.map(row => row.nodeId), [f.documentId, result.sceneId]);
  assert.equal(parseObservablePayload(fs.readFileSync(path.join(f.book, target), 'utf8')).text, label);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.book, target + '.wp201-commit.json'), 'utf8')).transactionId, result.transactionId);
  const settled = physical(f.host.root);
  assert.equal(refusal(await f.confirm(fresh.promotionPreview.previewRef)), 'E_MAP_PROMOTION_PREVIEW_REQUIRED');
  assert.deepEqual(physical(f.host.root), settled);

  await f.ok('cmd.project.document.open', { projectId: f.projectId, nodeId: result.sceneId });
  assert.equal(f.host.editor.documentId, result.sceneId);
  const opened = physical(f.host.root);
  const projection = await f.tree();
  assert.equal(refusal(await f.undo(projection)), 'E_MAP_PROMOTION_UNDO_ACTIVE_SCENE');
  assert.deepEqual(physical(f.host.root), opened);
  await f.ok('cmd.project.document.open', { projectId: f.projectId, nodeId: f.documentId });
  assert.equal(f.host.editor.content, '');
  f.host.editor.content = legacyDefaultSnapshot;
  const undo = await f.undo(await f.tree());
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.deepEqual(f.manifest().manualMaps, initial.manualMaps);
  assert.equal(fs.existsSync(path.join(f.book, target)), false);
  assert.equal(fs.existsSync(path.join(f.book, target + '.wp201-commit.json')), false);
  assert.deepEqual(fs.readFileSync(startPath), start);
  assert.equal(fs.existsSync(startPath + '.wp201-commit.json'), false);
});

test('registered promotion and Undo preserve an untouched zero-byte scene with the default rich snapshot', async t => {
  const f = await setup(t);
  const scene = path.join(f.book, 'roman/Imported/01 Начало.txt');
  const before = f.manifest();
  const previous = physical(f.host.root);
  assert.equal(fs.readFileSync(scene).length, 0);
  f.host.editor.content = richEmptySnapshot;

  const preview = await f.prepare();
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.deepEqual(physical(f.host.root), previous);
  const applied = await f.confirm(preview.promotionPreview.previewRef, { editorMode: 'tiptap' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const { sceneId, transactionId } = applied.value;
  const manifest = f.manifest();
  const promotedPath = path.join(f.book, manifest.treeIdentity.nodes[sceneId].bindingKey.slice('file:'.length));
  const promotedReceipt = promotedPath + '.wp201-commit.json';
  assert.deepEqual(manifest.manualMaps.maps[mapId].nodes[nodeId].target, { kind: 'scene', id: sceneId });
  assert.equal(parseObservablePayload(fs.readFileSync(promotedPath, 'utf8')).text, label);
  assert.equal(JSON.parse(fs.readFileSync(promotedReceipt, 'utf8')).transactionId, transactionId);
  assert.equal(fs.readFileSync(scene).length, 0);
  assert.equal(fs.existsSync(scene + '.wp201-commit.json'), false);
  assert.equal(f.host.editor.documentId, f.documentId);
  assert.equal(f.host.editor.content, richEmptySnapshot);

  const projection = await f.tree();
  assert.equal(projection.lastMutation.canUndo, true, JSON.stringify(projection.lastMutation));
  const undone = await f.undo(projection);
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.deepEqual(f.manifest().manualMaps, before.manualMaps);
  assert.equal(fs.existsSync(promotedPath), false);
  assert.equal(fs.existsSync(promotedReceipt), false);
  assert.equal(fs.readFileSync(scene).length, 0);
  assert.equal(fs.existsSync(scene + '.wp201-commit.json'), false);
  assert.equal(f.host.editor.documentId, f.documentId);
  assert.equal(f.host.editor.content, richEmptySnapshot);
});

test('registered promotion preserves a saved rich source and its existing WP201', async t => {
  const f = await setup(t);
  const scene = path.join(f.book, 'roman/Imported/01 Начало.txt');
  const marker = scene + '.wp201-commit.json';
  f.host.editor.content = composeObservablePayload({ doc: {
    ...richEmptyDoc,
    content: [{ type: 'heading', attrs: { level: 2, textAlign: 'center' },
      content: [{ type: 'text', text: 'Сохранённая сцена' }] }],
  }, metaEnabled: true });
  f.host.editor.generation = 1;
  const dirty = await f.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 1 });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  await f.ok('cmd.project.save', {});
  const source = fs.readFileSync(scene);
  const receipt = fs.readFileSync(marker);
  assert.equal(parseObservablePayload(source.toString('utf8')).doc.content[0].type, 'heading');

  const preview = await f.prepare();
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const applied = await f.confirm(preview.promotionPreview.previewRef, { editorMode: 'tiptap' });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(fs.readFileSync(scene), source);
  assert.deepEqual(fs.readFileSync(marker), receipt);
});

test('promotion refuses authored fields or dirty working state without a Save', async t => {
  const f = await setup(t);
  const scene = path.join(f.book, 'roman/Imported/01 Начало.txt');
  assert.equal(fs.readFileSync(scene).length, 0);
  const nonDefaultSnapshots = [
    composeObservablePayload({ metaEnabled: true, meta: { ...createDefaultDocumentMeta(), synopsis: 'Авторская правка' } }),
    composeObservablePayload({ metaEnabled: true, cards: [{ title: 'Сцена', text: 'Авторская карточка' }] }),
    composeObservablePayload({ metaEnabled: true, text: 'Несохранённый текст' }),
    composeObservablePayload({ doc: richEmptyDoc, metaEnabled: true, meta: { ...createDefaultDocumentMeta(), synopsis: 'Авторская правка' } }),
    composeObservablePayload({ doc: richEmptyDoc, cards: [{ title: 'Сцена', text: 'Авторская карточка' }] }),
    composeObservablePayload({ doc: { ...richEmptyDoc, content: [{ type: 'heading', attrs: { level: 2 } }] } }),
    composeObservablePayload({ doc: { ...richEmptyDoc, content: [{ type: 'paragraph', attrs: { textAlign: 'center' } }] } }),
    composeObservablePayload({ doc: { ...richEmptyDoc, content: [{ type: 'paragraph' }, { type: 'paragraph' }] } }),
    composeObservablePayload({ doc: { ...richEmptyDoc, content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Несохранённый текст' }] },
    ] } }),
    composeObservablePayload({ doc: { ...richEmptyDoc, attrs: { ...richEmptyDoc.attrs, wordUserBookmarks: {
      schemaVersion: bookmarkSchema, revision: 1, bookmarks: [],
    } } } }),
  ];
  for (const content of nonDefaultSnapshots) {
    f.host.editor.content = content;
    const candidate = await f.prepare();
    assert.equal(candidate.ok, true, JSON.stringify(candidate));
    const held = physical(f.host.root);
    assert.equal(refusal(await f.confirm(candidate.promotionPreview.previewRef)), 'E_MAP_PROMOTION_WORKING_TEXT');
    assert.deepEqual(physical(f.host.root), held);
  }
  fs.writeFileSync(scene, ' ');
  f.host.editor.content = richEmptySnapshot;
  const nonzeroPreview = await f.prepare();
  assert.equal(nonzeroPreview.ok, true, JSON.stringify(nonzeroPreview));
  const nonzero = physical(f.host.root);
  assert.equal(refusal(await f.confirm(nonzeroPreview.promotionPreview.previewRef, { editorMode: 'tiptap' })), 'E_MAP_PROMOTION_WORKING_TEXT');
  assert.deepEqual(physical(f.host.root), nonzero);
  fs.writeFileSync(scene, '');

  f.host.editor.generation = 1;
  const signal = await f.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 1 });
  assert.equal(signal.ok, true, JSON.stringify(signal));
  for (const [editorMode, content] of [['legacy', legacyDefaultSnapshot], ['tiptap', richEmptySnapshot]]) {
    f.host.editor.content = content;
    const candidate = await f.prepare();
    assert.equal(candidate.ok, true, JSON.stringify(candidate));
    const held = physical(f.host.root);
    assert.equal(refusal(await f.confirm(candidate.promotionPreview.previewRef, { editorMode })), 'E_MAP_PROMOTION_WORKING_TEXT');
    assert.deepEqual(physical(f.host.root), held);
  }
  assert.equal(fs.existsSync(scene + '.wp201-commit.json'), false);
  assert.equal(fs.existsSync(f.manifestPath + '.wp201-tree-commit.json'), false);
});

test('outdated author text and an invalid chapter refuse without acquiring a write lease', async t => {
  const f = await setup(t);
  const candidate = await f.prepare();
  assert.equal(candidate.ok, true, JSON.stringify(candidate));
  await f.mapCommand('manualMap.node.update', { nodeId, label: 'New independent text' });
  const current = physical(f.host.root);
  assert.equal(refusal(await f.confirm(candidate.promotionPreview.previewRef)), 'E_MAP_PROMOTION_PREVIEW_STALE');
  assert.equal(refusal(await f.prepare({ parentNodeId: f.documentId })), 'E_MAP_PROMOTION_PARENT');
  assert.deepEqual(physical(f.host.root), current);
});

test('registered result still reports durable promotion if the renderer changes before the result', async t => {
  const f = await setup(t);
  const candidate = await f.prepare();
  assert.equal(candidate.ok, true, JSON.stringify(candidate));
  const io = fs.promises;
  const unlink = io.unlink;
  const journal = f.manifestPath + '.wp201-transaction.json';
  let interrupted = false;
  io.unlink = async (target, ...args) => {
    const value = await unlink(target, ...args);
    if (!interrupted && target === journal && fs.existsSync(f.manifestPath + '.wp201-tree-commit.json')) {
      interrupted = true;
      const signal = await f.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 1 });
      assert.equal(signal.ok, true, JSON.stringify(signal));
    }
    return value;
  };
  let reply;
  try { reply = await f.confirm(candidate.promotionPreview.previewRef); }
  finally { io.unlink = unlink; }
  assert.equal(interrupted, true);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.value.error.details.committed, true);
  assert.equal(reply.value.error.details.treeRevision, 1);
  const sceneId = f.manifest().manualMaps.maps[mapId].nodes[nodeId].target.id;
  assert.ok(sceneId && f.manifest().treeIdentity.nodes[sceneId]);
  assert.equal(f.host.editor.documentId, f.documentId);
});

async function driveWorkbenchPromotion({ projectId, chapter, name = 'New scene', query, confirm, checkPreview }) {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  function section(left, right) {
    const start = source.indexOf(left);
    const end = source.indexOf(right, start + left.length);
    assert.ok(start >= 0 && end > start, left);
    return source.slice(start, end);
  }
  class Element {
    constructor(tag = 'div') { this.tag = tag; this.children = []; this.dataset = {}; this.events = {}; this.style = {}; }
    setAttribute() {}
    addEventListener(name, callback) { this.events[name] = callback; }
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
    append(...children) { for (const child of children) this.appendChild(child); }
    insertBefore(child, target) {
      child.parentElement = this;
      const at = this.children.indexOf(target);
      this.children.splice(at < 0 ? this.children.length : at, 0, child);
    }
    querySelectorAll(selector) {
      const match = /^\[data-([-\w]+)\]$/u.exec(selector);
      const key = match?.[1].replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
      return this.children.flatMap(child => [
        ...(key && Object.hasOwn(child.dataset, key) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    }
    get isConnected() { return this.parentElement?.isConnected ?? this.tag === 'host'; }
    emit(name) { return this.events[name]?.({ preventDefault() {} }); }
  }
  const host = new Element('host'), calls = [];
  const state = { projectId, mapId, state: 'ready' };
  const ctx = vm.createContext({
    console, HTMLElement: Element, document: { createElement: tag => new Element(tag), activeElement: null },
    currentProjectId: state.projectId, manualMapWorkbenchState: state,
    manualMapWorkbenchHost: host, manualMapPlanHost: null,
    manualMapCommandDraft: null, manualMapDraftContext: null, manualMapDraftEffect: null,
    manualMapDraftOwnership: 0, manualMapDraftRevision: 0, atlasCommandPublicationSequence: 0,
    PROJECT_TREE_QUERY_ID: 'query.projectTree', MANUAL_MAP_WORKBENCH_QUERY_ID: 'query.manualMapWorkbench',
    captureAtlasPublication: () => () => true, captureManualMapControlContext: () => () => true,
    collectSceneMoveDestinations: () => [{ nodeId: chapter.nodeId, label: chapter.label }],
    refreshManualMapWorkbench: async () => {}, loadTreeForPresentation: async () => {},
    renderManualMapWorkbenchState: () => { host.children = []; ctx.renderManualMapCommandDraft(host); },
    invokeWorkspaceQueryBridge: async (id, payload) => {
      calls.push({ id, payload: JSON.parse(JSON.stringify(payload)) });
      if (query) return query(id, JSON.parse(JSON.stringify(payload)));
      if (id === 'query.projectTree') return { ok: true, projectId: state.projectId, root: {} };
      const { phase, parentNodeId, name } = payload.promotion;
      return phase === 'prepare' ? { ok: true, promotionPreview: {
        projectId: state.projectId, mapId, nodeId, parentNodeId, name, initialText: label, previewRef: 'own-ref',
        placement: { index: 0, sceneLabel: name, previous: null, next: { nodeId: 'old', label: '01 Начало' } },
      } } : { ok: true };
    },
    runProductJourneyCommand: async (id, payload) => {
      calls.push({ id, payload: JSON.parse(JSON.stringify(payload)) });
      return confirm ? confirm(payload.previewRef) : { ok: true };
    },
  });
  vm.runInContext([
    section('function manualMapText(', '\nfunction invalidateAtlasPublications('),
    section('function createManualMapCommandDraft(', '\nfunction makeManualMapAuthorId('),
    section('function releaseMapScenePreview(', '\nfunction makeManualMapDraftButton('),
    section('function renderManualMapCommandDraft(', '\nfunction getManualMapSceneNavigationTarget('),
    section('async function openMapSceneDraft(', '\nfunction renderManualMapInspector('),
  ].join('\n'), ctx);
  await ctx.openMapSceneDraft(state, nodeId, () => true);
  const fields = host.querySelectorAll('[data-manual-map-command-field]');
  fields.find(input => input.dataset.manualMapCommandField === 'parentNodeId').value = chapter.nodeId;
  fields.find(input => input.dataset.manualMapCommandField === 'parentNodeId').emit('change');
  fields.find(input => input.dataset.manualMapCommandField === 'name').value = name;
  fields.find(input => input.dataset.manualMapCommandField === 'name').emit('input');
  assert.equal(host.querySelector('[data-manual-map-command-apply]').textContent, 'Предпросмотр');
  async function submit() {
    host.querySelector('[data-manual-map-command-form]').emit('submit');
    const end = Date.now() + 12000;
    while (ctx.manualMapDraftEffect && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(ctx.manualMapDraftEffect, null);
  }
  await submit();
  assert.equal(host.querySelector('[data-manual-map-impact-preview]').textContent, label);
  assert.deepEqual(calls.map(row => row.id), ['query.projectTree', 'query.manualMapWorkbench']);
  const placement = host.querySelector('[data-manual-map-promotion-placement]');
  assert.equal(placement.hidden, false);
  assert.equal(placement.textContent, 'Позиция 1 · «' + name + '» перед «01 Начало»');
  checkPreview?.(JSON.parse(JSON.stringify(ctx.manualMapCommandDraft.promotionPreview)));
  const confirmation = host.querySelector('[data-manual-map-confirm-risk]');
  confirmation.checked = true;
  confirmation.emit('change');
  await submit();
  assert.equal(calls[2]?.id, promotionId);
  assert.equal(calls.length, 3);
  assert.equal(host.querySelector('[data-manual-map-operation-result]').textContent, 'Сцена создана');
  return calls[2].payload;
}

test('stock connected Workbench draft shows the owned label before sending one explicit Confirm', async () => {
  const call = await driveWorkbenchPromotion({ projectId: 'own-book', chapter: { nodeId: 'own-chapter', label: 'Chapter' } });
  assert.deepEqual(call, { mapId, nodeId, previewRef: 'own-ref' });
});

test('registered TXT import binds the stock position and visible neighbors before one promotion in the same chapter', async t => {
  const f = await setup(t);
  const donor = path.join(f.host.root, 'Flow Scene.txt');
  const authored = 'Импортированный текст 🧭';
  fs.writeFileSync(donor, authored);
  f.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor] });
  const txt = await f.ok('cmd.project.txt.previewLocalFile', {
    requestId: 'promotion-mixed-txt', target: 'existing-project',
  });
  assert.ok(txt.txtImportPreviewRef);
  await f.ok('cmd.project.txt.importSafeCreate', { requestId: txt.requestId, txtImportPreviewRef: txt.txtImportPreviewRef });
  const imported = Object.entries(f.manifest().treeIdentity.nodes).find(([, node]) =>
    /^file:roman\/Imported\/Flow Scene [a-f0-9]{10}\.txt$/u.test(node.bindingKey));
  assert.ok(imported);
  const getChapter = tree => tree.root.children.find(child => child.kind === 'roman-root')
    .children.find(child => child.nodeId === f.chapter.nodeId);
  assert.deepEqual(getChapter(await f.tree()).children.map(row => row.nodeId), [f.documentId, imported[0]]);
  const directory = path.join(f.book, 'roman/Imported');
  const existing = Object.fromEntries(fs.readdirSync(directory).filter(name => name.endsWith('.txt'))
    .map(name => [name, fs.readFileSync(path.join(directory, name))]));
  const nextOrdinal = fs.readdirSync(directory).filter(name => !name.startsWith('.')).length + 1;
  const before = physical(f.host.root);
  let settled;
  await driveWorkbenchPromotion({
    projectId: f.projectId, chapter: f.chapter, name: 'Promoted', query: f.query,
    checkPreview(preview) {
      assert.deepEqual(preview.placement, { index: 0, sceneLabel: 'Promoted', previous: null,
        next: { nodeId: f.documentId, label: '01 Начало' } });
      assert.deepEqual(physical(f.host.root), before);
    },
    async confirm(ref) { settled = await f.confirm(ref); return settled; },
  });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  const newPath = 'roman/Imported/' + String(nextOrdinal).padStart(2, '0') + '_Promoted.txt';
  assert.equal(f.manifest().treeIdentity.nodes[settled.value.sceneId].bindingKey, 'file:' + newPath);
  assert.deepEqual(getChapter(await f.tree()).children.map(row => row.nodeId), [settled.value.sceneId, f.documentId, imported[0]]);
  assert.equal(parseObservablePayload(fs.readFileSync(path.join(f.book, newPath), 'utf8')).text, label);
  for (const [file, bytes] of Object.entries(existing)) assert.deepEqual(fs.readFileSync(path.join(directory, file)), bytes);
  assert.equal(fs.readFileSync(donor, 'utf8'), authored);

  const { readVerifiedProjectTreeMutation } = require('../../src/core/project-transaction-v1.cjs');
  const manifestPath = path.join(f.book, 'project.craftsman.json');
  const prior = await readVerifiedProjectTreeMutation({ manifestPath, projectId: f.projectId });
  assert.equal(prior.receipt.kind, 'manual-map-promote-scene');
  assert.equal(prior.lastMutation.canUndo, true);
  const beforeCreate = getChapter(await f.tree()).children;
  const beforeBindings = f.manifest().treeIdentity.nodes;
  const created = await f.ok('cmd.project.tree.createNode', {
    projectId: f.projectId, parentNodeId: f.chapter.nodeId, kind: 'scene', name: 'After imported scenes',
  });
  assert.ok(created.ok, JSON.stringify(created));
  const afterCreate = getChapter(await f.tree()).children;
  assert.deepEqual(afterCreate.map(row => row.nodeId), [...beforeCreate.map(row => row.nodeId), created.nodeId]);
  assert.deepEqual(afterCreate.slice(0, -1).map(row => row.label), beforeCreate.map(row => row.label));
  const afterBindings = f.manifest().treeIdentity.nodes;
  const promotedId = settled.value.sceneId;
  assert.equal(afterBindings[promotedId].bindingKey, beforeBindings[promotedId].bindingKey,
    'the previously numbered promotion stays in place');
  for (const row of beforeCreate.slice(1)) {
    const oldRelative = beforeBindings[row.nodeId].bindingKey.slice(5);
    const newRelative = afterBindings[row.nodeId].bindingKey.slice(5);
    assert.deepEqual(fs.readFileSync(path.join(f.book, newRelative)), existing[path.basename(oldRelative)]);
  }
  assert.equal(fs.readFileSync(donor, 'utf8'), authored);
});

test('stock placement appends after the default spaced scene without changing preceding names', () => {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.resolve('src/main.js'), 'utf8');
  function block(start, end) {
    const first = source.indexOf('function ' + start + '(');
    const last = source.indexOf(end, first + 1);
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
  }
  const context = vm.createContext({ });
  vm.runInContext([
    block('extractNumericPrefix', '\nfunction getProject'),
    block('sanitizeFilename', '\nconst ROMAN_SECTION'),
    block('formatPrefixedName', '\nfunction isPathInside'),
    block('treeCohortError', '\nfunction normalizeTreeCohortIntent'),
    block('getManualMapSceneAppendLeaf', '\nasync function readManualMapScenePromotionPlacement'),
  ].join('\n'), context);
  const entry = name => ({ name, isFile: true, prefix: context.extractNumericPrefix(name),
    baseName: context.getDisplayNameForEntry(name) });
  const start = entry('01 Начало.txt');
  assert.equal(context.getManualMapSceneAppendLeaf([start], 'Promoted'), '02 Promoted.txt');
  const siblings = [entry('02_Previous.txt'), start];
  assert.equal(context.getManualMapSceneAppendLeaf(siblings, 'Promoted'), '03 Promoted.txt');
  assert.deepEqual(siblings.map(row => row.name), ['02_Previous.txt', '01 Начало.txt']);
  assert.equal(context.getManualMapSceneAppendLeaf([entry('01_Existing.txt')], 'Promoted'), '02_Promoted.txt');
  assert.equal(context.getManualMapSceneAppendLeaf([entry('99 Last.txt')], 'Promoted'), '990 Promoted.txt');
  const mixed = [start, entry('Flow Scene 0000000000.txt')];
  assert.equal(context.getManualMapSceneAppendLeaf(mixed, 'Promoted'), '03_Promoted.txt');
  assert.deepEqual(mixed.map(row => row.name), ['01 Начало.txt', 'Flow Scene 0000000000.txt']);
});

test('registered Library Open without a last-active scene follows the saved Imported chapter order', async t => {
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const { readSessionContinuityV1, SESSION_CONTINUITY_SETTINGS_KEY } = require('../../src/core/session-continuity-v1.cjs');
  const { readVerifiedProjectTreeMutation, readVerifiedProjectTransaction, commitPathFor } =
    require('../../src/core/project-transaction-v1.cjs');
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const f = await setup(t);
  const a = f.documentId, original = 'Сохранённое начало 🧭';
  const channel = 'ui:command-bridge', openId = 'cmd.project.lifecycle.open';
  const contents = f.host.window.webContents;
  const settingsPath = path.join(f.host.root, 'userData', 'settings.json');
  const continuity = () => {
    const current = readSessionContinuityV1(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
    assert.equal(current.ok, true, JSON.stringify(current));
    return current.record;
  };
  const getChapter = tree => tree.root.children.find(child => child.kind === 'roman-root')
    .children.find(child => child.nodeId === f.chapter.nodeId);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(f.host.root, 'userData', 'stage10-integrity-anchors') });
  const scene = async id => {
    const node = f.manifest().treeIdentity.nodes[id];
    assert.deepEqual([node.kind, node.present], ['scene', true]);
    const file = path.join(f.book, node.bindingKey.slice('file:'.length));
    assert.ok(fs.lstatSync(file).isFile());
    const body = fs.readFileSync(file);
    const marker = fs.readFileSync(commitPathFor(file));
    const transaction = await readVerifiedProjectTransaction({
      scenePath: file, manifestPath: f.manifestPath,
      verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId: f.projectId }),
    });
    assert.equal(transaction.sceneDigest, sha(body));
    return { id, node, body, marker, transactionId: transaction.transactionId };
  };
  const generation = f.host.editor.generation + 1;
  f.host.editor = { ...f.host.editor, generation, content: original, plainText: original };
  const dirty = await f.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  await f.ok('cmd.project.save', {});
  const originalA = await scene(a);
  assert.equal(originalA.node.bindingKey, 'file:roman/Imported/01 Начало.txt');

  const source = path.join(f.host.root, 'Flow Scene.txt'), freeText = 'Свободный импорт 🪶';
  fs.writeFileSync(source, freeText, { flag: 'wx' });
  f.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
  const txt = await f.ok('cmd.project.txt.previewLocalFile', { requestId: 'first-open-free-txt', target: 'existing-project' });
  await f.ok('cmd.project.txt.importSafeCreate', { requestId: txt.requestId, txtImportPreviewRef: txt.txtImportPreviewRef });
  const free = getChapter(await f.tree()).children.find(row => row.nodeId !== a);
  assert.ok(free);
  assert.match(free.label, /^Flow Scene [a-f0-9]{10}$/u);
  const freeBinding = f.manifest().treeIdentity.nodes[free.nodeId].bindingKey;
  const freeFile = path.join(f.book, freeBinding.slice('file:'.length));
  const freeBytes = fs.readFileSync(freeFile);

  const previewReply = await f.prepare();
  assert.equal(previewReply.ok, true, JSON.stringify(previewReply));
  const preview = previewReply.promotionPreview;
  assert.deepEqual(preview.placement, { index: 0, sceneLabel: 'Promoted', previous: null, next: { nodeId: a, label: '01 Начало' } });
  const promoted = await f.confirm(preview.previewRef);
  assert.equal(promoted.ok, true, JSON.stringify(promoted));
  const b = promoted.value.sceneId;
  assert.ok(b && b !== a && b !== free.nodeId);
  const structural = await readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId: f.projectId });
  assert.deepEqual([structural.receipt.kind, structural.receipt.transactionId], ['manual-map-promote-scene', promoted.value.transactionId]);
  const input = await Promise.all([scene(a), scene(b)]);
  assert.deepEqual([input[0].node, input[0].body], [originalA.node, originalA.body]);
  assert.equal(input[1].transactionId, promoted.value.transactionId);
  assert.equal(parseObservablePayload(input[1].body.toString('utf8')).text, label);
  const expectedTree = [b, a, free.nodeId];
  const order = async () => {
    const tree = await f.tree();
    assert.deepEqual([tree.ok, tree.projectId], [true, f.projectId]);
    return getChapter(tree).children.map(row => row.nodeId);
  };
  assert.deepEqual(await order(), expectedTree);

  const c = f.neighbor;
  const neighborBook = path.join(f.host.documents, 'craftsman', 'Synthetic other book');
  const neighborBytes = physical(neighborBook);
  async function libraryOpen(projectId, commandId = openId) {
    const previousPublication = f.host.editor.periodicBackupPublicationId;
    const sends = [];
    const send = contents.send, call = f.host.event(), frame = contents.mainFrame;
    contents.mainFrame = call.senderFrame;
    contents.send = function(channel, message) {
      if (channel === 'editor:set-text') {
        assert.equal(this, contents);
        assert.equal(this.mainFrame, call.senderFrame);
        sends.push(structuredClone(message));
      }
      return send.call(this, channel, message);
    };
    let reply;
    try {
      const payload = commandId === openId ? { projectId } : {};
      reply = await f.host.handlers.get(channel)(call, createEnvelope(channel, commandId, payload));
    } finally {
      contents.send = send;
      contents.mainFrame = frame;
    }
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.deepEqual([reply.value.opened, reply.value.projectId], [true, projectId]);
    assert.equal(sends.length, 1);
    const [published] = sends;
    assert.deepEqual([published.projectId, published.documentId], [projectId, reply.value.documentId]);
    assert.match(published.periodicBackupPublicationId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
    assert.notEqual(published.periodicBackupPublicationId, previousPublication);
    assert.deepEqual([f.host.editor.projectId, f.host.editor.documentId, f.host.editor.periodicBackupPublicationId],
      [projectId, reply.value.documentId, published.periodicBackupPublicationId]);
    return { documentId: reply.value.documentId, source: reply.value.continuationSource,
      publicationId: published.periodicBackupPublicationId, content: published.content };
  }
  const neighbor = await libraryOpen(c.projectId);
  assert.equal(neighbor.documentId, c.documentId);
  const previous = continuity();
  assert.deepEqual([previous.projectId, previous.documentRelativePath], [c.projectId, 'roman/Imported/01 Начало.txt']);
  assert.notEqual(previous.projectId, f.projectId);
  const manifestBefore = fs.readFileSync(f.manifestPath);
  const first = await libraryOpen(f.projectId);
  assert.equal(first.source, 'first-scene');
  const children = await order();
  const physicalAfter = await Promise.all([scene(a), scene(b)]);
  assert.deepEqual(physicalAfter, input);
  assert.deepEqual(fs.readFileSync(f.manifestPath), manifestBefore);
  assert.deepEqual(physical(neighborBook), neighborBytes);
  assert.deepEqual(fs.readFileSync(freeFile), freeBytes);
  assert.equal(fs.readFileSync(source, 'utf8'), freeText);
  assert.deepEqual(children, expectedTree);
  t.diagnostic('FIRST_SAVED_OPEN ' + JSON.stringify({
    projectId: f.projectId, a, b, free: { id: free.nodeId, binding: freeBinding, digest: sha(freeBytes) },
    receipt: structural.receipt.transactionId, c: { projectId: c.projectId, documentId: c.documentId, continuity: previous },
    open: { documentId: first.documentId, source: first.source, publicationId: first.publicationId },
    tree: children, wp201: input.map(item => ({ id: item.id, binding: item.node.bindingKey, body: sha(item.body),
      marker: sha(item.marker), transaction: item.transactionId })),
  }));
  const explicit = await f.ok('cmd.project.document.open', { projectId: f.projectId, nodeId: a });
  assert.equal(explicit.documentId, a);
  const pointer = continuity();
  assert.deepEqual([pointer.projectId, pointer.documentRelativePath], [f.projectId, 'roman/Imported/01 Начало.txt']);
  const resumed = await libraryOpen(f.projectId);
  assert.deepEqual([resumed.documentId, resumed.source, resumed.content], [a, 'last-active', input[0].body.toString('utf8')]);
  assert.deepEqual(await order(), expectedTree);
  assert.deepEqual(await Promise.all([scene(a), scene(b)]), input);
  assert.deepEqual(fs.readFileSync(f.manifestPath), manifestBefore);
  assert.deepEqual(physical(neighborBook), neighborBytes);

  // The owned profile models the older on-disk project pointer without a scene.
  const legacy = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  delete legacy[SESSION_CONTINUITY_SETTINGS_KEY];
  delete legacy.lastProjectRelativePath;
  legacy.lastProjectId = f.projectId;
  fs.writeFileSync(settingsPath, JSON.stringify(legacy));
  const reader = readSessionContinuityV1(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
  assert.deepEqual([reader.ok, reader.source, reader.projectId, reader.record], [true, 'legacy-project', f.projectId, null]);
  const continued = await libraryOpen(f.projectId, 'cmd.project.lifecycle.continue');
  const afterContinue = continuity();
  assert.deepEqual(await order(), expectedTree);
  assert.deepEqual(await Promise.all([scene(a), scene(b)]), input);
  assert.deepEqual(fs.readFileSync(f.manifestPath), manifestBefore);
  assert.deepEqual(physical(neighborBook), neighborBytes);
  assert.deepEqual(fs.readFileSync(freeFile), freeBytes);
  assert.equal(fs.readFileSync(source, 'utf8'), freeText);
  t.diagnostic('LIBRARY_CONTINUE_PAIR ' + JSON.stringify({
    projectId: f.projectId, a, b, tree: children, legacy: reader,
    library: { documentId: first.documentId, source: first.source, publicationId: first.publicationId },
    lastActive: { documentId: resumed.documentId, source: resumed.source, publicationId: resumed.publicationId },
    continued: { documentId: continued.documentId, source: continued.source, publicationId: continued.publicationId },
    persisted: afterContinue,
  }));
  assert.deepEqual([first.documentId, continued.documentId, continued.source], [children[0], a, 'first-scene']);
  assert.deepEqual([first.content, continued.content], [input[1].body.toString('utf8'), input[0].body.toString('utf8')]);
  assert.deepEqual([afterContinue.projectId, afterContinue.documentRelativePath], [f.projectId, input[0].node.bindingKey.slice('file:'.length)]);

});
