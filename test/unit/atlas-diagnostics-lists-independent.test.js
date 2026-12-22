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

const queryId = 'query.atlasDiagnosticsStageAcceptance';
const people = ['Linn', 'Rowan', 'Mara', 'Teo', 'Bryn', 'Vale', 'Oriel'];
const texts = [
  '🌘 Linn crossed the lake with Rowan and Mara.',
  'Teo, Bryn and Mara returned. Teo called Vale.',
  'Oriel told Vale about Linn and Rowan.',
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
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Lake crossing' });
  const tree = await query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true);
  function parent(node) {
    return node.children?.some(child => child.nodeId === documentId)
      ? node : (node.children || []).map(parent).find(Boolean);
  }
  const parentNodeId = parent(tree.root).nodeId;
  const ids = [documentId];
  for (const name of ['Across the lake', 'A difficult return']) {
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
  for (const name of people) {
    const entityId = 'lake-' + name.toLowerCase();
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { query, projectId, documentId: ids.at(-1), bytes };
}

// Execute the actual renderer and preload. The small DOM models structure and events,
// leaving browser layout and native keyboard defaults to the Electron checks.
function mount(query) {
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
  const editor = element(), diagnostics = element(), nav = element(), status = element();
  const body = element('body');
  const tree = element();
  tree.dataset.tree = '';
  body.append(editor, diagnostics, nav, status, tree);
  document.append(body);
  for (const id of ['overview', 'diagnostics']) {
    nav.appendChild(element('button')).dataset.atlasSurfaceButton = id;
  }
  diagnostics.dataset.atlasDiagnosticsHost = '';
  nav.dataset.atlasSurfaceNav = '';
  Object.assign(document, { body, head: element(), documentElement: element(), activeElement: body,
    getElementById: id => ({ editor, status })[id] || null, createElement: element, createElementNS: (_, tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }), createRange: () => ({ setStart() {}, setEnd() {} }), hasFocus: () => true });
  const window = new Element(), frames = [], requests = [], writes = [], focusAttempts = [];

  const storage = { getItem() { return null; }, setItem(...args) { writes.push(args); }, removeItem(...args) { writes.push(args); } };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element, Node: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, HTMLDetailsElement: Element, navigator: { platform: 'MacIntel', userAgent: 'test' },
    localStorage: storage, sessionStorage: storage, location: new URL('file:///index.html'),
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    recordEditorFocusAttempt: (position, immediate) => focusAttempts.push({ position, immediate }),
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
    assert.fail('Diagnostics did not settle');
  }
  const runFrame = () => {
    assert.ok(frames.length, 'expected a deferred frame');
    frames.shift()();
  };
  return { diagnostics, document, requests, writes, editor, focusAttempts, runFrame, settle, refresh: window.refreshDiagnostics,
    reveal: window.revealDocument, enter: window.enterDiagnostics, leave: window.leaveDiagnostics, edit: window.editText, ack: window.ackText, changeRevision: window.changeRevision };
}

const renderer = path.resolve('src/renderer/editor.js');
const hooks = `
  const originalFocusEditorSurface = focusEditorSurface;
  focusEditorSurface = (position, options) => {
    window.recordEditorFocusAttempt(position, options?.immediate === true);
    return originalFocusEditorSurface(position, options);
  };
  window.revealDocument = () => scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
  window.refreshDiagnostics = () => refreshActiveAtlasSurface();
  window.enterDiagnostics = (projectId, documentId) => {
    window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';
    if (currentProjectId !== projectId) invalidateAtlasPublications(true);
    currentProjectId = projectId;
    currentDocumentId = documentId;
    currentTreeContentPublicationId = documentId + '-publication';
    currentRightTab = 'atlas';
    setCurrentAtlasSurface('diagnostics', { refresh: false });
    return refreshActiveAtlasSurface();
  };
  window.editText = text => {
    plainTextBuffer = text;
    editor.textContent = text;
    markAsModified();
  };
  window.ackText = () => {
    localDirty = false;
    lastAckedGeneration = localEditGeneration;
  };
  window.changeRevision = () => { currentTreeContentPublicationId += '-edited'; };
  window.leaveDiagnostics = () => setCurrentAtlasSurface('overview', { refresh: false });
`;
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(renderer, 'utf8') + hooks, resolveDir: path.dirname(renderer) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });
const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

