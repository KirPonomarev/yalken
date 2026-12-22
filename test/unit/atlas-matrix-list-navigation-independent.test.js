'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { buildSync } = require('esbuild');

const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));
const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));
const { parseObservablePayload, composeObservablePayload, buildParagraphDocumentFromText } = require(path.resolve('src/core/document-content-envelope-v1.cjs'));

const participants = [
  ['crew-iris', 'Iris'], ['crew-milan', 'Milan'], ['crew-nella', 'Nella'],
  ['crew-orion', 'Orion'], ['crew-petra', 'Petra'], ['crew-quinn', 'Quinn'],
  ['crew-rex', 'Rex'], ['crew-suki', 'Suki'],
];
const group = people => people.map(([, name]) => name).join(' met ');
function makeTexts(group) { return [`🧭 ${group}.`, `${group} by the tide.`, `${group} in the fog.`]; }
async function book(t, people = participants.slice(0, 7)) {
  const texts = makeTexts(group(people));
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const event = host.event();
  event.sender.mainFrame = event.senderFrame;
  const invoke = (channel, packet) => host.handlers.get(channel)(event, packet);
  async function command(id, payload) {
    const reply = await invoke('ui:command-bridge', createEnvelope('ui:command-bridge', id, payload));
    assert.equal(reply.ok, true, JSON.stringify({ id, error: reply.error }));
    return reply.value;
  }
  const query = (id, payload) => invoke('ui:workspace-query-bridge', createEnvelope('ui:workspace-query-bridge', id, payload));
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Harbour notes' });
  const tree = await query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true);
  function parent(node) {
    return node.children?.some(child => child.nodeId === documentId)
      ? node : (node.children || []).map(parent).find(Boolean);
  }
  const parentNodeId = parent(tree.root).nodeId;
  const ids = [documentId];
  for (const name of ['East pier', 'West pier']) {
    const { nodeId } = await command('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    ids.push(nodeId);
  }
  ids.sort(); // The fixture uses lower-case hexadecimal node IDs.
  const scenes = await Promise.all(ids.map(id => host.main.resolveProjectTreeNodeIdentity(id, projectId)));
  for (const [index, nodeId] of ids.entries()) {
    await command('cmd.project.document.open', { projectId, nodeId });
    const generation = host.editor.generation + 1;
    const plainText = texts[index];
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(plainText) });
    host.editor = { ...host.editor, generation, plainText, content };
    const channel = 'ui:save-lifecycle-signal-bridge';
    const dirty = await invoke(channel, createEnvelope(channel, 'signal.localDirty.set', { state: true, generation }));
    assert.equal(dirty.ok, true, JSON.stringify(dirty.error));
    await command('cmd.project.save');
    assert.equal(fs.readFileSync(scenes[index].nodePath, 'utf8').includes(plainText), true);
  }
  for (const [entityId, name] of people) {
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { host, invoke, query, command, projectId, ids, bytes };
}



