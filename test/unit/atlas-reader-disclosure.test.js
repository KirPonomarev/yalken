'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const command = 'atlas.readerDisclosure.record';
const invalid = 'E_ATLAS_READER_DISCLOSURE_INVALID';
const projectId = 'reader-proof';
const sceneIds = ['a', 'b', 'c'].map(letter => 'tree-node-' + letter.repeat(32));
const [opening, hint, reveal] = sceneIds;
const factId = 'locked-door';
const secret = 'The key is inside the clock.';
const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');

async function manuscript() {
  const core = await import('../../src/core/runtime.mjs');
  const { buildAtlasProductRevisionBridge } = await import('../../src/product/atlasProductRevisionBridge.mjs');
  const { deriveAtlasContinuityLedgerSurface } = await import('../../src/derived/index.mjs');
  const made = core.applyCoreSequence(core.createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId: opening, title: 'The clock' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId: opening, text: 'Anna leaves.' } },
    { type: 'atlas.entity.create', payload: { projectId, entityId: 'anna', name: 'Anna', entityKind: 'character' } },
  ]);
  assert.equal(made.ok, true);
  let state = made.state;
  const project = () => state.data.projects[projectId];
  // Offline three-scene manuscript fixture. The actual bridge supplies the revisions.
  project().scenes[hint] = { id: hint, title: 'Sound', text: 'Tik. 🧭 Something moves.' };
  project().scenes[reveal] = { id: reveal, title: 'Clock', text: secret };
  project().sceneOrder = [...sceneIds];
  const fact = core.reduceCoreState(state, { type: 'atlas.continuityFact.record', payload: {
    projectId, sceneId: opening, subjectEntityId: 'anna', ledgerKind: 'knowledge', factId,
    factLabel: 'The missing key', factValue: secret, evidenceAnchor: {
      schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'anna-mention', entityId: 'anna', projectId,
      sceneId: opening, startOffset: 0, endOffset: 4, quote: 'Anna', quoteHash: core.hashCoreState('Anna'),
      sceneTextHash: core.hashCoreState(project().scenes[opening].text),
    },
  } });
  assert.equal(fact.ok, true, JSON.stringify(fact.error));
  state = fact.state;

  function snapshot() {
    const next = structuredClone(state), book = next.data.projects[projectId];
    const scenesById = Object.fromEntries(book.sceneOrder.map(id => {
      const { title = '', text } = book.scenes[id];
      return [id, { sceneId: id, title, text, sceneRevision: hash(text) }];
    }));
    const bound = buildAtlasProductRevisionBridge({ projectId, revisionScope: 'WHOLE_PROJECT',
      manifestRevision: hash(JSON.stringify([book.atlas, book.sceneOrder, next.data.lastCommandId])),
      sceneOrder: book.sceneOrder, scenesById });
    assert.equal(bound.ok, true, JSON.stringify(bound.error));
    const { schemaVersion, revisionScope, projectRevisionId, manifestRevision } = bound.value;
    Object.assign(book, { revisionBridgeSchemaVersion: schemaVersion, revisionScope, projectRevisionId, manifestRevision });
    for (const id of book.sceneOrder) book.scenes[id].sceneRevision = scenesById[id].sceneRevision;
    return next;
  }

  function payload(cue, sceneId, expectedRevision = 0) {
    const current = snapshot(), book = current.data.projects[projectId], scene = book.scenes[sceneId];
    return { projectId, ledgerKind: 'knowledge', factId, cue, operation: 'SET', expectedRevision,
      projectRevisionId: book.projectRevisionId, generation: current.data.lastCommandId,
      factSourceHash: book.atlas.continuityFactLedgers.knowledge[factId].sourceHash,
      source: { sceneId, sceneRevision: scene.sceneRevision, startOffset: 0, endOffset: scene.text.length } };
  }

  function apply(intent, shouldPass = true) {
    const current = snapshot(), before = structuredClone(current);
    const result = core.reduceCoreState(current, { type: command, payload: intent });
    if (shouldPass) {
      assert.equal(result.ok, true, JSON.stringify(result.error)); state = result.state;
      assert.deepEqual(state.data.projects[projectId].scenes, before.data.projects[projectId].scenes);
      assert.deepEqual(state.data.projects[projectId].atlas.continuityFactLedgers, before.data.projects[projectId].atlas.continuityFactLedgers);
      assert.equal(state.data.lastCommandId, before.data.lastCommandId + 1);
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, invalid);
      assert.deepEqual(result.state, before); assert.deepEqual(result.events, []);
    }
    return result;
  }

  function query(sceneId) {
    const q = deriveAtlasContinuityLedgerSurface({ coreState: snapshot(),
      params: { projectId, selectedSceneId: sceneId, subjectEntityId: 'anna', rowLimit: 16 }, capabilitySnapshot: {} });
    assert.equal(q.ok, true, JSON.stringify(q.error));
    return q.value;
  }
  return { project, snapshot, payload, apply, query };
}

