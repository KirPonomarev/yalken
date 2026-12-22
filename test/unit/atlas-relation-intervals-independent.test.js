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

const participants = [['coral', 'Coral'], ['flint', 'Flint'], ['juniper', 'Juniper']];
const full = 'b.b.b.b.b.b.b.b.b';
const relationQuery = 'query.atlasRelationDossier';

function story(pattern) {
  return Array.from(pattern, (code, i) => {
    const words = ['⛵', String(i), '🌒'];
    if (code === 'b' || code === 'c') words.push('Coral');
    if (code === 'b' || code === 'f') words.push('met Flint');
    if (i === 0 || i === pattern.length - 1) words.push('and Juniper');
    return words.join(' ') + '.';
  });
}

async function book(t, pattern = full) {
  const texts = story(pattern);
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
  return { host, invoke, query, command, projectId, ids, bytes, texts, pattern };
}

// Independently derive gaps between consecutive appearances from the input,
// before the provider applies its eight-row cap.
function expectedGaps(pattern, ids) {
  const gaps = [];
  for (const [id, marker] of [['coral', 'c'], ['flint', 'f']]) {
    const seen = Array.from(pattern, (code, i) => code === 'b' || code === marker ? i : -1).filter(i => i >= 0);
    for (let i = 1; i < seen.length; i++) {
      const first = seen[i - 1] + 1, last = seen[i] - 1;
      if (first <= last) gaps.push([id, first, last, last - first + 1, ids.slice(first, last + 1)]);
    }
  }
  return gaps;
}

function comparePacket(f, data) {
  const scenes = f.ids.flatMap((id, i) => f.pattern[i] === 'b' ? [[id, i, 1, 1, 2]] : []);
  const gaps = expectedGaps(f.pattern, f.ids);
  assert.deepEqual(data.timelineRows.map(r => [r.sceneId, r.sceneOrdinal, r.leftObservationCount,
    r.rightObservationCount, r.evidenceAnchorIds.length]), scenes.slice(0, 8));
  assert.deepEqual(data.absenceContext.map(r => [r.entityId, r.startSceneOrdinal, r.endSceneOrdinal,
    r.length, r.sceneIds]), gaps.slice(0, 8));
  assert.equal(data.summary.absenceIntervalCount, Math.min(8, gaps.length));
  assert.equal(data.summary.sceneCount, scenes.length);
  assert.equal(new Set(data.absenceContext.map(r => r.intervalId)).size, data.absenceContext.length);
}

// Bundle the full renderer so its document, navigation and result listeners run together.
// Route the pair through the Overview and preload. Only the Main boundary is replaceable.
const entry = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(entry, 'utf8') + `
    window.practice = {
      edited: () => markAsModified(),
      refresh: () => refreshActiveAtlasSurface(),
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
      // Model the extra frame queued by Tiptap for a non-immediate restore.
      focusEditorSurface = (position, options) => {
        if (options?.immediate) return focusImmediately(position, options);
        requestAnimationFrame(() => focusImmediately(position, options));
      };
    }
    window.practice.reserveLocate = () => {
      atlasDossierAutoFocusEpoch += 1;
      atlasDossierEvidenceRequest = { focusTarget: {
        projectId: currentProjectId, epoch: atlasPublicationEpoch, origin: currentDocumentId,
      } };
    };`, resolveDir: path.dirname(entry) },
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
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {}, deferEditorFocus,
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

const group = (ui, kind) => ui.relation.querySelector('[data-atlas-relation-history="' + kind + '"]');
const list = (ui, kind) => group(ui, kind).querySelectorAll('[role="listitem"]');
const label = (ui, kind) => group(ui, kind).querySelector('summary').textContent;
const fields = item => item.children.map(child => child.textContent);