function mount(query) {
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.children = [];
      this.attributes = new Map();
      this.listeners = {};
      this.classes = new Set();
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } };
      this.classList = {
        add: (...names) => names.forEach(value => this.classes.add(value)),
        remove: (...names) => names.forEach(value => this.classes.delete(value)),
        toggle: (value, force) => {
          if (force ?? !this.classes.has(value)) this.classes.add(value);
          else this.classes.delete(value);
        },
        contains: value => this.classes.has(value) || this.className?.split(' ').includes(value) || false,
      };
    }
    get childElementCount() { return this.children.length; }
    get firstChild() { return this.children[0] || null; }
    get childNodes() { return this.children; }
    get isConnected() { return document.body.contains(this); }
    set innerHTML(value) { assert.equal(value, ''); this.replaceChildren(); }
    set textContent(value) { this.replaceChildren(); this.text = String(value); }
    get textContent() { return (this.text || '') + this.children.map(item => item.textContent).join(''); }
    appendChild(node) { node.parentElement = node.parentNode = this; this.children.push(node); return node; }
    remove() {
      const parent = this.parentElement;
      if (parent) parent.children = parent.children.filter(child => child !== this);
      this.parentElement = this.parentNode = null;
    }
    prepend(node) { this.insertBefore(node, this.children[0]); }
    insertBefore(node, next) {
      const i = this.children.indexOf(next);
      if (i < 0) return this.appendChild(node);
      node.parentNode = node.parentElement = this;
      this.children.splice(i, 0, node);
      return node;
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = child.parentNode = null;
      this.children = [];
      this.text = '';
      this.append(...nodes);
    }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    hasAttribute(key) { return this.attributes.has(key); }
    removeAttribute(key) { this.attributes.delete(key); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    matches(selector) {
      if (selector.includes(',')) return selector.split(',').some(item => this.matches(item.trim()));
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      if (selector.startsWith('[')) {
        const clauses = [...selector.matchAll(/\[([^\]]+)\]/g)];
        return clauses.length > 0 && clauses.every(([, clause]) => {
          const [name, rawValue] = clause.split('=');
          let value = this.getAttribute(name);
          if (name === 'tabindex') value = this.tabIndex == null ? null : String(this.tabIndex);
          if (name === 'open') value = this.open ? '' : null;
          if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            value = Object.hasOwn(this.dataset, key) ? this.dataset[key] : null;
          }
          return rawValue === undefined ? value !== null : value === rawValue.replace(/^"|"$/g, '');
        });
      }
      return selector === this.tagName.toLowerCase();
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
    scrollIntoView() {}
    addEventListener(type, cb, options) {
      const capture = options === true || options?.capture === true;
      (this.listeners[type] ??= []).push({ capture, cb, signal: options?.signal });
    }
    emit(type, extra = {}) {
      const event = { type, target: this, preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.cancelBubble = true; }, ...extra };
      const path = [];
      for (let node = this; node; node = node.parentElement) path.push(node);
      for (const capture of [true, false]) {
        for (const node of capture ? [...path].reverse() : path) {
          event.currentTarget = node;
          for (const listener of node.listeners[type] || []) if (listener.capture === capture && !listener.signal?.aborted) listener.cb(event);
          if (event.cancelBubble) return event;
        }
      }
      return event;
    }
  }
  const document = new Element();
  const element = tag => new Element(tag);
  const editor = element(), matrices = element(), relation = element(), nav = element(), status = element();
  const body = element('body');
  body.append(editor, matrices, relation, nav, status);
  document.append(body);
  const tabs = {};
  for (const id of ['overview', 'matrices', 'relation']) {
    tabs[id] = nav.appendChild(element('button'));
    tabs[id].dataset.atlasSurfaceButton = id;
  }
  matrices.dataset.atlasMatricesHost = '';
  relation.dataset.atlasRelationDossierHost = '';
  nav.dataset.atlasSurfaceNav = '';
  Object.assign(document, { body, head: element(), documentElement: element(), activeElement: body,
    getElementById: id => ({ editor, status })[id] || null, createElement: element, createElementNS: (_, tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }), createRange: () => ({ setStart() {}, setEnd() {} }), hasFocus: () => true });
  const window = new Element(), frames = [], requests = [], writes = [];

  const storage = { getItem() { return null; }, setItem(...args) { writes.push(args); }, removeItem(...args) { writes.push(args); } };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element, Node: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, navigator: { platform: 'MacIntel', userAgent: 'test' },
    localStorage: storage, sessionStorage: storage, location: new URL('file:///index.html'),
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {}, getComputedStyle: () => editor.style, getSelection: () => null, NodeFilter: { SHOW_TEXT: 4 } });
  document.defaultView = window;

  const ipcRenderer = {
    on() {},
    removeListener() {},
    send(channel) { writes.push(channel); },
    invoke(channel, envelope) {
      const packet = structuredClone(envelope);
      if (channel !== 'ui:workspace-query-bridge') {
        writes.push({ channel, packet });
        return { ok: false };
      }
      const result = query(packet.queryId, packet.payload);
      requests.push({ ...packet, result });
      return result;
    },
  };
  program.runInNewContext(window);
  preload(id => id === 'electron' ? {
    ipcRenderer, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  // Theme initialization is complete before the matrix actions begin.
  writes.length = 0;
  async function settle() {
    // A confirmed scene read can start a second matrix read before publication.
    for (let attempt=0; attempt<12; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
      const count = requests.length;
      await Promise.all(requests.map(({result}) => result));
      await new Promise(resolve => setImmediate(resolve));
      for (const frame of frames.splice(0)) frame();
      if (requests.length === count && !frames.length) return;
    }
    assert.fail('Renderer did not settle');
  }
  return { matrices, relation, document, tabs, requests, writes, status, editor, settle,
    enter: window.enterMatrices, choose: window.chooseMatrixScope, changeText: window.changeWorkingText,
    surface: window.currentSurface, bindScene: window.bindMatrixScene, ack: window.modelSavedAck };
}

// The matrix event handlers, rendering and query code all run through the built renderer.
const renderer = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(renderer, 'utf8') + [
    'window.enterMatrices = (projectId, documentId) => {',
    "  window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';",
    '  if (currentProjectId !== projectId) invalidateAtlasPublications(true);',
    '  currentProjectId = projectId; currentDocumentId = documentId;',
    "  currentRightTab = 'atlas'; setCurrentAtlasSurface('matrices', { refresh: false });",
    '  return refreshActiveAtlasSurface();',
    '};',
    'window.bindMatrixScene = payload => {',
    '  const parsed = parseDocumentContent(payload.content);',
    "  currentProjectId = payload.projectId; currentDocumentId = payload.documentId; currentDocumentKind = payload.kind || 'scene';",
    '  currentDocumentTitle = payload.title; currentMeta = parsed.meta; currentCards = parsed.cards;',
    '  plainTextBuffer = parsed.text; editor.textContent = parsed.text;',
    '  localEditGeneration = lastAckedGeneration = payload.generation; localDirty = false;',
    '};',
    'window.modelSavedAck = generation => {',
    '  if (localEditGeneration !== generation) throw Error("wrong test save generation");',
    '  lastAckedGeneration = generation; localDirty = false;',
    '};',
    'window.currentSurface = () => currentAtlasSurface;',
    'window.changeWorkingText = text => {',
    '  plainTextBuffer = text; editor.textContent = text; markAsModified();',
    '};',
    'window.chooseMatrixScope = sourceScope => {',
    '  atlasMatricesScopeProjectId = currentProjectId; atlasMatricesSourceScope = sourceScope;',
    '  return refreshAtlasMatrices();',
    '};',
  ].join('\n'), resolveDir: path.dirname(renderer) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });
