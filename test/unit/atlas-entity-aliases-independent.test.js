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

const queryId = 'query.atlasEntityDossier';
const members = [['Nera', 13], ['Otto', 0]];
const texts = [
  '🌊 Nera and Otto left the island. Nera met Rai and Daro.',
  'Rene, Ivar and Nera visited the port.',
  'Nera showed Daro the map, then left with Otto and Rai.',
];
const entityKey = name => 'isle-' + name.toLowerCase();

function aliasesFor(name, count, ids) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const repeated = n === 7 || n === 13;
    const sceneId = repeated ? ids[n === 7 ? 0 : 1] : n % 3 === 0 ? ids[2] : '';
    return {
      aliasId: entityKey(name) + '-' + String(n).padStart(4, '0'),
      value: repeated ? name + ' · Лоцман 🌙'
        : n === 11 ? name + ' ' + 'архипелаг'.repeat(8) + '島'
          : name + ' · мыс ' + (count + 1 - n),
      scope: sceneId ? 'scene' : 'project',
      sceneId,
    };
  });
}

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
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Estuary' });
  const tree = await query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true);
  function parent(node) {
    return node.children?.some(child => child.nodeId === documentId)
      ? node : (node.children || []).map(parent).find(Boolean);
  }
  const parentNodeId = parent(tree.root).nodeId;
  const ids = [documentId];
  for (const name of ['Quayside', 'Port']) {
    const { nodeId } = await command('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    ids.push(nodeId);
  }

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
  const expected = new Map();
  for (const [name, count] of members) {
    const entityId = entityKey(name);
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
    const aliases = aliasesFor(name, count, ids);
    expected.set(entityId, aliases);
    // Write in reverse to distinguish the provider's order from insertion order.
    for (const alias of [...aliases].reverse()) {
      await command('atlas.alias.add', { projectId, editorMode: 'tiptap', entityId, ...alias });
    }
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { query, projectId, bytes, expected, command, ids };
}

// Execute the actual renderer and preload. The small DOM models structure and events,
// leaving browser layout and native keyboard defaults to the Electron checks.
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
    replaceWith(node) {
      this.parentElement.insertBefore(node, this);
      this.remove();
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
      const tagPrefix = selector.match(/^([a-z]+)(?=\[)/u);
      if (tagPrefix) return this.tagName === tagPrefix[1].toUpperCase() && this.matches(selector.slice(tagPrefix[1].length));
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
    focus() {
      if (document.activeElement === this) return;
      document.activeElement = this;
      for (const listener of this.listeners.focus || []) if (!listener.signal?.aborted) listener.cb({ target: this });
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
  const editor = element(), dossier = element(), nav = element(), status = element();
  const body = element('body');
  const tree = element();
  tree.dataset.tree = '';
  body.append(editor, dossier, nav, status, tree);
  document.append(body);
  for (const id of ['overview', 'entity']) {
    nav.appendChild(element('button')).dataset.atlasSurfaceButton = id;
  }
  dossier.dataset.atlasEntityDossierHost = '';
  nav.dataset.atlasSurfaceNav = '';
  Object.assign(document, { body, head: element(), documentElement: element(), activeElement: body,
    getElementById: id => ({ editor, status })[id] || null, createElement: element, createElementNS: (_, tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }), createRange: () => ({ setStart() {}, setEnd() {} }), hasFocus: () => true });
  const window = new Element(), frames = [], requests = [], writes = [];

  const storage = { getItem() { return null; }, setItem(...args) { writes.push(args); }, removeItem(...args) { writes.push(args); } };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element, Node: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, HTMLDetailsElement: Element, navigator: { platform: 'MacIntel', userAgent: 'test' },
    localStorage: storage, sessionStorage: storage, location: new URL('file:///index.html'),
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    deferEditorFocus,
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
  const contextBridge = { exposeInMainWorld(key, api) { window[key] = api; } };
  preload(id => id === 'electron' ? { ipcRenderer, contextBridge } : preloadRequire(id));
  // Ignore startup preferences. From this point, even local storage writes are observable.
  writes.length = 0;
  async function settle() {
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise(resolve => setImmediate(resolve));
      const count = requests.length;
      await Promise.allSettled(requests.map(({ result }) => result));
      await new Promise(resolve => setImmediate(resolve));
      for (const frame of frames.splice(0)) frame();
      if (requests.length === count && !frames.length) return;
    }
    assert.fail('Dossier did not settle');
  }
  return { dossier, document, requests, writes, editor, settle, stepFrame: () => { for (const fn of frames.splice(0)) fn(); },
    chosen: window.selectedForReview, reserve: window.reserveLocate, acceptedDossierHash: window.acceptedDossierHash,
    reveal: window.revealDocument, enter: window.enterDossier, leave: window.leaveDossier, refresh: window.refreshDossier,
    edit: window.editText, ack: window.ackText, changeRevision: window.changeRevision };
}

const renderer = path.resolve('src/renderer/editor.js');
const hooks = `
  if (window.deferEditorFocus) {
    const focusImmediately = focusEditorSurface;
    // Model the extra frame queued by the Tiptap focus command.
    focusEditorSurface = (position, options) => {
      if (options?.immediate) return focusImmediately(position, options);
      requestAnimationFrame(() => focusImmediately(position, options));
    };
  }
  window.reserveLocate = enabled => {
    atlasDossierAutoFocusEpoch += 1;
    atlasDossierEvidenceRequest = enabled ? { focusTarget: {
      projectId: currentProjectId, epoch: atlasPublicationEpoch, origin: currentDocumentId, destination: 'another-scene',
    } } : null;
  };
  window.selectedForReview = () => ({
    source: atlasJourneyDraft.reattachmentSource?.sourceRecordId,
    operation: getAtlasSavedMergeSelection()?.operationId,
  });
  window.revealDocument = () => scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
  window.enterDossier = (projectId, documentId, entityId) => {
    window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21';
    if (currentProjectId !== projectId) invalidateAtlasPublications(true);
    currentProjectId = projectId;
    currentDocumentId = documentId;
    currentTreeContentPublicationId = documentId + '-publication';
    currentRightTab = 'atlas';
    atlasSelectedEntityId = entityId;
    setCurrentAtlasSurface('entity', { refresh: false });
    return refreshAtlasEntityDossier();
  };
  window.editText = text => {
    plainTextBuffer = text;
    editor.textContent = text;
    markAsModified();
  };
  window.ackText = () => {
    localDirty = false;
    lastAckedGeneration = localEditGeneration;
    // The full save acknowledgement is exercised separately in Electron.
    if (typeof syncAtlasAliasAvailability === 'function') syncAtlasAliasAvailability();
  };
  window.changeRevision = () => { currentTreeContentPublicationId += '-edited'; };
  window.leaveDossier = () => setCurrentAtlasSurface('overview', { refresh: false });
  window.refreshDossier = () => refreshAtlasEntityDossier();
  window.acceptedDossierHash = () => atlasEntityDossierState.summary.dossierHash;
`;
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(renderer, 'utf8') + hooks, resolveDir: path.dirname(renderer) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });
const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

