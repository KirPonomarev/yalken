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

function islands(count) {
  const groups = [
    ['Alder', 'Brooke', 'Cove'], ['Dana', 'Esker'], ['Ferry'],
    ['Glen', 'Haven'], ['Inlet'], ['Jetty', 'Kelp', 'Linn'],
    ...Array.from({ length: 20 }, (_, i) => ['Quay' + String.fromCharCode(65 + i)]),
  ].slice(0, count);
  const scenes = groups.flatMap(names => names.length === 1 ? [names]
    : names.slice(1).map((right, i) => [names[i], right]));
  const texts = scenes.map((names, i) => '⚓ ' + (i + 1) + '. ' + names.join(' met ') + '.');
  if (!texts.length) texts.push('Empty harbour.');
  const participants = groups.flat().map(name => ['coast-' + name.toLowerCase(), name]);
  return { groups, scenes, texts, participants };
}

async function book(t, count) {
  const { groups, texts, participants } = islands(count);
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
  for (let i = 1; i < texts.length; i++) {
    const name = 'Island ' + i;
    const { nodeId } = await command('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    ids.push(nodeId);
  }
  const complete = await query('query.projectTree', { tab: 'roman' });
  assert.equal(complete.ok, true);
  const order = parent(complete.root).children.filter(child => ids.includes(child.nodeId)).map(child => child.nodeId);
  assert.deepEqual(order.slice().sort(), ids.slice().sort());
  ids.splice(0, ids.length, ...order);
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
  for (const [entityId, name] of participants) {
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { host, invoke, query, command, projectId, ids, bytes, texts, groups };
}



// Bundle the full renderer so its document, navigation and result listeners run together.
// Read the overview through the real preload, using a controlled response for race cases.
const entry = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(entry, 'utf8') + `
    window.practice = {
      edited: () => markAsModified(),
      refresh: () => refreshActiveAtlasSurface(),
      compact: () => { setCurrentAtlasSurface('currentScene', { refresh: false }); return refreshAtlasOverview(); },
      renew: () => invalidateAtlasPublications(true),
      queue: () => scheduleActiveTreeRowReveal({ restoreEditorFocus: true }),
    };
    window.enterOverview = id => {
      if (currentProjectId !== id) invalidateAtlasPublications(true);
      currentProjectId = id;
      currentDocumentId = 'tree-node-' + 'a'.repeat(32);
      currentRightTab = 'atlas';
      setCurrentAtlasSurface('overview', { refresh: false });
      return refreshActiveAtlasSurface();
    };
    if (window.deferEditorFocus) {
      const focusImmediately = focusEditorSurface;
      // Model the extra frame queued by a non-immediate Tiptap focus.
      focusEditorSurface = (position, options) => {
        if (options?.immediate) return focusImmediately(position, options);
        requestAnimationFrame(() => focusImmediately(position, options));
      };
    }`, resolveDir: path.dirname(entry) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });

const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

