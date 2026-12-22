'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildSync } = require('esbuild');
const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));
const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));

const reportsQuery = 'query.atlasReportsSavedQueries';
const saveQuery = 'atlas.savedQuery.save';

function definition(n, sourceHash) {
  const name = n === 7 || n === 8 ? 'Twin lights' : n === 2 ? 'Северный🧭' + 'Океан'.repeat(16) + '尾' : 'Voyage ' + (40 - n);
  return {
    savedQueryId: 'chart-' + String(n).padStart(2, '0'),
    reportType: n === 8 ? 'relation' : ['matrix', 'entity', 'overview', 'heatmap', 'relation'][n % 5],
    name, sourceHash, filter: { entityIds: [], sceneIds: [], relationPairIds: [] },
  };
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
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Charting the passage' });
  const scene = await host.main.resolveProjectTreeNodeIdentity(documentId, projectId);
  const bytes = () => [scene.nodePath, scene.manifestPath].map(file => fs.readFileSync(file));
  const read = async () => {
    const reply = await query(reportsQuery, { projectId, limit: 12 });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    return reply.atlasReportsSavedQueries;
  };
  const source = (await read()).summary.sourceHash;
  const save = row => command(saveQuery, { projectId, editorMode: 'tiptap', ...row });
  return { query, projectId, documentId, bytes, source, save };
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
  const editor = element(), reports = element(), nav = element(), status = element();
  const body = element('body');
  const tree = element();
  tree.dataset.tree = '';
  body.append(editor, reports, nav, status, tree);
  document.append(body);
  for (const id of ['overview', 'heatmap', 'reports']) {
    nav.appendChild(element('button')).dataset.atlasSurfaceButton = id;
  }
  reports.dataset.atlasReportsHost = '';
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
    assert.fail('Reports did not settle');
  }
  const runFrame = () => {
    assert.ok(frames.length, 'expected a deferred frame');
    frames.shift()();
  };
  return { reports, document, requests, writes, editor, focusAttempts, runFrame, settle,
    reveal: window.revealDocument, enter: window.enterReports, leave: window.leaveReports, edit: window.editText, ack: window.ackText };
}

const renderer = path.resolve('src/renderer/editor.js');
const hooks = `
  const originalFocusEditorSurface = focusEditorSurface;
  focusEditorSurface = (position, options) => {
    window.recordEditorFocusAttempt(position, options?.immediate === true);
    return originalFocusEditorSurface(position, options);
  };
  window.revealDocument = () => scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
  window.enterReports = (projectId, documentId) => {
    window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';
    if (currentProjectId !== projectId) invalidateAtlasPublications(true);
    currentProjectId = projectId;
    currentDocumentId = documentId;
    currentTreeContentPublicationId = documentId + '-publication';
    currentRightTab = 'atlas';
    setCurrentAtlasSurface('reports', { refresh: false });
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
  window.leaveReports = () => setCurrentAtlasSurface('overview', { refresh: false });
`;
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(renderer, 'utf8') + hooks, resolveDir: path.dirname(renderer) },
  platform: 'browser', target: 'es2018', bundle: true, write: false,
}).outputFiles[0].text;
const program = new vm.Script(bundle, { filename: 'editor.js' });
const preloadFile = path.resolve('src/preload.js');
const preload = vm.compileFunction(fs.readFileSync(preloadFile, 'utf8'), ['require']);
const preloadRequire = require('node:module').createRequire(preloadFile);

const project = 'chart-book';
const scene = 'tree-node-' + 'a'.repeat(32);
const rows = view => view.reports.querySelectorAll('[data-atlas-reports-summary-row]');
const field = (view, key) => view.reports.querySelector('[data-atlas-reports-field="' + key + '"]');
const status = view => view.reports.dataset.atlasReportsStatus;
const stateOf = view => view.reports.textContent;
const enter = view => view.enter(project, scene);