const project = 'lake-project';
const scene = 'tree-node-' + 'a'.repeat(32);
const enter = view => view.enter(project, scene);
const state = view => view.diagnostics.dataset.atlasDiagnosticsStatus;
const content = view => view.diagnostics.textContent;
const list = (view, key) => view.diagnostics.querySelector('[data-atlas-diagnostics-list="' + key + '"]');
const items = (view, key) => list(view, key)?.querySelectorAll('[role="listitem"]') || [];
const metrics = view => view.diagnostics.querySelectorAll('.right-rail-atlas-overview-metric');
const valueFor = (view, label) => metrics(view).find(item => item.querySelector('span')?.textContent === label)
  ?.querySelector('strong')?.textContent;
const groups = ['gates', 'capabilities', 'inventory'];

function inspect(view, packet) {
  const sources = [
    packet.stageAcceptanceProof.gates.map(gate => [gate.label, gate.status, gate.evidence]),
    packet.degradedCapabilityReport.rows.map(row => [row.label, row.severity, row.surfaceId, row.detail]),
    packet.surfaceFallbackInventory.rows.map(row => [row.surfaceId, row.state, row.fallback]),
  ];
  for (const [section, key] of groups.entries()) {
    const rows = items(view, key);
    assert.equal(rows.length, sources[section].length, key + ' row count');
    if (!rows.length) continue;
    const container = list(view, key);
    assert.equal(container.getAttribute('role'), 'list');
    assert.ok(container.getAttribute('aria-label'));
    assert.equal(container.closest('details').querySelector('summary').tabIndex, 0);
    for (const [index, facts] of sources[section].entries()) {
      const row = rows[index];
      assert.equal(row.tabIndex, 0);
      const name = row.getAttribute('aria-label');
      for (const fact of facts) {
        assert.ok(row.textContent.includes(fact), key + ' text ' + index + ': ' + fact);
        assert.ok(name.includes(fact), key + ' accessible name ' + index + ': ' + fact);
      }
    }
  }
}

test('diagnostic lists match real Main in provider order, without a command or a second read', async t => {
  const f = await book(t);
  const original = f.bytes();
  const view = mount(f.query);
  assert.equal(view.requests.length, 0);
  await view.enter(f.projectId, f.documentId);
  await view.settle();
  assert.equal(view.requests.length, 1);
  const [request] = view.requests;
  assert.equal(request.queryId, queryId);
  assert.deepEqual(request.payload, { projectId: f.projectId });
  const reply = await request.result;
  assert.equal(reply.ok, true);
  const data = reply.atlasDiagnosticsStageAcceptance;
  const snapshot = structuredClone(data);
  assert.equal(data.state, 'degraded');
  assert.equal(data.summary.stageAcceptance, 'not_ready');
  assert.equal(data.stageAcceptanceProof.pass, false);
  assert.equal(data.degradedCapabilityReport.rows.length, 15);
  assert.equal(data.surfaceFallbackInventory.rows.length, 13);
  assert.equal(data.summary.degradedCapabilityCount, 0);
  assert.equal(data.summary.degradedSurfaceCount, 2);
  assert.deepEqual(data.stageAcceptanceProof.gates.map(gate => gate.status),
    ['PASS', 'PASS', 'PASS', 'PASS', 'DEGRADED', 'DEGRADED', 'NOT_READY']);
  inspect(view, data);
  assert.equal(state(view), data.state);
  assert.equal(valueFor(view, 'Ограничено возможностей'), '0');
  assert.equal(valueFor(view, 'Ограничено поверхностей'), '2');
  assert.equal(valueFor(view, 'Пройдено проверок'), '4/7');
  assert.match(content(view), /not_ready/);
  const capabilities = items(view, 'capabilities');
  const inventory = items(view, 'inventory');
  assert.match(capabilities[10].textContent, /atlas\.sceneTemporalAnchor\.set/);
  assert.match(capabilities.at(-1).textContent, /surface\.atlas\.relationDossier/);
  assert.match(inventory[10].textContent, /surface\.atlas\.reportsSavedQueries/);
  assert.match(inventory.at(-1).textContent, /surface\.atlas\.temporalLayout/);
  for (const key of groups) {
    const section = list(view, key).closest('details');
    section.open = true;
    section.emit('toggle');
    for (const row of items(view, key)) {
      row.focus();
      row.emit('click');
    }
    section.open = false;
    section.emit('toggle');
  }
  await view.settle();
  assert.deepEqual(data, snapshot);
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(f.bytes(), original);
});