test('control: the manuscript has a real source-backed character fact before any reader marking', async () => {
  const book = await manuscript();
  assert.equal(book.query(opening).selectedKnowledge.rows[0].claim, secret);
  assert.equal(book.query(hint).selectedKnowledge.rows.length, 0);
});

test('reader: character knowledge alone gives no reader knowledge and reads create no author records', async () => {
  const book = await manuscript(), before = structuredClone(book.project().atlas);
  for (const scene of sceneIds) {
    const reader = book.query(scene).readerState;
    assert.ok(reader, 'Scene-relative reader projection must be present');
    assert.equal(reader.state, 'unknown'); assert.deepEqual(reader.rows, []);
    assert.equal(JSON.stringify(reader).includes(secret), false);
  }
  assert.deepEqual(book.project().atlas, before);
});

test('reader: opening, hint and reveal have distinct source-backed answers in the same manuscript', async () => {
  const book = await manuscript();
  book.apply(book.payload('REVEAL', reveal));
  book.apply(book.payload('EXPECTATION', hint));
  assert.deepEqual(book.query(opening).readerState.rows, []);
  const middle = book.query(hint).readerState;
  assert.equal(middle.rows.length, 1);
  assert.equal(middle.rows[0].status, 'EXPECTED');
  assert.equal(middle.rows[0].source.quote, book.project().scenes[hint].text);
  assert.equal(JSON.stringify(middle).includes(secret), false, 'future disclosure leaked into the reader view');
  const row = book.query(reveal).readerState.rows[0];
  assert.equal(row.status, 'KNOWN'); assert.equal(row.claim, secret); assert.equal(row.source.sceneId, reveal);
  assert.equal(book.query(opening).selectedKnowledge.rows[0].claim, secret);
});

test('reader: moving scenes changes reachability and a later hint never undoes a reached reveal', async () => {
  const book = await manuscript();
  book.apply(book.payload('EXPECTATION', hint)); book.apply(book.payload('REVEAL', reveal));
  book.project().sceneOrder = [reveal, opening, hint];
  for (const scene of book.project().sceneOrder) assert.equal(book.query(scene).readerState.rows[0].status, 'KNOWN');
});

test('reader: revise and retract use the current marker version without rewriting either source', async () => {
  const book = await manuscript();
  book.apply(book.payload('REVEAL', reveal));
  book.apply(book.payload('REVEAL', hint), false);
  book.apply(book.payload('REVEAL', hint, 1));
  assert.equal(book.query(hint).readerState.rows[0].source.sceneId, hint);
  const { source, factSourceHash, ...retract } = book.payload('REVEAL', hint, 2);
  book.apply({ ...retract, operation: 'RETRACT' });
  assert.deepEqual(book.query(reveal).readerState.rows, []);
});

test('reader: stale source or a range splitting a grapheme cannot register a disclosure', async () => {
  const book = await manuscript();
  const stale = book.payload('REVEAL', hint);
  book.project().scenes[hint].text += ' Changed.';
  book.apply(stale, false);
  const split = book.payload('REVEAL', hint);
  split.source.startOffset = book.project().scenes[hint].text.indexOf('🧭') + 1;
  book.apply(split, false);
});

test('reader: rewriting a saved reveal marks its source stale and suppresses its old claim', async () => {
  const book = await manuscript();
  book.apply(book.payload('REVEAL', reveal));
  book.project().scenes[reveal].text = 'The drawer is empty.';
  const r = book.query(reveal).readerState;
  assert.ok(r.unknownCount > 0); assert.deepEqual(r.rows, []);
  assert.equal(JSON.stringify(r).includes(secret), false);
});

