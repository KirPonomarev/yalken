'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));
const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));
const { composeDocumentContentFromBase } = require(path.resolve('src/core/document-content-envelope-v1.cjs'));

// Seven distinct names in one scene give seven entities and 21 unordered pairs.
async function openBook(t) {
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const event = host.event();
  event.sender.mainFrame = event.senderFrame;
  const invoke = async (channel, packet) => {
    const reply = await host.handlers.get(channel)(event, packet);
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    return reply;
  };
  const command = (id, payload) => invoke('ui:command-bridge', createEnvelope('ui:command-bridge', id, payload));
  const { projectId, documentId } = (await command('cmd.project.lifecycle.create', { projectName: 'Harbour' })).value;
  const { nodePath, manifestPath } = await host.main.resolveProjectTreeNodeIdentity(documentId, projectId);
  const names = ['Ada', 'Boris', 'Clara', 'Dina', 'Enzo', 'Faïna', 'Greta'];
  const scene = composeDocumentContentFromBase({
    baseContent: fs.readFileSync(nodePath, 'utf8'), nextVisibleText: names.join(' ') + '.',
  });
  assert.equal(scene.ok, true);
  fs.writeFileSync(nodePath, scene.content);
  for (const [index, name] of names.entries()) {
    await command('atlas.entity.create', {
      projectId, editorMode: 'tiptap', entityId: 'person-' + index, name, entityKind: 'character',
    });
  }
  const bytes = () => [nodePath, manifestPath].map(file => fs.readFileSync(file));
  return { projectId, bytes, query: (_id, _payload, packet) => invoke('ui:workspace-query-bridge', packet) };
}