const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

const MATRIX = 'query.atlasMatrices', DOSSIER = 'query.atlasRelationDossier';
const READ_BOOK = { kind: 'BOOK' }, PROJECT = 'matrix-project';
const SCENE = { kind: 'SCENE', sceneId: 'tree-node-' + 'b'.repeat(32), sceneTextHash: 'a'.repeat(64) };

const pairId = (leftEntityId, rightEntityId) => 'atlas-cooccurrence:' + createHash('sha256')
  .update(JSON.stringify({ leftEntityId, rightEntityId })).digest('hex');
const fingerprint = row => [row.pairId, row.leftEntityId, row.rightEntityId, row.occurrenceCount, row.sceneCount];
function expectedPairs(people, appearances) {
  return people.flatMap(([left], index) => people.slice(index + 1).map(([right]) =>
    [pairId(left, right), left, right, appearances, appearances]));
}

function modeledRows(n, tag) {
  return Array.from({ length:n }, (_, index) => ({
    pairId: tag + '-' + index, leftEntityId: 'nora-' + index, rightEntityId: 'petra',
    leftName: 'Nora', rightName: 'Petra', occurrenceCount: index + 1, sceneCount: 1,
  }));
}
function projection(projectId, rows, { scope = READ_BOOK, omitted = 0, hash = 'matrix0', empty = false } = {}) {
  const scenes = rows.map((row, index) => ({
    entityId: row.leftEntityId, entityName: 'Nora', sceneId: 'scene-' + index,
    sceneTitle: 'Coast ' + index, appearanceCount: index + 1, evidenceAnchorIds: ['anchor-' + index],
  }));
  return { ok: true, atlasMatrices: { projectId, sourceScope: scope, state: empty ? 'empty' : 'ready',
    summary: { matrixHash: hash, sceneCount: 1 }, listParity: {
      relationRows: rows, entitySceneRows: scenes,
      omittedRelationRowCount: omitted, omittedEntitySceneRowCount: omitted,
    },
  } };
}