test('reader profile: packaged successor admits one command, previous profile and malformed profiles refuse it', () => {
  const profiles = require('../../src/core/writer-local-profile-v1.cjs');
  const registry = require('../../src/shared/productCommandRegistry.cjs');
  const settings = { isPackaged: true, platform: 'darwin' };
  const record = registry.getProductCommandRecord(command);
  assert.ok(record, 'Canonical command must exist');
  const before = profiles.createWriterAtlasAuthorDecisionsProfileProjection(settings);
  const after = profiles.createWriterAtlasReaderDisclosureProfileProjection(settings);
  assert.equal(after.profileId, 'WRITER_LOCAL_ATLAS_READER_DISCLOSURE_V18');
  assert.deepEqual(after.admittedQueryIds, before.admittedQueryIds);
  assert.deepEqual(after.admittedCommandIds, [...before.admittedCommandIds, command]);
  const access = (profile, productCommandRecord = record) => profiles.evaluateWriterLocalCommandAccess({ profile, commandId: command, productCommandRecord }).allowed;
  assert.equal(access(after), true); assert.equal(access(before), false);
  assert.equal(access(after, { ...record, capabilityId: 'cap.atlas.authorDecision.record' }), false);
  assert.equal(access({ ...after, admittedCommandIds: [command] }), false);
  assert.equal(profiles.evaluateWriterLocalQueryAccess({ profile: after, queryId: command }).allowed, false);
  assert.deepEqual(profiles.createWriterAtlasReaderDisclosureProfileProjection({}),
    profiles.createWriterAtlasAuthorDecisionsProfileProjection({}));
});

const packagedMain = require('../support/atlas-reader-main.cjs');

test('reader: packaged Main writes a real disclosure into the project manifest and reopening the query reads it', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const envelope = require('../../src/core/document-content-envelope-v1.cjs');
  const core = await import('../../src/core/runtime.mjs'), h = await packagedMain(t);
  const name = 'Reader disclosure actual Main';
  const created = await h.main.handleProjectLifecycleCreateCommand({ projectName: name });
  assert.equal(created.ok, true, JSON.stringify(created));
  const projectId = created.projectId, tree = await h.main.handleWorkspaceProjectTreeQuery({ tab: 'roman' });
  const flatten = node => [node, ...(node.children || []).flatMap(flatten)];
  const sceneId = flatten(tree.root).find(node => ['scene', 'chapter-file'].includes(node.kind)).nodeId;
  const scene = await h.main.resolveProjectTreeNodeIdentity(sceneId, projectId);
  const text = 'Anna reads the letter.', parsed = envelope.composeDocumentContentFromBase({
    baseContent: fs.readFileSync(scene.nodePath, 'utf8'), nextVisibleText: text });
  assert.equal(parsed.ok, true); fs.writeFileSync(scene.nodePath, parsed.content);
  const dispatch = (id, payload) => h.invoke('ui:command-bridge', id, { projectId, editorMode: 'tiptap', ...payload });
  const entity = await dispatch('atlas.entity.create', { entityId: 'anna', name: 'Anna', entityKind: 'character' });
  assert.equal(entity.ok, true, JSON.stringify(entity));
  const savedFact = await dispatch('atlas.continuityFact.record', { ledgerKind: 'knowledge', sceneId,
    subjectEntityId: 'anna', factId, factLabel: 'Missing key', factValue: secret, evidenceAnchor: {
      schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'anna-mention', projectId, sceneId, entityId: 'anna',
      startOffset: 0, endOffset: 4, quote: 'Anna', quoteHash: core.hashCoreState('Anna'), sceneTextHash: core.hashCoreState(text) } });
  assert.equal(savedFact.ok, true, JSON.stringify(savedFact));
  const query = async () => {
    const q = await h.invoke('ui:workspace-query-bridge', 'query.atlasContinuityLedgerSurface',
      { projectId, selectedSceneId: sceneId, explicitOpen: true, rowLimit: 16 });
    assert.equal(q.ok, true); return q.atlasContinuityLedgerSurface;
  };
  const before = await query(), editing = before.readerDisclosureAuthoring;
  assert.ok(editing?.context, 'The registered Main Ledger supplies the current authoring context');
  const { projectRevisionId, generation, sceneRevision } = editing.context;
  const factSourceHash = editing.facts.find(f => f.factId === factId).factSourceHash;
  const intent = { projectId, projectRevisionId, generation, operation: 'SET', cue: 'REVEAL',
    ledgerKind: 'knowledge', factId, expectedRevision: 0, factSourceHash, source: { sceneId, sceneRevision, startOffset: 5, endOffset: 10 } };
  const manifest = path.join(h.documents, 'craftsman', name, 'project.craftsman.json');
  const original = JSON.parse(fs.readFileSync(manifest)), originalScene = fs.readFileSync(scene.nodePath);
  const result = await dispatch(command, intent);
  assert.equal(result.ok, true, JSON.stringify(result));
  const bytes = fs.readFileSync(manifest), saved = JSON.parse(bytes);
  const markers = Object.values(saved.atlas.readerDisclosures.markers);
  assert.equal(markers.length, 1); assert.equal(markers[0].versions[0].source.quote, 'reads');
  assert.deepEqual(saved.atlas.continuityFactLedgers, original.atlas.continuityFactLedgers);
  assert.deepEqual(fs.readFileSync(scene.nodePath), originalScene);
  const reopened = await query();
  assert.equal(reopened.readerState.rows[0].claim, secret);
  assert.equal(reopened.readerState.rows[0].source.quote, 'reads');
  assert.equal((await dispatch(command, intent)).ok, false);
  assert.deepEqual(fs.readFileSync(manifest), bytes);
});