function checkRows(view, supplied) {
  const actual = rows(view);
  assert.equal(actual.length, supplied.length);
  for (const [index, item] of supplied.entries()) {
    const node = actual[index];
    assert.equal(node.getAttribute('role'), 'listitem');
    assert.equal(node.tabIndex, 0);
    const accessibleName = node.getAttribute('aria-label');
    assert.ok(accessibleName.includes(item.label) && accessibleName.includes(item.summary));
    if (item.kind === 'savedQuery') assert.ok(accessibleName.includes(item.id));
    assert.ok(node.textContent.includes(item.label), 'label ' + index);
    assert.ok(node.textContent.includes(item.summary), 'details ' + index);
    if (item.kind === 'savedQuery') assert.ok(node.textContent.includes(item.id), 'identity ' + index);
  }
  return actual;
}

function typeInto(view, key, value) {
  const input = field(view, key);
  input.focus();
  input.value = value;
  input.emit(key === 'reportType' ? 'change' : 'input');
  return input;
}

test('report summary follows Main through the read bridge at 0, 1, 5, 6, 12 and 13 saved queries and on update', async t => {
  const f = await book(t);
  const view = mount(f.query);
  const expected = [];
  const check = async () => {
    const before = f.bytes();
    const count = view.requests.length;
    await view.enter(f.projectId, f.documentId);
    await view.settle();
    assert.equal(view.requests.length, count + 1);
    const request = view.requests[count];
    assert.equal(request.queryId, reportsQuery);
    assert.deepEqual(request.payload, { projectId: f.projectId, limit: 12 });
    const data = (await request.result).atlasReportsSavedQueries;
    const listed = expected.slice(0, 12);
    assert.equal(data.summary.totalSavedQueryCount, expected.length);
    assert.equal(data.summary.omittedSavedQueryCount, expected.length - listed.length);
    assert.deepEqual(data.savedQueries.map(q => q.id), listed.map(q => q.savedQueryId));
    const supplied = data.exportSafeSummary.rows;
    assert.equal(supplied.length, 3 + listed.length);
    assert.deepEqual(supplied.slice(0, 3).map(row => row.label), ['Overview', 'Matrices', 'Heatmap']);
    for (const [i, row] of listed.entries()) {
      const expectedStatus = row.sourceHash === f.source ? 'current' : 'stale';
      assert.equal(supplied[i + 3].summary, row.reportType + ':' + expectedStatus);
      assert.equal(supplied[i + 3].label, row.name);
      assert.equal(supplied[i + 3].id, row.savedQueryId);
    }
    const items = checkRows(view, supplied);
    assert.ok(stateOf(view).includes('Showing ' + listed.length + ' of ' + expected.length + ' saved queries'));
    assert.ok(stateOf(view).includes((expected.length - listed.length) + ' not shown'));
    const name = typeInto(view, 'name', 'Маршрут 🧭');
    const section = items[0].closest('details');
    section.open = true;
    section.emit('toggle');
    for (const item of items) item.focus();
    section.open = false;
    section.emit('toggle');
    await view.settle();
    assert.equal(field(view, 'name'), name);
    assert.equal(name.value, 'Маршрут 🧭');
    assert.equal(view.requests.length, count + 1);
    assert.deepEqual(view.writes, []);
    assert.deepEqual(f.bytes(), before);
  };
  await check();
  for (let n = 1; n <= 13; n++) {
    const row = definition(n, n % 3 ? f.source : 'c'.repeat(64));
    await f.save(row);
    expected.unshift(row);
    if ([1, 5, 6, 12, 13].includes(n)) await check();
  }
  assert.match(rows(view)[8].textContent, /chart-08/);
  assert.match(rows(view)[14].textContent, /chart-02/);
  assert.doesNotMatch(stateOf(view), /chart-01/);
  const updated = { ...expected.pop(), name: 'Zulu moved first' };
  await f.save(updated);
  expected.unshift(updated);
  await check();
  assert.match(rows(view)[3].textContent, /Zulu moved first/);
  assert.doesNotMatch(stateOf(view), /chart-02/);
});

