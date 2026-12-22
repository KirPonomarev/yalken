'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));

const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));
const source = fs.readFileSync('src/renderer/editor.js', 'utf8');
function implementation(name) {
  const block = source.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'));
  assert.ok(block, name);
  return block[0];
}

// Model only the temporal host. Geometry, scrolling and native button defaults
// require a browser. The route and its publication checks are production code.
function mount(projection) {
  const document = { activeElement: null };
  const walk = node => [node, ...node.children.flatMap(walk)];
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.events = {};
      this.style = { setProperty(name, value) { this[name] = value; } };
    }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); return child; }
    set innerHTML(value) { assert.equal(value, ''); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return name === 'tabindex' ? String(this.tabIndex) : this.attributes[name]; }
    addEventListener(name, fn) { this.events[name] = fn; }
    contains(node) { return walk(this).includes(node); }
    matches(selector) {
      if (selector === ':focus-visible') return this === document.activeElement;
      if (selector === 'button[data-atlas-temporal-scene-id]') return this.tag === 'button' && 'atlasTemporalSceneId' in this.dataset;
      return selector === '[data-atlas-temporal-event]' && 'atlasTemporalEvent' in this.dataset;
    }
    closest(selector) { return this.matches(selector) ? this : null; }
    querySelectorAll(selector) { return this.children.flatMap(walk).filter(el => el.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; this.events.focus?.(); }
    scrollIntoView() { this.revealed = true; }
  }
  document.createElement = tag => new Element(tag);
  const host = new Element('div');
  const opened = [], status = [];
  const noop = () => {};
  const scope = vm.createContext({
    Element, HTMLElement: Element, HTMLButtonElement: Element, HTMLInputElement: Element, document,
    atlasTemporalLayoutHost: host, atlasTemporalLayoutShell: null, atlasTemporalLayoutKeyboardBound: false,
    atlasTemporalLayoutExplicitOpen: true, atlasTemporalLayoutState: projection, atlasTemporalLayoutOpening: false,
    currentRightTab: 'atlas', currentProjectId: projection.projectId, atlasTemporalLayoutPublication: () => true,
    localDirty: false, localEditGeneration: 3, lastAckedGeneration: 3,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    isAtlasSurfaceActive: surface => surface === 'temporal',
    applyAtlasResolvedSurfaceBinding: noop, appendAtlasOverviewMetric: noop, appendAtlasTemporalSceneTime: noop,
    appendAtlasTemporalAuthorControls: noop, updateStatusText: message => status.push(message),
    EXTRA_COMMAND_IDS: { PROJECT_DOCUMENT_OPEN: 'cmd.project.document.open' },
    isNavigatorContextCommandAvailable: id => id === 'cmd.project.document.open',
    treeRoot: projection.layoutPacket.events.map(e => e.sceneId),
    treeMutationProjection: { projectId: projection.projectId, treeRevision: 7 },
    findTreeNodeById: (tree, id) => tree.find(node => node === id),
    getEffectiveDocumentId: node => node, getEffectiveDocumentKind: () => 'scene',
    openDocumentNode: async id => { opened.push(id); return true; },
  });
  const names = ['appendAtlasOverviewSection', 'normalizeAtlasTemporalLayout', 'focusAtlasTemporalEvent',
    'openAtlasTemporalLayoutScene', 'handleAtlasTemporalLayoutKeydown', 'handleAtlasTemporalLayoutClick',
    'handleAtlasTemporalLayoutInput', 'bindAtlasTemporalLayoutKeyboardNavigation',
    'appendAtlasTemporalLayoutList', 'renderAtlasTemporalLayoutState'];
  vm.runInContext(names.map(implementation).join('\n'), scope);
  scope.renderAtlasTemporalLayoutState();
  const chart = host.querySelectorAll('[data-atlas-temporal-event]');
  const rows = walk(host).filter(node => node.className === 'right-rail-atlas-temporal-list-row');
  const key = (key, extra = {}) => {
    let prevented = false;
    host.events.keydown({ key, target: document.activeElement, preventDefault() { prevented = true; }, ...extra });
    return prevented;
  };
  return { chart, rows, scope, document, host, key, opened, status };
}