function rendererFunction(name) {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../../src/renderer/editor.js'), 'utf8');
  const start = source.indexOf('function ' + name + '('), end = source.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, 'actual renderer function ' + name);
  return source.slice(start, end + 2);
}

test('reader renderer: drafts can only submit with the same project, selected scene, source fact and generation', () => {
  const vm = require('node:vm'), intent = { projectId, factId, ledgerKind: 'knowledge', operation: 'SET', cue: 'REVEAL',
    expectedRevision: 0, projectRevisionId: hash('book'), generation: 8, factSourceHash: 'a'.repeat(64),
    source: { sceneId: hint, sceneRevision: hash('scene'), startOffset: 0, endOffset: 3 } };
  const context = { projectId, sceneId: hint, sceneRevision: intent.source.sceneRevision, projectRevisionId: intent.projectRevisionId, generation: 8 };
  const fact = { factId, ledgerKind: 'knowledge', factSourceHash: intent.factSourceHash, revisions: { REVEAL: { revision: 0, active: false } } };
  const state = { window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_READER_DISCLOSURE_V18' }, currentProjectId: projectId,
    currentDocumentId: hint, currentDocumentKind: 'scene', localDirty: false, localEditGeneration: 3, lastAckedGeneration: 3,
    currentRightTab: 'atlas', currentAtlasSurface: 'continuity', atlasContinuityLedgerExplicitOpen: true,
    atlasContinuityLedgerState: { state: 'ready', projectId, readerDisclosureAuthoring: { context, facts: [fact] } },
    draft: { intent, sceneId: hint, sceneRevision: context.sceneRevision, current: () => true } };
  const evaluate = vm.runInNewContext('(' + rendererFunction('isReaderDisclosureDraftCurrent') + ')', state);
  assert.equal(evaluate(state.draft), true);
  state.localDirty = true; assert.equal(evaluate(state.draft), false); state.localDirty = false;
  context.generation++; assert.equal(evaluate(state.draft), false); context.generation--;
  fact.factSourceHash = 'b'.repeat(64); assert.equal(evaluate(state.draft), false); fact.factSourceHash = intent.factSourceHash;
  context.sceneRevision = hash('changed'); assert.equal(evaluate(state.draft), false); context.sceneRevision = intent.source.sceneRevision;
  state.currentDocumentId = reveal; assert.equal(evaluate(state.draft), false); state.currentDocumentId = hint;
  state.currentProjectId = 'other'; assert.equal(evaluate(state.draft), false); state.currentProjectId = projectId;
  state.draft.current = () => false; assert.equal(evaluate(state.draft), false);
});

test('reader renderer: a staged or pending source mark survives normal Quit until actually acknowledged or cancelled', () => {
  const vm = require('node:vm');
  const state = { atlasReaderDisclosureDraft: null, updateStatusText() {} };
  const guard = vm.runInNewContext('(' + rendererFunction('guardReaderDisclosureUnload') + ')', state);
  function veto(draft) {
    state.atlasReaderDisclosureDraft = draft;
    const e = { stopped: false, preventDefault() { this.stopped = true; }, stopImmediatePropagation() {} };
    guard(e); return e.stopped && e.returnValue === false;
  }
  assert.equal(veto(null), false);
  assert.equal(veto({ pending: false }), true);
  assert.equal(veto({ pending: true }), true);
});

