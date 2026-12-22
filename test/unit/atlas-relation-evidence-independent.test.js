'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));
const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));
const { composeObservablePayload, buildParagraphDocumentFromText } = require(path.resolve('src/core/document-content-envelope-v1.cjs'));

const texts = [
  '🧭 Ada saw Boris. Ada saw Boris. Ada saw Boris.',
  '🧭 Ada saw Boris. Ada saw Boris.',
  '🧭 Ada saw Boris. Ada saw Boris.',
];

async function book(t) {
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
  for (const [entityId, name] of [['ada', 'Ada'], ['boris', 'Boris']]) {
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { host, invoke, query, command, projectId, ids, bytes };
}


// Bundle the full renderer so its document, navigation and result listeners run together.
// The test entry sets the book and tab and exposes observations without replacing handlers.
const entry = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(entry, 'utf8') + `
    window.readEditor = () => ({ documentId: currentDocumentId, projectId: currentProjectId,
      publicationId: currentPeriodicBackupPublicationId, text: getPlainText() });
    window.changeWorkingText = text => {
      plainTextBuffer = text;
      editor.textContent = text;
      localDirty = true;
      localEditGeneration += 1;
    };
    window.bindInitialScene = payload => {
      window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';
      currentProjectId = payload.projectId;
      currentDocumentId = payload.documentId;
      currentDocumentKind = payload.kind || 'scene';
      currentDocumentTitle = payload.title;
      currentPeriodicBackupPublicationId = payload.periodicBackupPublicationId;
      const parsed = parseDocumentContent(payload.content);
      currentMeta = parsed.meta;
      currentCards = parsed.cards;
      plainTextBuffer = parsed.text;
      editor.textContent = parsed.text;
    };
    window.enterOverview = id => {
      if (currentProjectId !== id) invalidateAtlasPublications(true);
      currentProjectId = id;
      currentRightTab = 'atlas';
      setCurrentAtlasSurface('overview', { refresh: false });
      return refreshActiveAtlasSurface();
    };`, resolveDir: path.dirname(entry) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });

const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