function list(view, kind) { return view.matrices.querySelector('[data-atlas-matrix-list-kind="' + kind + '"]'); }
function visibleRows(listHost) { return listHost.querySelectorAll('.right-rail-atlas-matrix-list-row'); }
function next(listHost) { return listHost.querySelectorAll('button').find(button => /^Следующ/u.test(button.textContent)); }
function pairControls(view) { return list(view, 'relation').querySelectorAll('[data-atlas-relation-pair-id]'); }
function ids(view) { return pairControls(view).map(button => button.dataset.atlasRelationPairId); }
function ipc(view, type) { return view.requests.filter(packet => packet.queryId === type); }
function move(button) {
  assert.ok(button && !button.disabled, 'the page control must be available');
  button.focus();
  button.emit('click');
}

test('the two lists expose every unchanged row sent by the registered Main reader', async t => {
  const f = await book(t);
  const bytes = f.bytes();
  const view = mount(f.query);
  await view.enter(f.projectId, f.ids[0]);
  await view.settle();
  const request = ipc(view,MATRIX).at(-1);
  assert.equal(request.payload.listLimit,24);
  const packet = (await request.result).atlasMatrices;
  assert.ok(packet);
  assert.deepEqual(packet.listParity.relationRows.map(fingerprint), expectedPairs(participants.slice(0,7),3));
  assert.deepEqual(new Set(packet.listParity.entitySceneRows.map(row=>[row.entityId,row.sceneId,row.appearanceCount,row.evidenceAnchorIds.length].join(':'))),
    new Set(participants.slice(0,7).flatMap(([person])=>f.ids.map(scene=>[person,scene,1,1].join(':')))));
  const sceneList = list(view,'entityScene');
  const pairList = list(view,'relation');
  const initialSceneRows = visibleRows(sceneList).map(row=>row.textContent);
  const initialPairIds = ids(view);
  const matrixReads = ipc(view,MATRIX).length;
  move(next(sceneList));
  assert.deepEqual(visibleRows(sceneList).slice(0,1).map(row=>row.textContent.includes(packet.listParity.entitySceneRows[12].sceneTitle)),[true]);
  const allSceneRows = [...initialSceneRows, ...visibleRows(sceneList).map(row=>row.textContent)];
  assert.equal(new Set(allSceneRows).size,21);
  for (const [index,row] of packet.listParity.entitySceneRows.entries()) {
    assert.ok(allSceneRows[index].includes(row.entityName));
    assert.ok(allSceneRows[index].includes(row.sceneTitle));
  }
  assert.equal(pairList.querySelector('[role=status]')?.textContent.includes('1–12'),true);
  move(next(pairList));
  assert.deepEqual([...initialPairIds,...ids(view)],expectedPairs(participants.slice(0,7),3).map(identity=>identity[0]));
  assert.equal(ipc(view,MATRIX).length,matrixReads);
  assert.equal(ipc(view,DOSSIER).length,0);
  const last = pairControls(view).at(-1);
  assert.equal(last.tagName,'BUTTON');
  last.focus();
  last.emit('click');
  await view.settle();
  const requestAtSource = ipc(view,DOSSIER);
  assert.equal(requestAtSource.length,1);
  const expected = expectedPairs(participants.slice(0,7),3).at(-1);
  assert.deepEqual([requestAtSource[0].payload.pairId,requestAtSource[0].payload.leftEntityId,requestAtSource[0].payload.rightEntityId],expected.slice(0,3));
  assert.equal((await requestAtSource[0].result).atlasRelationDossier?.selectedPairId,expected[0]);
  view.tabs.matrices.emit('click');
  await view.settle();
  assert.equal(view.surface(),'matrices');
  assert.equal(view.document.activeElement.dataset.atlasRelationPairId,expected[0]);
  assert.equal(ids(view).at(-1),expected[0]);
  assert.equal(visibleRows(list(view,'entityScene')).length,9);
  assert.deepEqual(view.writes,[]);
  assert.deepEqual(f.bytes(),bytes);
});