function reply(label = 'A', projectId = project, count = 11) {
  const id = index => 'surface.fixture.' + label + '-' + (count - index);
  const capabilities = Array.from({ length: count }, (_, index) => ({
    label: 'Одинаковое имя', surfaceId: id(index),
    severity: index === 0 ? 'degraded' : 'info',
    code: index === 0 ? 'UNAVAILABLE' : 'AVAILABLE',
    detail: 'Details ' + label + '-' + index,
  }));
  const inventory = capabilities.map(({ surfaceId }, index) => ({
    surfaceId, state: ['unavailable', 'selectionRequired', 'ready'][Math.min(index, 2)],
    fallback: 'Fallback ' + label + '-' + index,
  })).reverse();
  const gates = [
    { id: 'tab', label: 'Tab', status: 'PASS', evidence: 'Found' },
    { id: 'check', label: 'Audit', status: 'NOT_READY', evidence: 'Missing' },
  ];
  const digest = Buffer.from(label).toString('hex').padEnd(64, '0');
  return { ok: true, atlasDiagnosticsStageAcceptance: {
    schemaVersion: 'derived.atlas.diagnosticsStageAcceptance.v1',
    projectId, state: 'degraded',
    summary: { surfaceCount: count, degradedSurfaceCount: Number(count > 0), degradedCapabilityCount: Number(count > 0),
      acceptanceGateCount: 2, passedAcceptanceGateCount: 1, stageAcceptance: 'not_ready',
      diagnosticsHash: digest, invalidationKey: 'b'.repeat(64) },
    degradedCapabilityReport: { rows: capabilities },
    surfaceFallbackInventory: { rows: inventory },
    stageAcceptanceProof: { pass: false, gates },
    heuristicReviewReceipt: { usabilityScoreJudged: 100, grade: 'A', readinessToken: false },
  } };
}

for (const size of [0, 1, 10, 11]) {
  test('diagnostic lists keep ' + size + ' items, including repeated labels with distinct IDs', async () => {
    const result = reply('Boundary', project, size);
    const data = result.atlasDiagnosticsStageAcceptance;
    const view = mount(() => result);
    await enter(view);
    inspect(view, data);
    assert.equal(state(view), 'degraded');
    assert.match(content(view), /not_ready/);
    if (size > 1) assert.match(items(view, 'inventory').at(-2).textContent, /selectionRequired/);
    assert.equal(view.requests.length, 1);
    assert.deepEqual(view.writes, []);
  });
}