function checkRows(ui, data) {
  const timeline = list(ui, 'timeline'), gaps = list(ui, 'absence');
  assert.equal(timeline.length, data.timelineRows.length);
  assert.equal(gaps.length, data.absenceContext.length);
  assert.match(label(ui, 'absence'), /Общее число неизвестно/);
  assert.ok(label(ui, 'absence').includes('Получено ' + gaps.length));
  assert.ok(label(ui, 'timeline').includes('Получено ' + timeline.length + ' из ' + data.summary.sceneCount));
  for (const [i, row] of data.timelineRows.entries()) {
    const [main, counts, anchors] = fields(timeline[i]);
    assert.ok(main.startsWith('№' + (i + 1) + ' · '));
    assert.ok(main.endsWith(' ' + row.sceneOrdinal + ' · ' + row.sceneId));
    assert.ok(counts.endsWith(' ' + row.leftObservationCount + ' / ' + row.rightObservationCount));
    assert.ok(anchors.endsWith(' ' + row.evidenceAnchorIds.length));
  }
  for (const [i, row] of data.absenceContext.entries()) {
    const [main, bounds, length] = fields(gaps[i]);
    const name = data.relation.leftEntityId === row.entityId ? data.relation.leftName : data.relation.rightName;
    assert.equal(main, '№' + (i + 1) + ' · ' + name + ' (' + row.entityId + ')');
    assert.ok(bounds.endsWith(' ' + row.startSceneOrdinal + '–' + row.endSceneOrdinal));
    assert.ok(length.endsWith(' ' + row.length));
  }
  for (const kind of ['timeline', 'absence']) {
    const rows = list(ui, kind);
    const section = group(ui, kind);
    assert.equal(section.open, kind === 'timeline');
    section.open = true;
    section.emit('toggle');
    if (!rows.length) {
      assert.match(section.textContent, /нет строк/);
      continue;
    }
    assert.ok(section.querySelector('[role="list"]').getAttribute('aria-label'));
    assert.ok(rows.every(row => row.tabIndex === 0));
    rows[0].focus();
    const check = (key, destination) => {
      const event = ui.document.activeElement.emit('keydown', { key });
      assert.equal(event.defaultPrevented, true);
      assert.equal(ui.document.activeElement === rows[destination], true, key);
    };
    check('ArrowUp', 0);
    for (let i = 1; i < rows.length; i++) check('ArrowDown', i);
    check('ArrowDown', rows.length - 1);
    check('Home', 0);
    check('End', rows.length - 1);
    for (let i = rows.length - 2; i >= 0; i--) check('ArrowUp', i);
  }
}

for (const [pattern, count] of [['bbb', 0], ['bcb', 1], ['b..c.bffb', 4], ['b.b.b.b', 6],
  ['b.b.b.bcb', 7], ['b.b.b.b.b', 8], [full, 16]]) {
  test('pair intervals from ' + count + ' gaps in saved scenes preserve each supplied row', async t => {
    const f = await book(t, pattern);
    const before = f.bytes();
    const ui = mount((_id, _request, packet) => f.invoke('ui:workspace-query-bridge', packet));
    await ui.enter(f.projectId);
    await ui.settle();
    const choice = ui.overview.querySelectorAll('[data-atlas-relation-pair-id]').find(
      item => item.dataset.atlasRelationLeftEntityId === 'coral' && item.dataset.atlasRelationRightEntityId === 'flint');
    assert.ok(choice);
    const id = choice.dataset.atlasRelationPairId;
    selectPair(ui, id);
    await ui.settle();
    assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'ready');
    const { payload, result } = ui.requests.at(-1);
    assert.equal(payload.limit, 8);
    assert.equal(payload.pairId, id);
    const data = (await result).atlasRelationDossier;
    assert.equal(expectedGaps(pattern, f.ids).length, count);
    comparePacket(f, data);
    checkRows(ui, data);
    assert.deepEqual(ui.requests.map(r => r.queryId), ['query.atlasOverview', relationQuery]);
    assert.deepEqual(ui.writes, []);
    assert.deepEqual(f.bytes(), before);
  });
}