function reply(label = 'A', projectId = project) {
  const section = { kind: 'reportSection', id: 'notes', label: 'Notes ' + label, summary: 'scenes:0' };
  const entry = { kind: 'savedQuery', id: 'note-' + label, label: 'Same title', summary: 'entity:stale' };
  const sourceHash = 'f'.repeat(64);
  return { ok: true, atlasReportsSavedQueries: {
    state: 'ready', projectId,
    summary: { reportCount: 1, savedQueryCount: 1, totalSavedQueryCount: 1, omittedSavedQueryCount: 0,
      staleSavedQueryCount: 1, exportSafeRowCount: 2, sourceHash, reportHash: Buffer.from(label).toString('hex').padEnd(64, '0') },
    localReportPacket: { sourceHash, sections: [{ id: section.id, label: section.label, metrics: { scenes: 0 } }] },
    savedQueries: [{ id: entry.id, name: entry.label, reportType: 'entity', stale: true, filter: {} }],
    exportSafeSummary: { rows: [section, entry], pathless: true, containsPrivateData: false },
  } };
}

test('report summary uses its own supplied rows, including identical names and literal text', async () => {
  const packet = reply();
  const data = packet.atlasReportsSavedQueries;
  data.exportSafeSummary.rows = ['z', 'a', 'q'].map(id => ({
    kind: 'savedQuery', id: 'mark-' + id, label: '同名 <em>🏔️</em>', summary: 'relation:current',
  }));
  data.summary.exportSafeRowCount = 3;
  const snapshot = structuredClone(packet);
  const view = mount(() => packet);
  await enter(view);
  const items = checkRows(view, data.exportSafeSummary.rows);
  const list = items[0].parentElement;
  assert.equal(list.getAttribute('role'), 'list');
  assert.ok(list.getAttribute('aria-label'));
  assert.doesNotMatch(list.textContent, /Same title|Notes A/);
  assert.equal(list.querySelector('em'), null);
  assert.deepEqual(packet, snapshot);
  assert.deepEqual(view.writes, []);
});

for (const [label, patch] of [
  ['missing', { totalSavedQueryCount: undefined, omittedSavedQueryCount: undefined }],
  ['contradictory', { totalSavedQueryCount: 2, omittedSavedQueryCount: 3 }],
  ['off by one', { savedQueryCount: 2 }],
  ['negative', { totalSavedQueryCount: 0, omittedSavedQueryCount: -1 }],
  ['string', { totalSavedQueryCount: '1' }],
]) {
  test('report summary keeps useful rows with ' + label + ' saved query counts', async () => {
    const packet = reply();
    Object.assign(packet.atlasReportsSavedQueries.summary, patch);
    const view = mount(() => packet);
    await enter(view);
    assert.match(stateOf(view), /total unavailable/);
    assert.doesNotMatch(stateOf(view), /\d+ not shown/);
    checkRows(view, packet.atlasReportsSavedQueries.exportSafeSummary.rows);
    assert.deepEqual(view.writes, []);
  });
}

test('report summary never publishes a mismatched project or an unavailable response body', async () => {
  const other = reply('Wrong', 'second-book');
  const denied = reply('Denied');
  denied.ok = false;
  const queue = [other, denied, reply('New')];
  const view = mount(() => queue.shift());
  for (let i = 0; i < 2; i++) {
    await enter(view);
    assert.equal(status(view), 'unavailable');
    assert.doesNotMatch(stateOf(view), /Wrong|Denied/);
    assert.equal(rows(view).length, 0);
  }
  await enter(view);
  assert.match(stateOf(view), /Notes New/);
  assert.deepEqual(view.writes, []);
});

