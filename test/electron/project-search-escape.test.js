'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const openMain = require('../support/atlas-reader-main.cjs');
const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');

const source = fs.readFileSync(path.join(process.cwd(), 'src/renderer/editor.js'), 'utf8');
const html = fs.readFileSync(path.join(process.cwd(), 'src/renderer/index.html'), 'utf8');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const load = file => import(pathToFileURL(path.resolve(file)).href);

function between(first, next) {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  assert.ok(start >= 0 && end > start, first);
  return source.slice(start, end);
}

function mountSyntheticDom(tabs) {
  // The exact renderer installs EventTarget listeners. The fixture supplies
  // only the DOM focus and default inputs that Chromium would normally own.
  class Element extends EventTarget {
    constructor(id, classNames = []) {
      super();
      this.id = id;
      this.hidden = false;
      this.children = [];
      this.dataset = {};
      this.value = '';
      const classes = new Set(classNames);
      this.classList = {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        contains: name => classes.has(name),
        toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
      };
    }
    get isConnected() { return this === body || !!this.parent?.isConnected; }
    get visible() {
      return this.isConnected && !this.hidden && (!this.parent || this.parent.visible)
        && (!this.classList.contains('editor-panel') || this.classList.contains('active'));
    }
    set innerHTML(value) {
      assert.equal(value, '');
      this.children = [];
    }
    append(...children) { for (const child of children) this.appendChild(child); }
    appendChild(child) {
      child.parent = this;
      this.children.push(child);
    }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    removeAttribute(key) { if (key === 'hidden') this.hidden = false; }
    setAttribute(key) { if (key === 'hidden') this.hidden = true; }
    closest(selector) {
      if (selector === '[data-left-tab]' && this.dataset.leftTab) return this;
      if (selector === '[data-left-rail-action]' && this.dataset.leftRailAction) return this;
      return null;
    }
    focus() { if (this.visible) document.activeElement = this; }
  }
  const body = new Element('body');
  const document = new EventTarget();
  document.activeElement = body;
  document.body = body;
  document.createElement = tag => new Element(tag);
  const modal = new Element('modal', ['modal']);
  modal.hidden = true;
  document.querySelector = selector => {
    assert.equal(selector, 'dialog[open], .modal:not([hidden])');
    return modal.hidden ? null : modal;
  };
  const sidebar = new Element('sidebar');
  const leftTabsHost = new Element('left-tabs');
  const leftRailHeader = new Element('left-rail-header');
  const searchOpener = new Element('rail-search-opener');
  searchOpener.dataset.leftRailAction = 'search';
  leftRailHeader.appendChild(searchOpener);
  const leftRailActionButtons = [searchOpener];
  const leftSearchPanel = new Element('left-search-panel');
  const leftSearchInput = new Element('search-input');
  const searchResultsElement = new Element('search-left-results');
  const mainContent = new Element('main-content', ['main-content--editor']);
  const editorPanel = new Element('editor-panel', ['editor-panel', 'active']);
  const editor = new Element('editor');
  const projectSearchWorkspace = new Element('project-search-workspace');
  const projectSearchResultsElement = new Element('search-results');
  const projectSearchStatusElement = new Element('search-status');
  leftSearchPanel.hidden = true;
  projectSearchWorkspace.hidden = true;
  searchResultsElement.hidden = true;
  const unrelated = new Element('outside-search');
  body.append(sidebar, mainContent, modal, unrelated);
  sidebar.append(leftRailHeader, leftTabsHost, leftSearchPanel, searchResultsElement);
  leftSearchPanel.append(leftSearchInput);
  mainContent.append(editorPanel, projectSearchWorkspace);
  editorPanel.append(editor);
  projectSearchWorkspace.append(projectSearchStatusElement, projectSearchResultsElement);
  const leftTabButtons = tabs.map(tab => {
    const button = new Element(tab + '-tab');
    button.dataset.leftTab = tab;
    leftTabsHost.appendChild(button);
    return button;
  });

  function keyboard(key, { isComposing = false } = {}) {
    const target = document.activeElement;
    const event = new Event('keydown', { cancelable: true, bubbles: true });
    Object.defineProperties(event, {
      key: { value: key }, code: { value: key }, target: { value: target }, isComposing: { value: isComposing },
    });
    document.dispatchEvent(event);
    if (!event.cancelBubble && leftTabsHost.contains(target)) leftTabsHost.dispatchEvent(event);
    return { target: target.id, prevented: event.defaultPrevented };
  }
  return {
    Element, document, mainContent, editorPanel, editor, sidebar, leftTabsHost, leftTabButtons, leftSearchPanel, leftSearchInput,
    searchResultsElement, projectSearchWorkspace, projectSearchResultsElement, projectSearchStatusElement,
    leftRailHeader, leftRailActionButtons, searchOpener, modal, unrelated, keyboard,
  };
}

