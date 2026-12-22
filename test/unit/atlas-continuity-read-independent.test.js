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

async function book(t) {
  const texts = ['The river was quiet.', 'There were no boats.'];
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
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { invoke, projectId, ids, bytes };
}

// Bundle the full renderer so its document, navigation and result listeners run together.
// Read the ledger through the real preload, using a controlled response for race cases.
const entry = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(entry, 'utf8') + `
    window.practice = {
      edited: () => markAsModified(),
      refresh: () => refreshActiveAtlasSurface(),
      close: () => { atlasContinuityLedgerExplicitOpen = false; setCurrentAtlasSurface('overview', { refresh: false }); },
      move: id => { currentDocumentId = id; },
      subject: id => { atlasContinuityAuthorDraft.entityId = id; },
    };
    window.enterLedger = (id,scene) => {
      if (currentProjectId !== id) invalidateAtlasPublications(true);
      currentProjectId = id;
      currentDocumentKind = 'scene'; currentDocumentId = scene;
      currentRightTab = 'atlas';
      setCurrentAtlasSurface('continuity', { refresh: false });
      return refreshActiveAtlasSurface();
    };`, resolveDir: path.dirname(entry) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });

const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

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
      if (this.children.some(child => child.contains(document.activeElement))) document.activeElement = document.body;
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
    set value(text) {
      this.inputValue = String(text);
      if (this.tagName === 'INPUT' && this.type === 'text') {
        this.setSelectionRange(this.inputValue.length, this.inputValue.length);
      }
    }
    get value() { return this.inputValue || ''; }
    setSelectionRange(start, end, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    }
    focus() { document.activeElement = this; this.emit('focus'); }
    scrollIntoView() { this.revealed = true; }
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
  const editor = element(), overview = element(), entity = element(), relation = element(), nav = element(), status = element();
  const body = element('body');
  body.appendChild(element()).dataset.tree = '';
  const ledger = element();
  ledger.dataset.atlasContinuityLedgerHost = '';
  body.append(editor, overview, entity, relation, ledger, nav, status);
  document.append(body);
  const tabs = {};
  for (const id of ['overview', 'entity', 'relation', 'continuity']) {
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
  return { ledger, document, requests, writes, editor, ...window.practice, enter: window.enterLedger, settle };
}


test('The retry button sends a fresh read and ignores a detached retry, no commands', async t => {
  const f = await book(t);
  const bytes = f.bytes();
  const ui = mount((id, payload, packet) => {
    assert.equal(id, 'query.atlasContinuityLedgerSurface');
    return ui.requests.length === 0 ? Promise.reject(new Error('Controlled first load')) : f.invoke('ui:workspace-query-bridge', packet);
  });
  const button = () => ui.ledger.querySelector('[data-atlas-continuity-retry]');
  const state = () => ui.ledger.dataset.atlasContinuityLedgerStatus;
  await ui.enter(f.projectId, f.ids[1]);
  assert.equal(state(), 'unavailable');
  assert.match(ui.ledger.querySelector('[role=status]').textContent, /повторить/);
  const retry = button();
  retry.focus();
  retry.emit('click');
  assert.equal(state(), 'loading');
  assert.equal(retry.isConnected, false);
  retry.emit('click');
  await ui.settle();
  const actual = (await ui.requests[1].result).atlasContinuityLedgerSurface;
  assert.equal(actual.state, 'empty');
  assert.equal(state(), actual.state);
  assert.equal(ui.ledger.querySelector('.right-rail-atlas-overview-hash').textContent, actual.summary.surfaceHash.slice(0, 8));
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.requests[0].payload, ui.requests[1].payload);
  assert.equal(button(), null);
  assert.deepEqual(ui.writes, []);
  assert.deepEqual(f.bytes(), bytes);
});

const project = 'project-00000000-1111-4444-8111-121212121212';
const scene = 'tree-node-' + 'a'.repeat(32);
const ok = hash => ({
  ok: true,
  atlasContinuityLedgerSurface: { projectId: project, state: 'empty', summary: { surfaceHash: hash } },
});
for (const what of ['scene', 'edit', 'subject', 'close', 'newer']) {
  test('Late rejected read cannot replace ' + what, async () => {
    const wait = Promise.withResolvers();
    const sequence = [wait.promise, ok('next0001')];
    const ui = mount(() => sequence.shift());
    const first = ui.enter(project, scene);
    ui.editor.focus();
    if (what === 'scene') ui.move('tree-node-' + 'b'.repeat(32));
    if (what === 'edit') ui.edited();
    if (what === 'subject') ui.subject('another-person');
    if (what === 'close') ui.close();
    if (what === 'newer') await ui.refresh();
    wait.reject(new Error('late'));
    await first;
    if (what === 'close') await ui.enter(project, scene);
    assert.equal(ui.document.activeElement === ui.editor, true);
    if (what === 'newer' || what === 'close') {
      assert.equal(ui.ledger.dataset.atlasContinuityLedgerStatus, 'empty');
      assert.equal(ui.ledger.querySelector('.right-rail-atlas-overview-hash').textContent, 'next0001');
    } else {
      assert.equal(ui.ledger.dataset.atlasContinuityLedgerStatus, 'stale');
      assert.ok(ui.ledger.querySelector('[data-atlas-continuity-retry]'));
    }
  });
}