function mount(query, { cross, initScene } = {}) {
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
      if (selector.startsWith('[role=')) return this.getAttribute('role') === selector.slice(6,-1).replace(/^"|"$/g,'');
      if (selector.startsWith('[data-')) {
        const [rawKey, rawValue] = selector.slice(6, -1).split('=');
        const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return Object.hasOwn(this.dataset, key) && (rawValue === undefined || this.dataset[key] === rawValue.replace(/^"|"$/g, ''));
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
    // The shell handles Escape during capture, before the search field can receive it.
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
  const editor = element(), overview = element(), entity = element(), relation = element(), nav = element(), status = element();
  const body = element('body');
  body.append(editor, overview, entity, relation, nav, status);
  document.append(body);
  const tabs = {};
  for (const id of ['overview', 'entity', 'relation']) {
    tabs[id] = nav.appendChild(element('button'));
    tabs[id].dataset.atlasSurfaceButton = id;
  }
  overview.dataset.atlasOverviewHost = '';
  entity.dataset.atlasEntityDossierHost = '';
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
  // Use real preload envelopes. Only reads reach Main after fixture creation.
  const subscriptions = new Map(), selections = [];
  let selection;
  document.createRange = () => ({
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
    cloneRange() { return this; }, toString() { return editor.textContent.slice(this.startOffset, this.endOffset); },
  });
  document.createTreeWalker = node => {
    const leaves = [];
    function collect(value) {
      if (value.text) leaves.push({ textContent: value.text, parentElement: value });
      for (const child of value.children) collect(child);
    }
    collect(node);
    return { nextNode: () => leaves.shift() || null };
  };
  window.getSelection = () => ({
    get rangeCount() { return selection ? 1 : 0; }, getRangeAt: () => selection,
    removeAllRanges() { selection = null; },
    addRange(value) { selection = value; selections.push([value.startOffset, value.endOffset]); }
  });
  const ipcRenderer = {
    on(channel, callback) {
      if (!subscriptions.has(channel)) subscriptions.set(channel, []);
      subscriptions.get(channel).push(callback);
    },
    removeListener() {},
    send(channel) { writes.push(channel); },
    invoke(channel, envelope) {
      const packet = structuredClone(envelope);
      if (channel === 'ui:workspace-query-bridge') {
        const { queryId, payload } = packet;
        const result = query(queryId, payload, packet);
        requests.push({ queryId, payload, result });
        return result;
      }
      writes.push({ channel, packet });
      if (cross && channel === 'ui:command-bridge') return cross(packet);
      return { ok: true };
    },
  };
  preload(id => id === 'electron' ? {
    ipcRenderer, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  if (!cross) delete window.electronAPI;
  program.runInNewContext(window);
  if (!cross) preload(id => id === 'electron' ? {
    ipcRenderer, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  if (initScene) window.bindInitialScene(initScene);
  requests.length = 0;
  writes.length = 0;
  selections.length = 0;
  function receive(channel, packet) {
    for (const callback of subscriptions.get(channel) || []) callback({}, packet);
  }
  async function settle() {
    await Promise.resolve();
    await requests.at(-1)?.result;
    await new Promise(resolve => setImmediate(resolve));
    for (const frame of frames.splice(0)) frame();
  }
  return { overview, relation, document, tabs, requests, writes, editor, status, selections, receive,
    state: window.readEditor, changeWorkingText: window.changeWorkingText,
    enter: window.enterOverview, settle };
}


function packet(projectId, pairId, n, sceneIdFor = index => index < 5 ? 'tree-node-' + 'a'.repeat(32) : 'tree-node-' + 'b'.repeat(32)) {
  const title = 'Nora', pair = { pairId, leftEntityId: 'nora-left', rightEntityId: 'nora-right', leftName: title, rightName: title };
  const observations = Array.from({ length: n }, (_, index) => {
    const sceneId = sceneIdFor(index), entityId = index % 2 ? pair.rightEntityId : pair.leftEntityId;
    const startOffset = index * 6;
    const anchor = { anchorId: 'anchor-' + index, entityId, sceneId, quote: title, startOffset, endOffset: startOffset + title.length,
      quoteHash: 'a'.repeat(64), sceneTextHash: 'b'.repeat(64) };
    return {
      evidenceRowId: pairId + ':row-' + index, rowKind: 'observation', side: index % 2 ? 'right' : 'left',
      entityId, sceneId, evidenceState: 'CURRENT', quote: title, startOffset, endOffset: startOffset + title.length,
      evidenceAnchor: anchor,
    };
  });
  return { state: n ? 'ready' : 'empty', projectId, relation: pair, selectedPairId: pairId,
    requestedPairId: pairId, requestedLeftEntityId: pair.leftEntityId, requestedRightEntityId: pair.rightEntityId,
    summary: { evidenceRowCount: observations.length, evidenceHealth: n ? 'current' : 'empty', dossierHash: pairId+'-hash' },
    evidencePacket: { state: n ? 'ready' : 'empty', readOnly: true, rows: observations } };
}

function overviewFor(projectId, ...projections) {
  return { state: 'ready', projectId,
    topRelations: projections.map(item => item.relation),
    summary: { observationCount: projections.length * 2, cooccurrencePairCount: projections.length,
      overviewHash: projectId + '-sample' } };
}


function relationArgs(queryId, payload, projectId, packets) {
  if (queryId === 'query.atlasOverview') return { ok: true, atlasOverview: overviewFor(projectId, ...packets) };
  assert.equal(queryId, 'query.atlasRelationDossier');
  const current = packets.find(candidate => candidate.selectedPairId === payload.pairId);
  assert.ok(current, payload.pairId);
  return { ok: true, atlasRelationDossier: current };
}

const selectPair = (ui, pairId) => {
  const button = ui.overview.querySelectorAll('[data-atlas-relation-pair-id]').find(row=>row.dataset.atlasRelationPairId===pairId);
  assert.ok(button, pairId);
  ui.tabs.overview.focus();
  button.emit('click');
};


const evidence = ui => ui.relation.querySelector('[data-atlas-pair-evidence]');
const actions = ui => evidence(ui)?.querySelectorAll('[data-atlas-relation-evidence-id]') || [];
const buttonWith = (root, label) => root.querySelectorAll('button').find(item => item.textContent === label);
const nextPage = ui => buttonWith(evidence(ui), 'Следующие');
const previousPage = ui => buttonWith(evidence(ui), 'Предыдущие');
const evidenceFilters = ui => ui.relation.querySelector('.right-rail-atlas-pair-evidence-controls');
function changeFilter(ui, index, value) {
  const dropdown = evidenceFilters(ui).querySelectorAll('select')[index];
  assert.ok(dropdown.children.some(option => option.value === value));
  dropdown.value = value;
  dropdown.emit('change');
  return dropdown;
}
function actionIds(ui) {
  return actions(ui).map(row => row.dataset.atlasRelationEvidenceId);
}

async function mountedBook(t, mode) {
  const f = await book(t);
  await f.command('cmd.project.document.open', { projectId: f.projectId, nodeId: f.ids[0] });
  const commands = [];
  const ui = mount((id, _payload, packet) => {
    if (['query.atlasOverview', 'query.atlasRelationDossier'].includes(id)) {
      return f.invoke('ui:workspace-query-bridge', packet);
    }
    return { ok: false };
  }, {
    cross: async packet => {
      const row = { packet, reply: null };
      commands.push(row);
      row.reply = mode === 'cancel' ? { ok: false, cancelled: true } : await f.invoke('ui:command-bridge', packet);
      return row.reply;
    },
    initScene: f.host.editor,
  });
  const publications = [];
  const sender = f.host.window.webContents;
  const send = sender.send;
  sender.send = function(channel, payload) {
    send.call(this, channel, payload);
    if (channel === 'editor:set-text') {
      publications.push(payload);
      if (mode !== 'drop-publication') ui.receive(channel, payload);
    }
  };
  await ui.enter(f.projectId);
  await ui.settle();
  const choice = ui.overview.querySelector('[data-atlas-relation-pair-id]');
  assert.ok(choice,JSON.stringify(await Promise.all(ui.requests.map(async r=>({id:r.queryId,error:(await r.result)?.error,status:(await r.result)?.atlasOverview?.state})))));
  choice.emit('keydown', { key: 'Enter' });
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'ready');
  return { ...f, ui, commands, publications, pairId: choice.dataset.atlasRelationPairId };
}

async function until(ui, condition) {
  const stop = Date.now() + 2500;
  while (!condition() && Date.now() < stop) {
    await ui.settle();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(condition(), 'The expected renderer effect was not observed');
}


test('the side dossier reaches the ninth and final quote and filters by participant and scene IDs', async t => {
  const f = await book(t);
  const bytes = f.bytes();
  const ui = mount((_id, _payload, packet) => f.invoke('ui:workspace-query-bridge', packet));
  await ui.enter(f.projectId);
  ui.overview.querySelector('[data-atlas-relation-pair-id]').emit('keydown', { key: 'Enter' });
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'ready');
  const projected = (await ui.requests.at(-1).result).atlasRelationDossier.evidencePacket.rows;
  assert.equal(projected.length,14);
  assert.match(evidenceFilters(ui).textContent, /Найдено 14.*загружено 14 из 14/);
  const section = evidence(ui);
  section.open = true;
  const first = actionIds(ui);
  assert.deepEqual(first, projected.slice(0,8).map(row=>row.evidenceRowId));
  assert.match(section.textContent,/1–8 из 14/);
  const previous = previousPage(ui), next = nextPage(ui);
  assert.equal(previous.disabled,true);
  next.focus();next.emit('click');
  assert.equal(ui.document.activeElement,previous);
  assert.match(section.textContent,/9–14 из 14/);
  assert.deepEqual(actionIds(ui), projected.slice(8).map(row=>row.evidenceRowId));
  assert.equal(next.disabled,true);
  previous.emit('click');
  assert.equal(ui.document.activeElement,next);
  assert.deepEqual(actionIds(ui),first);
  const participant = changeFilter(ui,0,'boris');
  changeFilter(ui,1,f.ids[1]);
  assert.match(evidenceFilters(ui).textContent,/Найдено 2.*загружено 14 из 14/);
  const [firstBoris, secondBoris] = actions(ui);
  assert.notEqual(firstBoris.getAttribute('aria-label'), secondBoris.getAttribute('aria-label'));
  assert.deepEqual(actionIds(ui),[projected[7].evidenceRowId,projected[9].evidenceRowId]);
  for (const [rank, start, end] of [[7,11,16],[9,26,31]]) {
    assert.deepEqual([projected[rank].sceneId,projected[rank].quote,projected[rank].startOffset,projected[rank].endOffset],
      [f.ids[1],'Boris',start,end]);
  }
  buttonWith(evidenceFilters(ui),'Сбросить фильтры').emit('click');
  assert.equal(ui.document.activeElement,participant);
  assert.deepEqual(actionIds(ui),first);
  await ui.settle();
  assert.deepEqual(ui.requests.map(request=>request.queryId),['query.atlasOverview','query.atlasRelationDossier']);
  assert.deepEqual(ui.writes,[]);
  assert.deepEqual(f.bytes(),bytes);
});

for (const n of [0, 1, 8, 9, 25]) {
  test('the side dossier preserves provider order and bounds the visible rows for ' + n, async () => {
    const data = packet('p', 'pair', n);
    const ui = mount((id, payload) => relationArgs(id, payload, 'p', [data]));
    await ui.enter('p');
    selectPair(ui, 'pair');
    await ui.settle();
    assert.equal(ui.relation.dataset.atlasRelationDossierStatus,n === 0 ? 'empty' : 'ready');
    const original = data.evidencePacket.rows.map(row => row.evidenceRowId);
    assert.deepEqual(actionIds(ui),original.slice(0,8));
    if (n === 0) {
      assert.match(ui.relation.textContent,/нет цитат/i);
      assert.equal(evidenceFilters(ui), null);
    } else {
      const shown = actionIds(ui);
      let count=0;
      while (!nextPage(ui).disabled && count<5) {
        nextPage(ui).emit('click');
        assert.ok(actions(ui).length<=8);
        shown.push(...actionIds(ui));
        count++;
      }
      assert.equal(nextPage(ui).disabled,true);
      assert.deepEqual(shown, original);
      assert.match(evidenceFilters(ui).textContent, new RegExp(`Найдено ${n}.*загружено ${n} из ${n}`));
    }
    await ui.settle();
    assert.equal(ui.requests.length,2);
    assert.deepEqual(ui.writes,[]);
  });
}

test('ambiguous and unavailable rows stay visible but have no source action', async () => {
  const projection = packet('p','mates',9);
  const rows = projection.evidencePacket.rows;
  rows[8].evidenceRowId = rows[0].evidenceRowId;
  rows[2].evidenceState = 'REVIEW_REQUIRED';
  rows[3].evidenceAnchor = { ...rows[3].evidenceAnchor, startOffset: 4 };
  const ui = mount((id,payload)=>relationArgs(id,payload,'p',[projection]));
  await ui.enter('p');
  selectPair(ui,'mates');
  await ui.settle();
  assert.match(evidence(ui).textContent,/Неоднозначная цитата/);
  assert.match(evidence(ui).textContent,/Источник требует проверки/);
  assert.match(evidence(ui).textContent,/Точный источник недоступен/);
  assert.deepEqual(actionIds(ui),[1,4,5,6,7].map(i=>rows[i].evidenceRowId));
  changeFilter(ui,1,rows[8].sceneId);
  assert.match(evidence(ui).textContent,/Неоднозначная цитата/);
  assert.ok(!actionIds(ui).includes(rows[8].evidenceRowId));
  const select = changeFilter(ui,0,'nora-left');
  assert.equal(select.children[1].textContent.includes('Nora'),true);
  assert.notEqual(select.children[1].textContent,select.children[2].textContent);
  assert.deepEqual(actionIds(ui),[6].map(i=>rows[i].evidenceRowId));
  await ui.settle();
  assert.deepEqual(ui.writes,[]);
  assert.equal(ui.requests.length,2);
});

test('late A and B pair answers cannot replace the last A choice', async () => {
  const oldest = packet('p','same-pair',9), other = packet('p','other-pair',4);
  const recent = structuredClone(oldest);
  recent.evidencePacket.rows[0].quote = 'Latest';
  recent.evidencePacket.rows[0].evidenceAnchor.quote = 'Latest';
  recent.evidencePacket.rows[0].endOffset = recent.evidencePacket.rows[0].evidenceAnchor.endOffset = 6;
  const pending = [];
  const ui = mount((id,payload)=>id==='query.atlasOverview'
    ? relationArgs(id,payload,'p',[oldest,other])
    : new Promise(resolve=>pending.push({pairId:payload.pairId,resolve})));
  for (const pairId of ['same-pair','other-pair','same-pair']) {
    await ui.enter('p');
    selectPair(ui,pairId);
  }
  await Promise.resolve();
  assert.deepEqual(pending.map(item=>item.pairId),['same-pair','other-pair','same-pair']);
  const deliver=(index,value)=>pending[index].resolve({ok:true,atlasRelationDossier:value});
  deliver(2,recent);
  await ui.settle();
  assert.match(evidence(ui).textContent,/Latest/);
  const rendered = evidence(ui).textContent;
  deliver(1,other);deliver(0,oldest);
  await ui.settle();
  assert.equal(evidence(ui).textContent,rendered);
  assert.deepEqual(ui.writes,[]);
});

test('missing publication and cancelled open do not select a source', async t => {
  for (const mode of ['cancel','drop-publication']) await t.test(mode, async st=>{
    const f = await mountedBook(st, mode);
    const { ui } = f;
    const before = f.bytes(), origin = ui.state(), beforeRanges = ui.selections.length;
    changeFilter(ui,0,'boris'); changeFilter(ui,1,f.ids[1]);
    const control = actions(ui)[1];
    assert.ok(control);
    control.focus();control.emit('click');
    await until(ui,()=>ui.status.textContent.includes('Не удалось подтвердить точный источник'));
    assert.equal(f.commands.length,1);
    assert.deepEqual(f.commands[0].packet.payload,{projectId:f.projectId,nodeId:f.ids[1],atlasDossierLocate:true});
    assert.equal(f.commands[0].packet.route,'command.bus');
    assert.equal(f.commands[0].reply.ok,mode==='drop-publication');
    assert.equal(f.publications.length,mode==='drop-publication'?1:0);
    assert.deepEqual(ui.state(),origin);
    assert.equal(ui.selections.length,beforeRanges);
    assert.equal(ui.document.activeElement,control);
    assert.deepEqual(f.bytes(),before);
  });
});

test('a changed working text cannot open a saved quote from the old publication', async t=>{
  const f = await mountedBook(t);
  const {ui} = f;
  changeFilter(ui,0,'boris'); changeFilter(ui,1,f.ids[1]);
  const before = f.bytes();
  const draft = ui.state().text+' typed';
  ui.changeWorkingText(draft);
  actions(ui)[1].emit('click');
  await ui.settle();
  assert.match(evidenceFilters(ui).textContent,/устарело.*сохраните/i);
  assert.ok(evidenceFilters(ui).querySelectorAll('select').every(control=>control.disabled));
  assert.equal(f.commands.length,0);
  assert.equal(ui.state().documentId,f.ids[0]);
  assert.equal(ui.state().text,draft);
  assert.deepEqual(f.bytes(),before);
});

test('a failed pair read can be retried, and a late failure cannot replace a newer pair', async () => {
  const first = packet('p','first',9), second = packet('p','second',4);
  let request = 0, rejectOld;
  const ui = mount((id, payload) => {
    if (id === 'query.atlasOverview') return relationArgs(id,payload,'p',[first,second]);
    if (payload.pairId === 'first') {
      request++;
      if (request === 1) return Promise.reject(new Error('Synthetic query timeout'));
      if (request === 3) return new Promise((_resolve,reject) => { rejectOld = reject; });
    }
    return relationArgs(id,payload,'p',[first,second]);
  });
  await ui.enter('p');
  selectPair(ui,'first');
  await Promise.resolve();
  await assert.rejects(ui.requests.at(-1).result,/timeout/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'unavailable');
  assert.equal(actions(ui).length,0);
  assert.match(ui.relation.textContent,/досье пары недоступно/i);
  const retry = buttonWith(ui.relation,'Повторить запрос');
  assert.ok(retry);
  retry.focus();
  retry.emit('click');
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'ready');
  assert.deepEqual(actionIds(ui),first.evidencePacket.rows.slice(0,8).map(row=>row.evidenceRowId));
  await ui.enter('p');
  selectPair(ui,'first');
  await Promise.resolve();
  const old = ui.requests.at(-1).result;
  await ui.enter('p');
  selectPair(ui,'second');
  await ui.settle();
  rejectOld(new Error('Late synthetic timeout'));
  await assert.rejects(old,/timeout/);
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'ready');
  assert.deepEqual(actionIds(ui),second.evidencePacket.rows.map(row=>row.evidenceRowId));
  assert.deepEqual(ui.writes,[]);
});

test('editing before the current pair reply produces a stale notice and allows retry', async () => {
  const projection = packet('p','same-pair',9);
  let deliver, reading = true;
  const ui = mount((id,payload)=>{
    if (id!=='query.atlasRelationDossier' || !reading) return relationArgs(id,payload,'p',[projection]);
    return new Promise(resolve=>{deliver=resolve});
  });
  await ui.enter('p');
  selectPair(ui,'same-pair');
  await Promise.resolve();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'loading');
  ui.changeWorkingText('Pending author text');
  reading = false;
  deliver({ok:true,atlasRelationDossier:projection});
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'stale');
  assert.match(ui.relation.textContent,/данные досье изменились/i);
  assert.deepEqual(actionIds(ui),[]);
  assert.equal(ui.state().text,'Pending author text');
  const retry=buttonWith(ui.relation,'Повторить запрос');
  assert.ok(retry);
  retry.emit('click');
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus,'ready');
  assert.equal(ui.state().text,'Pending author text');
  assert.deepEqual(ui.writes,[]);
});

test('a current-scene citation selects the exact third occurrence without opening another scene', async t=>{
  const f = await mountedBook(t);
  const {ui} = f;
  const before = f.bytes();
  const origin = ui.state();
  changeFilter(ui,0,'boris');
  changeFilter(ui,1,f.ids[0]);
  const source=actions(ui)[2];
  assert.ok(source);
  source.focus();
  source.emit('click');
  await until(ui,()=>ui.status.textContent.includes('Точный источник открыт'));
  assert.equal(ui.document.activeElement,ui.editor);
  assert.deepEqual(ui.selections.at(-1),[41,46]);
  assert.deepEqual(ui.state(),origin);
  assert.equal(f.commands.length,0);
  assert.deepEqual(f.bytes(),before);
});