function packet(projectId = 'one', pairId = 'a', marker = 'new') {
  const name = 'Заря 🌘';
  const relation = {
    pairId, leftEntityId: 'west', rightEntityId: 'east-' + pairId, leftName: name, rightName: name, sceneCount: 14,
  };
  return {
    projectId, state: 'ready', relation, selectedPairId: pairId, requestedPairId: pairId,
    requestedLeftEntityId: relation.leftEntityId, requestedRightEntityId: relation.rightEntityId,
    summary: { sceneCount: 14, dossierHash: marker + '-hash', absenceIntervalCount: 8 },
    timelineRows: Array.from({ length: 8 }, (_, i) => ({
      sceneId: marker + '-scene-' + (20 - i), sceneOrdinal: i * 2,
      leftObservationCount: i, rightObservationCount: 7 - i, evidenceAnchorIds: i ? [String(i)] : [],
    })),
    absenceContext: Array.from({ length: 8 }, (_, i) => ({
      intervalId: marker + '-' + i, entityId: i % 2 ? relation.leftEntityId : relation.rightEntityId,
      startSceneOrdinal: i, endSceneOrdinal: i + 2, length: 3,
    })),
  };
}

async function start(data = packet()) {
  const ui = mount((id, args) => relationArgs(id, args, data.projectId, [data]));
  await ui.enter(data.projectId);
  selectPair(ui, data.selectedPairId);
  await ui.settle();
  return ui;
}

test('pair intervals preserve homonyms, zeroes, overlapping intervals and literal names', async () => {
  const data = packet();
  data.relation.leftName = data.relation.rightName = '<Port> · ' + '島🌒'.repeat(40);
  data.timelineRows[2].sceneId = '<channel & island>';
  const before = structuredClone(data);
  const ui = await start(data);
  checkRows(ui, data);
  assert.deepEqual(data, before);
  assert.deepEqual(ui.writes, []);
  assert.equal(ui.requests.length, 2);
});

for (const [name, total, summary] of [
  ['missing', undefined, 12], ['less than delivered', 7, 7], ['conflicting', 12, 14],
  ['text', '14', 14], ['negative', -3, -3],
]) {
  test('pair intervals avoid false timeline totals when the source count is ' + name, async () => {
    const data = packet();
    data.relation.sceneCount = total;
    data.summary.sceneCount = summary;
    const ui = await start(data);
    for (const kind of ['timeline', 'absence']) {
      assert.match(label(ui, kind), /Получено 8.*неизвестно/);
      assert.equal(list(ui, kind).length, 8);
    }
  });
}

test('pair intervals keep absent row fields distinct from a genuine zero', async () => {
  const data = packet();
  data.state = 'degraded';
  data.timelineRows[1] = { sceneOrdinal: -1, rightObservationCount: 0 };
  data.absenceContext[0] = { startSceneOrdinal: 0, endSceneOrdinal: null, length: '3' };
  const ui = await start(data);
  const [scene, figures, anchors] = fields(list(ui, 'timeline')[1]);
  assert.match(scene, /неизвестно.*Сцена не указана/);
  assert.ok(figures.endsWith('неизвестно / 0'));
  assert.match(anchors, /неизвестно/);
  const [person, span, length] = fields(list(ui, 'absence')[0]);
  assert.match(person, /не указан/);
  assert.match(span, /0–неизвестно/);
  assert.match(length, /неизвестно/);
});

test('pair intervals put no empty placeholder in the keyboard row order', async () => {
  const data = packet();
  data.state = 'empty';
  data.timelineRows = data.absenceContext = [];
  data.summary.sceneCount = data.relation.sceneCount = 0;
  const ui = await start(data);
  checkRows(ui, data);
  assert.deepEqual(ui.writes, []);
});

for (const kind of ['timeline', 'absence']) {
  test('pair intervals protect keyboard focus across tree frames in ' + kind, async () => {
    const ui = await start();
    group(ui, kind).open = true;
    const rows = list(ui, kind);
    for (const after of [false, true]) {
      ui.editor.focus();
      if (!after) rows[6].focus();
      ui.queue();
      ui.frame();
      if (after) rows[6].focus();
      ui.frame();
      ui.frame();
      assert.equal(ui.document.activeElement === rows[6], true);
    }
    for (const flags of [{ isComposing: true }, { ctrlKey: true }, { shiftKey: true }, { metaKey: true },
      { altKey: true }, { key: 'Tab' }]) {
      const e = rows[6].emit('keydown', { key: 'End', ...flags });
      assert.equal(Boolean(e.defaultPrevented), false);
      assert.equal(ui.document.activeElement === rows[6], true);
    }
    rows[6].emit('keydown', { key: 'End' });
    assert.ok(ui.document.activeElement === rows[7]);
    assert.deepEqual(ui.writes, []);
    assert.equal(ui.requests.length, 2);
  });
}