test('Project switch clears stale metrics and ignores late read replies after returning', async () => {
  const away = Promise.withResolvers();
  const back = Promise.withResolvers();
  const previous = ok('old-hash');
  previous.atlasContinuityLedgerSurface.summary.findingCount = 4;
  const replies = [previous, away.promise, back.promise];
  const ui = mount(() => replies.shift());
  const other = 'project-00000000-1111-4444-8111-121212121213';
  const state = () => ui.ledger.dataset.atlasContinuityLedgerStatus;
  const hash = () => ui.ledger.querySelector('.right-rail-atlas-overview-hash').textContent;
  await ui.enter(project, scene);
  assert.equal(hash(), 'old-hash');
  assert.match(ui.ledger.querySelector('.right-rail-atlas-overview-metrics').textContent, /4findings/);
  const leaving = ui.enter(other, scene);
  assert.equal(state(), 'loading');
  assert.equal(ui.ledger.querySelector('.right-rail-atlas-overview-metrics'), null);
  assert.doesNotMatch(ui.ledger.textContent, /old-hash/);
  const returning = ui.enter(project, scene);
  back.resolve(ok('new-hash'));
  await returning;
  ui.editor.focus();
  away.reject(new Error('Read failed outside the current project'));
  await leaving;
  assert.equal(hash(), 'new-hash');
  assert.equal(ui.document.activeElement === ui.editor, true);
  assert.equal(ui.requests.length, 3);
  assert.deepEqual(ui.writes, []);
});

for (const [label, invalid] of [
  ['foreign project', { ok: true, atlasContinuityLedgerSurface: { state: 'empty', projectId: 'other' } }],
  ['absent ledger', { ok: true }],
  ['malformed ledger', { ok: true, atlasContinuityLedgerSurface: [] }],
  ['refused', { ok: false }],
  ['unavailable', { ok: true, atlasContinuityLedgerSurface: { state: 'unavailable', projectId: project } }],
]) {
  test('Ledger does not treat an invalid read as a clean empty result: ' + label, async () => {
    const ui = mount(() => invalid);
    await ui.enter(project, scene);
    assert.equal(ui.ledger.dataset.atlasContinuityLedgerStatus, 'unavailable');
    const status = ui.ledger.querySelector('[data-atlas-continuity-read-status]');
    assert.equal(status.getAttribute('role'), 'status');
    assert.match(status.textContent, /повторить/);
    assert.equal(ui.ledger.querySelector('.right-rail-atlas-overview-metrics'), null);
    assert.ok(ui.ledger.querySelector('[data-atlas-continuity-retry]'));
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(ui.writes, []);
  });
}

for (const [outcome, start, end, direction] of [
  ['rejected', 2, 2, 'none'],
  ['ready', 1, 3, 'backward'],
  ['forward', 1, 2, 'forward'],
  ['moved', 1, 2, 'forward'],
]) {
  test('Ledger author input keeps the current target and selection after a read: ' + outcome, async () => {
    const read = Promise.withResolvers();
    const ui = mount(() => read.promise);
    const pending = ui.enter(project, scene);
    const label = () => ui.ledger.querySelector('[data-atlas-continuity-field="factLabel"]');
    const field = label();
    field.focus();
    field.value = 'boat';
    field.emit('input');
    field.setSelectionRange(start, end, direction);
    if (outcome === 'moved') ui.editor.focus();
    if (outcome === 'rejected') read.reject(new Error('Read failed'));
    else read.resolve(ok('fresh'));
    await pending;
    const active = ui.document.activeElement;
    assert.equal(label().value, 'boat');
    assert.equal(active === (outcome === 'moved' ? ui.editor : label()), true);
    assert.equal(Boolean(label().revealed), outcome !== 'moved');
    if (outcome !== 'moved') {
      assert.deepEqual([active.selectionStart, active.selectionEnd, active.selectionDirection], [start, end, direction]);
    }
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(ui.writes, []);
  });
}

test('A partial ledger keeps its actual counts and explains the omitted rows', async () => {
  const projection = ok('partial');
  const data = projection.atlasContinuityLedgerSurface;
  data.state = 'degraded';
  Object.assign(data.summary, { findingCount: 19, rowCount: 19, visibleRowCount: 1, omittedRowCount: 18 });
  data.rows = [{ rowKind: 'finding', findingKind: 'promise', summary: 'The oars are missing.' }];
  const ui = mount(() => projection);
  await ui.enter(project, scene);
  assert.equal(ui.ledger.dataset.atlasContinuityLedgerStatus, 'degraded');
  assert.match(ui.ledger.textContent, /19findings/);
  assert.match(ui.ledger.textContent, /18 ledger rows clipped/);
  assert.equal(ui.ledger.querySelectorAll('.right-rail-atlas-continuity-row').length, 1);
  assert.match(ui.ledger.textContent, /The oars are missing/);
  assert.equal(ui.ledger.querySelector('[data-atlas-continuity-retry]'), null);
  assert.equal(ui.requests.length, 1);
  assert.deepEqual(ui.writes, []);
});

for (const outcome of ['denied', 'empty']) {
  test('Focus on the ledger close button survives a pending read: ' + outcome, async () => {
    const read = Promise.withResolvers();
    const ui = mount(() => read.promise);
    const pending = ui.enter(project, scene);
    const close = () => ui.ledger.querySelector('[data-atlas-continuity-ledger-close]');
    close().focus();
    if (outcome === 'denied') read.reject(new Error('Read failed'));
    else read.resolve(ok('empty'));
    await pending;
    assert.equal(ui.ledger.dataset.atlasContinuityLedgerStatus, outcome === 'denied' ? 'unavailable' : 'empty');
    assert.equal(ui.document.activeElement === close(), true);
    assert.equal(ui.document.activeElement.isConnected, true);
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(ui.writes, []);
  });
}