test('diagnostic lists preserve unequal lengths and long text without markup or reordered identities', async () => {
  const result = reply();
  const data = result.atlasDiagnosticsStageAcceptance;
  data.degradedCapabilityReport.rows[10].detail = '<em>🌘</em>' + 'й'.repeat(240) + '尾';
  data.surfaceFallbackInventory.rows = data.surfaceFallbackInventory.rows.slice(-1);
  data.summary.surfaceCount = 1;
  const view = mount(() => result);
  await enter(view);
  inspect(view, data);
  assert.equal(view.diagnostics.querySelector('em'), null);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists separate overlapping limitations in the real derived projection', async () => {
  const { deriveAtlasDiagnosticsStageAcceptance: derive } = await import(
    require('node:url').pathToFileURL(path.resolve('src/derived/atlas/deriveAtlasDiagnosticsStageAcceptance.mjs')).href
  );
  const source = { revision: 3, data: { projects: { [project]: { id: project, atlas: {} } } } };
  const make = capabilities => derive({
    coreState: source, params: { projectId: project }, capabilitySnapshot: { capabilities },
  });
  const denied = make({ atlasDiagnosticsStageAcceptance: false });
  assert.equal(denied.ok, false);
  const ordinary = make({});
  const limited = make({ atlasHeatmap: false, 'cap.atlas.mention.confirm': false });
  assert.ok(ordinary.ok && limited.ok);
  const enabled = ordinary.value, reduced = limited.value;
  assert.equal(enabled.summary.degradedCapabilityCount, 0);
  assert.equal(enabled.summary.degradedSurfaceCount, 0);
  assert.equal(enabled.summary.stageAcceptance, 'not_ready');
  assert.ok(reduced.degradedCapabilityReport.rows.some(row => row.surfaceId === 'surface.atlas.heatmap' && row.severity === 'degraded'));
  assert.ok(reduced.surfaceFallbackInventory.rows.some(row => row.surfaceId === 'surface.atlas.heatmap' && row.state === 'unavailable'));
  const populated = structuredClone(source);
  const target = populated.data.projects[project];
  target.sceneOrder = [scene];
  target.scenes = { [scene]: { id: scene, title: 'Lake', text: texts[0] } };
  const populatedRead = derive({ coreState: populated, params: { projectId: project },
    capabilitySnapshot: { capabilities: { atlasHeatmap: false, 'cap.atlas.mention.confirm': false } } });
  assert.equal(populatedRead.ok, true);
  const withScene = populatedRead.value;
  assert.equal(reduced.summary.degradedSurfaceCount, 2);
  assert.equal(withScene.summary.degradedSurfaceCount, 4);
  assert.equal(reduced.summary.degradedCapabilityCount, 3);
  assert.equal(withScene.summary.degradedCapabilityCount, 3);
  const queue = [enabled, reduced, withScene, null];
  const view = mount(() => {
    const data = queue.shift();
    return data ? { ok: true, atlasDiagnosticsStageAcceptance: data } : denied;
  });
  for (const data of [enabled, reduced, withScene]) {
    await enter(view);
    inspect(view, data);
    assert.equal(valueFor(view, 'Ограничено поверхностей'), String(data.summary.degradedSurfaceCount));
    assert.equal(valueFor(view, 'Ограничено возможностей'), String(data.summary.degradedCapabilityCount));
    assert.match(content(view), /not_ready/);
  }
  await enter(view);
  assert.equal(state(view), 'unavailable');
  assert.equal(metrics(view).length, 0);
  assert.equal(view.diagnostics.querySelectorAll('[role="listitem"]').length, 0);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists never expose a mismatched project or an unavailable response body', async () => {
  const foreign = reply('Foreign', 'another-book');
  const disabled = reply('Disabled');
  disabled.atlasDiagnosticsStageAcceptance.state = 'unavailable';
  const results = [foreign, disabled];
  const view = mount(() => results.shift());
  for (let attempt = 0; attempt < 2; attempt++) {
    await enter(view);
    assert.equal(state(view), 'unavailable');
    assert.doesNotMatch(content(view), /Foreign|Disabled/);
    assert.equal(metrics(view).length, 0);
  }
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists use the focused item rather than a forged position for navigation', async () => {
  const view = mount(() => reply());
  await enter(view);
  for (const name of ['capabilities', 'inventory']) {
    const entries = items(view, name);
    entries[0].closest('details').open = true;
    entries[0].dataset.atlasDiagnosticsRow = '1000';
    entries[0].focus();
    for (const extra of [{ isComposing: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }]) {
      const event = entries[0].emit('keydown', { key: 'End', ...extra });
      assert.ok(!event.defaultPrevented);
      assert.ok(view.document.activeElement === entries[0]);
    }
    for (const [key, index] of [['ArrowDown', 1], ['Home', 0], ['End', 10], ['ArrowUp', 9]]) {
      const event = view.document.activeElement.emit('keydown', { key });
      assert.ok(event.defaultPrevented, key);
      assert.ok(view.document.activeElement === entries[index]);
    }
  }
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists discard both earlier replies when A, B and A complete in reverse order', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const current = reply('Newest');
  const results = [first.promise, second.promise, current];
  const view = mount(() => results.shift());
  const a = enter(view);
  const b = view.enter('lake-b', scene);
  await enter(view);
  view.editor.focus();
  second.reject(new Error('late diagnostic failure'));
  first.resolve(reply('Previous'));
  await Promise.all([a, b]);
  await view.settle();
  inspect(view, current.atlasDiagnosticsStageAcceptance);
  assert.doesNotMatch(content(view), /Previous/);
  assert.ok(view.document.activeElement === view.editor);
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists remove the previous book while loading and ignore detached keys', async () => {
  const held = Promise.withResolvers();
  const old = reply('Old'), next = reply('New', 'lake-b');
  const results = [old, held.promise];
  const view = mount(() => results.shift());
  await enter(view);
  const item = items(view, 'capabilities')[0];
  const hash = old.atlasDiagnosticsStageAcceptance.summary.diagnosticsHash.slice(0, 8);
  assert.ok(content(view).includes(hash));
  const pending = view.enter('lake-b', scene);
  const loading = { status: state(view), text: content(view), metrics: metrics(view).length };
  view.editor.focus();
  item.emit('keydown', { key: 'End' });
  held.resolve(next);
  await pending;
  await view.settle();
  assert.equal(loading.status, 'loading');
  assert.equal(loading.metrics, 0);
  assert.ok(!loading.text.includes(hash));
  assert.doesNotMatch(loading.text, /Old/);
  assert.ok(view.document.activeElement === view.editor);
  inspect(view, next.atlasDiagnosticsStageAcceptance);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists keep the second snapshot when two reads of one book overlap', async () => {
  const pending = Promise.withResolvers();
  const latest = reply('Current');
  const results = [pending.promise, latest];
  const view = mount(() => results.shift());
  const old = enter(view);
  await enter(view);
  pending.resolve(reply('Late'));
  await old;
  inspect(view, latest.atlasDiagnosticsStageAcceptance);
  assert.doesNotMatch(content(view), /Late/);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists do not revive on departure, then reopen with the latest rows', async () => {
  const pending = Promise.withResolvers();
  const current = reply('Again');
  const results = [pending.promise, current];
  const view = mount(() => results.shift());
  const old = enter(view);
  view.leave();
  view.editor.focus();
  pending.resolve(reply('Old'));
  await old;
  await view.settle();
  assert.doesNotMatch(content(view), /Old/);
  assert.equal(view.diagnostics.querySelectorAll('[role="listitem"]').length, 0);
  assert.ok(view.document.activeElement === view.editor);
  await enter(view);
  inspect(view, current.atlasDiagnosticsStageAcceptance);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists offer a single explicit retry after a rejected refresh', async () => {
  const next = reply('Recovered');
  const results = [reply('Old'), null, next];
  const view = mount(() => results.shift() ?? Promise.reject(new Error('declined diagnostic read')));
  await enter(view);
  await enter(view);
  assert.equal(state(view), 'unavailable');
  assert.equal(metrics(view).length, 0);
  assert.doesNotMatch(content(view), /Old/);
  const retry = view.diagnostics.querySelector('button');
  assert.ok(retry && !retry.disabled && retry.textContent.trim());
  retry.emit('click');
  await view.settle();
  inspect(view, next.atlasDiagnosticsStageAcceptance);
  retry.emit('click');
  await view.settle();
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

for (const timing of ['pending', 'published']) {
  test('diagnostic lists protect the manuscript when editing with a ' + timing + ' read', async () => {
    const held = Promise.withResolvers(), restored = reply('Rebuilt');
    const results = [timing === 'pending' ? held.promise : reply('Old'), restored];
    const view = mount(() => results.shift());
    const read = enter(view);
    if (timing === 'published') await read;
    view.editor.focus();
    view.edit('Текст 🐋');
    held.resolve(reply('Late'));
    await read;
    await view.settle();
    assert.equal(state(view), 'unavailable');
    assert.equal(metrics(view).length, 0);
    assert.doesNotMatch(content(view), /Old|Late/);
    const retry = view.diagnostics.querySelector('button');
    assert.ok(retry?.disabled);
    retry.disabled = false;
    retry.emit('click');
    await view.settle();
    assert.equal(view.requests.length, 1);
    assert.ok(view.document.activeElement === view.editor);
    assert.equal(view.editor.textContent, 'Текст 🐋');
    view.ack();
    await enter(view);
    inspect(view, restored.atlasDiagnosticsStageAcceptance);
    assert.equal(view.editor.textContent, 'Текст 🐋');
    assert.equal(view.requests.length, 2);
    assert.ok(!view.writes.some(write => write.channel === 'ui:command-bridge'));
  });
}

test('diagnostic lists preserve row focus over a later tree reveal, and release it outside diagnostics', async () => {
  const view = mount(() => reply());
  await enter(view);
  await view.settle();
  const selected = items(view, 'inventory').at(-1);
  selected.closest('details').open = true;
  view.reveal();
  selected.focus();
  await view.settle();
  assert.ok(view.document.activeElement === selected, 'tree reveal took a later selection');
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === selected, 'tree reveal moved an existing selection');
  view.leave();
  view.document.body.focus();
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === view.editor);
  assert.deepEqual(view.writes, []);

  async function observeTabReveal(mode) {
    const pending = Promise.withResolvers();
    let hold = false;
    const view = mount(() => hold ? pending.promise : reply());
    await enter(view);
    if (mode === 'enter') view.leave();
    await view.settle();
    const tab = id => view.document.querySelector('[data-atlas-surface-button="' + id + '"]');
    const diagnosticsTab = tab('diagnostics');
    const origin = mode === 'enter' ? tab('overview') : diagnosticsTab;
    origin.focus();
    assert.equal(view.diagnostics.contains(diagnosticsTab), false);
    const reads = view.requests.length;
    const events = [];
    origin.addEventListener('focusout', () => events.push('focusout'));
    diagnosticsTab.addEventListener('focusin', () => events.push('focusin'));
    view.reveal();
    view.runFrame();
    assert.equal(view.document.activeElement, origin);
    assert.deepEqual(view.focusAttempts, []);

    if (mode !== 'continuous') {
      hold = true;
      if (mode === 'enter') {
        origin.dispatchEvent(new Event('focusout'));
        diagnosticsTab.focus();
        diagnosticsTab.dispatchEvent(new Event('focusin'));
      }
      if (mode === 'refresh') void view.refresh();
      else diagnosticsTab.emit('click');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(state(view), 'loading');
      assert.equal(view.requests.length, reads + 1);
    }
    if (mode === 'ready') {
      pending.resolve(reply('Next'));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(state(view), 'degraded');
    }
    assert.equal(view.document.activeElement, diagnosticsTab);
    assert.equal(diagnosticsTab.getAttribute('aria-selected'), 'true');
    view.runFrame();
    const keepsTabAfterFrame = view.document.activeElement === diagnosticsTab;
    assert.equal(diagnosticsTab.getAttribute('aria-selected'), 'true');
    if (mode !== 'continuous' && mode !== 'ready') pending.resolve(reply('Next'));
    await view.settle();
    if (mode !== 'continuous') assert.match(content(view), /Details Next/);
    assert.equal(diagnosticsTab.getAttribute('aria-selected'), 'true');
    assert.deepEqual(view.writes, []);
    return { events, attempts: view.focusAttempts, keepsTabAfterFrame,
      keepsTabAfterReply: view.document.activeElement === diagnosticsTab, extraReads: view.requests.length - reads };
  }

  const keepsNewSelection = { attempts: [], keepsTabAfterFrame: true, keepsTabAfterReply: true, extraReads: 1 };
  const restoresWriter = { events: [], attempts: [{ position: 'current', immediate: true }],
    keepsTabAfterFrame: false, keepsTabAfterReply: false };
  const modes = ['enter', 'repeat', 'ready', 'continuous', 'refresh'];
  const observed = [];
  for (const mode of modes) observed.push({ mode, ...await observeTabReveal(mode) });
  assert.deepEqual(observed, [
    { mode: 'enter', ...keepsNewSelection, events: ['focusout', 'focusin'] },
    { mode: 'repeat', ...keepsNewSelection, events: [] },
    { mode: 'ready', ...keepsNewSelection, events: [] },
    { mode: 'continuous', ...restoresWriter, extraReads: 0 },
    { mode: 'refresh', ...restoresWriter, extraReads: 1 },
  ]);
});