function mount(query, { deferEditorFocus = false } = {}) {
  class Element extends EventTarget {
    constructor(tag = 'div') {
      super();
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
    focus() {
      const previous = document.activeElement;
      if (previous === this) return;
      document.activeElement = this;
      previous?.dispatchEvent(new Event('focusout'));
      this.dispatchEvent(new Event('focusin'));
      this.emit('focus');
    }
    scrollIntoView() {}
    addEventListener(type, cb, options) {
      if (type === 'focusout' || type === 'focusin') return super.addEventListener(type, cb, options);
      const capture = options === true || options?.capture === true;
      (this.listeners[type] ??= []).push({ capture, cb, signal: options?.signal });
    }
    removeEventListener(type, cb, options) {
      if (type === 'focusout' || type === 'focusin') return super.removeEventListener(type, cb, options);
      const capture = options === true || options?.capture === true;
      this.listeners[type] = (this.listeners[type] || []).filter(listener => listener.cb !== cb || listener.capture !== capture);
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
  body.appendChild(element()).dataset.tree = '';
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
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController, deferEditorFocus,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {}, getComputedStyle: () => editor.style, getSelection: () => null, NodeFilter: { SHOW_TEXT: 4 } });
  document.defaultView = window;
  // Use real preload envelopes. Only reads reach Main after fixture creation.
  const ipcRenderer = {
    on() {},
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
      return { ok: true };
    },
  };
  program.runInNewContext(window);
  preload(id => id === 'electron' ? {
    ipcRenderer, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  writes.length = 0;
  async function settle() {
    await Promise.resolve();
    await requests.at(-1)?.result;
    await new Promise(resolve => setImmediate(resolve));
    for (const frame of frames.splice(0)) frame();
  }
  return { overview, relation, document, tabs, requests, writes, editor, status,
    ...window.practice, enter: window.enterOverview, settle, frame: () => frames.splice(0).forEach(cb => cb()) };
}



function reveal(ui) {
  const section = ui.overview.querySelector('[data-atlas-overview-graph]');
  assert.ok(section, ui.overview.textContent);
  section.querySelector('summary').focus();
  section.open = true;
  section.emit('toggle');
  assert.ok(section.isConnected, ui.overview.textContent);
  return section;
}

const rowsOf = section => section.querySelectorAll('[role=listitem]');
const labels = node => node.children.map(child => child.textContent);
function checkGraph(ui, graph) {
  const section = reveal(ui);
  const info = section.querySelector('.right-rail-atlas-overview-row');
  assert.equal(info.tabIndex, 0);
  info.focus();
  assert.equal(ui.document.activeElement, info);
  const rows = rowsOf(section);
  assert.deepEqual(rows.map(row => row.dataset.atlasGraphCluster), graph.clusters.map(item => item.clusterId));
  if (rows.length) {
    assert.equal(section.querySelector('[role=list]').getAttribute('aria-label'), 'Группы графа');
    assert.equal(labels(info)[0], 'Получено групп ' + rows.length + ' из ' + graph.clusterCount);
  } else {
    assert.match(info.textContent, /Получено групп 0/);
    assert.match(section.textContent, /нет групп|не переданы/);
  }
  assert.equal(labels(info)[1], 'Узлов ' + graph.nodeCount + ' · рёбер ' + graph.edgeCount);
  for (const [i, row] of rows.entries()) {
    const item = graph.clusters[i];
    assert.equal(row.tabIndex, 0);
    row.focus();
    assert.equal(ui.document.activeElement, row);
    const kind = item.clusterKind === 'connectedComponent' ? 'Связная группа' : 'Отдельный узел';
    assert.deepEqual(labels(row), [
      '№' + (i + 1) + ' · ' + kind,
      'Индекс ' + item.ordinal + ' · Узлов ' + item.nodeCount + ' · рёбер ' + item.edgeCount, item.clusterId,
    ]);
  }
  return rows;
}

for (const count of [0, 1, 4, 5, 6, 21]) {
  test('Overview reads all loaded graph groups from ' + count + ' independent islands', async t => {
    const f = await book(t, count);
    const before = f.bytes();
    const ui = mount((_id, _payload, packet) => f.invoke('ui:workspace-query-bridge', packet));
    await ui.enter(f.projectId);
    await ui.settle();
    assert.equal(ui.requests.length, 1);
    const request = ui.requests[0];
    assert.equal(request.queryId, 'query.atlasOverview');
    assert.deepEqual(request.payload, { projectId: f.projectId, limit: 20 });
    const data = (await request.result).atlasOverview;
    const graph = data.graphPreview;
    t.diagnostic(JSON.stringify({ state: data.state, count: graph.clusterCount, received: graph.clusters.length, nodes: graph.nodeCount, edges: graph.edgeCount }));
    assert.equal(graph.clusterCount, count);
    assert.equal(data.summary.graphClusterCount, count);
    assert.equal(graph.clusters.length, Math.min(20, count));
    assert.equal(graph.nodeCount, f.groups.flat().length);
    assert.equal(graph.edgeCount, graph.nodeCount - count);
    if (count <= 20) {
      const expected = f.groups.map(group => [group.length, group.length - 1]);
      assert.deepEqual(graph.clusters.map(item => [item.nodeCount, item.edgeCount]).sort(), expected.sort());
    }
    assert.equal(new Set(graph.clusters.map(item => item.clusterId)).size, graph.clusters.length);
    if (!count) {
      assert.equal(data.state, 'empty');
      assert.match(ui.overview.querySelector('[role=status]').textContent, /Обзор пуст/);
      assert.equal(ui.overview.querySelector('[data-atlas-overview-graph]'), null);
      assert.deepEqual(ui.writes, []);
      assert.deepEqual(f.bytes(), before);
      return;
    }
    const rows = checkGraph(ui, graph);
    if (rows.length) {
      const last = rows.at(-1);
      last.emit('keydown', { key: 'Home' });
      assert.equal(ui.document.activeElement, rows[0]);
      for (const modifier of ['altKey', 'metaKey', 'ctrlKey', 'shiftKey', 'isComposing', 'defaultPrevented']) {
        rows[0].emit('keydown', { key: 'End', [modifier]: true });
        assert.equal(ui.document.activeElement, rows[0]);
      }
      rows[0].emit('keydown', { key: 'End' });
      assert.equal(ui.document.activeElement, last);
      last.emit('keydown', { key: 'ArrowUp' });
      assert.equal(ui.document.activeElement, rows.at(-2) ?? rows[0]);
      ui.document.activeElement.emit('keydown', { key: 'ArrowDown' });
      assert.equal(ui.document.activeElement, last);
    }
    assert.equal(ui.requests.length, 1);
    if (count === 6) {
      await ui.compact();
      assert.equal(ui.requests.length, 2);
      assert.equal(ui.requests[1].payload.limit, 5);
      const compact = (await ui.requests[1].result).atlasOverview;
      assert.deepEqual(compact.graphPreview.clusters, graph.clusters.slice(0, 5));
    }
    assert.deepEqual(ui.writes, []);
    assert.deepEqual(f.bytes(), before);
  });
}


function packet(projectId, label, size = 6) {
  const clusters = Array.from({ length: size }, (_, i) => ({
    clusterId: label + '-' + i, clusterKind: 'isolatedNode', ordinal: i, nodeCount: 1, edgeCount: 0,
  })).reverse();
  return { ok: true, atlasOverview: {
    state: 'ready', projectId,
    summary: { observationCount: 12, overviewHash: label, graphClusterCount: size },
    graphPreview: { state: size ? 'ready' : 'empty', clusterCount: size, nodeCount: size, edgeCount: 0, clusters },
  } };
}

const project = 'project-' + 'a'.repeat(32);
const other = 'project-' + 'b'.repeat(32);

for (const [summary, total] of [[7, 6], [6, 2], [6, undefined], [undefined, 6], [undefined, undefined], [3, 3]]) {
  test('Overview avoids claiming a graph total for counters ' + summary + ' and ' + total, async () => {
    const reply = packet(project, 'counters');
    reply.atlasOverview.summary.graphClusterCount = summary;
    const g = reply.atlasOverview.graphPreview;
    Object.assign(g, { clusterCount: total, omittedEdgeCount: 17, omittedNodeCount: 4 });
    delete g.clusters[0].nodeCount;
    const ui = mount(() => reply);
    await ui.enter(project);
    const section = reveal(ui);
    const info = labels(section.querySelector('.right-rail-atlas-overview-row'));
    assert.equal(info[0], 'Получено групп 6 · Всего неизвестно');
    assert.equal(info[1], 'Узлов 6 · рёбер 0');
    assert.equal(info[2], 'За пределами графа · узлов 4 · рёбер 17');
    assert.match(rowsOf(section)[0].textContent, /Узлов неизвестно · рёбер 0/);
    assert.deepEqual(rowsOf(section).map(node => node.dataset.atlasGraphCluster), g.clusters.map(item => item.clusterId));
    assert.deepEqual(ui.writes, []);
  });
}

test('A populated overview can have an empty graph', async () => {
  const reply = packet(project, 'empty', 0);
  const ui = mount(() => reply);
  await ui.enter(project);
  checkGraph(ui, reply.atlasOverview.graphPreview);
  assert.deepEqual(ui.writes, []);
});

for (const first of [true, false]) {
  test('Tree reveal preserves keyboard focus on graph row five, schedule first = ' + first, async () => {
    const reply = packet(project, 'focus');
    const ui = mount(() => reply);
    await ui.enter(project);
    await ui.settle();
    const rows = checkGraph(ui, reply.atlasOverview.graphPreview);
    if (first) ui.queue();
    rows[5].emit('keydown', { key: 'ArrowUp' });
    if (!first) ui.queue();
    for (let n = 0; n < 5; n++) ui.frame();
    assert.equal(ui.document.activeElement === rows[4], true);
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(ui.writes, []);
  });
}

test('Overview reactivation keeps tab focus through tree reveal and a new graph publication', async () => {
  async function observe(owner, readyBeforeReveal = false) {
    const pending = Promise.withResolvers();
    const previous = packet(project, 'previous');
    const fresh = readyBeforeReveal ? { ok: true, atlasOverview: { state: 'empty', projectId: project } }
      : packet(project, 'fresh');
    const ui = mount(id => {
      assert.equal(id, 'query.atlasOverview');
      return ui.requests.length ? pending.promise : previous;
    }, { deferEditorFocus: true });
    await ui.enter(project);
    await ui.settle();
    const old = reveal(ui);
    const tab = ui.tabs.overview;
    const origin = owner === 'entry' ? ui.tabs.entity : tab;
    if (owner === 'entry') origin.emit('click');
    origin.focus();
    let focusouts = 0;
    tab.addEventListener('focusout', () => { focusouts += 1; });
    const readCount = ui.requests.length;
    ui.queue();
    ui.frame();
    assert.equal(ui.document.activeElement === origin, true);

    if (owner === 'entry') tab.focus();
    if (owner === 'return') {
      ui.editor.focus();
      tab.focus();
    }
    if (owner === 'reactivate' || owner === 'entry') tab.emit('click');
    else ui.refresh();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(focusouts, owner === 'return' ? 1 : 0);
    assert.equal(old.isConnected, false);
    assert.equal(ui.overview.dataset.atlasOverviewStatus, 'loading');
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.equal(ui.requests.length, readCount + 1);
    assert.equal(ui.requests.at(-1).payload.projectId, project);

    async function publish() {
      pending.resolve(fresh);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ui.overview.dataset.atlasOverviewStatus, fresh.atlasOverview.state);
      const graph = ui.overview.querySelector('[data-atlas-overview-graph]');
      if (readyBeforeReveal) {
        assert.equal(graph, null);
      } else {
        const clusters = fresh.atlasOverview.graphPreview.clusters;
        assert.equal(clusters.length, 6);
        assert.deepEqual(rowsOf(graph).map(row => row.dataset.atlasGraphCluster), clusters.map(row => row.clusterId));
      }
    }
    const active = () => ui.document.activeElement === tab ? 'Overview'
      : ui.document.activeElement === ui.editor ? 'Writer' : 'other';
    if (readyBeforeReveal) await publish();
    ui.frame();
    const afterReveal = active();
    if (!readyBeforeReveal) await publish();
    const afterReply = active();
    ui.frame();
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.equal(ui.requests.length, readCount + 1);
    assert.deepEqual(ui.writes, []);
    return [afterReveal, afterReply, active()];
  }

  assert.deepEqual({
    reactivated: await observe('reactivate'),
    empty: await observe('reactivate', true),
    entered: await observe('entry'),
    returned: await observe('return'),
    background: await observe('background'),
  }, {
    reactivated: ['Overview', 'Overview', 'Overview'],
    empty: ['Overview', 'Overview', 'Overview'],
    entered: ['Overview', 'Overview', 'Overview'],
    returned: ['Overview', 'Overview', 'Overview'],
    background: ['Writer', 'Writer', 'Writer'],
  });
});

for (const action of ['edited', 'renew']) {
  test('Graph removes both rows and counters on ' + action, async () => {
    const reply = packet(project, 'retire');
    const ui = mount(() => reply);
    await ui.enter(project);
    const graph = reveal(ui);
    const old = rowsOf(graph)[4];
    ui.editor.focus();
    ui[action]();
    assert.equal(old.isConnected, false);
    assert.doesNotMatch(ui.overview.textContent, /retire-4|Получено групп/);
    old.emit('keydown', { key: 'End' });
    ui.frame();
    assert.equal(ui.document.activeElement === ui.editor, true);
    assert.equal(ui.requests.length, 1);
    if (action === 'renew') assert.deepEqual(ui.writes, []);
  });
}

test('Graph ignores delayed success and failure from reused project identities', async () => {
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  const sequence = [packet(project, 'old'), a.promise, b.promise, packet(project, 'new')];
  const ui = mount(() => sequence.shift());
  await ui.enter(project);
  const old = rowsOf(reveal(ui))[4];
  const loadingA = ui.refresh();
  const loadingB = ui.enter(other);
  assert.equal(old.isConnected, false);
  assert.doesNotMatch(ui.overview.textContent, /old-4|Получено групп/);
  await ui.enter(project);
  const current = rowsOf(reveal(ui))[5];
  current.focus();
  b.reject(new Error('Delayed B'));
  await loadingB;
  a.resolve(packet(project, 'superseded'));
  await loadingA;
  old.emit('keydown', { key: 'Home' });
  await ui.settle();
  assert.equal(ui.document.activeElement === current && current.isConnected, true);
  assert.equal(current.dataset.atlasGraphCluster, 'new-0');
  assert.doesNotMatch(ui.overview.textContent, /superseded/);
  assert.equal(ui.requests.length, 4);
  assert.deepEqual(ui.writes, []);
});

test('A failed overview can be retried without exposing old graph rows', async () => {
  const sequence = [packet(project, 'first'), null, packet(project, 'second')];
  const ui = mount(async () => {
    const item = sequence.shift();
    if (!item) throw new Error('Rejected read');
    return item;
  });
  await ui.enter(project);
  const old = rowsOf(reveal(ui))[4];
  await ui.refresh();
  assert.equal(old.isConnected, false);
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'unavailable');
  assert.doesNotMatch(ui.overview.textContent, /first-|Получено групп/);
  ui.overview.querySelector('.atlas-overview-retry').emit('click');
  await ui.settle();
  assert.equal(rowsOf(reveal(ui))[4].dataset.atlasGraphCluster, 'second-1');
  assert.equal(ui.requests.length, 3);
  assert.deepEqual(ui.writes, []);
});