test('both lists distinguish the rendered window, loaded rows and unreturned rows', async t => {
  for (const { loaded, omitted } of [
    {loaded:0,omitted:0},{loaded:1,omitted:0},{loaded:12,omitted:0},{loaded:13,omitted:0},
    {loaded:21,omitted:0},{loaded:24,omitted:4},{loaded:28,omitted:3},
  ]) await t.test(loaded + ' loaded and ' + omitted + ' not returned', async () => {
    const rows = modeledRows(loaded,'crew');
    const view = mount((query,payload) => query === MATRIX ? projection(payload.projectId,rows,{omitted,empty:loaded===0}) : {ok:false});
    await view.enter(PROJECT,SCENE.sceneId);
    for (const kind of ['entityScene','relation']) {
      const pane = list(view,kind);
      assert.ok(pane);
      const status = pane.querySelector('[role=status]');
      assert.match(status.textContent, new RegExp('загружено ' + loaded + ' из ' + (loaded+omitted),'u'));
      if (omitted) assert.match(status.textContent,new RegExp('за пределами выдачи ' + omitted,'u'));
      if (!loaded) assert.match(status.textContent,/пуст/iu);
      const seen = visibleRows(pane).map(row=>row.textContent);
      for (let bound=seen.length; bound<loaded; bound+=12) {
        move(next(pane));
        const page = visibleRows(pane).map(row=>row.textContent);
        assert.equal(page.length,Math.min(12,loaded-bound));
        seen.push(...page);
      }
      assert.equal(seen.length,loaded);
      assert.equal(new Set(seen).size,loaded);
      assert.ok(!next(pane) || next(pane).disabled);
    }
    assert.equal(ipc(view,MATRIX).length,1);
    assert.deepEqual(view.writes,[]);
  });
});


test('the provider budget can leave pairs outside the table and explicitly omits unreturned rows', async t => {
  const people = [...participants, ['crew-teo','Teo']];
  const f = await book(t,people);
  const bytes = f.bytes();
  const view = mount(f.query);
  await view.enter(f.projectId, f.ids[0]);
  const packet = (await ipc(view,MATRIX).at(-1).result).atlasMatrices;
  const full = expectedPairs(people,3);
  assert.equal(full.length,36);
  assert.equal(packet.relationMatrix.rows.length,8);
  assert.equal(packet.relationMatrix.columns.length,8);
  assert.equal(packet.listParity.omittedRelationRowCount,12);
  assert.deepEqual(packet.listParity.relationRows.map(fingerprint),full.slice(0,24));
  assert.ok(packet.listParity.relationRows.some(row=>row.rightEntityId==='crew-teo'));
  assert.ok(!packet.relationMatrix.rows.some(row=>row.entityId==='crew-teo'));

  const pane = list(view,'relation');
  const first = ids(view);
  move(next(pane));
  assert.deepEqual([...first,...ids(view)],full.slice(0,24).map(identity=>identity[0]));
  assert.match(pane.querySelector('[role=status]').textContent,/загружено 24 из 36/u);
  assert.match(pane.querySelector('[role=status]').textContent,/за пределами выдачи 12/u);
  assert.equal(ipc(view,MATRIX).length,1);
  assert.deepEqual(f.bytes(),bytes);
  assert.deepEqual(view.writes,[]);
});

test('a replaced page cannot launch a dossier from a detached action, and a duplicate ID is unavailable throughout', async () => {
  const rows = modeledRows(14,'crew');
  rows[13].pairId=rows[0].pairId;
  const view = mount((query,payload) => query === MATRIX ? projection(payload.projectId,rows) : {ok:false});
  await view.enter(PROJECT,SCENE.sceneId);
  assert.ok(!ids(view).includes(rows[0].pairId));
  const detached = pairControls(view)[0];
  const pane=list(view,'relation');
  move(next(pane));
  assert.ok(!ids(view).includes(rows[13].pairId));
  detached.emit('click');
  assert.equal(ipc(view,DOSSIER).length,0);
  assert.deepEqual(view.writes,[]);
});