test('reader: a mark can be withdrawn after its original fact becomes stale', async () => {
  const book = await manuscript();
  book.apply(book.payload('REVEAL', reveal));
  book.project().scenes[opening].text = 'Mira arrives.';
  const authoring = book.query(reveal).readerDisclosureAuthoring;
  assert.equal(authoring.facts.length, 0);
  const existing = authoring.withdrawals.find(marker => marker.factId === factId && marker.cue === 'REVEAL');
  assert.ok(existing);
  const { projectRevisionId, generation } = authoring.context;
  book.apply({ projectId, projectRevisionId, generation, operation: 'RETRACT', factId, ledgerKind: 'knowledge', cue: 'REVEAL',
    expectedRevision: existing.revision });
  assert.equal(book.query(reveal).readerState.unknownCount, 0);
  assert.deepEqual(book.query(reveal).readerState.rows, []);
});

test('reader: archive COPY keeps the original disclosure text and identity as history', async () => {
  const book = await manuscript(), core = await import('../../src/core/runtime.mjs');
  book.apply(book.payload('REVEAL', reveal)); const before = structuredClone(book.project().atlas);
  const copy = core.rebindAtlasContinuityFactsForProjectCopy(book.project().atlas, projectId, 'reader-copy');
  assert.deepEqual(book.project().atlas, before);
  assert.deepEqual(copy.readerDisclosures.markers, {});
  assert.deepEqual(copy.readerDisclosures.inherited, [{ projectId, markers: before.readerDisclosures.markers }]);
  const next = core.rebindAtlasContinuityFactsForProjectCopy(copy, 'reader-copy', 'reader-copy-again');
  assert.deepEqual(next.readerDisclosures.inherited, copy.readerDisclosures.inherited);
});

test('reader: unsupported or altered saved author data fails closed before an unrelated edit', async () => {
  const book = await manuscript(), core = await import('../../src/core/runtime.mjs');
  book.apply(book.payload('REVEAL', reveal));
  for (const change of [
    domain => { domain.schemaVersion = 'atlas.readerDisclosures.v99'; },
    domain => { Object.values(domain.markers)[0].versions[0].source.quote = 'X'.repeat(secret.length); },
    domain => { Object.values(domain.markers)[0].projectId = 'elsewhere'; },
  ]) {
    const state = book.snapshot();
    change(state.data.projects[projectId].atlas.readerDisclosures);
    const result = core.reduceCoreState(state, { type: 'project.applyTextEdit', payload: { projectId, sceneId: opening, text: 'Changed' } });
    assert.equal(result.ok, false); assert.equal(result.error.code, invalid);
    assert.equal(result.state, state); assert.deepEqual(result.events, []);
  }
});

test('reader renderer: only the performed, applied and durable Kernel acknowledgment clears its own draft', async () => {
  const vm = require('node:vm');
  const value = { performed: true, commandId: command, commandAuthority: 'CommandKernel',
    result: { ok: true, receipt: { schemaVersion: 'command-kernel.receipt.v1', commandId: command,
      status: 'APPLIED', capabilityRevalidated: true, storageWritten: true } } };
  for (const defect of ['unperformed', 'missingPerformed', 'storage', 'capability', 'foreignCommand', 'missingReceipt', 'success']) {
    const reply = structuredClone(value), draft = { intent: { projectId } };
    if (defect === 'unperformed') reply.performed = false;
    if (defect === 'missingPerformed') delete reply.performed;
    if (defect === 'storage') reply.result.receipt.storageWritten = false;
    if (defect === 'capability') reply.result.receipt.capabilityRevalidated = false;
    if (defect === 'foreignCommand') reply.result.receipt.commandId = 'atlas.authorDecision.record';
    if (defect === 'missingReceipt') { reply.receipt = reply.result.receipt; delete reply.result.receipt; }
    let refreshes = 0;
    const context = { atlasReaderDisclosureDraft: draft, currentProjectId: projectId, currentRightTab: 'atlas',
      currentAtlasSurface: 'continuity', isReaderDisclosureDraftCurrent: () => true, renderAtlasContinuityLedgerState() {},
      updateStatusText() {}, refreshAtlasContinuityLedgerSurface() { refreshes++; },
      async dispatchUiCommand(id, body, options) {
        assert.equal(id, command); assert.equal(body, draft.intent); assert.equal(draft.pending, true);
        assert.equal(options.isCurrentPresentation(), true); return { ok: true, value: reply };
      } };
    const save = vm.runInNewContext('(async ' + rendererFunction('saveReaderDisclosure') + ')', context);
    await save();
    assert.equal(draft.pending, false);
    assert.equal(context.atlasReaderDisclosureDraft, defect === 'success' ? null : draft, defect);
    assert.equal(refreshes, defect === 'success' ? 1 : 0);
    if (defect !== 'success') assert.ok(draft.error, defect);
  }
});