const project = 'estuary';
const sceneIds = ['a', 'b', 'c'].map(value => 'tree-node-' + value.repeat(32));
const enter = (view, name = 'Nera', bookId = project) => view.enter(bookId, sceneIds[0], entityKey(name));
const group = view => view.dossier.querySelector('[data-atlas-entity-aliases]');
const header = view => group(view)?.querySelector('summary');
const rows = view => group(view)?.querySelectorAll('[role="listitem"]') || [];
const button = (view, direction) => group(view)?.querySelector('[data-atlas-alias-page="' + direction + '"]');
const pressed = (view, key, extra = {}) => view.document.activeElement.emit('keydown', { key, ...extra });
const retry = view => view.dossier.querySelector('[data-atlas-alias-retry]');

function response(count = 13, name = 'Nera', projectId = project, label = name) {
  const aliases = aliasesFor(label, count, sceneIds);
  const entityId = entityKey(name);
  const dossierHash = Buffer.from(label).toString('hex').padEnd(64, '0');
  return { ok: true, atlasEntityDossier: {
    schemaVersion: 'derived.atlas.entityDossier.v1',
    state: 'ready', projectId, requestedEntityId: entityId, selectedEntityId: entityId,
    entity: { entityId, name, aliasCount: aliases.length },
    summary: { aliasCount: aliases.length, dossierHash },
    evidence: { dossierHash }, aliases,
  } };
}

