'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
function section(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}

function ledger(query) {
  const calls = [];
  class Element extends EventTarget {
    children = [];
    dataset = {};
    set innerHTML(html) { assert.equal(html, ''); this.children = []; }
    appendChild(n) { this.children.push(n); }
    append(...items) { this.children.push(...items); }
    setAttribute(k, v) { this[k] = v; }
    contains(node) { return this === node || this.children.some(n => n.contains(node)); }
    get isConnected() { return host.contains(this); }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    querySelector() { return null; }
    focus() { document.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
  }
  const host = new Element();
  const document = { createElement: () => new Element(), activeElement: null };
  const ctx = vm.createContext({
    document, HTMLElement: Element, currentRightTab: 'atlas', currentAtlasSurface: 'continuity',
    currentProjectId: 'A', currentDocumentId: 'scene', currentDocumentKind: 'scene',
    atlasContinuityRequestEpoch: 0, atlasContinuityLedgerExplicitOpen: true,
    atlasContinuityLedgerState: {}, atlasContinuityAuthorDraft: { entityId: 'ada', value: 'draft' },
    atlasContinuityLedgerHost: host, atlasContinuityLedgerShell: null,
    atlasPublicationEpoch: 1, atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    currentTreeContentPublicationId: 'edition', localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: 'query.atlasContinuityLedgerSurface',
    invokeWorkspaceQueryBridge(id, request) {
      calls.push({ id, request: structuredClone(request) });
      return query(id, request);
    },
    isAtlasSurfaceActive: surface => ctx.currentAtlasSurface === surface,
    currentAtlasKnowledgeFragmentScope: () => null, currentAtlasStoryClockFragmentScope: () => null,
    currentAtlasCausalFragmentScope: () => null, isAtlasSelectedKnowledgeCurrent: () => false,
    applyAtlasResolvedSurfaceBinding() {}, appendAtlasWseView() {}, appendAtlasWseThreadsExplanation() {},
    appendAtlasWseRevisionTimeObject() {}, appendAtlasWseSeriesMultiLayer() {}, appendAtlasWseClaims() {},
    appendPulseHistory() {}, appendAtlasContinuityAuthorControls() {}, appendAtlasSelectedPromises() {},
    appendAtlasContinuityLedgerRows() {},
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function captureAtlasPublication(', 'function manualMapNumber('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function normalizeAtlasContinuityLedgerSurface(', 'function invalidateAtlasSelectedPromises('),
    section('function renderAtlasContinuityLedgerState(', 'function normalizeAtlasReportsSavedQueries('),
  ].join('\n'), ctx);
  return { ctx, calls, document, host,
    read: () => ctx.refreshAtlasContinuityLedgerSurface(),
    label: () => host.all().map(n => n.textContent).filter(Boolean).join(' '),
    retry: () => host.all().find(n => n.dataset.atlasContinuityRetry),
  };
}

function reply(projectId, hash, state = 'ready') {
  return { ok: true, atlasContinuityLedgerSurface: {
    state, projectId, summary: { surfaceHash: hash, findingCount: 17 }, rows: [],
  } };
}

function pending() {
  let resolve, reject;
  const result = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { result, resolve, reject };
}

test('a new ledger does not inherit findings while loading or after a rejected read, retry is explicit', async () => {
  const b = pending();
  const ui = ledger((_, request) => request.projectId === 'A' ? Promise.resolve(reply('A', 'aa111111')) : b.result);
  await ui.read();
  assert.match(ui.label(), /aa111111 17 findings/);
  ui.ctx.currentProjectId = 'B';
  ui.ctx.atlasPublicationEpoch++;
  ui.ctx.renderAtlasContinuityLedgerState();
  assert.doesNotMatch(ui.label(), /aa111111|findings/);
  const reading = ui.read();
  assert.match(ui.label(), /Загружаем/);
  assert.doesNotMatch(ui.label(), /aa111111|findings/);
  assert.equal(ui.retry(), undefined);
  b.reject(new Error('synthetic untrusted message'));
  await reading;
  assert.equal(ui.host.dataset.atlasContinuityLedgerStatus, 'unavailable');
  assert.doesNotMatch(ui.label(), /aa111111|findings|synthetic|Загружаем/);
  const retry = ui.retry();
  assert.equal(retry.type, 'button');
  assert.equal(ui.calls.length, 2);
  const recovered = pending();
  ui.ctx.invokeWorkspaceQueryBridge = (id, payload) => {
    ui.calls.push({ id, request: structuredClone(payload) });
    return recovered.result;
  };
  retry.focus();
  retry.click();
  retry.click();
  assert.equal(ui.calls.length, 3);
  assert.deepEqual(ui.calls[2], ui.calls[1]);
  assert.equal(ui.document.activeElement.role, 'status');
  const field = { value: 'editing the scene' };
  ui.document.activeElement = field;
  recovered.resolve(reply('B', 'bb222222', 'degraded'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.document.activeElement, field);
  assert.equal(ui.ctx.atlasContinuityAuthorDraft.value, 'draft');
  assert.match(ui.label(), /bb222222/);
  assert.equal(ui.retry(), undefined);
});

test('older success or rejection cannot replace a new project or reopened ledger', async () => {
  const first = pending(), second = pending(), current = pending();
  const queue = [first, second, current];
  const ui = ledger(() => queue.shift().result);
  const a = ui.read();
  ui.ctx.atlasPublicationEpoch++;
  ui.ctx.currentProjectId = 'B';
  const b = ui.read();
  ui.ctx.atlasContinuityLedgerExplicitOpen = false;
  ui.ctx.atlasContinuityRequestEpoch++;
  ui.ctx.renderAtlasContinuityLedgerState();
  ui.ctx.currentProjectId = 'A';
  ui.ctx.atlasPublicationEpoch++;
  ui.ctx.atlasContinuityLedgerExplicitOpen = true;
  const again = ui.read();
  current.resolve(reply('A', 'fresh000'));
  await again;
  first.resolve(reply('A', 'retired1'));
  second.reject(new Error('retired2'));
  await Promise.all([a, b]);
  assert.match(ui.label(), /fresh000/);
  assert.doesNotMatch(ui.label(), /retired/);
  assert.equal(ui.retry(), undefined);
  assert.equal(ui.calls.length, 3);
});

test('only the active pending owner can offer recovery after an edit or scope change', async () => {
  for (const change of [
    ctx => { ctx.atlasContinuityRequestEpoch++; ctx.localEditGeneration++; ctx.localDirty = true; },
    ctx => { ctx.currentDocumentId = 'other'; },
    ctx => { ctx.atlasContinuityAuthorDraft.entityId = 'boris'; },
    ctx => { ctx.currentTreeContentPublicationId = 'other'; },
  ]) {
    const gate = pending();
    const ui = ledger(() => gate.result);
    const work = ui.read();
    change(ui.ctx);
    gate.resolve(reply('A', 'old00000'));
    await work;
    assert.equal(ui.host.dataset.atlasContinuityLedgerStatus, 'stale');
    assert.doesNotMatch(ui.label(), /old00000|findings|Загружаем/);
    const retry = ui.retry();
    ui.ctx.currentAtlasSurface = 'overview';
    retry.click();
    assert.equal(ui.calls.length, 1);
  }
});

test('wrong book, explicit failure, malformed reply and a throwing bridge never look like an empty ledger', async () => {
  for (const query of [
    async () => reply('B', 'foreign'),
    async () => reply('A', 'retired', 'unavailable'),
    async () => ({ ok: false }),
    async () => reply('A', 'invalid', 'loading'),
    () => { throw new Error('immediate'); },
  ]) {
    const ui = ledger(query);
    await ui.read();
    assert.equal(ui.host.dataset.atlasContinuityLedgerStatus, 'unavailable');
    assert.ok(ui.retry());
    assert.doesNotMatch(ui.label(), /foreign|retired|invalid|findings|immediate/);
    assert.deepEqual(ui.calls, [{ id: 'query.atlasContinuityLedgerSurface', request: {
      projectId: 'A', explicitOpen: true, rowLimit: 16, selectedSceneId: 'scene', subjectEntityId: 'ada',
    } }]);
  }
});

test('ledger refresh preserves the active fact caret and backward selection, but not a superseded focus', async () => {
  const first = pending(), second = pending(), third = pending();
  const requests = [first, second, third];
  const ui = ledger(() => requests.shift().result);
  let input;
  ui.ctx.appendAtlasContinuityAuthorControls = host => {
    input = ui.document.createElement('input');
    input.dataset.atlasContinuityField = 'factLabel';
    input.value = ui.ctx.atlasContinuityAuthorDraft.factLabel || '';
    input.setSelectionRange = function(start, end, direction) {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    };
    input.scrollIntoView = function(options) {
      assert.equal(ui.document.activeElement, this);
      this.revealed = options.block;
    };
    input.setSelectionRange(input.value.length, input.value.length, 'none');
    host.appendChild(input);
  };
  ui.host.querySelector = selector => selector === '[data-atlas-continuity-field="factLabel"]' ? input : null;
  const selection = () => [input.selectionStart, input.selectionEnd, input.selectionDirection];

  const failure = ui.read();
  input.focus();
  input.value = ui.ctx.atlasContinuityAuthorDraft.factLabel = 'boad';
  input.setSelectionRange(2, 2, 'none');
  first.reject(new Error('read failed'));
  await failure;
  assert.equal(ui.document.activeElement, input);
  assert.deepEqual(selection(), [2, 2, 'none']);
  assert.equal(input.value.slice(0, input.selectionStart) + 'r' + input.value.slice(input.selectionEnd), 'borad');

  input.setSelectionRange(1, 3, 'backward');
  const success = ui.read();
  assert.deepEqual(selection(), [1, 3, 'backward']);
  second.resolve(reply('A', 'current'));
  await success;
  assert.equal(ui.document.activeElement, input);
  assert.equal(input.revealed, 'nearest');
  assert.deepEqual(selection(), [1, 3, 'backward']);

  const late = ui.read();
  const editor = ui.document.createElement('div');
  editor.focus();
  third.reject(new Error('another failure'));
  await late;
  assert.equal(ui.document.activeElement, editor);
  assert.equal(input.revealed, undefined);
  assert.equal(ui.calls.length, 3);
});

test('a read keeps an explicit Close choice on the new button unless the user has left it', async () => {
  for (const outcome of ['reject', 'ready', 'other']) {
    const gate = pending();
    const ui = ledger(() => gate.result);
    const close = () => ui.host.all().find(n => n.dataset.atlasContinuityLedgerClose);
    const reading = ui.read();
    const first = close();
    first.focus();
    const other = ui.document.createElement('button');
    if (outcome === 'other') other.focus();
    if (outcome === 'ready') gate.resolve(reply('A', 'current'));
    else gate.reject(new Error('read failed'));
    await reading;
    assert.equal(first.isConnected, false);
    assert.ok(close().isConnected);
    assert.equal(ui.document.activeElement, outcome === 'other' ? other : close(), outcome);
    assert.equal(ui.calls.length, 1);
  }
});

test('only the confirmed comparison for the current book survives a pending refresh', async () => {
  for (const change of ['none', 'book', 'foreign', 'revision', 'generation', 'dirty', 'unconfirmed']) {
    const read = pending();
    const ui = ledger(() => read.result);
    const comparison = { state: 'ready', previousRevision: 'confirmed', rows: [{ change: 'ADDED' }] };
    const previous = reply('A', 'previous').atlasContinuityLedgerSurface;
    previous.summary.invalidationKey = 'basis';
    previous.wseRevisionTimeObject = {
      projectId: 'A', identity: { sourceRevision: 'basis', currentSourceRevision: 'basis', generation: 0, currentGeneration: 0 },
      views: { semanticDiff: comparison, storyClock: { rows: [{ id: 'old' }] } },
    };
    ui.ctx.atlasContinuityLedgerState = previous;
    if (change === 'book') ui.ctx.currentProjectId = 'B';
    if (change === 'foreign') previous.wseRevisionTimeObject.projectId = 'B';
    if (change === 'revision') previous.summary.invalidationKey = 'changed';
    if (change === 'generation') previous.wseRevisionTimeObject.identity.currentGeneration++;
    if (change === 'dirty') ui.ctx.localDirty = true;
    if (change === 'unconfirmed') comparison.previousRevision = '';
    const request = ui.read();
    const held = ui.ctx.atlasContinuityLedgerState;
    assert.equal(held.wseRevisionTimeObject.views?.semanticDiff, change === 'none' ? comparison : undefined, change);
    assert.equal(held.wseRevisionTimeObject.views?.storyClock, undefined);
    assert.doesNotMatch(ui.label(), /previous|17 findings/);
    read.reject(new Error('unavailable'));
    await request;
    assert.equal(ui.ctx.atlasContinuityLedgerState.wseRevisionTimeObject.views?.semanticDiff, undefined);
    assert.equal(ui.ctx.atlasContinuityLedgerState.state, 'unavailable');
  }
});