function bookSnapshot(book) {
  return Object.fromEntries(fs.readdirSync(book, { recursive: true }).sort().map(relative => {
    const file = path.join(book, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isDirectory() ? null : [sha(fs.readFileSync(file)), stat.ino, stat.mtimeNs, stat.ctimeNs]];
  }));
}

async function createHarness({ host, projectId = 'fixture-book', documentId = 'fixture-scene', baseline = 'Маяк.' } = {}) {
  const { Schema } = require('@tiptap/pm/model');
  const { EditorState, TextSelection } = require('@tiptap/pm/state');
  const layout = await load('src/renderer/design-os/designOsShellController.mjs');
  const schema = new Schema({ nodes: {
    doc: { content: 'paragraph+' }, paragraph: { content: 'text*', group: 'block' }, text: {},
  } });
  let pm = EditorState.create({ doc: schema.node('doc', null, [schema.node('paragraph', null, schema.text(baseline))]) });
  const caret = 1 + Math.min(10, baseline.length);
  pm = pm.apply(pm.tr.setSelection(TextSelection.create(pm.doc, caret)));
  const draftText = () => pm.doc.textBetween(0, pm.doc.content.size, '\n');
  const selection = () => ({ from: pm.selection.from, to: pm.selection.to });
  const htmlStart = html.indexOf('data-left-tabs role="tablist"');
  const htmlEnd = html.indexOf('data-left-search-panel', htmlStart);
  assert.ok(htmlStart >= 0 && htmlEnd > htmlStart);
  const tabs = [...html.slice(htmlStart, htmlEnd).matchAll(/data-left-tab="([^"]+)"/gu)].map(match => match[1]);
  assert.deepEqual(tabs, ['project', 'outline', 'notes', 'search']);
  const dom = mountSyntheticDom(tabs);
  dom.mainContent.scrollTop = 144;
  dom.editor.scrollTop = 37;
  const frames = new Map(), timers = new Map();
  const signals = [], queries = [], focusCalls = [], priorityCalls = [], titleWrites = [];
  let now = 0, nextId = 0;
  const clear = id => timers.delete(id);
  const clock = {
    innerWidth: 1440,
    setTimeout(fn, delay) {
      timers.set(++nextId, { fn, delay, at: now + delay });
      return nextId;
    },
    clearTimeout: clear,
    electronAPI: {
      async invokeSaveLifecycleSignalBridge({ signalId, payload }) {
        const response = await host.invoke('ui:save-lifecycle-signal-bridge', signalId, structuredClone(payload));
        assert.equal(response.ok, true, JSON.stringify(response));
        return response;
      },
      async invokeWorkspaceQueryBridge({ queryId, payload }) {
        const response = await host.invoke('ui:workspace-query-bridge', queryId, structuredClone(payload));
        queries.push({ queryId, payload: structuredClone(payload), response });
        return response;
      },
    },
  };
  const pass = () => {};
  const ctx = vm.createContext({
    ...dom, Element: dom.Element, HTMLElement: dom.Element, HTMLInputElement: dom.Element, HTMLSelectElement: class {},
    window: clock, clearTimeout: clear,
    requestAnimationFrame(fn) { frames.set(++nextId, fn); return nextId; },
    cancelAnimationFrame: id => frames.delete(id),
    ...layout, spatialLayoutState: null, normalizeProjectId: value => value.trim(),
    currentProjectId: projectId, currentDocumentId: documentId, currentDocumentTitle: 'Начало',
    currentTreeContentPublicationId: 'first-publication', currentLeftTab: 'project',
    isTiptapMode: true, isMac: true, isLinkDialogOpen: () => false, leftRailOverlayOpen: false, rightRailOverlayOpen: false,
    fullEnvironmentComposing: false, legacyCompositionActive: false, configuratorPanel: null,
    flowModeState: { active: false }, emptyState: null, metaPanel: null, notesWorkspace: null,
    outlineListElement: null, notesLeftListElement: null, treeContainer: null,
    leftRailProjectControls: null, leftRailSummary: null, projectSearchScopeSelect: null,
    projectSearchCaseCheckbox: null, projectSearchWholeWordCheckbox: null,
    getNavigatorSelectionDescriptor: () => ({ selectedIds: [], activeDocumentId: documentId, focusedId: '' }),
    PROJECT_SEARCH_QUERY_ID: 'query.projectSearch', WORKSPACE_QUERY_ID_SET: new Set(['query.projectSearch']),
    localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false, autoSaveTimerId: null, plainTextBuffer: baseline,
    centralSheetStripPendingStructuralInput: false, nowMs: () => now, getPlainText: draftText,
    statusElement: { textContent: 'Готово', style: { visibility: '' } },
    initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    syncPlainTextBufferFromEditorDom() {
      ctx.plainTextBuffer = draftText();
      host.editor = { ...host.editor, content: draftText(), plainText: draftText(), generation: ctx.localEditGeneration + 1 };
    },
    scheduleIncrementalInputDomSync: pass, scheduleDeferredHotpathRender: pass, scheduleDeferredPaginationRefresh: pass,
    scheduleCentralSheetStripProofRefresh: pass, scheduleCentralSheetStripPostStructuralRefresh: pass, recordWriterRuntimeBudget: pass,
    hideManualMapPlanWorkspace: pass, hideWriterHomeSurface: pass, hideAuthoringSurfacesSurface: pass, hideNotesWorkspace: pass,
    showAuthoringSurfacesSurface: pass, updateMetaVisibility: pass, noteFullEnvironmentFormChanged: pass,
    syncVisibleAuthoringSurfacesSurface: pass, updateSaveStateText: pass, updatePerfHintText: pass,
    updateInspectorSnapshot: pass, scheduleWordCountRefresh: pass,
    setConfiguratorOpen(open) { priorityCalls.push(['configurator', open]); ctx.configuratorPanel.hidden = !open; },
    setLeftRailOverlayOpen(open) { priorityCalls.push(['left-overlay', open]); ctx.leftRailOverlayOpen = open; },
    setRightRailOverlayOpen(open) { priorityCalls.push(['right-overlay', open]); ctx.rightRailOverlayOpen = open; },
    primaryTiptapEditor: { view: { dom: dom.editor, focus() { focusCalls.push('view'); dom.editor.focus(); } } },
    focusTiptapSurface(position) {
      focusCalls.push(position);
      ctx.requestAnimationFrame(() => dom.editor.focus());
    },
    positionCaretForCurrentText() { pm = pm.apply(pm.tr.setSelection(TextSelection.atEnd(pm.doc))); },
    getActiveDocumentTitleStorageKey: () => 'title',
    localStorage: { setItem(...args) { titleWrites.push(args); } },
  });
  vm.runInContext([
    between('const SPATIAL_LAYOUT_VERSION =', 'const SAFE_RESET_BASELINE_THEME'),
    between('let projectSearchState = {', 'let sceneHistoryState ='),
    between('const AUTO_SAVE_DELAY =', '\n'),
    between('function getSpatialLayoutViewportWidth(', 'function clampSpatialSidebarWidth('),
    between('function showProjectSearchWorkspace(', 'function showManualMapPlanWorkspace('),
    between('function normalizeProjectSearchReadModel(', 'function getProjectSearchResultById('),
    between('function applyLeftTab(', 'function ensureCommandsOpenerInRightInspectorSurface('),
    between('function showEditorPanelFor(', 'function collapseSelection('),
    between('function focusEditorSurface(', 'function normalizeProjectId('),
    between('async function invokeWorkspaceQueryBridge(', 'function resolveSceneFromImportResult('),
    between('function updateStatusText(', 'function presentPeriodicBackupStatus('),
    between('function scheduleAutoSave(', 'function normalizeFontWeightPreset('),
    between('function handleTiptapDocumentUpdate(', 'if (isTiptapMode) {\n  editor.addEventListener('),
    between("if (leftRailHeader) {\n  leftRailHeader.addEventListener('click'", 'if (notesCaptureForm) {'),
    between("if (leftSearchInput) {\n  leftSearchInput.addEventListener('input',", "projectSearchScopeSelect?.addEventListener('change'"),
    between("document.addEventListener('keydown', (event) => {\n  if (isLinkDialogOpen())",
      "document.addEventListener('selectionchange', syncAlignmentButtonsToSelection);"),
  ].join('\n'), ctx);
  assert.equal(ctx.getSpatialLayoutConstraintsForViewport().leftRailMode, 'docked');
  const sendSignal = ctx.invokeSaveLifecycleSignalBridge;
  ctx.invokeSaveLifecycleSignalBridge = (signal, payload) => {
    const settled = sendSignal(signal, payload);
    signals.push({ signal, payload: structuredClone(payload), settled });
    return settled;
  };
  return {
    dom, ctx, signals, queries, focusCalls, priorityCalls, titleWrites,
    get autosavePending() { return [...timers.values()].some(timer => timer.at > now && timer.delay === 600); },
    paint() {
      for (const [id, fn] of [...frames]) if (frames.delete(id)) fn();
    },
    async waitForSearch() {
      now = 120;
      for (const [id, timer] of [...timers].filter(([, timer]) => timer.at <= now)) {
        if (timers.delete(id)) timer.fn();
      }
      const deadline = Date.now() + 3500;
      while (queries.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(queries.length, 1);
      await new Promise(resolve => setImmediate(resolve));
      return queries[0];
    },
    openSearch() {
      dom.leftTabButtons[0].focus();
      assert.deepEqual(dom.keyboard('End'), { target: 'project-tab', prevented: true });
      assert.equal(dom.projectSearchWorkspace.hidden, false);
      assert.equal(dom.editor.visible, false);
    },
    capture() {
      return {
        projectId: ctx.currentProjectId, documentId: ctx.currentDocumentId, publicationId: ctx.currentTreeContentPublicationId,
        title: ctx.currentDocumentTitle, generation: ctx.localEditGeneration, acked: ctx.lastAckedGeneration, dirty: ctx.localDirty,
        text: draftText(), selection: selection(), editorScroll: dom.editor.scrollTop, mainScroll: dom.mainContent.scrollTop,
      };
    },
    type(value) {
      const target = dom.document.activeElement;
      assert.ok(target.visible);
      if (target === dom.editor) {
        pm = pm.apply(pm.tr.insertText(value));
        ctx.handleTiptapDocumentUpdate();
      } else if (target === dom.leftSearchInput) {
        target.value += value;
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        assert.fail('Unexpected typing target: ' + target.id);
      }
      return target.id;
    },
  };
}

test('partial project search tells the truth in both areas and preserves the current result', async () => {
  const dom = mountSyntheticDom(['project', 'search']);
  const projectId = 'synthetic-limit-book';
  const documentId = 'synthetic-limit-scene';
  const needle = 'BOUNDARY_NEEDLE';
  const sourceHash = 'a'.repeat(64);
  const hit = {
    id: 'inside-hit',
    source: { type: 'document', kind: 'scene', field: 'body', title: 'Начало', nodeId: documentId, contentHash: sourceHash },
    preview: { text: needle, matchText: needle, from: 262129, to: 262144 },
  };
  const reply = (results, sourceTextTruncated = false, truncated = false) => ({
    ok: true, schemaVersion: 'project-search-read-model.v1', projectId,
    state: results.length ? 'ready' : 'no-results',
    results, counts: { total: results.length, returned: results.length, sources: 1 },
    sourceTextTruncated, truncated,
  });
  const late = Promise.withResolvers();
  const replies = new Map([
    ['outside', reply([], true)],
    ['inside', reply([hit], true)],
    ['complete', reply([])],
    ['limited', reply([hit], false, true)],
    ['late', late.promise],
  ]);
  const ctx = vm.createContext({
    ...dom, currentProjectId: projectId, currentDocumentId: documentId,
    projectSearchScopeSelect: null, projectSearchCaseCheckbox: null, projectSearchWholeWordCheckbox: null,
    HTMLInputElement: dom.Element, HTMLSelectElement: dom.Element,
    getNavigatorSelectionDescriptor: () => ({ activeDocumentId: documentId }),
    PROJECT_SEARCH_QUERY_ID: 'query.projectSearch',
    invokeWorkspaceQueryBridge(queryId, payload) {
      assert.equal(queryId, 'query.projectSearch');
      assert.equal(payload.projectId, projectId);
      assert.equal(payload.activeNodeId, documentId);
      assert.ok(replies.has(payload.query), payload.query);
      return replies.get(payload.query);
    },
  });
  vm.runInContext([
    between('let projectSearchState = {', 'let sceneHistoryState ='),
    between('function normalizeProjectSearchReadModel(', 'function scheduleProjectSearchResults('),
    between('function getReplaceableProjectSearchResults(', 'async function replaceVisibleProjectSearchResults('),
  ].join('\n'), ctx);
  const textOf = node => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join('\n');
  const read = () => ({
    left: textOf(dom.searchResultsElement),
    center: textOf(dom.projectSearchResultsElement),
    status: dom.projectSearchStatusElement.textContent,
  });
  const refresh = query => {
    dom.leftSearchInput.value = query;
    return ctx.refreshProjectSearchResults(query);
  };
  const partialMessage = /поиск выполнен не по всему тексту/iu;

  await refresh('outside');
  const partialEmpty = read();
  for (const text of Object.values(partialEmpty)) assert.match(text, partialMessage);
  assert.match(partialEmpty.center, /в проверенной части/iu);

  await refresh('inside');
  const partialHit = read();
  for (const text of Object.values(partialHit)) assert.match(text, partialMessage);
  assert.match(partialHit.left, /BOUNDARY_NEEDLE/u);
  assert.match(partialHit.center, /1 из 1 совпадений/u);
  const eligible = ctx.getReplaceableProjectSearchResults();
  assert.equal(eligible.length, 1);
  const replace = ctx.buildReplaceMassResultPayload(eligible[0]);
  assert.equal(replace.searchResultId, hit.id);
  assert.equal(replace.source.nodeId, documentId);
  assert.equal(replace.source.contentHash, sourceHash);
  assert.equal(replace.expectedText, needle);
  assert.deepEqual([replace.range.from, replace.range.to], [262129, 262144]);

  const older = refresh('late');
  await refresh('complete');
  const complete = read();
  assert.deepEqual(complete, {
    left: 'Нет совпадений',
    center: 'Совпадений нет. Проект не изменялся.',
    status: '0 совпадений',
  });
  late.resolve(reply([], true));
  await older;
  assert.deepEqual(read(), complete);

  await refresh('limited');
  const limited = read();
  assert.equal(limited.status, 'Показан лимит');
  for (const text of Object.values(limited)) assert.doesNotMatch(text, partialMessage);
});

test('Escape returns to the same dirty scene, restores current focus, and the next key edits that draft', async t => {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const command = async (name, payload) => {
    const result = await host.invoke('ui:command-bridge', 'cmd.project.' + name, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  };
  const projectName = 'Synthetic Search Focus';
  const baseline = 'На берегу стоит маяк. Окно ещё светится.';
  const { projectId, documentId, created } = await command('lifecycle.create', { projectName });
  assert.equal(created, true);
  const { nodePath: scene, nodeId } = await host.main.resolveProjectTreeNodeIdentity(documentId, projectId);
  assert.equal(nodeId, documentId);
  assert.equal(host.editor.documentId, documentId);
  const ackGenerations = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, payload) => {
    if (channel === 'set-dirty' && payload.ack) ackGenerations.push([payload.ack.kind, payload.ack.savedGeneration]);
    return send(channel, payload);
  };
  host.editor = { ...host.editor, content: baseline, plainText: baseline, generation: 1 };
  const setupDirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 1 });
  assert.equal(setupDirty.ok, true, JSON.stringify(setupDirty));
  await command('save', {});
  assert.deepEqual(ackGenerations, [['SAVED', 1]]);
  const markerFile = commitPathFor(scene);
  const committed = fs.readFileSync(markerFile);
  const marker = JSON.parse(committed);
  assert.equal(marker.revision, 1);
  assert.equal(marker.sceneDigest, sha(baseline));
  const book = path.join(host.documents, 'craftsman', projectName);
  const h = await createHarness({ host, projectId, documentId, baseline });
  const { dom, signals } = h;
  dom.editor.focus();
  assert.equal(h.type('Черновик 🪶: '), 'editor');
  await signals[0].settled;
  const original = h.capture();
  assert.equal(original.generation, 2);
  assert.equal(original.dirty, true);
  assert.deepEqual(original.selection, { from: 24, to: 24 });
  const before = bookSnapshot(book);
  h.openSearch();
  h.paint();
  assert.equal(dom.document.activeElement, dom.leftSearchInput);
  h.type('маяк');
  const result = await h.waitForSearch();
  assert.equal(result.queryId, 'query.projectSearch');
  assert.equal(result.payload.projectId, projectId);
  assert.equal(result.payload.activeNodeId, documentId);
  assert.equal(result.response.ok, true, JSON.stringify(result.response));
  assert.ok(result.response.results?.some(row => row.source.nodeId === documentId && row.preview.matchText === 'маяк'));
  assert.deepEqual(h.capture(), original);

  const escape = dom.keyboard('Escape');
  const returned = {
    focus: dom.document.activeElement.id, visible: dom.editor.visible,
    searchHidden: dom.projectSearchWorkspace.hidden, fieldHidden: dom.leftSearchPanel.hidden,
  };
  assert.deepEqual(h.capture(), original);
  h.paint();
  const typedTarget = h.type('Ж');
  await Promise.all(signals.map(row => row.settled));
  assert.deepEqual(bookSnapshot(book), before);
  assert.deepEqual(fs.readFileSync(scene), Buffer.from(baseline));
  assert.deepEqual(fs.readFileSync(markerFile), committed);
  assert.equal(fs.existsSync(journalPathFor(marker.manifestPath)), false);
  assert.deepEqual(ackGenerations, [['SAVED', 1]]);
  assert.equal(h.autosavePending, true);

  const after = h.capture();
  t.diagnostic(JSON.stringify({
    route: { escape, returned, typedTarget, focusCalls: h.focusCalls, query: result.payload.query },
    original: { generation: original.generation, selection: original.selection, draftHash: sha(original.text) },
    after: { generation: after.generation, selection: after.selection, draftHash: sha(after.text), search: dom.leftSearchInput.value },
    persisted: { scene: marker.sceneDigest, marker: sha(committed), ackGenerations },
  }));
  assert.deepEqual({ escape, returned, typedTarget }, {
    escape: { target: 'search-input', prevented: true },
    returned: { focus: 'editor', visible: true, searchHidden: true, fieldHidden: true },
    typedTarget: 'editor',
  });
  assert.deepEqual(h.focusCalls, ['view']);
  assert.deepEqual(h.titleWrites, []);
  assert.deepEqual(signals.map(row => [row.signal, row.payload.generation]), [
    ['signal.localDirty.set', 2], ['signal.localDirty.set', 3],
  ]);
  assert.deepEqual(after, {
    ...original, generation: 3,
    text: original.text.slice(0, original.selection.from - 1) + 'Ж' + original.text.slice(original.selection.to - 1),
    selection: { from: original.selection.from + 1, to: original.selection.to + 1 },
  });
  assert.equal(dom.leftSearchInput.value, 'маяк');
});