test('equal names and counts are distinguishable while exact pair identities remain independent of text', async () => {
  const rows=modeledRows(2,'same');
  rows[1].occurrenceCount=rows[0].occurrenceCount;
  const view=mount((query,payload)=>{
    if (query!==MATRIX) return {ok:false};
    const reply=projection(payload.projectId,rows);
    const scenes=reply.atlasMatrices.listParity.entitySceneRows;
    scenes[1].sceneTitle=scenes[0].sceneTitle;
    scenes[1].appearanceCount=scenes[0].appearanceCount;
    return reply;
  });
  await view.enter(PROJECT,SCENE.sceneId);
  const actions=pairControls(view);
  assert.equal(actions.length,2);
  assert.notEqual(actions[0].textContent,actions[1].textContent,'same names and counts still need a visible distinction');
  assert.notEqual(actions[0].getAttribute('aria-label'),actions[1].getAttribute('aria-label'));
  const action=actions[1];
  action.dataset.atlasRelationPairId=rows[0].pairId;
  action.emit('click');
  const entityRows=visibleRows(list(view,'entityScene'));
  assert.notEqual(entityRows[0].textContent,entityRows[1].textContent);
  assert.equal(ipc(view,DOSSIER).length,0);
  assert.deepEqual(view.writes,[]);
});

test('a late BOOK → SCENE → BOOK response cannot publish old list identities', async () => {
  const requests=[];
  const view=mount((query,payload)=>{
    if (query!==MATRIX) return {ok:false};
    const pending=Promise.withResolvers();
    requests.push({ ...pending,payload });
    return pending.promise;
  });
  const a=view.enter(PROJECT,SCENE.sceneId);
  await new Promise(resolve=>setImmediate(resolve));
  const b=view.choose(SCENE);
  await new Promise(resolve=>setImmediate(resolve));
  const c=view.choose(READ_BOOK);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(requests.map(request=>request.payload.sourceScope.kind),['BOOK','SCENE','BOOK']);
  requests[2].resolve(projection(PROJECT,modeledRows(13,'new'),{hash:'new'}));
  await c;
  const chosen=pairControls(view)[0];
  requests[1].resolve(projection(PROJECT,modeledRows(1,'scene'),{scope:SCENE,hash:'middle'}));
  requests[0].resolve(projection(PROJECT,modeledRows(1,'obsolete'),{hash:'old'}));
  await Promise.all([a,b]);
  assert.equal(ids(view)[0],'new-0');
  assert.equal(pairControls(view)[0],chosen);
  assert.equal(ipc(view,DOSSIER).length,0);
  assert.deepEqual(view.writes,[]);
});

test('a local edit revokes controls of a saved-scene matrix', async () => {
  const view=mount((query,payload)=>query===MATRIX ? projection(payload.projectId,modeledRows(13,payload.sourceScope.kind),{scope:payload.sourceScope}) : {ok:false});
  await view.enter(PROJECT,SCENE.sceneId);
  await view.choose(SCENE);
  const old=pairControls(view)[0];
  const oldNext=next(list(view,'relation'));
  view.changeText('unsaved draft');
  old.emit('click');
  oldNext.emit('click');
  assert.equal(ipc(view,DOSSIER).length,0);
  assert.equal(view.editor.textContent,'unsaved draft');
  assert.ok(view.writes.every(write => write.packet?.signalId === 'signal.localDirty.set'));
  assert.ok(view.writes.some(write => write.packet?.signalId === 'signal.localDirty.set'));
});


test('a late return cannot override a newer deliberate focus choice', async () => {
  const rows=modeledRows(21,'return');
  const pending=Promise.withResolvers();
  let queryCount=0;
  const view=mount((query,payload)=>{
    if (query===MATRIX) {
      queryCount++;
      return queryCount===2?pending.promise:projection(payload.projectId,rows);
    }
    return {ok:false};
  });
  await view.enter(PROJECT,SCENE.sceneId);
  move(next(list(view,'relation')));
  const selected=pairControls(view).at(-1);
  selected.focus();
  selected.emit('click');
  await view.settle();
  assert.equal(view.surface(),'relation');
  view.tabs.matrices.emit('click');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(queryCount,2);
  assert.equal(view.document.activeElement,view.tabs.matrices);
  view.tabs.overview.focus();
  view.tabs.overview.emit('focusin');
  pending.resolve(projection(PROJECT,rows));
  await view.settle();
  assert.equal(view.surface(),'matrices');
  assert.equal(view.document.activeElement,view.tabs.overview);
  assert.equal(ids(view).at(-1),rows.at(-1).pairId);
  assert.deepEqual(view.writes,[]);
});