async function readBook(t) {
  const main = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(main.root, { recursive: true, force: true }));
  await main.startup.ready;
  const caller = main.event();
  caller.sender.mainFrame = caller.senderFrame;
  const request = async (id, payload) => {
    const query = id.startsWith('query.');
    const channel = query ? 'ui:workspace-query-bridge' : 'ui:command-bridge';
    const reply = await main.handlers.get(channel)(caller, createEnvelope(channel, id, payload));
    assert.equal(reply.ok, true, JSON.stringify({ id, error: reply.error }));
    return query ? reply : reply.value;
  };
  const { projectId, documentId } = await request('cmd.project.lifecycle.create', { projectName: 'Harbour lights' });
  const tree = await request('query.projectTree', { tab: 'roman' });
  const walk = node => [node, ...(node.children || []).flatMap(walk)];
  const parentNodeId = walk(tree.root).find(node => node.children?.some(child => child.nodeId === documentId)).nodeId;
  const ids = [documentId];
  for (const name of ['Arrival', 'Return', 'Farewell']) {
    const { nodeId } = await request('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    ids.push(nodeId);
  }
  const exact = dayIndex => {
    const point = { pointKind: 'ordinalDay', dayIndex };
    return { rangeKind: 'exact', start: point, end: { ...point } };
  };
  const days = [1000, 1, 0, 1];
  for (const [i, sceneId] of ids.entries()) {
    await request('atlas.sceneTemporalAnchor.set', { editorMode: 'tiptap', projectId, sceneId,
      anchorId: 'harbour-' + i, storyRange: exact(days[i]), narrativeRange: exact(i) });
  }
  const files = await Promise.all(ids.map(id => main.main.resolveProjectTreeNodeIdentity(id, projectId)));
  const bytes = () => [files[0].manifestPath, ...files.map(f => f.nodePath)].map(f => fs.readFileSync(f));
  const before = bytes();
  const { atlasTemporalLayout: model } = await request('query.atlasTemporalLayout',
    { projectId, explicitOpen: true, sceneLimit: 48, segmentLimit: 32, sliderValue: 1 });
  assert.deepEqual(bytes(), before);
  return { model, ids };
}

test('timeline keeps Main coordinates, sequence and scene identity for ties and rounding collisions', async t => {
  const { model, ids } = await readBook(t);
  const expected = [ids[2], ids[1], ids[3], ids[0]];
  assert.deepEqual(model.layoutPacket.events.map(e => e.timeValue), [0, 1, 1, 1000]);
  assert.deepEqual(model.layoutPacket.events.map(e => e.sceneId), expected);
  assert.deepEqual(model.listParity.rows.map(e => e.sceneId), expected);
  const before = structuredClone(model);
  const { chart, rows, scope, opened } = mount(model);
  assert.deepEqual(chart.map(e => e.style['--atlas-temporal-x']), ['0%', '0%', '0%', '100%']);
  assert.deepEqual(chart.map(e => e.textContent), ['3', '2', '4', '1']);
  for (const buttons of [chart, rows]) {
    assert.deepEqual(buttons.map(b => b.dataset.atlasTemporalSceneId), expected);
    for (const [i, button] of buttons.entries()) {
      assert.equal(await scope.openAtlasTemporalLayoutScene(button), true);
      assert.equal(opened.at(-1), expected[i]);
    }
  }
  assert.deepEqual(opened, [...expected, ...expected]);
  assert.deepEqual(model, before);
});

function collisions(total) {
  const events = Array.from({ length: Math.min(48, total) }, (_, i) => {
    const sceneId = 'tree-node-' + (i + 1).toString(16).padStart(32, '0');
    return { sceneId, eventId: 'atlas-temporal-event:' + sceneId, focusIndex: i, sceneOrdinal: i,
      timeValue: 1, xPercent: 0, sceneTitle: 'Линия берега '.repeat(8), storyLabel: 'day 1',
      ariaLabel: 'Линия берега, day 1', selected: false };
  });
  return { state: total ? 'ready' : 'empty', projectId: 'harbour', layoutPacket: { events },
    summary: { sceneCount: total, layoutHash: 'layout', sourceHash: 'saved' },
    listParity: { rows: structuredClone(events), equivalentToTimeline: true, omittedRowCount: total - events.length },
    largeProjectBudgetProof: { clippingHonest: total > events.length, visibleSceneCount: events.length, totalSceneCount: total } };
}