// Bundle the full renderer so its document, navigation and result listeners run together.
// The test entry sets the book and tab and exposes observations without replacing handlers.
const entry = path.resolve('src/renderer/editor.js');
const bundle = buildSync({
  stdin: { contents: fs.readFileSync(entry, 'utf8') + `
    window.openRail = () => setRightRailOverlayOpen(true);
    window.railOpen = () => rightRailOverlayOpen;
    window.workspace = () => atlasSurfacePresentationState;
    window.edit = () => { localEditGeneration += 1; };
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

function mount(query) {
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.children = [];
      this.attributes = new Map();
      this.listeners = {};
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } };
      this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
    }
    get childNodes() { return this.children; }
    get isConnected() { return document.body.contains(this); }
    set innerHTML(value) { assert.equal(value, ''); this.replaceChildren(); }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return (this.text || '') + this.children.map(item => item.textContent).join(''); }
    appendChild(node) { node.parentElement = node.parentNode = this; this.children.push(node); return node; }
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
      if (selector.startsWith('[data-')) {
        const key = selector.slice(6, -1).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        return Object.hasOwn(this.dataset, key);
      }
      return selector === this.tagName.toLowerCase();
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
    addEventListener(type, cb, options) {
      const capture = options === true || options?.capture === true;
      (this.listeners[type] ??= []).push({ capture, cb });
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
          for (const listener of node.listeners[type] || []) if (listener.capture === capture) listener.cb(event);
          if (event.cancelBubble) return event;
        }
      }
      return event;
    }
  }
  const document = new Element();
  const element = tag => new Element(tag);
  const editor = element(), overview = element(), entity = element(), relation = element(), nav = element();
  const body = element('body');
  const workspace = element();
  workspace.dataset.atlasWorkspace = '';
  workspace.appendChild(element()).dataset.atlasWorkspaceContent = '';
  body.append(editor, overview, entity, relation, nav, workspace);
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
    getElementById: id => id === 'editor' ? editor : null, createElement: element, createElementNS: (_, tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }), createRange: () => ({ setStart() {}, setEnd() {} }), hasFocus: () => true });
  const window = new Element(), frames = [], requests = [], writes = [];
  const signals = [];
  const storage = { getItem() { return null; }, setItem(...args) { writes.push(args); }, removeItem(...args) { writes.push(args); } };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element, Node: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, navigator: { platform: 'MacIntel', userAgent: 'test' },
    localStorage: storage, sessionStorage: storage, location: new URL('file:///index.html'),
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {}, getComputedStyle: () => editor.style, getSelection: () => null, NodeFilter: { SHOW_TEXT: 4 } });
  document.defaultView = window;
  program.runInNewContext(window);
  editor.textContent = 'Unsaved text 🧭';
  writes.length = 0;
  // Use real preload envelopes. Only reads reach Main after fixture creation.
  const ipcRenderer = {
    send(channel) { writes.push(channel); },
    invoke(channel, envelope) {
      const packet = structuredClone(envelope);
      if (channel === 'ui:workspace-query-bridge') {
        const { queryId, payload } = packet;
        const result = query(queryId, payload, packet);
        requests.push({ queryId, payload, result });
        return result;
      }
      if (channel === 'ui:save-lifecycle-signal-bridge' && packet.signalId === 'signal.environmentForm.changed') {
        signals.push(packet.payload.composing);
      } else writes.push(channel);
      return { ok: true };
    },
  };
  preload(id => id === 'electron' ? {
    ipcRenderer, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  async function settle() {
    await Promise.resolve();
    await requests.at(-1)?.result;
    await new Promise(resolve => setImmediate(resolve));
    for (const frame of frames.splice(0)) frame();
  }
  return { overview, entity, relation, document, tabs, requests, writes, signals, editor,
    openRail: window.openRail, railOpen: window.railOpen,
    enter: window.enterOverview, edit: window.edit, workspace: window.workspace, settle };
}

function snapshot(projectId, total, label = 'Harbour') {
  const count = Math.min(20, total);
  const topEntities = Array.from({ length: count }, (_, i) => ({
    entityId: 'id-' + i, name: i === 1 || i === 5 ? 'Ёлка 🧭' : label + ' ' + i,
    entityKind: i % 2 ? 'character' : 'place', sceneCount: 1, appearanceCount: total - i,
  }));
  const pairCount = Math.min(total, total * (total - 1) / 2);
  const topRelations = Array.from({ length: Math.min(20, pairCount) }, (_, i) => {
    const left = topEntities[i === 0 && total > 2 ? 1 : 0];
    const right = topEntities[i || (total > 2 ? 2 : 1)];
    return { pairId: 'pair-' + i, leftEntityId: left.entityId, leftName: left.name,
      rightEntityId: right.entityId, rightName: right.name, occurrenceCount: total - i, sceneCount: 1 };
  });
  return {
    projectId, state: total ? 'ready' : 'empty', topEntities, topRelations,
    summary: { entityCount: total, cooccurrencePairCount: pairCount, observationCount: total,
      activeObservationCount: total, overviewHash: label, evidenceHealth: total ? 'ready' : 'empty' },
  };
}

const entities = ui => ui.overview.querySelectorAll('[data-atlas-entity-id]');
const pairs = ui => ui.overview.querySelectorAll('[data-atlas-relation-pair-id]');
const entityIds = ui => entities(ui).map(row => row.dataset.atlasEntityId);
const pairIds = ui => pairs(ui).map(row => row.dataset.atlasRelationPairId);

function toggle(ui, group) {
  const button = ui.overview.querySelectorAll('button').filter(node => node.className === 'atlas-overview-more')[group];
  assert.ok(button);
  button.closest('details').open = true;
  button.emit('click');
  return button;
}

function search(ui) { return ui.overview.querySelector('input'); }
function filter(ui) { return ui.overview.querySelector('select'); }
function type(ui, value, isComposing = false) {
  const field = search(ui);
  field.focus();
  field.value = value;
  field.emit('input', { isComposing });
}
function choose(ui, value) {
  const menu = filter(ui);
  assert.ok(menu.children.some(option => option.value === value));
  menu.value = value;
  menu.emit('change');
}

test('the sixth choices reach the saved entity and pair and the overview tab remains reachable', async t => {
  const f = await openBook(t);
  const before = f.bytes();
  const ui = mount(f.query);
  await ui.enter(f.projectId);
  await ui.settle();
  const reply = await ui.requests[0].result;
  assert.deepEqual([reply.atlasOverview.topEntities.length, reply.atlasOverview.topRelations.length], [7, 20]);
  assert.match(ui.overview.textContent, /20 из 21/);
  assert.equal(reply.atlasOverview.topEntities[5].entityId, 'person-5');
  const sixthPair = 'atlas-cooccurrence:5e0eedfbe03225603ed419a89d7ed262c0744c620fd1d039b22ce27c669e9242';
  type(ui, ' FAI\u0308NA ');
  choose(ui, 'kind:character');
  assert.deepEqual(entityIds(ui), ['person-5']);
  assert.deepEqual(pairIds(ui), []);
  const row = entities(ui)[0];
  search(ui).emit('keydown', { key: 'ArrowDown' });
  assert.equal(row.dataset.atlasEntityId, 'person-5');
  assert.equal(ui.document.activeElement, row);
  row.emit('keydown', { key: 'Enter', isComposing: true });
  row.emit('keydown', { key: ' ', repeat: true });
  await ui.settle();
  assert.equal(ui.requests.length, 1);
  assert.equal(row.emit('keydown', { key: ' ' }).defaultPrevented, true);
  await ui.settle();
  assert.equal(ui.requests[1].payload.entityId, 'person-5');
  assert.equal((await ui.requests[1].result).atlasEntityDossier.selectedEntityId, 'person-5');
  assert.equal(ui.entity.dataset.atlasEntityDossierStatus, 'ready');
  assert.equal(ui.entity.dataset.atlasSelectedEntityId, 'person-5');
  assert.match(ui.entity.textContent, /Faïna/);
  assert.equal(ui.document.activeElement, ui.tabs.entity);
  assert.equal(ui.tabs.entity.emit('keydown', { key: 'ArrowLeft' }).defaultPrevented, true);
  await ui.settle();
  assert.equal(ui.tabs.overview.getAttribute('aria-selected'), 'true');
  row.emit('click');
  await ui.settle();
  assert.equal(ui.requests.length, 3);
  assert.equal(search(ui).value, ' FAI\u0308NA ');
  assert.equal(filter(ui).value, 'kind:character');
  assert.equal(entities(ui)[0].getAttribute('aria-current'), 'true');
  assert.equal(reply.atlasOverview.topRelations[5].pairId, sixthPair);
  type(ui, 'bOrIs');
  choose(ui, 'pairs');
  const pair = pairs(ui).find(item => item.dataset.atlasRelationPairId === sixthPair);
  assert.ok(pair);
  assert.match(pair.textContent, /Boris.*Enzo/);
  pair.children[0].emit('click');
  await ui.settle();
  assert.equal((await ui.requests[3].result).atlasRelationDossier.selectedPairId, sixthPair);
  assert.equal(ui.relation.dataset.atlasRelationDossierStatus, 'ready');
  assert.equal(ui.relation.dataset.atlasSelectedRelationPairId, sixthPair);
  assert.deepEqual(ui.requests[3].payload, {
    projectId: f.projectId, pairId: sixthPair, leftEntityId: 'person-1', rightEntityId: 'person-4', limit: 8,
  });
  assert.equal(ui.document.activeElement, ui.tabs.relation);
  ui.tabs.overview.emit('click');
  await ui.settle();
  assert.equal(ui.tabs.overview.getAttribute('aria-selected'), 'true');
  search(ui).focus();
  search(ui).emit('keydown', { key: 'Enter' });
  assert.equal(ui.document.activeElement.dataset.atlasRelationPairId, sixthPair);
  assert.deepEqual(ui.requests.map(r => r.queryId), ['query.atlasOverview', 'query.atlasEntityDossier',
    'query.atlasOverview', 'query.atlasRelationDossier', 'query.atlasOverview']);
  assert.deepEqual(ui.writes, []);
  assert.equal(ui.editor.textContent, 'Unsaved text 🧭');
  assert.deepEqual(f.bytes(), before);
});

for (const total of [0, 1, 2, 5, 6, 20, 21, 54]) {
  test('ordered, bounded disclosure without new queries for total ' + total, async () => {
    const data = snapshot('A', total), copy = structuredClone(data);
    const ui = mount(async () => ({ ok: true, atlasOverview: data }));
    await ui.enter('A');
    const ids = (kind, size) => {
      const count = kind === 'id' ? total : data.summary.cooccurrencePairCount;
      return Array.from({ length: Math.min(count, size) }, (_, index) => kind + '-' + index);
    };
    assert.deepEqual(entityIds(ui), ids('id', 5));
    assert.deepEqual(pairIds(ui), ids('pair', 5));
    const workspace = ui.workspace();
    assert.deepEqual([...workspace.rowIds], [
      ...ids('id', 5).map(id => 'entity:' + id), ...ids('pair', 5).map(id => 'relation:' + id),
    ]);
    if (total > 5) {
      assert.match(ui.overview.textContent, new RegExp(Math.min(20, total) + ' из ' + total));
      assert.equal(toggle(ui, 1).getAttribute('aria-expanded'), 'true');
      assert.deepEqual(pairIds(ui), ids('pair', 20));
      assert.deepEqual(entityIds(ui), ids('id', 5));
      toggle(ui, 0);
      assert.deepEqual(entityIds(ui), ids('id', 20));
      assert.deepEqual(pairIds(ui), ids('pair', 20));
      const control = toggle(ui, 0);
      assert.equal(control.getAttribute('aria-expanded'), 'false');
      assert.equal(ui.document.activeElement, control);
      assert.deepEqual(entityIds(ui), ids('id', 5));
    } else {
      assert.ok(!ui.overview.querySelectorAll('button').some(item => item.className === 'atlas-overview-more'));
    }
    await ui.settle();
    assert.equal(ui.workspace(), workspace);
    assert.equal(ui.requests.length, 1);
    assert.deepEqual(data, copy);
    assert.deepEqual(ui.writes, []);
  });
}

test('repeated names stay distinct through IME, filtering, keyboard navigation and reset', async () => {
  const data = snapshot('A', 21);
  // A participant can be in a loaded pair but outside the first twenty entities.
  Object.assign(data.topRelations[19], { rightEntityId: 'id-20', rightName: '遠い 港' });
  data.topEntities[5].appearanceCount = data.topEntities[1].appearanceCount;
  data.topRelations[5].occurrenceCount = data.topRelations[1].occurrenceCount;
  const ui = mount(async () => ({ ok: true, atlasOverview: data }));
  await ui.enter('A');
  const workspace = ui.workspace(), input = search(ui);
  assert.match(input.closest('label').textContent, /загружен/);
  assert.ok(filter(ui).getAttribute('aria-label'));
  assert.match(ui.overview.textContent, /частично.*20 из 21.*20 из 21/);
  toggle(ui, 0);
  toggle(ui, 1);
  const labels = row => [row.children[0].textContent, row.getAttribute('aria-label')];
  for (const list of [entities(ui), pairs(ui)]) {
    const first = labels(list[1]), second = labels(list[5]);
    assert.notEqual(first[0], second[0]);
    assert.notEqual(first[1], second[1]);
  }
  const old = entities(ui)[5], twin = labels(old), pair = labels(pairs(ui)[5]);
  input.focus();
  input.emit('compositionstart');
  type(ui, 'е\u0308ЛКА 🧭', true);
  input.emit('keydown', { key: 'Enter', isComposing: true });
  assert.equal(ui.document.activeElement, input);
  assert.equal(entities(ui).length, 20);
  input.emit('compositionend');
  await ui.settle();
  assert.deepEqual(ui.signals, [true, false]);
  assert.deepEqual(entityIds(ui), ['id-1', 'id-5']);
  assert.deepEqual(pairIds(ui), ['pair-0', 'pair-1', 'pair-5']);
  assert.deepEqual(labels(entities(ui)[1]), twin);
  assert.deepEqual(labels(pairs(ui)[2]), pair);
  old.emit('click');
  choose(ui, 'pairs');
  input.emit('keydown', { key: 'Enter' });
  assert.equal(ui.document.activeElement, pairs(ui)[0]);
  for (const [key, index] of [['End', 2], ['ArrowUp', 1], ['Home', 0], ['ArrowDown', 1]]) {
    ui.document.activeElement.emit('keydown', { key });
    assert.equal(ui.document.activeElement, pairs(ui)[index]);
  }
  type(ui, '遠い   港');
  assert.deepEqual(pairIds(ui), ['pair-19']);
  choose(ui, 'entities');
  assert.deepEqual(entityIds(ui), []);
  type(ui, 'No match');
  assert.deepEqual(pairIds(ui), []);
  assert.match(ui.overview.textContent, /совпадений нет/);
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'ready');
  ui.overview.querySelectorAll('button').find(button => button.textContent === 'Сбросить').emit('click');
  assert.equal(ui.document.activeElement, input);
  assert.equal(input.value, '');
  assert.equal(filter(ui).value, 'all');
  assert.deepEqual(entityIds(ui), ['id-0', 'id-1', 'id-2', 'id-3', 'id-4']);
  for (const term of ['h', 'ha', 'haRBoUr', 'Harbour 19']) type(ui, term);
  assert.deepEqual(entityIds(ui), ['id-19']);
  await ui.settle();
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.workspace(), workspace);
  assert.deepEqual(ui.writes, []);
});

test('an empty book is distinct from a failed read and an invalid target cannot open a dossier', async () => {
  const ui = mount(async (id, { projectId }) => {
    if (projectId === 'no-data') return { ok: true, atlasOverview: snapshot(projectId, 0) };
    if (projectId === 'offline') throw new Error('Unavailable');
    const data = snapshot(projectId, 6);
    data.topEntities[2].entityId = ' ';
    data.topRelations[4].leftEntityId = '';
    return { ok: true, atlasOverview: data };
  });
  await ui.enter('no-data');
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'empty');
  const empty = ui.overview.textContent;
  await ui.enter('offline');
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'unavailable');
  assert.notEqual(ui.overview.textContent, empty);
  assert.deepEqual(entityIds(ui), []);
  assert.deepEqual(pairIds(ui), []);
  await ui.enter('book');
  assert.deepEqual(entityIds(ui), ['id-0', 'id-1', 'id-3', 'id-4', 'id-5']);
  assert.deepEqual(pairIds(ui), ['pair-0', 'pair-1', 'pair-2', 'pair-3', 'pair-5']);
  assert.equal(ui.requests.length, 3);
  assert.deepEqual(ui.writes, []);
});

test('late answers and an obsolete edit generation cannot replace the active book', async () => {
  const pending = [];
  const ui = mount(() => new Promise(resolve => pending.push(resolve)));
  const old = ui.enter('A'), other = ui.enter('B'), current = ui.enter('A');
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'loading');
  assert.deepEqual(entityIds(ui), []);
  await Promise.resolve();
  pending[2]({ ok: true, atlasOverview: snapshot('A', 6, 'Current') });
  await current;
  assert.match(ui.overview.textContent, /Current 0/);
  const visible = ui.overview.textContent;
  pending[0]({ ok: true, atlasOverview: snapshot('A', 6, 'Obsolete') });
  pending[1]({ ok: true, atlasOverview: snapshot('B', 6, 'Another') });
  await Promise.all([old, other]);
  assert.equal(ui.overview.textContent, visible);
  const stale = ui.enter('A');
  ui.edit();
  await Promise.resolve();
  pending[3]({ ok: true, atlasOverview: snapshot('A', 6, 'Outdated') });
  await stale;
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'stale');
  assert.doesNotMatch(ui.overview.textContent, /Outdated/);
  assert.equal(search(ui), null);
  assert.deepEqual(entityIds(ui), []);
  const mismatch = ui.enter('A');
  await Promise.resolve();
  pending[4]({ ok: true, atlasOverview: snapshot('B', 6) });
  await mismatch;
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'unavailable');
  assert.deepEqual(pairIds(ui), []);
  assert.deepEqual(ui.writes, []);
});

test('a project change drops selection even with matching labels and a repeated source hash', async () => {
  const ui = mount(async (id, { projectId }) => id === 'query.atlasOverview'
    ? { ok: true, atlasOverview: snapshot(projectId, 6) } : { ok: false });
  await ui.enter('A');
  type(ui, 'Ёлка');
  choose(ui, 'entities');
  entities(ui)[1].emit('keydown', { key: 'Enter' });
  await ui.settle();
  assert.equal(ui.requests[1].payload.entityId, 'id-5');
  await ui.enter('B');
  assert.equal(search(ui).value, '');
  assert.equal(filter(ui).value, 'all');
  await ui.enter('A');
  assert.equal(search(ui).value, '');
  toggle(ui, 0);
  assert.ok(entities(ui).every(item => !item.hasAttribute('aria-current')));
  const stale = entities(ui)[5];
  ui.edit();
  stale.emit('click');
  await ui.settle();
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'stale');
  assert.equal(ui.requests.length, 4);
  ui.overview.querySelectorAll('button').find(button => button.textContent === 'Обновить обзор').emit('click');
  await ui.settle();
  assert.equal(ui.requests.length, 5);
  assert.equal(ui.overview.dataset.atlasOverviewStatus, 'ready');
  assert.equal(search(ui).value, '');
  assert.deepEqual(ui.writes, []);
});

test('Escape in a narrow Atlas rail respects composition, clears search, then closes the rail', async () => {
  const ui = mount(async () => ({ ok: true, atlasOverview: snapshot('A', 21) }));
  await ui.enter('A');
  ui.openRail();
  await ui.settle();
  assert.equal(ui.railOpen(), true);
  const field = search(ui);
  type(ui, 'Harbour');
  field.emit('compositionstart');
  field.emit('keydown', { key: 'Escape', isComposing: true, keyCode: 229 });
  assert.equal(ui.railOpen(), true, 'the IME still owns Escape');
  assert.equal(field.value, 'Harbour');
  field.emit('compositionend');
  await ui.settle();
  choose(ui, 'entities');
  field.emit('keydown', { key: 'Escape' });
  assert.equal(ui.railOpen(), true);
  assert.equal(search(ui).value, '');
  assert.equal(filter(ui).value, 'all');
  assert.equal(ui.document.activeElement, field);
  field.emit('keydown', { key: 'Escape' });
  await ui.settle();
  assert.equal(ui.railOpen(), false);
  assert.equal(ui.requests.length, 1);
  assert.deepEqual(ui.writes, []);
});