test('report summary preserves all fields on leaving and re-entering the same book', async () => {
  const view = mount(() => reply());
  await enter(view);
  const draft = { savedQueryId: 'fresh-7', name: 'Рейс е\u0308 🧭', reportType: 'matrix' };
  for (const [name, value] of Object.entries(draft)) typeInto(view, name, value);
  view.leave();
  await enter(view);
  await view.settle();
  for (const [name, value] of Object.entries(draft)) assert.equal(field(view, name).value, value);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('report summary ignores late success and failure after project A to B to A', async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const current = reply('Newest');
  const queue = [first.promise, second.promise, current];
  const view = mount(() => queue.shift());
  const a = enter(view);
  const b = view.enter('other-book', scene);
  await enter(view);
  view.editor.focus();
  second.reject(new Error('late failure'));
  first.resolve(reply('Previous'));
  await Promise.all([a, b]);
  await view.settle();
  assert.equal(status(view), 'ready');
  assert.match(stateOf(view), /Notes Newest/);
  assert.doesNotMatch(stateOf(view), /Previous/);
  assert.equal(view.document.activeElement, view.editor);
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

test('report summary replaces a rejected read with a usable retry', async () => {
  const queue = [reply('Old'), () => Promise.reject(new Error('synthetic read failed')), reply('Retry')];
  const view = mount(() => {
    const next = queue.shift();
    return typeof next === 'function' ? next() : next;
  });
  await enter(view);
  typeInto(view, 'name', 'Резерв');
  await enter(view);
  assert.equal(status(view), 'unavailable');
  assert.equal(rows(view).length, 0);
  assert.doesNotMatch(stateOf(view), /Notes Old/);
  await enter(view);
  assert.match(stateOf(view), /Notes Retry/);
  assert.equal(field(view, 'name').value, 'Резерв');
  assert.equal(view.requests.length, 3);
  assert.deepEqual(view.writes, []);
});

test('report summary drops old hashes, counts and draft fields before showing another project', async () => {
  const delayed = Promise.withResolvers();
  const old = reply('Previous'), next = reply('Next', 'other-book');
  const queue = [old, delayed.promise, next];
  const view = mount(() => queue.shift());
  await enter(view);
  const oldField = typeInto(view, 'name', 'Do not transfer');
  const previous = old.atlasReportsSavedQueries.summary.reportHash.slice(0, 8);
  assert.ok(stateOf(view).includes(previous));
  const pending = view.enter('other-book', scene);
  const loading = stateOf(view);
  delayed.resolve(next);
  await pending;
  assert.ok(!loading.includes(previous));
  assert.doesNotMatch(loading, /Notes Previous|Same title/);
  assert.equal(status(view), 'ready');
  assert.notEqual(field(view, 'name').value, 'Do not transfer');
  oldField.value = 'Detached change';
  oldField.emit('input');
  await view.enter('other-book', scene);
  assert.notEqual(field(view, 'name').value, 'Detached change');
  assert.deepEqual(view.writes, []);
});

test('report summary handles text input while waiting and recovers after acknowledgement', async () => {
  const delayed = Promise.withResolvers();
  const queue = [reply('Saved'), delayed.promise, reply('Rebuilt')];
  const view = mount(() => queue.shift());
  await enter(view);
  typeInto(view, 'name', 'За бортом');
  const pending = enter(view);
  view.editor.focus();
  view.edit('Текст 🐋');
  delayed.resolve(reply('Late'));
  await pending;
  await view.settle();
  assert.ok(!['loading', 'ready'].includes(status(view)));
  assert.equal(rows(view).length, 0);
  assert.doesNotMatch(stateOf(view), /Notes Late|Notes Saved/);
  assert.equal(view.editor.textContent, 'Текст 🐋');
  assert.equal(view.document.activeElement, view.editor);
  assert.equal(view.requests.length, 2);
  view.ack();
  await enter(view);
  assert.match(stateOf(view), /Notes Rebuilt/);
  assert.equal(field(view, 'name').value, 'За бортом');
  assert.equal(view.editor.textContent, 'Текст 🐋');
});

test('report summary does not steal focus or publish after the reader leaves', async () => {
  const pending = Promise.withResolvers();
  const view = mount(() => pending.promise);
  const old = enter(view);
  view.leave();
  view.editor.focus();
  pending.resolve(reply('Late'));
  await old;
  await view.settle();
  assert.doesNotMatch(stateOf(view), /Notes Late/);
  assert.equal(rows(view).length, 0);
  assert.equal(view.document.activeElement, view.editor);
  assert.deepEqual(view.writes, []);
});

test('report summary never lets a deferred document reveal redirect later input', async () => {
  const view = mount(() => reply());
  await enter(view);
  await view.settle();
  view.reveal();
  const input = typeInto(view, 'name', 'Только форма');
  await view.settle();
  assert.ok(view.document.activeElement === input, 'deferred tree reveal moved focus outside the query name');
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === input, 'tree reveal scheduled during form input took focus');
  const item = rows(view).at(-1);
  item.closest('details').open = true;
  item.focus();
  view.reveal();
  await view.settle();
  assert.ok(view.document.activeElement === item, 'tree reveal interrupted reading');
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
});

test('report summary retains ordinary document focus outside Reports', async () => {
  const view = mount(() => reply());
  await enter(view);
  view.leave();
  view.document.body.focus();
  await view.settle();
  view.reveal();
  view.runFrame();
  assert.deepEqual(view.focusAttempts, []);
  assert.equal(view.document.activeElement, view.document.body);
  view.runFrame();
  assert.deepEqual(view.focusAttempts, [{ position: 'current', immediate: false }]);
  assert.ok(view.document.activeElement === view.editor, 'ordinary reveal should still restore editor focus');
});

test('report summary releases deferred reveal focus after a newer owner even when Reports regains focus', async () => {
  async function observe(destination) {
    const view = mount(() => reply());
    await enter(view);
    const enterReportsFromOverview = destination === 'reports';
    if (enterReportsFromOverview) view.leave();
    await view.settle();
    const tab = id => view.document.querySelector('[data-atlas-surface-button="' + id + '"]');
    const from = tab(enterReportsFromOverview ? 'overview' : 'reports');
    const next = destination === 'writer' ? view.editor : tab(destination);
    from.focus();
    view.reveal();
    view.runFrame();
    assert.deepEqual(view.focusAttempts, []);
    assert.equal(view.document.activeElement, from);

    const events = [];
    const fromLabel = enterReportsFromOverview ? 'Overview' : 'Reports';
    const nextLabel = { heatmap: 'Heatmap', writer: 'Writer', reports: 'Reports' }[destination];
    for (const [label, element] of [[fromLabel, from], [nextLabel, next]]) {
      for (const type of ['focusout', 'focusin']) element.addEventListener(type, () => events.push(`${label}:${type}`));
    }
    // The test supplies transitions explicitly. EventTarget delivers the events and manages listener lifetime.
    function moveFocus(from, to) {
      assert.equal(view.document.activeElement, from);
      from.dispatchEvent(new Event('focusout'));
      to.focus();
      to.dispatchEvent(new Event('focusin'));
      assert.equal(view.document.activeElement, to);
    }
    moveFocus(from, next);
    if (enterReportsFromOverview) assert.equal(view.reports.contains(next), false);
    if (destination === 'writer') moveFocus(next, from);
    else next.emit('click');

    const expectedTab = destination === 'writer' ? from : next;
    assert.equal(expectedTab.getAttribute('aria-selected'), 'true');
    assert.equal(view.document.activeElement, expectedTab);
    view.runFrame();
    assert.equal(expectedTab.getAttribute('aria-selected'), 'true');
    assert.deepEqual(view.writes, []);
    return { events, attempts: view.focusAttempts, keptFocus: view.document.activeElement === expectedTab };
  }

  assert.deepEqual([await observe('heatmap'), await observe('writer'), await observe('reports')], [
    { events: ['Reports:focusout', 'Heatmap:focusin'], attempts: [], keptFocus: true },
    { events: ['Reports:focusout', 'Writer:focusin', 'Writer:focusout', 'Reports:focusin'], attempts: [], keptFocus: true },
    { events: ['Overview:focusout', 'Reports:focusin'], attempts: [], keptFocus: true },
  ]);
});

test('report summary ignores forged positions, respects composition and releases stale controls', async () => {
  const view = mount(() => reply());
  await enter(view);
  const items = rows(view);
  items[0].closest('details').open = true;
  items[0].dataset.atlasReportsSummaryRow = '999';
  items[0].focus();
  for (const extra of [{ isComposing: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }]) {
    const event = items[0].emit('keydown', { key: 'End', ...extra });
    assert.ok(!event.defaultPrevented);
    assert.ok(view.document.activeElement === items[0]);
  }
  for (const [key, index] of [['ArrowDown', 1], ['Home', 0], ['End', 1], ['ArrowUp', 0]]) {
    const event = view.document.activeElement.emit('keydown', { key });
    assert.ok(event.defaultPrevented, key);
    assert.ok(view.document.activeElement === items[index]);
  }
  const save = view.reports.querySelector('[data-atlas-reports-action="save-query"]');
  view.leave();
  items[0].emit('keydown', { key: 'End' });
  assert.ok(view.document.activeElement !== items[1]);
  save.disabled = false;
  save.emit('click');
  await view.settle();
  assert.equal(view.requests.length, 1);
  assert.deepEqual(view.writes, []);
});

test('report summary reads zero or partial supplied rows without inventing entries from saved queries', async () => {
  const packet = reply();
  const data = packet.atlasReportsSavedQueries;
  data.exportSafeSummary.rows = [];
  data.summary.exportSafeRowCount = 111;
  data.summary.staleSavedQueryCount = 222;
  data.summary.reportCount = 333;
  const view = mount(() => structuredClone(packet));
  await enter(view);
  assert.equal(rows(view).length, 0);
  assert.match(stateOf(view), /Same title/);
  assert.doesNotMatch(stateOf(view), /111|222|333/);
  data.exportSafeSummary.rows = [{ kind: 'reportSection', id: 'one', label: 'Just one', summary: 'scenes:0' }];
  delete data.summary.exportSafeRowCount;
  await enter(view);
  checkRows(view, data.exportSafeSummary.rows);
  assert.equal(view.requests.length, 2);
  assert.deepEqual(view.writes, []);
});

test('report summary refuses inconsistent source and evidence identities', async () => {
  const source = reply('Wrong source');
  source.atlasReportsSavedQueries.localReportPacket.sourceHash = '0'.repeat(64);
  const evidence = reply('Wrong evidence');
  evidence.atlasReportsSavedQueries.evidence = { sourceHash: 'f'.repeat(64), reportHash: '7'.repeat(64) };
  const failed = reply('Unavailable');
  failed.atlasReportsSavedQueries.state = 'unavailable';
  const queue = [source, evidence, failed];
  const view = mount(() => queue.shift());
  for (let i = 0; i < 3; i++) {
    await enter(view);
    assert.equal(status(view), 'unavailable');
    assert.equal(rows(view).length, 0);
    assert.doesNotMatch(stateOf(view), /Wrong|Notes Unavailable|Same title/);
  }
  assert.deepEqual(view.writes, []);
});

test('report summary cannot dispatch save from a pending, failed or replaced book form', async () => {
  const held = Promise.withResolvers();
  const queue = [reply(), held.promise, reply('Again'), reply('B', 'another-book')];
  const view = mount(() => queue.shift());
  await enter(view);
  const save = view.reports.querySelector('[data-atlas-reports-action="save-query"]');
  const input = typeInto(view, 'name', 'Form only');
  const pending = enter(view);
  const disabledWhileWaiting = save.disabled;
  save.disabled = false;
  save.emit('click');
  input.value = 'Yet more text';
  input.emit('input');
  held.resolve({ ok: false });
  await pending;
  assert.ok(disabledWhileWaiting);
  assert.equal(status(view), 'unavailable');
  assert.equal(save.disabled, true);
  save.disabled = false;
  save.emit('click');
  const retry = view.reports.querySelector('[data-atlas-reports-retry]');
  retry.emit('click');
  await view.settle();
  assert.equal(status(view), 'ready');
  assert.equal(save.disabled, false);
  assert.ok(view.document.activeElement === input);
  assert.equal(field(view, 'name').value, 'Yet more text');
  await view.enter('another-book', scene);
  assert.notEqual(field(view, 'name').value, 'Yet more text');
  assert.equal(save.isConnected, false);
  save.emit('click');
  retry.emit('click');
  await view.settle();
  assert.equal(view.requests.length, 4);
  assert.deepEqual(view.writes, []);
});

test('report summary invalidates an already visible report as soon as the manuscript changes', async () => {
  const view = mount(() => reply());
  await enter(view);
  const input = typeInto(view, 'name', 'Не стирать');
  const save = view.reports.querySelector('[data-atlas-reports-action="save-query"]');
  view.editor.focus();
  view.edit('Черновик');
  assert.equal(status(view), 'unavailable');
  assert.equal(rows(view).length, 0);
  assert.equal(save.disabled, true);
  const retry = view.reports.querySelector('[data-atlas-reports-retry]');
  assert.equal(retry.disabled, true);
  retry.disabled = false;
  retry.emit('click');
  await view.settle();
  assert.equal(view.requests.length, 1);
  assert.equal(input.value, 'Не стирать');
  assert.equal(view.editor.textContent, 'Черновик');
  assert.ok(view.document.activeElement === view.editor);
  assert.ok(!view.writes.some(write => write.channel === 'ui:command-bridge'));
});