for (const size of [0, 1, 2, 48, 49]) {
  test('timeline distinguishes repeated titles without inventing clipped scenes at size ' + size, () => {
    const model = collisions(size);
    const { chart, rows, host } = mount(model);
    assert.equal(chart.length, Math.min(48, size));
    assert.deepEqual(rows.map(b => b.dataset.atlasTemporalSceneId), chart.map(b => b.dataset.atlasTemporalSceneId));
    assert.equal(new Set(chart.map(b => b.getAttribute('aria-label'))).size, chart.length);
    // An equal time must retain a single x coordinate, but each target needs a separate track.
    assert.equal(new Set(chart.map(b => b.style['--atlas-temporal-marker-row'])).size, chart.length);
    assert.ok(chart.every(b => b.style['--atlas-temporal-x'] === '0%'));
    for (const [i, b] of chart.entries()) {
      const number = String(i + 1);
      assert.equal(b.textContent, number);
      assert.equal(b.getAttribute('aria-label').match(/[0-9]+/)?.[0], number);
      assert.equal(rows[i].children[0].textContent.match(/[0-9]+/)?.[0], number);
      assert.ok(rows[i].children[0].textContent.endsWith(model.listParity.rows[i].sceneTitle));
      assert.ok(rows[i].children[1].textContent.includes('day 1'));
    }
    if (size === 49) {
      const text = node => [node.textContent, ...node.children.map(text)].join(' ');
      assert.match(text(host), /1 additional timeline rows/);
      assert.match(text(host), /48\/49 scenes/);
    }
  });
}

test('timeline keyboard follows actual focus, opens once, and ignores modified or composing navigation', async () => {
  const { chart, key, document, opened } = mount(collisions(48));
  chart[34].focus();
  for (const modifier of ['altKey', 'ctrlKey', 'shiftKey', 'metaKey', 'isComposing', 'defaultPrevented']) {
    assert.equal(key('ArrowRight', { [modifier]: true }), false);
  }
  for (const [press, index] of [['ArrowRight', 35], ['End', 47], ['ArrowRight', 47], ['Home', 0], ['ArrowLeft', 0]]) {
    assert.equal(key(press), true);
    assert.equal(document.activeElement, chart[index]);
    assert.deepEqual(chart.filter(b => b.tabIndex === 0), [chart[index]]);
  }
  assert.equal(key('Tab'), false);
  for (const press of ['Enter', ' ']) {
    key(press, { repeat: true });
    key(press);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(opened, Array(2).fill(chart[0].dataset.atlasTemporalSceneId));
});

test('timeline refuses stale, dirty, detached and unavailable activation, including pending tree reads', async () => {
  const { chart, rows, scope, opened } = mount(collisions(2));
  for (const change of [{ localDirty: true }, { localEditGeneration: 4 }, { currentProjectId: 'away' },
    { atlasTemporalLayoutPublication: () => false }, { isNavigatorContextCommandAvailable: () => false }]) {
    const name = Object.keys(change)[0], old = scope[name];
    Object.assign(scope, change);
    for (const el of [chart[1], rows[1]]) assert.equal(await scope.openAtlasTemporalLayoutScene(el), false);
    scope[name] = old;
  }
  const original = scope.treeRoot;
  scope.treeRoot = [];
  scope.PROJECT_TREE_QUERY_ID = 'query.projectTree';
  let release;
  scope.invokeWorkspaceQueryBridge = () => new Promise(resolve => { release = resolve; });
  const pending = scope.openAtlasTemporalLayoutScene(chart[1]);
  scope.treeMutationProjection.treeRevision++;
  release({ ok: true, projectId: 'harbour', treeRevision: 7, root: original });
  assert.equal(await pending, false);
  scope.treeRoot = original;
  scope.renderAtlasTemporalLayoutState();
  assert.equal(await scope.openAtlasTemporalLayoutScene(rows[0]), false);
  assert.deepEqual(opened, []);
});