test('reader navigation: stale mark, intervening navigation and failed queries preserve the selection', async () => {
  const vm = require('node:vm'), text = 'Mira finds a letter.';
  const source = { sceneId: hint, sceneRevision: hash('scene'), sceneTextHash: hash(text), startOffset: 0, endOffset: 4, quote: 'Mira' };
  const row = { factId, ledgerKind: 'knowledge', status: 'EXPECTED', source };
  for (const situation of ['changedRevision', 'withdrawn', 'foreignProject', 'switched', 'queryFailed', 'current']) {
    const latest = structuredClone(row), selections = [];
    if (situation === 'changedRevision') latest.source.sceneRevision = hash('later');
    let present = true;
    const context = { currentProjectId: projectId, currentDocumentId: hint, localDirty: false,
      isNavigatorContextCommandAvailable: () => true, EXTRA_COMMAND_IDS: { PROJECT_DOCUMENT_OPEN: 'open' },
      captureAtlasPublication: () => () => present, ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: 'ledger',
      async invokeWorkspaceQueryBridge(id, params) {
        assert.equal(id, 'ledger'); assert.equal(params.selectedSceneId, reveal); assert.equal(params.projectId, projectId);
        if (situation === 'switched') present = false;
        return { ok: situation !== 'queryFailed', atlasContinuityLedgerSurface: {
          projectId: situation === 'foreignProject' ? 'other' : projectId,
          readerState: { sceneId: reveal, rows: situation === 'withdrawn' ? [] : [latest] } } };
      }, composeDocumentContent: () => text, parseDocumentContent: text => ({ text }),
      hashCanonicalValue: hash, updateStatusText() {}, focusEditorSurface() {}, setSelectionRange(a, b) { selections.push([a, b]); } };
    const handler = rendererFunction('appendReaderDisclosure').match(/'source', (\(\) => openReaderDisclosureSource\([^\n]+?\))\);/u);
    assert.ok(handler, 'The displayed source button must invoke the actual navigation function.');
    context.row = row; context.state = { projectId, readerState: { sceneId: reveal } };
    context.reader = context.state.readerState;
    context.openReaderDisclosureSource = vm.runInNewContext('(async ' + rendererFunction('openReaderDisclosureSource') + ')', context);
    await vm.runInNewContext('(' + handler[1] + ')()', context);
    assert.deepEqual(selections, situation === 'current' ? [[0, 4]] : [], situation);
  }
});

test('reader normal Quit: Tiptap survives a proposed exit and page cache, and disposes only on committed departure', () => {
  const vm = require('node:vm'), fs = require('node:fs'), source = fs.readFileSync(require.resolve('../../src/renderer/tiptap/index.js'), 'utf8');
  const begin = source.indexOf('  if (!unloadHookBound) {'), end = source.indexOf('\n  return editor', begin);
  assert.ok(begin > 0 && end > begin);
  const listeners = new Map();
  let disposals = 0;
  const context = { unloadHookBound: false, destroyCurrentEditor() { disposals++; },
    window: { addEventListener(name, fn) { assert.equal(listeners.has(name), false); listeners.set(name, fn); } } };
  vm.runInNewContext(source.slice(begin, end), context);
  vm.runInNewContext(source.slice(begin, end), context);
  listeners.get('beforeunload')?.({ defaultPrevented: false });
  assert.equal(disposals, 0, 'the window can still veto the proposed exit');
  listeners.get('pagehide')?.({ persisted: true });
  assert.equal(disposals, 0, 'a cached page must keep its editing instance');
  listeners.get('pagehide')?.({ persisted: false });
  assert.equal(disposals, 1, 'an actual departure must release the current editor');
});