for (const [label, patch] of [
  ['absent', { degradedCapabilityCount: undefined, degradedSurfaceCount: undefined, surfaceCount: undefined }],
  ['contradictory', { degradedCapabilityCount: 114, degradedSurfaceCount: 115, surfaceCount: 116 }],
  ['invalid', { degradedCapabilityCount: -1, degradedSurfaceCount: '2', surfaceCount: null }],
]) {
  test('diagnostic lists keep the reasons visible with ' + label + ' limitation counts', async () => {
    const result = reply('Stats');
    const data = result.atlasDiagnosticsStageAcceptance;
    Object.assign(data.summary, patch);
    const view = mount(() => result);
    await enter(view);
    inspect(view, data);
    for (const label of ['Поверхностей', 'Ограничено поверхностей', 'Ограничено возможностей']) {
      assert.equal(valueFor(view, label), 'нет данных');
    }
    assert.match(content(view), /not_ready/);
    assert.deepEqual(view.writes, []);
  });
}

test('diagnostic lists never convert a high heuristic score or conflicting totals into readiness', async () => {
  const result = reply();
  const data = result.atlasDiagnosticsStageAcceptance;
  data.summary.passedAcceptanceGateCount = 100;
  data.summary.acceptanceGateCount = 100;
  const view = mount(() => result);
  await enter(view);
  inspect(view, data);
  assert.match(content(view), /not_ready/);
  assert.doesNotMatch(content(view), /100\s*\/\s*100/);
  assert.equal(items(view, 'gates')[1].dataset.state, 'reviewRequired');
  assert.equal(items(view, 'capabilities')[0].dataset.state, 'reviewRequired');
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists do not promote an empty result to a successful assessment', async () => {
  const result = reply('Empty', project, 0);
  const data = result.atlasDiagnosticsStageAcceptance;
  data.state = 'empty';
  data.stageAcceptanceProof.gates = [];
  data.summary.acceptanceGateCount = 0;
  data.summary.passedAcceptanceGateCount = 0;
  data.summary.stageAcceptance = 'not_ready';
  const view = mount(() => result);
  await enter(view);
  assert.equal(state(view), 'empty');
  assert.equal(view.diagnostics.querySelectorAll('[role="listitem"]').length, 0);
  assert.doesNotMatch(content(view), /\bPASS\b/);
  assert.ok(content(view).length > 0);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists discard a delayed result after a new revision in the same scene', async () => {
  const held = Promise.withResolvers();
  const updated = reply('Next');
  const results = [held.promise, updated];
  const view = mount(() => results.shift());
  const pending = enter(view);
  view.changeRevision();
  held.resolve(reply('Previous'));
  await pending;
  assert.equal(state(view), 'unavailable');
  assert.doesNotMatch(content(view), /Previous/);
  assert.equal(metrics(view).length, 0);
  await enter(view);
  inspect(view, updated.atlasDiagnosticsStageAcceptance);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('diagnostic lists with missing or malformed source identifiers show no stale rows', async () => {
  for (const key of ['diagnosticsHash', 'invalidationKey']) {
    const invalid = reply('Invalid');
    invalid.atlasDiagnosticsStageAcceptance.summary[key] = key === 'diagnosticsHash' ? undefined : 'abc';
    const queue = [reply('Old'), invalid];
    const view = mount(() => queue.shift());
    await enter(view);
    await enter(view);
    assert.equal(state(view), 'unavailable');
    assert.doesNotMatch(content(view), /Old|Invalid/);
    assert.equal(metrics(view).length, 0);
    assert.deepEqual(view.writes, []);
  }
});