for (const action of ['renew', 'edited']) {
  test('pair intervals immediately retire both lists after ' + action, async () => {
    const ui = await start();
    const old = list(ui, 'timeline')[0];
    ui[action]();
    for (const kind of ['timeline', 'absence']) {
      assert.match(label(ui, kind), /устарело/);
      assert.deepEqual(list(ui, kind), []);
    }
    assert.equal(old.isConnected, false);
    ui.editor.focus();
    old.emit('keydown', { key: 'End' });
    assert.equal(ui.document.activeElement === ui.editor, true);
    assert.equal(ui.requests.filter(r => r.queryId === relationQuery).length, 1);
  });
}

function assertRetired(ui) {
  for (const kind of ['timeline', 'absence']) assert.equal(group(ui, kind), null);
  assert.equal(ui.relation.querySelectorAll('[role="listitem"]').length, 0);
}

for (const projectSwitch of [true, false]) {
  const change = projectSwitch ? 'project' : 'pair';
  test('pair intervals reject earlier success and failure after a ' + change + ' round trip', async () => {
    const first = packet(), next = projectSwitch ? packet('two', 'a', 'other') : packet('one', 'b', 'other');
    const pending = [];
    const ui = mount((id, args) => {
      if (id === 'query.atlasOverview') {
        return relationArgs(id, args, args.projectId, projectSwitch ? [args.projectId === 'one' ? first : next] : [first, next]);
      }
      assert.equal(id, relationQuery);
      const read = Promise.withResolvers();
      pending.push(read);
      return read.promise;
    });
    for (const candidate of [first, next, first]) {
      await ui.enter(candidate.projectId);
      selectPair(ui, candidate.selectedPairId);
      await Promise.resolve();
      assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'loading');
      assertRetired(ui);
    }
    assert.equal(pending.length, 3);
    pending[2].resolve({ ok: true, atlasRelationDossier: first });
    await ui.settle();
    const selected = list(ui, 'timeline')[6];
    selected.focus();
    pending[0].resolve({ ok: true, atlasRelationDossier: packet('one', 'a', 'retired') });
    pending[1].reject(new Error('Superseded'));
    await ui.settle();
    assert.ok(ui.document.activeElement === selected && selected.isConnected);
    assert.ok(list(ui, 'timeline')[6] === selected);
    checkRows(ui, first);
    assert.deepEqual(ui.writes, []);
  });
}

test('pair intervals detach controls synchronously while a new project is loading', async () => {
  const first = packet(), other = packet('two', 'a', 'new project');
  const held = Promise.withResolvers();
  const ui = mount((id, args) => args.projectId === 'two' && id === relationQuery ? held.promise
    : relationArgs(id, args, args.projectId, [args.projectId === 'one' ? first : other]));
  await ui.enter(first.projectId);
  selectPair(ui, 'a');
  await ui.settle();
  const before = list(ui, 'timeline')[6];
  before.focus();
  await ui.enter(other.projectId);
  selectPair(ui, 'a');
  await Promise.resolve();
  assertRetired(ui);
  assert.equal(before.isConnected, false);
  const focus = ui.document.activeElement;
  before.emit('keydown', { key: 'End' });
  assert.ok(ui.document.activeElement === focus && focus !== before);
  held.resolve({ ok: true, atlasRelationDossier: other });
  await ui.settle();
  checkRows(ui, other);
  assert.equal(ui.requests.length, 4);
  assert.deepEqual(ui.writes, []);
});