function expand(view) {
  const section = group(view);
  assert.ok(section, view.dossier.textContent.slice(0, 200));
  assert.equal(header(view).tabIndex, 0);
  section.open = true;
  section.emit('toggle');
  rows(view)[0]?.focus();
}

function checkPage(view, aliases, first) {
  const items = rows(view);
  assert.equal(items.length, Math.min(6, aliases.length - first));
  if (aliases.length === 0) {
    assert.ok(group(view).querySelector('[role="status"]').textContent.length > 0);
    return;
  }
  const list = group(view).querySelector('[role="list"]');
  assert.ok(list.getAttribute('aria-label'));
  for (const [offset, item] of items.entries()) {
    const index = first + offset;
    const { value, scope, sceneId } = aliases[index];
    const fields = [value, scope, sceneId].filter(Boolean);
    assert.deepEqual(item.children.map(child => child.textContent), fields);
    for (const value of fields) assert.ok(item.getAttribute('aria-label').includes(value));
    assert.equal(item.tabIndex, 0);
    assert.equal(item.getAttribute('aria-posinset'), String(index + 1));
    assert.equal(item.getAttribute('aria-setsize'), String(aliases.length));
  }
}

function inspect(view, aliases) {
  expand(view);
  assert.ok(header(view).textContent.includes('Получено ' + aliases.length + ' из ' + aliases.length));
  checkPage(view, aliases, 0);
  if (aliases.length <= 6) {
    assert.ok(!button(view, 'next') && !button(view, 'previous'));
    return;
  }
  assert.equal(button(view, 'previous').disabled, true);
  let page = 0;
  while (page + 6 < aliases.length) {
    assert.equal(button(view, 'next').disabled, false);
    button(view, 'next').emit('click');
    page += 6;
    assert.ok(view.document.activeElement === rows(view)[0], 'focus must move to page start');
    checkPage(view, aliases, page);
  }
  assert.equal(button(view, 'next').disabled, true);
  while (page > 0) {
    assert.equal(button(view, 'previous').disabled, false);
    button(view, 'previous').emit('click');
    page -= 6;
    checkPage(view, aliases, page);
    assert.ok(view.document.activeElement === rows(view)[0]);
  }
}

for (const size of [0, 1, 6, 7, 13, 19, 127]) {
  test('entity aliases expose ' + size + ' supplied rows and keep the live list bounded', async () => {
    const packet = response(size);
    const data = packet.atlasEntityDossier;
    const original = structuredClone(data);
    const view = mount(() => packet);
    assert.equal(view.requests.length, 0);
    await enter(view);
    await view.settle();
    inspect(view, data.aliases);
    assert.deepEqual(data, original);
    assert.equal(view.requests.length, 1);
    assert.deepEqual(view.requests[0].payload, { projectId: project, entityId: 'isle-nera', limit: 8 });
    assert.equal(view.requests[0].queryId, queryId);
    assert.deepEqual(view.writes, []);
  });
}