test('An edit while the next graph is pending prevents a late publication', async () => {
  const request = Promise.withResolvers();
  const sequence = [packet(project, 'before'), request.promise, packet(project, 'after')];
  const ui = mount(() => sequence.shift());
  await ui.enter(project);
  const old = rowsOf(reveal(ui))[0];
  const next = ui.refresh();
  ui.editor.focus();
  ui.edited();
  request.resolve(packet(project, 'late'));
  await next;
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'stale');
  assert.equal(old.isConnected, false);
  assert.doesNotMatch(ui.overview.textContent, /late-|before-|Получено групп/);
  assert.equal(ui.document.activeElement === ui.editor, true);
  ui.overview.querySelector('.atlas-overview-retry').emit('click');
  await ui.settle();
  assert.equal(rowsOf(reveal(ui))[0].dataset.atlasGraphCluster, 'after-5');
  assert.equal(ui.requests.length, 3);
});

test('A mismatched project in the response cannot replace the graph', async () => {
  const ui = mount(() => packet(other, 'foreign'));
  await ui.enter(project);
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'unavailable');
  assert.doesNotMatch(ui.overview.textContent, /foreign-|Получено групп/);
  assert.equal(ui.overview.querySelector('[data-atlas-overview-graph]'), null);
  assert.deepEqual(ui.writes, []);
});