test('typing during a held matrix read ends loading in both BOOK and SCENE', async t => {
  for (const scope of [READ_BOOK,SCENE]) await t.test(scope.kind,async()=>{
    const pending=Promise.withResolvers();
    let count=0;
    const view=mount((query,payload)=>{
      if (query!==MATRIX) return {ok:false};
      count++;
      return count===2?pending.promise:projection(payload.projectId,modeledRows(13,'matrix'),{scope:payload.sourceScope});
    });
    await view.enter(PROJECT,SCENE.sceneId);
    const previous=pairControls(view)[0];
    const read=view.choose(scope);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(view.matrices.dataset.atlasMatricesStatus,'loading');
    view.changeText('working manuscript');
    pending.resolve(projection(PROJECT,modeledRows(13,'obsolete'),{scope}));
    await read;
    assert.notEqual(view.matrices.dataset.atlasMatricesStatus,'loading');
    assert.match(view.matrices.textContent,/Сохраните|устарел/u);
    assert.equal(view.matrices.querySelectorAll('[data-atlas-relation-pair-id]').length,0);
    previous.emit('click');
    assert.equal(ipc(view,DOSSIER).length,0);
    assert.equal(view.editor.textContent,'working manuscript');
    assert.ok(view.writes.every(write => write.packet?.signalId === 'signal.localDirty.set'));
  });
});


test('the saved-scene scope obtains the new canonical snapshot after a save acknowledgement', async t=>{
  const f=await book(t);
  await f.command('cmd.project.document.open',{projectId:f.projectId,nodeId:f.ids[0]});
  const initial=f.host.editor;
  const before=f.bytes();
  const view=mount(f.query);
  view.bindScene(initial);
  await view.enter(f.projectId,f.ids[0]);
  const sceneControl=()=>view.matrices.querySelector('[data-atlas-matrices-source-scope=SCENE]');
  sceneControl().emit('click');
  await view.settle();
  assert.equal(view.matrices.dataset.atlasMatricesStatus,'ready');
  const first=(await ipc(view,MATRIX).at(-1).result).atlasMatrices.sourceScope;
  assert.equal(first.kind,'SCENE');
  assert.equal(first.sceneId,f.ids[0]);

  const originalText=parseObservablePayload(initial.content).text;
  assert.equal(originalText,makeTexts(group(participants.slice(0,7)))[0]);
  const working=originalText+' x';
  view.changeText(working);
  const generation=initial.generation+1;
  f.host.editor={...initial,generation,plainText:working,
    content:composeObservablePayload({doc:buildParagraphDocumentFromText(working)})};
  const signalChannel='ui:save-lifecycle-signal-bridge';
  const dirty=await f.invoke(signalChannel,createEnvelope(signalChannel,'signal.localDirty.set',{state:true,generation}));
  assert.equal(dirty.ok,true);
  await f.command('cmd.project.save');
  view.ack(generation); // Real Main saved the fixture; the renderer VM models delivery of that acknowledgement.
  sceneControl().emit('click');
  await view.settle();
  assert.equal(view.matrices.dataset.atlasMatricesStatus,'ready');
  const last=(await ipc(view,MATRIX).at(-1).result).atlasMatrices.sourceScope;
  assert.equal(last.kind,'SCENE');
  assert.equal(last.sceneId,first.sceneId);
  assert.notEqual(last.sceneTextHash,first.sceneTextHash);
  assert.equal(ipc(view,DOSSIER).length,0);
  assert.equal(view.editor.textContent,working);
  const after=f.bytes();
  assert.notDeepEqual(after[0],before[0]);
  assert.deepEqual(after.slice(1,3),before.slice(1,3));
});