test('entity aliases retain literal text, Unicode, duplicate names and delivery order with many pages', async () => {
  const packet = response(4097);
  const data = packet.atlasEntityDossier;
  data.state = 'empty'; // No observations does not imply no aliases.
  data.aliases.reverse();
  data.aliases[0].value = '<b>𐐷</b> ' + 'и\u0306'.repeat(200) + '尾';
  const view = mount(() => packet);
  await enter(view);
  expand(view);
  checkPage(view, data.aliases, 0);
  assert.equal(group(view).querySelector('b'), null);
  const first = rows(view)[0];
  first.dataset.atlasAliasRow = '4097';
  for (const extra of [{ isComposing: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }, { defaultPrevented: true }]) {
    pressed(view, 'End', extra);
    assert.ok(view.document.activeElement === first);
  }
  for (const [key, index] of [['ArrowDown', 2], ['PageDown', 8], ['PageUp', 2], ['End', 4097],
    ['ArrowDown', 4097], ['ArrowUp', 4096], ['Home', 1], ['ArrowUp', 1]]) {
    assert.ok(pressed(view, key).defaultPrevented, key);
    const focused = view.document.activeElement;
    assert.equal(focused.getAttribute('aria-posinset'), String(index), key);
    assert.equal(focused.firstChild.textContent, data.aliases[index - 1].value);
    checkPage(view, data.aliases, Math.floor((index - 1) / 6) * 6);
  }
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
});

for (const [reason, total, entityTotal] of [
  ['no summary count', undefined, 7], ['negative count', -1, 7], ['string count', '7', 7],
  ['higher count', 77, 77], ['lower count', 0, 0], ['conflicting entity count', 7, 6],
]) {
  test('entity aliases distinguish supplied rows from ' + reason, async () => {
    const packet = response(7);
    const data = packet.atlasEntityDossier;
    data.summary.aliasCount = total;
    data.entity.aliasCount = entityTotal;
    const view = mount(() => packet);
    await enter(view);
    expand(view);
    assert.match(header(view).textContent, /Получено 7.*неизвестно/);
    pressed(view, 'End');
    checkPage(view, data.aliases, 6);
    assert.equal(view.requests.length, 1);
    assert.deepEqual(view.writes, []);
  });
}

test('entity aliases match the Main query and stay usable alongside a saved merge and a source record', async t => {
  const f = await book(t);
  const projectId = f.projectId, sceneId = f.ids[0], entityId = entityKey('Nera');
  await f.command('cmd.project.document.open', { projectId, nodeId: sceneId });
  const scene = await f.query('query.atlasCurrentScene', { projectId, nodeId: sceneId });
  assert.equal(scene.ok, true);
  const mention = scene.atlasCurrentScene.mentions.find(item => item.entityId === entityId);
  assert.ok(mention);
  const decisionId = 'quay-source';
  await f.command('atlas.mention.confirm', {
    projectId, sceneId, entityId, decisionId, editorMode: 'tiptap',
    mentionId: mention.mentionId, evidenceAnchor: mention.evidenceAnchor,
  });
  const operationId = 'tidal-merge';
  await f.command('atlas.entity.merge', {
    projectId, editorMode: 'tiptap', sourceEntityId: entityKey('Otto'), targetEntityId: entityId,
    operationId, reason: 'author-reviewed',
  });

  // Everything below is observation. The synthetic user data is already saved.
  const before = f.bytes();
  const view = mount(f.query);
  assert.equal(view.requests.length, 0);
  await view.enter(projectId, sceneId, entityId);
  await view.settle();
  assert.equal(view.requests.length, 1);
  const [request] = view.requests;
  assert.equal(request.queryId, queryId);
  assert.deepEqual(request.payload, { projectId, entityId, limit: 8 });
  const result = await request.result;
  assert.equal(result.ok, true);
  const data = result.atlasEntityDossier;
  const snapshot = structuredClone(data);
  assert.equal(data.selectedEntityId, entityId);
  assert.equal(data.summary.aliasCount, 13);
  assert.deepEqual(data.aliases, f.expected.get(entityId));
  assert.equal(data.aliases[6].value, data.aliases[12].value);
  assert.notEqual(data.aliases[6].sceneId, data.aliases[12].sceneId);
  inspect(view, data.aliases);

  const merge = view.dossier.querySelector('[data-atlas-saved-merge-select]');
  assert.ok(merge.children.some(option => !option.disabled && option.value === operationId));
  merge.value = operationId;
  merge.emit('change');
  assert.equal(view.chosen().operation, operationId);
  rows(view)[0].focus();
  pressed(view, 'End');
  checkPage(view, data.aliases, 12);
  assert.equal(view.chosen().operation, operationId);

  const source = view.dossier.querySelector('[data-atlas-source-record-select="' + decisionId + '"]');
  assert.ok(source && !source.disabled);
  source.emit('click');
  assert.equal(view.chosen().source, decisionId);
  button(view, 'previous').emit('click');
  checkPage(view, data.aliases, 6);
  assert.equal(view.chosen().source, decisionId);
  assert.equal(view.chosen().operation, operationId);
  await view.settle();
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(data, snapshot);
  assert.deepEqual(f.bytes(), before);
});