test('pair intervals support a single explicit retry after rejection and ignore a retired retry button', async () => {
  let reads = 0;
  const data = packet();
  const ui = mount((id, args) => {
    if (id === relationQuery && ++reads === 2) throw new Error('Dossier unavailable');
    return relationArgs(id, args, data.projectId, [data]);
  });
  await ui.enter(data.projectId);
  selectPair(ui, 'a');
  await ui.settle();
  const original = list(ui, 'timeline')[6];
  await ui.refresh();
  assertRetired(ui);
  assert.equal(original.isConnected, false);
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'unavailable');
  const retry = ui.relation.querySelectorAll('button').find(button => button.textContent === 'Повторить запрос');
  assert.ok(retry);
  retry.emit('click');
  await ui.settle();
  retry.emit('click');
  assert.equal(reads, 3);
  checkRows(ui, data);
  assert.deepEqual(ui.writes, []);
});

for (const [label, change] of [
  ['foreign project', data => { data.projectId = 'two'; }],
  ['another pair', data => { data.selectedPairId = 'b'; }],
  ['foreign participant', data => { data.relation.leftEntityId = 'outsider'; }],
  ['unavailable state', data => { data.state = 'unavailable'; }],
]) {
  test('pair intervals never display rows after a reply with ' + label, async () => {
    const data = packet();
    const reply = structuredClone(data);
    change(reply);
    const ui = mount((id, args) => id === relationQuery ? { ok: true, atlasRelationDossier: reply }
      : relationArgs(id, args, data.projectId, [data]));
    await ui.enter(data.projectId);
    selectPair(ui, 'a');
    await ui.settle();
    assertRetired(ui);
    assert.deepEqual(ui.writes, []);
  });
}

test('pair intervals retire immediately on a new read and stay retired after a pending edit', async () => {
  const data = packet(), pending = Promise.withResolvers();
  let reads = 0;
  const ui = mount((id, args) => id === relationQuery && ++reads === 2 ? pending.promise
    : relationArgs(id, args, data.projectId, [data]));
  await ui.enter(data.projectId);
  selectPair(ui, 'a');
  await ui.settle();
  const old = list(ui, 'absence')[7];
  const reading = ui.refresh();
  await Promise.resolve();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'loading');
  assertRetired(ui);
  assert.equal(old.isConnected, false);
  ui.editor.focus();
  ui.edited();
  pending.resolve({ ok: true, atlasRelationDossier: data });
  await reading;
  await ui.settle();
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'stale');
  assertRetired(ui);
  assert.equal(ui.document.activeElement === ui.editor, true);
  assert.equal(reads, 2);
});

test('pair intervals leave the evidence controls and their current filters in place', async () => {
  const data = packet();
  const sceneId = 'tree-node-' + 'e'.repeat(32);
  data.evidencePacket = { state: 'ready', readOnly: true, rows: [
    { evidenceRowId: 'w', sceneId, quote: 'West', entityId: 'west', evidenceState: 'REVIEW_REQUIRED' },
    { evidenceRowId: 'e', sceneId, quote: 'East', entityId: 'east-a', evidenceState: 'REVIEW_REQUIRED' },
  ] };
  data.summary.evidenceRowCount = 2;
  const ui = await start(data);
  const filters = ui.relation.querySelector('.right-rail-atlas-pair-evidence-controls');
  const controls = filters.querySelectorAll('select');
  for (const [i, value] of ['east-a', sceneId].entries()) {
    controls[i].value = value;
    controls[i].emit('change');
  }
  assert.match(filters.textContent, /Найдено 1/);
  const evidence = ui.relation.querySelector('[data-atlas-pair-evidence]');
  const text = evidence.textContent;
  checkRows(ui, data);
  assert.ok(evidence.isConnected && filters.isConnected);
  assert.deepEqual(filters.querySelectorAll('select').map(el => el.value), ['east-a', sceneId]);
  assert.equal(evidence.textContent, text);
  assert.equal(ui.requests.length, 2);
  assert.deepEqual(ui.writes, []);
});