test('Search leaves Escape with IME, dialog, overlay, unrelated focus, Flow, or an uncompleted jump', async () => {
  const h = await createHarness();
  const { dom, ctx } = h;
  h.openSearch();
  h.paint();
  const remains = (options) => {
    const result = dom.keyboard('Escape', options);
    assert.equal(result.prevented, false);
    assert.equal(dom.projectSearchWorkspace.hidden, false);
  };
  remains({ isComposing: true });
  ctx.fullEnvironmentComposing = true;
  remains();
  ctx.fullEnvironmentComposing = false;
  ctx.legacyCompositionActive = true;
  remains();
  ctx.legacyCompositionActive = false;
  ctx.window.innerWidth = 800;
  assert.equal(ctx.getSpatialLayoutConstraintsForViewport().leftRailMode, 'overlay');
  remains();
  ctx.window.innerWidth = 1440;
  dom.modal.hidden = false;
  remains();
  dom.modal.hidden = true;
  ctx.isLinkDialogOpen = () => true;
  remains();
  ctx.isLinkDialogOpen = () => false;
  ctx.flowModeState = { active: true };
  remains();
  ctx.flowModeState = { active: false };
  ctx.currentDocumentId = '';
  remains();
  ctx.currentDocumentId = 'fixture-scene';
  vm.runInContext('pendingProjectSearchJump = {};', ctx);
  remains();
  vm.runInContext('pendingProjectSearchJump = null;', ctx);
  dom.unrelated.focus();
  remains();
  dom.leftSearchInput.focus();
  ctx.configuratorPanel = { hidden: false };
  assert.equal(dom.keyboard('Escape').prevented, true);
  ctx.leftRailOverlayOpen = true;
  assert.equal(dom.keyboard('Escape').prevented, true);
  ctx.rightRailOverlayOpen = true;
  assert.equal(dom.keyboard('Escape').prevented, true);
  assert.equal(dom.projectSearchWorkspace.hidden, false);
  assert.deepEqual(h.priorityCalls, [['configurator', false], ['left-overlay', false], ['right-overlay', false]]);
  assert.deepEqual(h.focusCalls, []);
});

test('queued search autofocus cannot win after Escape or a changed publication or focus', async () => {
  const h = await createHarness();
  const { dom, ctx } = h;
  ctx.isTiptapMode = false;
  const original = h.capture();
  h.openSearch();
  assert.equal(dom.document.activeElement.id, 'search-tab');
  assert.equal(dom.keyboard('Escape').prevented, true);
  assert.equal(dom.document.activeElement, dom.editor);
  dom.unrelated.focus();
  h.paint();
  assert.equal(dom.document.activeElement, dom.unrelated);
  assert.deepEqual(h.capture(), original);
  h.openSearch();
  ctx.currentTreeContentPublicationId = 'new-publication';
  h.paint();
  assert.equal(dom.document.activeElement.id, 'search-tab');
  dom.searchOpener.focus();
  const click = new Event('click', { cancelable: true });
  Object.defineProperty(click, 'target', { value: dom.searchOpener });
  dom.leftRailHeader.dispatchEvent(click);
  assert.equal(dom.projectSearchWorkspace.hidden, false);
  dom.unrelated.focus();
  h.paint();
  assert.equal(dom.document.activeElement, dom.unrelated);
});