test('entity aliases accept only the latest read when a project closes and reopens with the same entity', async () => {
  const prior = Promise.withResolvers(), other = Promise.withResolvers();
  const current = response(13, 'Nera', project, 'Return');
  const results = [prior.promise, other.promise, current];
  const view = mount(() => results.shift());
  const a = enter(view);
  const b = enter(view, 'Nera', 'another-island');
  await enter(view);
  view.editor.focus();
  other.reject(new Error('late failure from the closed book'));
  prior.resolve(response(7, 'Nera', project, 'Prior'));
  await Promise.all([a, b]);
  await view.settle();
  assert.ok(view.document.activeElement === view.editor);
  inspect(view, current.atlasEntityDossier.aliases);
  assert.doesNotMatch(view.dossier.textContent, /Prior/);
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

test('entity aliases remove the earlier identity while loading and ignore retired controls', async () => {
  const delayed = Promise.withResolvers();
  const first = response(13);
  const results = [first, delayed.promise];
  const view = mount(() => results.shift());
  await enter(view);
  expand(view);
  const item = rows(view)[0];
  const next = button(view, 'next');
  const hash = first.atlasEntityDossier.summary.dossierHash.slice(0, 8);
  assert.ok(view.dossier.textContent.includes(hash));
  const pending = enter(view, 'Rene');
  const loading = view.dossier.textContent;
  assert.equal(group(view), null);
  view.editor.focus();
  const fresh = response(1, 'Rene');
  delayed.resolve(fresh);
  await pending;
  item.emit('keydown', { key: 'End' });
  next.emit('click');
  await view.settle();
  assert.doesNotMatch(loading, /Nera|Aliases|Лоцман/);
  assert.ok(!loading.includes(hash));
  assert.ok(view.document.activeElement === view.editor);
  inspect(view, fresh.atlasEntityDossier.aliases);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('entity aliases survive an earlier reply for the same entity in the same project', async () => {
  const earlier = Promise.withResolvers(), latest = response(7);
  const queue = [earlier.promise, latest];
  const view = mount(() => queue.shift());
  const first = enter(view);
  await enter(view);
  expand(view);
  pressed(view, 'End');
  earlier.resolve(response(13, 'Nera', project, 'Older'));
  await first;
  checkPage(view, latest.atlasEntityDossier.aliases, 6);
  assert.ok(view.document.activeElement === rows(view)[0]);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('entity aliases stay retired after leaving the dossier during an outstanding request', async () => {
  const held = Promise.withResolvers(), newData = response(7);
  const results = [held.promise, newData];
  const view = mount(() => results.shift());
  const pending = enter(view);
  view.leave();
  view.editor.focus();
  held.resolve(response(1, 'Nera', project, 'Abandoned'));
  await pending;
  await view.settle();
  assert.ok(view.document.activeElement === view.editor);
  assert.equal(group(view), null);
  await enter(view);
  inspect(view, newData.atlasEntityDossier.aliases);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('entity aliases require a single explicit retry after an unsuccessful read', async () => {
  const restored = response(13);
  const queue = [response(7), null, restored];
  const view = mount(() => queue.shift() ?? Promise.reject(new Error('Read failed')));
  await enter(view);
  await enter(view);
  assert.equal(group(view), null);
  assert.doesNotMatch(view.dossier.textContent, /Nera|Лоцман/);
  const again = retry(view);
  assert.ok(again && !again.disabled && again.textContent.trim());
  again.emit('click');
  again.emit('click');
  await view.settle();
  again.emit('click');
  await view.settle();
  inspect(view, restored.atlasEntityDossier.aliases);
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

test('entity aliases reject a changed publication in the same scene', async () => {
  const held = Promise.withResolvers();
  const view = mount(() => held.promise);
  const pending = enter(view);
  view.changeRevision();
  held.resolve(response(7));
  await pending;
  assert.equal(group(view), null);
  assert.ok(retry(view));
  assert.deepEqual(view.writes, []);
});

for (const [label, change] of [
  ['foreign project', data => { data.projectId = 'other'; }],
  ['another selection', data => { data.selectedEntityId = 'other'; }],
  ['wrong requested entity', data => { data.requestedEntityId = 'other'; }],
  ['mismatched entity', data => { data.entity.entityId = 'other'; }],
  ['missing hash', data => { delete data.summary.dossierHash; }],
  ['conflicting evidence', data => { data.evidence.dossierHash = 'f'.repeat(64); }],
  ['unavailable state', data => { data.state = 'unavailable'; }],
]) {
  test('entity aliases do not publish a response with ' + label, async () => {
    const packet = response(13);
    change(packet.atlasEntityDossier);
    const view = mount(() => packet);
    await enter(view);
    assert.equal(group(view), null);
    assert.doesNotMatch(view.dossier.textContent, /Nera|Лоцман/);
    assert.ok(retry(view));
    assert.deepEqual(view.writes, []);
  });
}

for (const timing of ['pending', 'published']) {
  test('entity aliases stop showing old rows while the manuscript changes with a ' + timing + ' read', async () => {
    const held = Promise.withResolvers();
    const updated = response(7);
    const results = [timing === 'pending' ? held.promise : response(13), updated];
    const view = mount(() => results.shift());
    const pending = enter(view);
    if (timing === 'published') {
      await pending;
      expand(view);
      pressed(view, 'End');
    }
    view.editor.focus();
    view.edit('Текст 🐋');
    held.resolve(response(19));
    await pending;
    await view.settle();
    assert.equal(group(view), null);
    assert.ok(!view.dossier.textContent.includes('Лоцман'));
    const control = retry(view);
    assert.ok(control?.disabled);
    control.disabled = false;
    control.emit('click');
    await view.settle();
    assert.equal(view.requests.length, 1);
    assert.ok(view.document.activeElement === view.editor);
    view.ack();
    control.emit('click');
    await view.settle();
    assert.equal(view.requests.length, 2);
    assert.equal(view.editor.textContent, 'Текст 🐋');
    inspect(view, updated.atlasEntityDossier.aliases);
    assert.ok(!view.writes.some(write => write.channel === 'ui:command-bridge'));
  });
}

test('entity aliases keep row seven focused during tree refresh without blocking focus outside the group', async () => {
  const view = mount(() => response());
  await enter(view);
  await view.settle();
  expand(view);
  for (const timing of ['before', 'between', 'after']) {
    pressed(view, 'Home');
    if (timing === 'before') pressed(view, 'PageDown');
    view.reveal();
    if (timing === 'between') pressed(view, 'PageDown');
    view.stepFrame();
    if (timing === 'after') pressed(view, 'PageDown');
    const chosen = view.document.activeElement;
    assert.equal(chosen.getAttribute('aria-posinset'), '7');
    await view.settle();
    assert.ok(view.document.activeElement === chosen, timing);
    pressed(view, 'ArrowDown');
    assert.equal(view.document.activeElement.getAttribute('aria-posinset'), '8');
  }
  view.dossier.querySelectorAll('summary').find(node => node.textContent === 'Relations').focus();
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === view.editor);
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);

  const held = Promise.withResolvers();
  const delayed = mount(() => held.promise, { deferEditorFocus: true });
  await delayed.settle();
  const pending = enter(delayed);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delayed.dossier.dataset.atlasEntityDossierStatus, 'loading');
  assert.equal(group(delayed), null);
  delayed.reveal();
  delayed.stepFrame();
  delayed.stepFrame();
  assert.equal(group(delayed), null);

  const fresh = response(13, 'Nera', project, 'Fresh');
  held.resolve(fresh);
  await pending;
  assert.equal(delayed.dossier.dataset.atlasEntityDossierStatus, 'ready');
  assert.equal(delayed.dossier.dataset.atlasSelectedEntityId, fresh.atlasEntityDossier.selectedEntityId);
  expand(delayed);
  assert.ok(pressed(delayed, 'PageDown').defaultPrevented);
  const chosen = delayed.document.activeElement;
  assert.equal(chosen.getAttribute('aria-posinset'), '7');
  assert.match(chosen.getAttribute('aria-label'), /Fresh/);
  delayed.stepFrame();
  assert.ok(delayed.document.activeElement === chosen, 'queued editor focus overrode the newly published alias');
  assert.ok(pressed(delayed, 'ArrowDown').defaultPrevented);
  assert.equal(delayed.document.activeElement.getAttribute('aria-posinset'), '8');
  assert.match(delayed.document.activeElement.getAttribute('aria-label'), /Fresh/);
  assert.equal(delayed.requests.length, 1);
  assert.deepEqual(delayed.requests[0].payload, { projectId: project, entityId: fresh.atlasEntityDossier.selectedEntityId, limit: 8 });
  assert.deepEqual(delayed.writes, []);
});

test('entity aliases leave a reserved Locate focus alone in the tree restoration queue', async () => {
  const view = mount(() => response());
  await enter(view);
  await view.settle();
  expand(view);
  const target = view.dossier.querySelectorAll('summary').find(node => node.textContent === 'Relations');
  target.focus();
  view.reserve(true);
  view.reveal();
  view.stepFrame();
  view.reserve(false);
  await view.settle();
  assert.ok(view.document.activeElement === target);
  view.reveal();
  view.stepFrame();
  view.reserve(true);
  await view.settle();
  assert.ok(view.document.activeElement === target);
  view.reserve(false);
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === view.editor);
  assert.deepEqual(view.writes, []);
});

test('a later Entity tab activation owns focus while its dossier is loading', async () => {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const emptyBook = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId: project, sceneId: sceneIds[0], title: 'No entities' } },
  ]);
  assert.equal(emptyBook.ok, true);
  const empty = deriveAtlasEntityDossier({ coreState: emptyBook.state, params: { projectId: project, entityId: '', limit: 8 } });
  assert.equal(empty.ok, true);
  assert.equal(empty.value.state, 'empty');
  const emptyPacket = { ok: true, atlasEntityDossier: empty.value };

  async function observe(order, emptyBeforeFrame = false) {
    const enterFromOverview = order === 'entry';
    const held = Promise.withResolvers();
    let hold = false;
    const view = mount(() => hold ? held.promise : emptyBeforeFrame ? emptyPacket : response(), { deferEditorFocus: emptyBeforeFrame });
    if (emptyBeforeFrame) await view.enter(project, sceneIds[0], '');
    else await enter(view);
    if (enterFromOverview) view.leave();
    await view.settle();
    const tab = id => view.document.querySelector('[data-atlas-surface-button="' + id + '"]');
    const entityTab = tab('entity');
    const start = enterFromOverview ? tab('overview') : entityTab;
    start.focus();
    let focusOuts = 0;
    entityTab.addEventListener('focusout', () => { focusOuts += 1; });
    hold = true;
    const reads = view.requests.length;
    const initialRequest = order === 'continuous' ? view.refresh() : null;
    view.reveal();
    view.stepFrame();
    assert.equal(view.document.activeElement, start);
    if (enterFromOverview) entityTab.focus();
    if (enterFromOverview || order === 'reactivate') entityTab.emit('click');
    const backgroundRequest = order === 'background' ? view.refresh() : null;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.dossier.dataset.atlasEntityDossierStatus, 'loading');
    assert.equal(view.dossier.contains(entityTab), false);
    assert.equal(group(view), null);
    assert.equal(view.document.activeElement, entityTab);
    assert.equal(entityTab.getAttribute('aria-selected'), 'true');
    assert.equal(view.requests.length, reads + 1);
    assert.equal(focusOuts, 0);

    const fresh = emptyBeforeFrame ? emptyPacket : response(13, 'Nera', project, 'Fresh');
    if (emptyBeforeFrame) {
      held.resolve(fresh);
      await initialRequest;
      await backgroundRequest;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(view.dossier.dataset.atlasEntityDossierStatus, 'empty');
      assert.equal(group(view), null);
      assert.equal(view.document.activeElement, entityTab);
    }
    view.stepFrame();
    const activeName = () => view.document.activeElement === entityTab ? 'Entity'
      : view.document.activeElement === view.editor ? 'Writer' : 'other';
    const focusAfterFrame = activeName();
    assert.equal(entityTab.getAttribute('aria-selected'), 'true');

    if (emptyBeforeFrame) view.stepFrame();
    else {
      held.resolve(fresh);
      await initialRequest;
      await backgroundRequest;
    }
    await view.settle();
    assert.equal(view.dossier.dataset.atlasEntityDossierStatus, fresh.atlasEntityDossier.state);
    if (!emptyBeforeFrame) assert.match(rows(view)[0].getAttribute('aria-label'), /Fresh/);
    assert.equal(view.acceptedDossierHash(), fresh.atlasEntityDossier.summary.dossierHash);
    assert.equal(entityTab.getAttribute('aria-selected'), 'true');
    assert.deepEqual(view.requests.at(-1).payload, { projectId: project, entityId: fresh.atlasEntityDossier.selectedEntityId, limit: 8 });
    assert.deepEqual(view.writes, []);
    return { focusAfterFrame, focusAfterReply: activeName(), extraReads: view.requests.length - reads };
  }

  const returnsToWriter = { focusAfterFrame: 'Writer', focusAfterReply: 'Writer', extraReads: 1 };
  const keepsEntity = { focusAfterFrame: 'Entity', focusAfterReply: 'Entity', extraReads: 1 };
  assert.deepEqual(await observe('continuous'), returnsToWriter);
  assert.deepEqual(await observe('entry'), keepsEntity);
  assert.deepEqual(await observe('background'), returnsToWriter);
  assert.deepEqual(await observe('reactivate'), keepsEntity);

  const emptyOrders = ['background', 'entry', 'reactivate'];
  const observedEmpty = [];
  for (const order of emptyOrders) observedEmpty.push({ order, ...await observe(order, true) });
  assert.deepEqual(observedEmpty, [
    { order: 'background', focusAfterFrame: 'Entity', focusAfterReply: 'Writer', extraReads: 1 },
    { order: 'entry', ...keepsEntity },
    { order: 'reactivate', ...keepsEntity },
  ]);
});