test('an explicit Relation activation retains focus through pending and both empty dossier forms', async () => {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasRelationDossier } = await import('../../src/derived/atlas/deriveAtlasRelationDossier.mjs');
  const ready = packet();
  const { pairId, leftEntityId, rightEntityId } = ready.relation;
  const params = { projectId: ready.projectId, pairId, leftEntityId, rightEntityId, limit: 8 };
  const book = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId: ready.projectId, sceneId: 'relation-empty', title: 'No co-occurrences' } },
  ]);
  assert.equal(book.ok, true);
  const missingPair = deriveAtlasRelationDossier({ coreState: book.state, params });
  assert.equal(missingPair.ok, true);
  assert.equal(missingPair.value.state, 'empty');
  assert.equal(missingPair.value.requestedPairId, pairId);
  assert.equal(missingPair.value.selectedPairId, '');
  assert.equal(missingPair.value.relation, null);
  // The other empty presentation retains a selected pair and has no delivered rows.
  const selectedButEmpty = { ...ready, state: 'empty', timelineRows: [], absenceContext: [],
    summary: { ...ready.summary, sceneCount: 0 }, relation: { ...ready.relation, sceneCount: 0 } };

  async function observe(owner, replyBeforeFrame) {
    const pending = Promise.withResolvers();
    let hold = false;
    const ui = mount((id, args) => id === relationQuery && hold ? pending.promise
      : relationArgs(id, args, ready.projectId, [ready]), { deferEditorFocus: true });
    await ui.enter(ready.projectId);
    selectPair(ui, pairId);
    await ui.settle();
    if (owner === 'entry') {
      ui.tabs.overview.emit('click');
      await ui.settle();
    }
    const tab = ui.tabs.relation;
    const origin = owner === 'entry' ? ui.tabs.overview : tab;
    origin.focus();
    let focusouts = 0;
    tab.addEventListener('focusout', () => { focusouts += 1; });
    const initialReads = ui.requests.length;
    hold = true;
    ui.queue();
    ui.frame();
    assert.equal(ui.document.activeElement === origin, true);
    if (owner === 'entry') tab.focus();
    if (owner === 'return') {
      ui.editor.focus();
      tab.focus();
    }
    if (owner === 'entry' || owner === 'reactivate') tab.emit('click');
    else ui.refresh();
    if (owner === 'locate') ui.reserveLocate();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(focusouts, owner === 'return' ? 1 : 0);
    assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'loading');
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.equal(ui.requests.length, initialReads + 1);
    assert.equal(ui.requests.at(-1).queryId, relationQuery);
    assert.deepEqual(ui.requests.at(-1).payload, params);
    if (replyBeforeFrame) {
      pending.resolve({ ok: true, atlasRelationDossier: replyBeforeFrame });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'empty');
      if (!replyBeforeFrame.selectedPairId) assertRetired(ui);
    }
    const active = () => ui.document.activeElement === tab ? 'Relation'
      : ui.document.activeElement === ui.editor ? 'Writer' : 'other';
    ui.frame();
    const afterReveal = active();
    if (!replyBeforeFrame) pending.resolve({ ok: true, atlasRelationDossier: ready });
    await ui.settle();
    assert.equal(ui.relation.dataset.atlasRelationDossierStatus, replyBeforeFrame ? 'empty' : 'ready');
    assert.equal(tab.getAttribute('aria-selected'), 'true');
    assert.deepEqual(ui.writes, []);
    const afterReply = active();
    if (!replyBeforeFrame && owner === 'reactivate') {
      const next = list(ui, 'timeline');
      next[6].focus();
      next[6].emit('keydown', { key: 'ArrowDown' });
      assert.equal(ui.document.activeElement === next[7], true);
      assert.equal(ui.requests.length, initialReads + 1);
    }
    return [afterReveal, afterReply];
  }

  const outcomes = [];
  for (const [label, beforeFrame] of [['pending', null], ['selected-empty', selectedButEmpty], ['no-selection', missingPair.value]]) {
    for (const owner of ['entry', 'reactivate', 'background', 'return', 'locate']) {
      outcomes.push([label, owner, ...await observe(owner, beforeFrame)]);
    }
  }
  assert.deepEqual(outcomes, ['pending', 'selected-empty', 'no-selection'].flatMap(label =>
    ['entry', 'reactivate', 'background', 'return', 'locate'].map(owner => {
      const focus = owner === 'background' ? 'Writer' : 'Relation';
      return [label, owner, focus, focus];
    })));
});
