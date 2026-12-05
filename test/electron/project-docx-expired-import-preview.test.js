'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const shimPath = path.resolve('test/support/atlas-reader-main.cjs');
const shim = new Module(shimPath, module);
shim.filename = shimPath;
shim.paths = Module._nodeModulePaths(path.dirname(shimPath));
let shimSource = fs.readFileSync(shimPath, 'utf8');
for (const [stock, replacement] of [
  ['showOpenDialog: async () => ({ canceled: true })', 'showOpenDialog: (...args) => h.openDialog(...args)'],
  ['h.url = url.href; return new Promise(() => {});', 'h.url = url.href; return Promise.resolve();'],
  ["if (channel === 'editor:snapshot-request')", "if (channel === 'set-dirty' && h.editor.kind === 'empty') h.notifyStartup?.();\n        if (channel === 'editor:snapshot-request')"],
]) {
  assert.equal(shimSource.split(stock).length, 2, stock);
  shimSource = shimSource.replace(stock, replacement);
}
shim._compile(shimSource, shimPath);

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const inventory = root => Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(relative => {
  const item = path.join(root, relative);
  const stat = fs.lstatSync(item);
  if (stat.isDirectory()) return [relative, 'directory'];
  assert.ok(stat.isFile(), relative);
  return [relative, digest(fs.readFileSync(item))];
}));
const check = (value, predicate) => { assert.ok(predicate(value), JSON.stringify(value)); return value; };

const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const renderer = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
const expiredReason = 'DOCX_IMPORT_PLAN_REFERENCE_INVALID';
const genericReason = 'DOCX_NEW_PROJECT_CREATE_UNCONFIRMED';

function sourceBetween(start, end) {
  const first = renderer.indexOf(start);
  const last = renderer.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return renderer.slice(first, last);
}

async function setup(t, mockCreateFailures = [], invokeLocalPreview = null, invokeLifecycle = null) {
  const realNow = Date.now;
  let clockOffset = 0;
  Date.now = () => realNow() + clockOffset;
  t.after(() => { Date.now = realNow; });
  const host = await shim.exports(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.equal(await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(false), 3500);
    host.notifyStartup = () => { clearTimeout(timeout); resolve(true); };
    if (host.editor.kind === 'empty') host.notifyStartup();
  }), true);

  const library = path.join(host.documents, 'craftsman');
  const name = 'Synthetic DOCX preview owner';
  const command = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  const existing = check(await command('cmd.project.lifecycle.create', { projectName: name }), r => r.value?.created);
  const originalProjectId = existing.value.projectId;
  const donor = path.join(host.root, 'Synthetic manuscript.docx');
  fs.copyFileSync(path.resolve('test/fixtures/docx-pending-deleted-comment-import.docx'), donor);
  const donorBytes = fs.readFileSync(donor);
  const bookBefore = inventory(library);
  let picks = 0;
  host.openDialog = async () => {
    picks += 1;
    return { canceled: false, filePaths: [donor] };
  };

  const moduleAt = file => import(pathToFileURL(path.resolve('src/renderer/commands', file)).href);
  const [{ createCommandRegistry }, { createCommandRunner }, { COMMAND_BUS_ROUTE, runCommandThroughBus },
    { registerProjectCommands, COMMAND_IDS, EXTRA_COMMAND_IDS }] = await Promise.all([
    moduleAt('registry.mjs'), moduleAt('runCommand.mjs'), moduleAt('commandBusGuard.mjs'), moduleAt('projectCommands.mjs'),
  ]);
  const registry = createCommandRegistry();
  const bridgeRequests = [];
  const createRequests = [];
  let lastMainCreate;
  let lastImport;
  registerProjectCommands(registry, {
    electronAPI: {
      async invokeUiCommandBridge({ commandId, payload }) {
        bridgeRequests.push({ commandId, action: payload.action });
        if (invokeLocalPreview && commandId === EXTRA_COMMAND_IDS.PROJECT_DOCX_PREVIEW_LOCAL_FILE && payload.action === undefined) {
          return invokeLocalPreview(() => command(commandId, payload));
        }
        const accepting = commandId === EXTRA_COMMAND_IDS.PROJECT_LIFECYCLE_CREATE && payload.action === 'create';
        if (accepting) createRequests.push(payload);
        if (accepting && mockCreateFailures.length > 0) return mockCreateFailures.shift();
        const invoke = () => command(commandId, payload);
        const opening = commandId === EXTRA_COMMAND_IDS.PROJECT_LIFECYCLE_OPEN;
        const result = await (invokeLifecycle && (accepting || opening) ? invokeLifecycle({ opening, invoke, host }) : invoke());
        if (accepting) lastMainCreate = result.value ?? result;
        return result;
      },
    },
  });
  const runner = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const button = {};
  const messages = [];
  const context = vm.createContext({
    crypto: { randomUUID }, COMMAND_IDS, EXTRA_COMMAND_IDS, currentProjectId: originalProjectId,
    COMMAND_BUS_ROUTE, runCommand: runner, runCommandThroughBus,
    editor: null, isTiptapMode: true, currentDocumentId: host.editor.documentId,
    atlasPublicationEpoch: 0, currentTreeContentPublicationId: '',
    currentMode: 'write', currentLeftTab: 'project', currentRightTab: 'inspector',
    pendingDocxImportAttempt: null, pendingDocxImportPreviewValue: null, pendingDocxImportPreviewPlan: null,
    docxImportPreviewModal: {}, docxImportPreviewMessage: {}, docxImportPreviewLoss: null,
    docxImportPreviewConfirmButtons: [button],
    summarizeDocxImportPreview() { return 'Synthetic preview'; },
    openSimpleModal() {}, closeSimpleModal() {}, async loadTree() {}, async loadTreeForPresentation() {},
    heldCommandStatusMessage: false, statusElement: { style: {} },
    updateStatusText(message) { messages.push(message); },
    async dispatchUiCommand(id, payload) {
      const result = await runCommandThroughBus(runner, id, { ...payload, editorMode: 'tiptap' }, { route: 'command.bus' });
      if (id === COMMAND_IDS.PROJECT_IMPORT_DOCX_V1 && payload.accept) lastImport = result;
      if (!invokeLifecycle && id === EXTRA_COMMAND_IDS.PROJECT_LIFECYCLE_OPEN && result.value?.opened) {
        context.adoptDocxTestScene(host.editor);
      }
      return result;
    },
  });
  vm.runInContext(sourceBetween('function getDocxImportPreviewPlanFromValue(', 'function normalizeDocxImportCreatedSceneIds('), context);
  vm.runInContext(sourceBetween('function closeDocxImportPreviewModal(', 'function summarizeTxtImportPreview('), context);
  installDocxAdoptionModel(context);

  return {
    context, button, messages, bridgeRequests, createRequests, host, library, originalProjectId,
    expire() { clockOffset = 10 * 60 * 1000 + 1; },
    get picks() { return picks; },
    get lastMainCreate() { return lastMainCreate; },
    get lastImport() { return lastImport; },
    assertNoWrites() {
      assert.deepEqual(inventory(library), bookBefore);
      assert.deepEqual(fs.readFileSync(donor), donorBytes);
      assert.equal(host.editor.projectId, originalProjectId);
    },
  };
}

test('numbered DOCX explains the new-project refusal without changing the saved book or raw loss report', async t => {
  const fixture = await setup(t);
  const { host, context, button } = fixture;
  const { EXTRA_COMMAND_IDS: ids } = context;
  const { buildDocxMinBuffer } = require('../../src/export/docx/docxMinBuilder.js');
  const [docxPageSetupBindModule, semanticMappingModule, styleMapModule] = await Promise.all([
    import('../../src/docxPageSetupBind.mjs'),
    import('../../src/derived/semanticMapping.mjs'),
    import('../../src/derived/styleMap.mjs'),
  ]);
  const plainText = 'A synthetic numbered paragraph.';
  const numberedBytes = buildDocxMinBuffer({
    plainText,
    bookProfile: { formatId: 'A4' },
    doc: { type: 'doc', content: [{ type: 'orderedList', attrs: { start: 1 }, content: [
      { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: plainText }] }] },
    ] }] },
  }, { docxPageSetupBindModule, semanticMappingModule, styleMapModule });
  const numberedFile = path.join(host.root, 'Synthetic numbered manuscript.docx');
  fs.writeFileSync(numberedFile, numberedBytes);
  const chooseSupported = host.openDialog;
  let numberedPicks = 0;
  host.openDialog = async () => {
    numberedPicks += 1;
    return { canceled: false, filePaths: [numberedFile] };
  };
  context.docxImportPreviewModal.hidden = true;
  context.openSimpleModal = modal => { modal.hidden = false; };
  context.closeSimpleModal = modal => { modal.hidden = true; };
  context.docxImportPreviewLoss = { value: '' };
  vm.runInContext(sourceBetween('function summarizeDocxImportPreview(', 'function closeDocxImportPreviewModal('), context);

  const replies = [];
  const invoke = host.invoke;
  host.invoke = async function (channel, id, payload) {
    const result = await invoke.call(this, channel, id, payload);
    if (channel === 'ui:command-bridge') replies.push(structuredClone({ id, payload, result }));
    return result;
  };
  const editorBefore = structuredClone(host.editor);
  const assertPreviewRoute = rows => {
    assert.deepEqual(rows.map(({ id }) => id), [
      ids.PROJECT_DOCX_PREVIEW_LOCAL_FILE, ids.PROJECT_DOCX_PREVIEW_IMPORT_PLAN, ids.PROJECT_LIFECYCLE_CREATE,
    ]);
    const [local, plan, summary] = rows;
    assert.equal(local.result.value.status, 'preview');
    assert.equal(local.result.value.code, 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_READY');
    assert.equal(plan.result.value.importPreviewOk, true);
    assert.equal(plan.payload.requestId, local.payload.requestId);
    assert.equal(summary.payload.requestId, local.payload.requestId);
    assert.equal(plan.payload.docxContentPreviewRef, local.result.value.docxContentPreviewRef);
    assert.equal(summary.payload.docxImportPreviewRef, plan.result.value.docxImportPreviewRef);
    assert.equal(summary.payload.action, 'preview');
    return [plan.result.value.docxImportPreviewPlan, summary.result.value];
  };

  await context.openDocxImportPreviewFlow();
  const [rawPlan, refusal] = assertPreviewRoute(replies);
  const reason = 'DOCX_NEW_PROJECT_ORDERED_LIST_UNSUPPORTED';
  assert.equal(refusal.code, 'E_DOCX_NEW_PROJECT_CREATE');
  assert.equal(refusal.reason, reason);
  const blocked = context.pendingDocxImportPreviewValue;
  assert.equal(blocked.newProjectPreview.ok, false);
  assert.equal(blocked.newProjectPreview.code, reason);
  assert.deepEqual(blocked.lossReport, rawPlan.lossReport);
  assert.equal(context.docxImportPreviewModal.hidden, false);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Create new project');
  assert.equal(context.docxImportPreviewMessage.textContent,
    'This DOCX contains a numbered list, which cannot be imported into a new project. In a copy of the DOCX, convert the list to ordinary paragraphs and try again. No project was created; the original file is unchanged.');

  const numberInfoCode = 'DOCX_IMPORT_PREVIEW_LISTS_HEADINGS_AND_INLINE_MARKS';
  const { items, itemCount, mode } = rawPlan.lossReport;
  const note = items.find(item => item.code === numberInfoCode && item.severity === 'info');
  assert.ok(note, JSON.stringify(rawPlan.lossReport));
  const otherRefusal = { ...blocked, newProjectPreview: { ok: false, code: 'DOCX_NEW_PROJECT_CONTENT_UNSUPPORTED' } };
  const originalLoss = context.summarizeDocxImportLoss(otherRefusal);
  assert.match(context.summarizeDocxImportPreview(otherRefusal), /Tables and embedded objects/u);
  assert.ok(originalLoss.includes(note.message));
  const expectedLoss = originalLoss
    .replace(`Loss report: ${mode}; items: ${itemCount}.`, `Loss report: ${mode}; items: ${itemCount - 1}.`)
    .replace(`\n\nInfo: ${note.message}`, '');
  assert.equal(context.docxImportPreviewLoss.value, expectedLoss);
  assert.deepEqual(blocked.lossReport, rawPlan.lossReport);
  assert.equal(context.summarizeDocxImportLoss({ ...blocked, target: 'scene' }), originalLoss);
  assert.equal(context.summarizeDocxImportLoss({ ...blocked, newProjectPreview: { code: reason } }), originalLoss);

  const warning = { ...note, severity: 'warning', message: 'A distinct warning stays visible.' };
  const mixed = { ...note, code: 'DOCX_IMPORT_PREVIEW_BLOCK_STYLES_HEADINGS_LISTS_AND_INLINE_MARKS',
    message: 'A distinct block formatting detail stays visible.' };
  const projected = { ...blocked, lossReport: { mode, itemCount: 3, items: [note, warning, mixed] } };
  assert.equal(context.summarizeDocxImportLoss(projected),
    `Loss report: ${mode}; items: 2.\n\nWarning: ${warning.message}\n\nInfo: ${mixed.message}`);
  assert.equal(numberedPicks, 1);
  assert.equal(fixture.picks, 0);
  assert.deepEqual(host.editor, editorBefore);
  fixture.assertNoWrites();
  assert.deepEqual(fs.readFileSync(numberedFile), numberedBytes);

  host.openDialog = chooseSupported;
  context.closeDocxImportPreviewModal();
  await context.openDocxImportPreviewFlow();
  const [, ready] = assertPreviewRoute(replies.slice(3));
  assert.equal(ready.ok, true);
  assert.equal(context.pendingDocxImportPreviewValue.newProjectPreview.ok, true);
  const { characters, sceneCount, commentCount, revisionCount, noteCount } = ready.summary;
  assert.equal(context.docxImportPreviewMessage.textContent,
    `Ready to create a new project. Text chars: ${characters}; scenes: ${sceneCount}; comments: ${commentCount}; revisions: ${revisionCount}; notes: ${noteCount}.`);
  assert.equal(context.docxImportPreviewModal.hidden, false);
  assert.equal(button.disabled, false);
  assert.equal(fixture.picks, 1);
  assert.equal(fixture.createRequests.length, 0);
  assert.deepEqual(host.editor, editorBefore);
  fixture.assertNoWrites();
});

test('malformed DOCX Preview explains the blocked file without replacing a newer scene status', async t => {
  // Exact registered Main reply from the harmless 30-byte non-ZIP input on #74.
  // This case replays the reply and never opens a picker for malformed bytes.
  const wire = {
    "ok": true,
    "value": {
      "ok": true,
      "requestId": "docx-import-11f1e974-fd16-411a-9518-632635f4f567",
      "commandId": "cmd.project.docx.previewLocalFile",
      "commandOk": true,
      "schemaVersion": "revision-bridge.docx-import-local-file-preview.v1",
      "type": "docx.import.localFilePreview",
      "status": "blocked",
      "code": "DOCX_IMPORT_LOCAL_FILE_PREVIEW_CONTENT_BLOCKED",
      "reason": "DOCX_CONTENT_PREVIEW_PREFLIGHT_BLOCKED",
      "decision": "blocked",
      "writeEffects": false,
      "contentPreviewOk": false,
      "importPreviewOk": false,
      "docxContentPreviewReport": {
        "ok": false,
        "schemaVersion": "revision-bridge.docx-content-preview.v1",
        "type": "docxContentPreviewReport",
        "status": "rejected",
        "code": "DOCX_CONTENT_PREVIEW_PREFLIGHT_BLOCKED",
        "reason": "STAGE02_PACKAGE_MALFORMED",
        "decision": "blocked",
        "diagnostics": [
          {
            "code": "DOCX_CONTENT_PREVIEW_PREFLIGHT_BLOCKED",
            "severity": "error",
            "message": "content preview blocked before semantic pass by DOCX intake preflight",
            "sourceCode": "STAGE02_PACKAGE_MALFORMED"
          }
        ],
        "evidence": [
          {
            "kind": "preflight",
            "sourceCode": "STAGE02_PACKAGE_MALFORMED"
          }
        ],
        "budgets": {
          "maxMainDocumentBytes": 33554432,
          "maxParagraphs": 64000,
          "maxTextChars": 5000000,
          "maxDiagnostics": 200
        },
        "preflightSummary": {
          "status": "rejected",
          "decision": "quarantined",
          "code": "STAGE02_PACKAGE_MALFORMED",
          "reason": "STAGE02_PACKAGE_MALFORMED",
          "gatePass": false,
          "packageClassification": "unavailable",
          "partPolicyDecision": "unavailable",
          "parserCandidateOnly": false
        },
        "contentPreview": null,
        "sourceArtifactSha256": null,
        "carrierIgnored": null,
        "parse": {
          "attempted": false,
          "completed": false
        }
      },
      "docxImportPreviewPlan": null
    }
  };
  const previewOp = wire.value.commandId;
  let respond = () => structuredClone(wire);
  const fixture = await setup(t, [], () => respond());
  const { context, host, button, bridgeRequests, createRequests, library } = fixture;
  const draft = 'Несохранённая глава о береге 🪶';
  host.editor = { ...host.editor, content: draft, plainText: draft, generation: host.editor.generation + 1,
    selectionRange: { start: 4, end: 9 } };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: host.editor.generation,
  });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));

  const statusElement = { textContent: 'Готово', style: { visibility: '' } };
  Object.assign(context, {
    crypto: { randomUUID: () => wire.value.requestId.slice('docx-import-'.length) },
    statusElement, initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    uiErrorMapDoc: require('../../src/runtime-governance/renderer/ui-errors.json'),
  });
  vm.runInContext([
    sourceBetween('const UI_ERROR_MAP_SCHEMA_VERSION =', 'const ZOOM_DEFAULT ='),
    sourceBetween('function sanitizeUiErrorMap(', 'async function invokePreloadUiCommandBridge('),
    sourceBetween('function updateStatusText(', 'function holdInitialDocumentFailure('),
    sourceBetween('function openSimpleModal(', 'function filterCommandPaletteEntries('),
    sourceBetween('function summarizeDocxImportPreview(', 'function closeDocxImportPreviewModal('),
  ].join('\n'), context);
  const dispatch = context.dispatchUiCommand;
  const replies = [];
  context.dispatchUiCommand = async (id, payload, options) => {
    const result = await dispatch(id, payload, options);
    replies.push(structuredClone({ id, payload, result }));
    return result;
  };

  const events = [];
  const originalSend = host.window.webContents.send;
  host.window.webContents.send = function(channel, payload) {
    if (channel === 'editor:set-text' || channel === 'editor:selection' || channel === 'set-dirty') {
      events.push(structuredClone({ channel, payload }));
    }
    return originalSend.call(this, channel, payload);
  };
  const observe = () => ({
    message: context.docxImportPreviewMessage.textContent,
    status: [statusElement.textContent, statusElement.style.visibility],
    hidden: context.docxImportPreviewModal.hidden,
    busy: context.docxImportPreviewModal.ariaBusy,
    createDisabled: button.disabled,
    hasPlan: context.pendingDocxImportPreviewPlan !== null,
  });
  const physical = () => ({ editor: structuredClone(host.editor), library: inventory(library) });
  const before = physical();

  await context.openDocxImportPreviewFlow();
  const blocked = observe();

  const quarantined = structuredClone(wire);
  const contentReport = quarantined.value.docxContentPreviewReport;
  const unrelatedReason = 'STAGE02_PACKAGE_QUARANTINED';
  contentReport.reason = unrelatedReason;
  contentReport.preflightSummary.code = contentReport.preflightSummary.reason = unrelatedReason;
  contentReport.diagnostics[0].sourceCode = contentReport.evidence[0].sourceCode = unrelatedReason;
  respond = () => quarantined;
  await context.openDocxImportPreviewFlow();
  const otherBlocked = observe();

  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  respond = () => { entered.resolve(); return pending.promise; };
  const late = context.openDocxImportPreviewFlow();
  await Promise.race([entered.promise, late.then(() => assert.fail('Preview did not reach the deferred reply'))]);
  context.currentDocumentId = 'newer-scene';
  context.atlasPublicationEpoch++;
  context.updateStatusText('Любая более свежая строка статуса', { visible: true });
  const preparingMessage = context.docxImportPreviewMessage.textContent;
  pending.resolve(structuredClone(wire));
  await late;
  const afterLate = observe();
  const after = physical();

  t.diagnostic(JSON.stringify({ blocked, otherBlocked, afterLate, before, after, events, bridgeRequests,
    createRequests, picks: fixture.picks, replies }));

  assert.deepEqual(after, before);
  assert.deepEqual(events, []);
  assert.deepEqual(createRequests, []);
  assert.equal(fixture.picks, 0);
  assert.deepEqual(bridgeRequests, Array.from({ length: 3 }, () => ({ commandId: previewOp, action: undefined })));
  assert.deepEqual(replies.map(row => row.payload.requestId), Array(3).fill(wire.value.requestId));
  assert.deepEqual(replies.map(row => row.result.value.localFilePreview), [wire.value, quarantined.value, wire.value]);
  assert.deepEqual(replies.map(row => row.result.value.newProjectPreview), Array(3).fill({ ok: false }));
  fixture.assertNoWrites();

  assert.deepEqual(otherBlocked, {
    message: 'This document cannot be preserved by the supported import profile. No project was created; the original file is unchanged.',
    status: ['DOCX import preview ready', ''], hidden: false, busy: 'false', createDisabled: true, hasPlan: false,
  });
  assert.deepEqual({ blocked, afterLate }, {
    blocked: {
      message: 'The selected file could not be read as a DOCX. Close this preview and choose a valid DOCX file. No project was created. The original file is unchanged.',
      status: ['Could not read the selected DOCX.', 'visible'], hidden: false, busy: 'false', createDisabled: true, hasPlan: false,
    },
    afterLate: {
      message: preparingMessage, status: ['Любая более свежая строка статуса', 'visible'],
      hidden: true, busy: 'false', createDisabled: true, hasPlan: false,
    },
  });
});

test('oversize DOCX Preview explains the limit without replacing a newer scene status', async t => {
  const previewOp = 'cmd.project.docx.previewLocalFile';
  const sizeReason = 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE';
  // The actual normalized Main reply for a 16,777,217-byte local DOCX Preview.
  const wire = {
    ok: false, reason: sizeReason,
    value: { ok: false, error: {
      code: 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE', op: previewOp,
      reason: sizeReason, details: { maxBytes: 16777216 },
    } },
    code: sizeReason,
  };
  let respond = () => structuredClone(wire);
  const fixture = await setup(t, [], runPreview => respond(runPreview));
  const { context, host, button, bridgeRequests, createRequests } = fixture;
  const draft = 'Несохранённая глава о береге 🪶';
  host.editor = { ...host.editor, content: draft, plainText: draft, generation: host.editor.generation + 1,
    selectionRange: { start: 4, end: 9 } };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: host.editor.generation,
  });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const before = structuredClone(host.editor);

  const statusElement = { textContent: 'Готово', style: { visibility: '' } };
  Object.assign(context, {
    statusElement, initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    uiErrorMapDoc: require('../../src/runtime-governance/renderer/ui-errors.json'),
  });
  vm.runInContext([
    sourceBetween('const UI_ERROR_MAP_SCHEMA_VERSION =', 'const ZOOM_DEFAULT ='),
    sourceBetween('function sanitizeUiErrorMap(', 'async function invokePreloadUiCommandBridge('),
    sourceBetween('function updateStatusText(', 'function holdInitialDocumentFailure('),
    sourceBetween('function openSimpleModal(', 'function filterCommandPaletteEntries('),
  ].join('\n'), context);
  const actualDispatch = context.dispatchUiCommand;
  const replies = [];
  context.dispatchUiCommand = async (...args) => {
    const result = await actualDispatch(...args);
    replies.push(structuredClone(result));
    return result;
  };
  const status = () => [statusElement.textContent, statusElement.style.visibility];
  const assertClosed = () => {
    assert.equal(context.pendingDocxImportAttempt, null);
    assert.equal(context.pendingDocxImportPreviewValue, null);
    assert.equal(context.pendingDocxImportPreviewPlan, null);
    assert.equal(context.docxImportPreviewModal.hidden, true);
    assert.equal(context.docxImportPreviewModal.ariaBusy, 'false');
    assert.equal(button.disabled, true);
  };

  await context.openDocxImportPreviewFlow();
  const refused = status();
  assert.equal(replies[0].ok, false);
  assert.deepEqual(replies[0].error, wire.value.error);
  assertClosed();
  assert.equal(fixture.picks, 0);

  respond = () => ({ ok: false, value: { ok: false, error: {
    code: 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_FAILED', op: previewOp, reason: 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_FAILED',
  } } });
  await context.openDocxImportPreviewFlow();
  assert.deepEqual(status(), ['Операция не выполнена', 'visible']);
  assertClosed();

  let cancelPicks = 0;
  host.openDialog = async () => { cancelPicks++; return { canceled: true, filePaths: [] }; };
  respond = runPreview => runPreview();
  await context.openDocxImportPreviewFlow();
  assert.equal(cancelPicks, 1);
  assert.equal(replies[2].error.code, 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_PICKER_CANCELLED');
  assert.deepEqual(status(), ['Операция не выполнена', 'visible']);
  assertClosed();

  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  respond = () => { entered.resolve(); return pending.promise; };
  const late = context.openDocxImportPreviewFlow();
  await Promise.race([entered.promise, late.then(() => assert.fail('Preview did not reach the deferred reply'))]);
  assert.equal(context.docxImportPreviewModal.hidden, false);
  assert.equal(context.docxImportPreviewModal.ariaBusy, 'true');
  context.currentDocumentId = 'another-scene';
  context.atlasPublicationEpoch++;
  context.updateStatusText('Любая более свежая строка статуса');
  pending.resolve(structuredClone(wire));
  await late;
  assert.deepEqual(replies[3].error, wire.value.error);
  assertClosed();
  assert.deepEqual(bridgeRequests, Array.from({ length: 4 }, () => ({ commandId: previewOp, action: undefined })));
  assert.deepEqual(createRequests, []);
  assert.deepEqual(host.editor, before);
  fixture.assertNoWrites();
  t.diagnostic(JSON.stringify({ code: wire.value.error.code, refused, afterLate: status(), cancelled: cancelPicks }));
  assert.deepEqual({ refused, afterLate: status() }, {
    refused: ['Файл DOCX превышает 16 МиБ. Выберите файл меньшего размера.', 'visible'],
    afterLate: ['Любая более свежая строка статуса', ''],
  });
});

test('DOCX ready Cancel returns the next key to the same dirty draft', async t => {
  const fixture = await setup(t);
  const { context, host, originalProjectId, bridgeRequests, createRequests } = fixture;
  const { Schema } = require('@tiptap/pm/model');
  const { EditorState, TextSelection } = require('@tiptap/pm/state');
  const schema = new Schema({ nodes: {
    doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {},
  } });
  const draft = 'Черновик 🪶 на берегу.';
  let state = EditorState.create({ doc: schema.node('doc', null, [schema.node('paragraph', null, schema.text(draft))]) });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 4, 9)));
  const original = state;
  const documentId = host.editor.documentId;
  assert.match(documentId, /^tree-node-[a-f0-9]{32}$/u);
  const subject = await host.main.resolveProjectTreeNodeIdentity(documentId, originalProjectId);
  assert.equal(subject.nodeId, documentId);
  const saved = fs.readFileSync(subject.nodePath);
  const dirty = async generation => {
    host.editor = { ...host.editor, generation, content: state.doc.textContent, plainText: state.doc.textContent };
    const sent = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(sent.ok, true, JSON.stringify(sent));
  };
  await dirty(1);

  // Follow the Search Escape test's focus and default-input model. A hidden
  // control relinquishes focus and only a key targeting the editor edits PM.
  let active, appFocused = true;
  class Element extends EventTarget {
    constructor(tagName, parent = null) {
      super();
      this.tagName = tagName;
      this.parent = parent;
      this.isConnected = true;
    }
    get hidden() { return this.isHidden === true; }
    set hidden(value) {
      this.isHidden = value;
      if (value) this.onHide?.();
    }
    getClientRects() {
      return this.isConnected && !this.hidden && (!this.parent || this.parent.getClientRects().length) ? [{}] : [];
    }
    contains(node) {
      return node === this || !!node?.parent && this.contains(node.parent);
    }
    focus() { if (this.getClientRects().length) active = this; }
  }
  const body = new Element('BODY');
  const panel = new Element('DIV', body);
  panel.classList = { contains: name => name === 'active' };
  const editor = new Element('DIV', panel);
  editor.isContentEditable = true;
  const modal = new Element('DIV', body), otherModal = new Element('DIALOG', body);
  const cancel = new Element('BUTTON', modal), backdrop = new Element('DIV', modal);
  const outside = new Element('BUTTON', body);
  modal.hidden = otherModal.hidden = true;
  const openModals = () => [modal, otherModal].filter(node => !node.hidden);
  const document = {
    body, hasFocus: () => appFocused,
    get activeElement() {
      if (active && !active.getClientRects().length) active = body;
      return active;
    },
    querySelector: () => openModals()[0] || null,
    querySelectorAll: openModals,
  };
  const focusCalls = [];
  const view = {
    dom: editor, editable: true, get state() { return state; },
    focus() { focusCalls.push(editor); editor.focus(); },
  };
  const primary = { view, get isEditable() { return view.editable; }, isDestroyed: false };
  Object.assign(context, {
    document, HTMLElement: Element, HTMLButtonElement: Element, editor, editorPanel: panel,
    mainContent: { classList: { contains: name => name === 'main-content--editor' } },
    primaryTiptapEditor: primary, currentDocumentKind: 'scene', localDirty: true, localEditGeneration: 1,
    flowModeState: { active: false }, legacyCompositionActive: false, fullEnvironmentComposing: false,
    isLinkDialogOpen: () => false, activeNumberingDialog: null,
    docxImportPreviewModal: modal, docxImportPreviewCancelButtons: [backdrop, cancel],
  });
  vm.runInContext([
    sourceBetween('function openSimpleModal(', 'function filterCommandPaletteEntries('),
    sourceBetween('function focusEditorSurface(', 'function normalizeProjectId('),
    sourceBetween('docxImportPreviewCancelButtons.forEach(', 'docxImportPreviewConfirmButtons.forEach('),
  ].join('\n'), context);
  editor.focus();
  await context.openDocxImportPreviewFlow();
  assert.equal(context.pendingDocxImportAttempt.phase, 'ready');
  assert.equal(context.pendingDocxImportPreviewValue.newProjectPreview.ok, true);
  assert.equal(fixture.picks, 1);
  assert.deepEqual(bridgeRequests, [
    { commandId: 'cmd.project.docx.previewLocalFile', action: undefined },
    { commandId: 'cmd.project.docx.previewImportPlan', action: undefined },
    { commandId: 'cmd.project.lifecycle.create', action: 'preview' },
  ]);
  const ready = Object.fromEntries([
    'pendingDocxImportAttempt', 'pendingDocxImportPreviewValue', 'pendingDocxImportPreviewPlan',
  ].map(name => [name, context[name]]));
  const click = (button = cancel, detail = 0) => {
    const event = new Event('click');
    Object.defineProperty(event, 'detail', { value: detail });
    button.dispatchEvent(event);
  };
  cancel.focus();
  click();
  assert.equal(modal.hidden, true);
  assert.equal(context.pendingDocxImportAttempt, null);
  assert.equal(state, original);
  const focusAfterClick = document.activeElement;
  let typing;
  editor.addEventListener('keydown', event => {
    state = state.apply(state.tr.insertText(event.key));
    typing = dirty(2);
  });
  const keydown = new Event('keydown');
  Object.defineProperty(keydown, 'key', { value: 'Ж' });
  document.activeElement.dispatchEvent(keydown);
  await typing;
  fixture.assertNoWrites();
  assert.deepEqual(fs.readFileSync(subject.nodePath), saved);
  assert.equal(createRequests.length, 0);
  assert.equal(bridgeRequests.length, 3);
  assert.equal(host.editor.documentId, documentId);
  t.diagnostic(JSON.stringify({
    projectId: originalProjectId, documentId, preview: 'ready', focus: focusAfterClick.tagName,
    editorFocusCalls: focusCalls.length, selection: [original.selection.from, original.selection.to],
    nextKeyEdited: state !== original, savedSceneSha256: digest(saved),
  }));
  assert.equal(focusAfterClick, editor, 'explicit ready Cancel must restore the same editor');
  assert.equal(state.doc.textContent, draft.slice(0, 3) + 'Ж' + draft.slice(8));
  assert.equal(state.selection.from, 5);
  assert.deepEqual(focusCalls, [editor]);

  const cases = [
    ['new document', () => { context.currentDocumentId = 'new-document'; }],
    ['new publication', () => { context.currentTreeContentPublicationId = 'new-publication'; }],
    ['remounted same document', () => { state = EditorState.create({ doc: schema.nodeFromJSON(original.doc.toJSON()) }); }],
    ['read-only', () => { view.editable = false; }],
    ['tab changes', () => { context.currentLeftTab = 'outline'; }],
    ['another modal', () => { otherModal.hidden = false; }],
    ['focus outside', () => outside.focus()],
    ['focus moves while hiding', () => { modal.onHide = () => outside.focus(); }],
    ['application not focused', () => { appFocused = false; }],
    ['Flow', () => { context.flowModeState.active = true; }],
    ['composition', () => { context.fullEnvironmentComposing = true; }],
    ['backdrop', () => body.focus(), backdrop, 1],
    ['body without pointer ownership', () => body.focus()],
  ];
  for (const [name, disturb, button, detail] of cases) {
    Object.assign(context, ready, {
      currentDocumentId: documentId, currentTreeContentPublicationId: '', currentLeftTab: 'project',
      fullEnvironmentComposing: false,
    });
    state = original;
    context.flowModeState.active = false;
    appFocused = view.editable = true;
    focusCalls.length = 0;
    otherModal.hidden = true;
    modal.onHide = null;
    modal.hidden = false;
    cancel.focus();
    disturb();
    click(button, detail);
    assert.equal(modal.hidden, true, name);
    assert.equal(context.pendingDocxImportAttempt, null, name);
    assert.equal(focusCalls.length, 0, name);
  }
  Object.assign(context, ready);
  modal.hidden = false;
  body.focus();
  click(cancel, 1);
  assert.deepEqual(focusCalls, [editor], 'visible pointer Cancel owns the body-focus fallback');
  assert.equal(bridgeRequests.length, 3);
  fixture.assertNoWrites();
});

test('Content Import focuses DOCX before a file is chosen', async t => {
  let focusedElement;
  class Element {
    constructor(tagName, parentElement = null, attributes = {}) {
      this.tagName = tagName;
      this.parentElement = parentElement;
      this.attributes = attributes;
      this.dataset = attributes['data-import-surface-format']
        ? { importSurfaceFormat: attributes['data-import-surface-format'] } : {};
      this.children = [];
      this.isConnected = true;
      this.hidden = this.disabled = this.inert = false;
      this.isContentEditable = attributes.role === 'textbox';
      this.tabIndex = tagName === 'BUTTON' ? 0 : -1;
      parentElement?.children.push(this);
    }

    contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    matches(selector) {
      if (selector === '[inert]') return this.inert;
      if (selector === '[hidden]') return this.hidden;
      if (selector === 'button') return this.tagName === 'BUTTON';
      if (selector === '[data-import-surface-format]' || selector === 'button[data-import-surface-format]') {
        return this.tagName === 'BUTTON' && Boolean(this.dataset.importSurfaceFormat);
      }
      const format = /^button\[data-import-surface-format="([^"]+)"\]$/u.exec(selector);
      return Boolean(format && this.tagName === 'BUTTON' && this.dataset.importSurfaceFormat === format[1]);
    }

    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...(selector.split(',').some(part => child.matches(part.trim())) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getClientRects() { return this.closest('[hidden]') ? [] : [{}]; }
    focus() {
      if (!this.disabled && !this.closest('[inert]') && this.getClientRects().length) focusedElement = this;
    }
  }

  const body = new Element('BODY');
  const workspace = new Element('DIV', body);
  const sceneEditor = new Element('DIV', workspace, { role: 'textbox', 'aria-label': 'Текст сцены' });
  const modal = new Element('DIV', body);
  const dialog = new Element('DIV', modal, { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Content Import' });
  const docx = new Element('BUTTON', dialog, { 'data-import-surface-format': 'docx' });
  const txt = new Element('BUTTON', dialog, { 'data-import-surface-format': 'txt' });
  const cancel = new Element('BUTTON', dialog);
  const preview = new Element('DIV', body);
  modal.hidden = preview.hidden = true;
  const document = { body, hasFocus: () => true,
    querySelector: selector => body.querySelector(selector), querySelectorAll: selector => body.querySelectorAll(selector),
    get activeElement() { return focusedElement; } };
  const editorView = { dom: sceneEditor, state: { doc: { textContent: 'R' }, selection: { from: 2, to: 2 } } };
  const status = { textContent: '' };
  const downstream = [];
  const commandId = 'cmd.project.importDocxV1';
  const context = vm.createContext({
    document, HTMLElement: Element, editor: sceneEditor, primaryTiptapEditor: { view: editorView, isEditable: true },
    isTiptapMode: true, currentMode: 'write', currentProjectId: 'book', currentDocumentId: 'scene',
    currentDocumentKind: 'scene', atlasPublicationEpoch: 0, currentTreeContentPublicationId: 'publication',
    currentLeftTab: 'roman', currentRightTab: '', fullEnvironmentComposing: false, legacyCompositionActive: false,
    flowModeState: { active: false }, isLinkDialogOpen: () => false, activeNumberingDialog: null,
    editorPanel: { classList: { contains: name => name === 'active' } },
    importSurfaceModal: modal, importSurfaceStatus: status, importSurfaceDetail: { textContent: '' },
    importSurfaceFormatButtons: [docx, txt], importSurfaceCloseButtons: [cancel],
    docxImportPreviewModal: preview, docxImportChooserInvoker: null,
    COMMAND_IDS: { PROJECT_IMPORT_DOCX_V1: commandId },
    dispatchUiCommand(id) { downstream.push(id); },
    openDocxImportPreviewFlow() { downstream.push('open-docx-preview'); },
  });
  vm.runInContext([
    sourceBetween('function openSimpleModal(', 'function filterCommandPaletteEntries('),
    sourceBetween('function setImportSurfaceStatus(', 'function setExportSurfaceStatus('),
    sourceBetween('function captureDocxImportInvoker(', 'function cancelDocxImportPreviewFromControl('),
  ].join('\n'), context);
  const handlers = vm.runInContext(
    '({'+sourceBetween("      openImportSurface: (commandId = '')", '      openExportSurface: ')+'})', context);
  const bridgeSource = fs.readFileSync(path.resolve('src/renderer/tiptap/runtimeBridge.js'));
  const { createTiptapRuntimeBridge } = await import('data:text/javascript;base64,'+bridgeSource.toString('base64'));
  const bridge = createTiptapRuntimeBridge({ runtimeHandlers: handlers });

  sceneEditor.focus();
  assert.equal(document.activeElement, sceneEditor);
  assert.equal(modal.hidden, true);
  const originalSelection = { ...editorView.state.selection };
  const received = bridge.handleRuntimeCommand({ commandId, payload: { source: 'menu' }, command: 'open-import-docx-preview' });
  assert.deepEqual([received.handled, received.commandId], [true, commandId]);
  assert.deepEqual([modal.hidden, dialog.getAttribute('aria-label'), dialog.getAttribute('role'),
    dialog.getAttribute('aria-modal')], [false, 'Content Import', 'dialog', 'true']);
  assert.match(status.textContent, /^DOCX selected\. /u);
  assert.equal(dialog.querySelector('button[data-import-surface-format="docx"]'), docx);
  assert.ok(dialog.contains(docx) && docx.isConnected && !docx.disabled && docx.getClientRects().length > 0);
  assert.equal(editorView.dom, sceneEditor);
  assert.deepEqual(editorView.state.selection, originalSelection);
  assert.equal(editorView.state.doc.textContent, 'R');
  assert.equal(preview.hidden, true);
  assert.deepEqual(downstream, []);
  const focusInDialog = dialog.contains(document.activeElement);
  const activeIsDocx = document.activeElement === docx;
  t.diagnostic('qualified Content Import + enabled DOCX; original editor focus='+String(document.activeElement === sceneEditor)
    +'; focus inside='+String(focusInDialog)+'; selection unchanged; downstream calls=0');
  assert.ok(focusInDialog && activeIsDocx, 'visible Content Import must focus its enabled DOCX button before format selection');
});

test('DOCX preview confines keyboard input and restores the original chooser invoker', async () => {
  let active;
  class Element {
    constructor(tagName, parentElement) {
      this.tagName = tagName;
      this.parentElement = parentElement;
      this.children = [];
      this.isConnected = true;
      this.hidden = this.disabled = this.inert = false;
      this.tabIndex = tagName === 'DIV' || tagName === 'BODY' ? -1 : 0;
      this.listeners = new Map();
      parentElement?.children.push(this);
    }
    getClientRects() {
      return !this.hidden && (!this.parentElement || this.parentElement.getClientRects().length) ? [{}] : [];
    }
    contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement); }
    closest(selector) {
      assert.equal(selector, '[inert]');
      return this.inert ? this : this.parentElement?.closest(selector);
    }
    focus() { if (this.getClientRects().length && !this.closest('[inert]')) active = this; }
    querySelectorAll() { return this.children; }
    addEventListener(type, listener, capture = false) {
      const listeners = this.listeners.get(type) ?? [];
      listeners.push({ listener, capture });
      this.listeners.set(type, listeners);
    }
  }
  const doc = new Element('DOCUMENT'), body = new Element('BODY', doc);
  const background = new Element('DIV', body), invoker = new Element('BUTTON', background);
  const rowB = new Element('BUTTON', background), foreign = new Element('DIV', body);
  const chooser = new Element('DIV', body), format = new Element('BUTTON', chooser);
  const modal = new Element('DIV', body);
  const loss = new Element('TEXTAREA', modal), cancel = new Element('BUTTON', modal);
  const confirm = new Element('BUTTON', modal);
  foreign.inert = chooser.hidden = modal.hidden = true;
  Object.assign(doc, { body, hasFocus: () => true, querySelector: () => null,
    querySelectorAll: () => [chooser, modal].filter(node => !node.hidden) });
  Object.defineProperty(doc, 'activeElement', {
    get() { if (!active.getClientRects().length) active = body; return active; },
  });
  const commands = [];
  const preview = Promise.withResolvers();
  const context = vm.createContext({
    document: doc, HTMLElement: Element, editor: null, currentProjectId: 'book', currentDocumentId: 'scene-a',
    atlasPublicationEpoch: 0, docxImportChooserInvoker: null, importSurfaceModal: chooser,
    docxImportPreviewModal: modal, docxImportPreviewCancelButtons: [cancel], docxImportPreviewConfirmButtons: [confirm],
    docxImportPreviewMessage: { textContent: "" }, docxImportPreviewLoss: null,
    pendingDocxImportAttempt: null, pendingDocxImportPreviewPlan: null, pendingDocxImportPreviewValue: null,
    fullEnvironmentComposing: false, legacyCompositionActive: false,
    crypto: { randomUUID }, COMMAND_IDS: {
      PROJECT_IMPORT_DOCX_V1: 'docx', PROJECT_OPEN: 'cmd.project.open', PROJECT_SAVE: 'cmd.project.save',
    },
    isMac: true, isLinkDialogOpen: () => false, configuratorPanel: null,
    leftRailOverlayOpen: false, rightRailOverlayOpen: false, flowModeState: { active: false },
    setLeftRailOverlayOpen(open) { context.leftRailOverlayOpen = open; },
    setImportSurfaceStatus() {}, updateStatusText() {},
    getDocxImportPreviewPlanFromValue: () => ({ ok: true }),
    summarizeDocxImportPreview: () => 'Ready',
    dispatchUiCommand(id, payload) { commands.push({ id, payload }); return preview.promise; },
  });
  vm.runInContext([
    sourceBetween('function openSimpleModal(', 'function filterCommandPaletteEntries('),
    sourceBetween('function normalizeSurfaceCommandId(', 'function setExportSurfaceStatus('),
    sourceBetween('function closeDocxImportPreviewModal(', 'function summarizeTxtImportPreview('),
    sourceBetween("document.addEventListener('keydown', handleDocxImportPreviewInput", 'docxImportPreviewConfirmButtons.forEach((button) => {\n  button.addEventListener'),
    sourceBetween("document.addEventListener('keydown', (event) => {\n  if (isLinkDialogOpen())",
      "document.addEventListener('selectionchange', syncAlignmentButtonsToSelection);"),
  ].join('\n'), context);
  assert.deepEqual(doc.listeners.get('keydown').map(entry => entry.capture), [true, true]);
  assert.deepEqual(doc.listeners.get('click').map(entry => entry.capture), [true]);
  const send = (target, key, options = {}) => {
    const event = {
      type: key ? 'keydown' : 'click', key, target, prevented: false, stopped: false, ...options,
      preventDefault() { this.prevented = true; },
      stopPropagation() { this.stopped = true; },
    };
    // stopPropagation still lets both listeners on the same document node see this event.
    for (const { listener } of doc.listeners.get(event.type)) listener(event);
    if (!event.stopped && key && modal.contains(target)) {
      for (const { listener } of modal.listeners.get('keydown')) listener(event);
    }
    return [event.prevented, event.stopped];
  };

  invoker.focus();
  context.openImportSurfaceModal();
  format.focus();
  context.openImportSurfaceModal();
  const pending = context.runImportSurfaceFormat('docx');
  assert.equal(chooser.hidden, true);
  assert.equal(modal.hidden, false);
  assert.equal(doc.activeElement, cancel);
  assert.equal(background.inert, true);
  rowB.focus();
  assert.equal(doc.activeElement, cancel);
  assert.deepEqual(send(rowB), [true, true]);
  for (const [isMac, modifier] of [[true, 'metaKey'], [false, 'ctrlKey']]) {
    context.isMac = isMac;
    for (const key of ['o', 's']) {
      assert.deepEqual(send(cancel, key, { [modifier]: true }), [false, true]);
      assert.deepEqual(send(rowB, key, { [modifier]: true }), [true, true]);
    }
  }
  assert.deepEqual(commands.map(({ id }) => id), ['docx']);
  assert.deepEqual(send(cancel, 'Enter'), [false, true]);
  assert.deepEqual(send(cancel, ' '), [false, true]);

  loss.focus();
  preview.resolve({ ok: true, value: {
    target: 'new-project', localFilePreview: { requestId: 'issued', status: 'ready' },
    newProjectPreview: { ok: true },
  } });
  await pending;
  assert.equal(doc.activeElement, loss);
  assert.equal(confirm.disabled, false);
  assert.equal(context.pendingDocxImportAttempt.invoker.element, invoker);
  assert.deepEqual(send(loss, 'Tab', { shiftKey: true }), [true, true]);
  assert.equal(doc.activeElement, confirm);
  assert.deepEqual(send(confirm, 'Tab'), [true, true]);
  assert.equal(doc.activeElement, loss);
  assert.deepEqual(send(loss, 'Escape', { isComposing: true }), [false, true]);
  assert.equal(modal.hidden, false);
  context.leftRailOverlayOpen = true;
  assert.deepEqual(send(loss, 'Escape'), [true, true]);
  assert.equal(modal.hidden, true);
  assert.equal(context.leftRailOverlayOpen, true, 'the Escape which closed DOCX cannot close the rail');
  assert.equal(doc.activeElement, invoker);
  assert.equal(background.inert, false);
  assert.equal(foreign.inert, true);
  assert.deepEqual(send(rowB), [false, false]);
  assert.equal(commands.length, 1);
  assert.deepEqual(send(invoker, 'Escape'), [true, true]);
  assert.equal(context.leftRailOverlayOpen, false, 'a fresh Escape can close the rail');
  context.isMac = true;
  assert.deepEqual(send(invoker, 'o', { metaKey: true }), [true, false]);
  context.isMac = false;
  assert.deepEqual(send(invoker, 's', { ctrlKey: true }), [true, false]);
  assert.deepEqual(commands.map(({ id }) => id), ['docx', 'cmd.project.open', 'cmd.project.save']);

  cancel.focus = () => { throw new Error('injected focus failure'); };
  await context.openDocxImportPreviewFlow();
  assert.equal(modal.hidden, true);
  assert.equal(background.inert, false);
  assert.equal(foreign.inert, true);
  assert.equal(context.pendingDocxImportAttempt, null);
  assert.equal(commands.length, 3);
});

test('expired DOCX preview reselects the source instead of retrying the same import', async t => {
  const fixture = await setup(t);
  const { context } = fixture;
  const invoker = Object.freeze({});
  await context.openDocxImportPreviewFlow(invoker);
  const expiredRequestId = context.pendingDocxImportAttempt.requestId;
  assert.equal(context.pendingDocxImportAttempt.phase, 'ready');
  assert.equal(fixture.picks, 1);
  fixture.assertNoWrites();

  fixture.expire();
  await context.confirmDocxImportPreviewAndRun();
  assert.equal(fixture.lastMainCreate?.ok, false);
  assert.equal(fixture.lastMainCreate?.reason, expiredReason);
  fixture.assertNoWrites();
  assert.equal(context.pendingDocxImportAttempt.phase, 'reselect');
  assert.equal(fixture.lastImport.error?.reason, expiredReason);
  assert.equal(fixture.button.textContent, 'Select file again');
  assert.match(fixture.messages.at(-1), /Select the source file again/u);
  assert.equal(fixture.createRequests.length, 1);

  await context.confirmDocxImportPreviewAndRun();
  assert.equal(fixture.picks, 2);
  assert.equal(fixture.createRequests.length, 1);
  assert.notEqual(context.pendingDocxImportAttempt.requestId, expiredRequestId);
  assert.equal(context.pendingDocxImportAttempt.invoker, invoker);
  assert.equal(context.pendingDocxImportAttempt.phase, 'ready');
  assert.equal(fixture.button.textContent, 'Create new project');
  fixture.assertNoWrites();
});

test('generic or nested DOCX failures keep retry and a valid retry creates one book', async t => {
  const fixture = await setup(t, [
    { ok: false, value: { ok: false, reason: 'not a typed lifecycle reason' } },
    { ok: false, value: { ok: false, reason: expiredReason, error: { reason: 'DOCX_NEW_PROJECT_BUSY' } } },
  ]);
  const { context } = fixture;
  await context.openDocxImportPreviewFlow();
  const requestId = context.pendingDocxImportAttempt.requestId;
  for (const expected of [genericReason, 'DOCX_NEW_PROJECT_BUSY']) {
    await context.confirmDocxImportPreviewAndRun();
    assert.equal(fixture.lastImport.ok, false);
    assert.equal(fixture.lastImport.error?.reason, expected);
    assert.equal(context.pendingDocxImportAttempt.phase, 'retry');
    assert.equal(fixture.button.textContent, 'Retry import');
    fixture.assertNoWrites();
  }
  await context.confirmDocxImportPreviewAndRun();
  assert.equal(fixture.lastImport.ok, true);
  const imported = fixture.lastImport.value.projectId;
  assert.notEqual(imported, fixture.originalProjectId);
  assert.equal(fixture.host.editor.projectId, imported);
  assert.match(fixture.host.editor.documentId, /^tree-node-[a-f0-9]{32}$/u);
  const newBooks = fs.readdirSync(fixture.library).filter(name => name.startsWith('Word-'));
  assert.deepEqual(newBooks, ['Word-' + imported]);
  assert.equal(fixture.picks, 1);
  assert.deepEqual(fixture.createRequests.map(payload => payload.requestId), [requestId, requestId, requestId]);
});

function installDocxAdoptionModel(context) {
  Object.assign(context, {
    normalizeProjectId: value => typeof value === 'string' ? value.trim() : '',
    navigatorSelectionState: null, createNavigatorSelectionState: () => ({}), restoreSpatialLayoutState() {},
    adoptToolbarConfiguratorState() {}, toolbarConfiguratorProjectId: '',
    fullEnvironmentReadyProject: '', fullEnvironmentHydratedProject: '', fullEnvironmentToolbarProjection: null,
    invalidateAtlasSemanticDiffForProjectChange() {}, clearPeriodicBackupStatus() {},
    expandedNodesByTab: new Map(),
  });
  const receiver = sourceBetween('window.electronAPI.onEditorSetText((payload) => {', 'window.electronAPI.onEditorTextRequest(');
  const adoptionStart = receiver.indexOf('    if (hasDocumentId) {');
  const adoptionEnd = receiver.indexOf('    if (hasBookProfile) {', adoptionStart);
  const witnessStart = receiver.indexOf('    const docxOpening = recordDocxOpeningPublication(');
  const witnessEnd = receiver.indexOf('    if (previousProjectId !== currentProjectId) {', witnessStart);
  assert(adoptionStart >= 0 && adoptionEnd > adoptionStart && witnessStart >= 0 && witnessEnd > witnessStart);
  vm.runInContext(sourceBetween('function isProjectTreeDocumentId(', 'function findTreeNodeById(')
    + sourceBetween('function invalidateAtlasPublications(', 'function captureAtlasPublication(')
    + `function adoptDocxTestScene(payload) {
      const parsed = { issue: null }, treeContentParsed = null;
      const { projectId, documentId, kind } = payload;
      const hasProjectId = true, hasDocumentId = true, hasKind = true;
      invalidateAtlasPublications();
      ${receiver.slice(adoptionStart, adoptionEnd)}
      ${receiver.slice(witnessStart, witnessEnd)}
    }`, context);
}

function installDocxTerminalPresentation(context, readTree) {
  Object.assign(context, {
    window: { electronAPI: { invokeWorkspaceQueryBridge() {} } },
    invokeWorkspaceQueryBridge: readTree,
    PROJECT_TREE_QUERY_ID: 'query.project.tree', treeQueryGeneration: 0, activeTab: 'project',
    treeRoot: null, treeMutationProjection: null, treeContainer: null, activeDocumentRevealRequested: false,
    renderTree() {}, withEditorModeCommandPayload: payload => ({ ...payload, editorMode: 'tiptap' }),
    statusElement: { style: {} }, captureOrdinarySaveView: () => null,
    mapCommandErrorToUi: () => ({ userMessage: 'Generic failure' }),
  });
  vm.runInContext(sourceBetween('async function dispatchUiCommand(', 'async function invokePreloadUiCommandBridge(')
    + sourceBetween('async function loadTreeForPresentation(', 'function unwrapBridgeResult('), context);
}

test('DOCX completion follows the owned Open scene in either publication order and ignores stale outcomes', async t => {
  const success = 'Word manuscript imported into a new project';
  const fallback = 'New project saved. Open it from the project library when ready.';
  let seed;
  for (const treeFirst of [false, true]) {
    await t.test(treeFirst ? 'tree first' : 'editor first', { timeout: 10000 }, async t => {
      let context;
      let actualOpen;
      const fixture = await setup(t, [], null, async ({ opening, invoke, host }) => {
        const response = await invoke();
        if (!opening) return response;
        actualOpen = response.value ?? response;
        assert.equal(actualOpen.opened, true);
        assert.equal(host.editor.documentId, actualOpen.documentId);
        assert.deepEqual([host.editor.projectId, host.editor.kind], [actualOpen.projectId, 'scene']);
        if (treeFirst) await context.loadTreeForPresentation();
        assert.equal(context.pendingDocxImportAttempt.opening.scene, undefined);
        context.adoptDocxTestScene(host.editor);
        if (!treeFirst) await context.loadTreeForPresentation();
        context.updateStatusText('Проект открыт с первой сцены');
        assert.equal(context.pendingDocxImportAttempt.opening.scene.documentId, actualOpen.documentId);
        assert(!fixture.messages.includes(success));
        return response;
      });
      context = fixture.context;
      installDocxTerminalPresentation(context, () => ({ ok: true, projectId: actualOpen.projectId, root: null }));
      const presentation = [];
      context.updateStatusText = (message, options) => {
        fixture.messages.push(message);
        presentation.push([message, options]);
      };
      await context.openDocxImportPreviewFlow();
      await context.confirmDocxImportPreviewAndRun();
      assert.equal(context.pendingDocxImportAttempt, null);
      assert.deepEqual([context.currentProjectId, context.currentDocumentId], [actualOpen.projectId, actualOpen.documentId]);
      const shown = presentation.filter(([message]) => message === success);
      assert.equal(shown.length, 1);
      assert.equal(shown[0][1].visible, true);
      assert.equal(shown[0][1].transient, true);
      const book = path.join(fixture.library, 'Word-' + actualOpen.projectId);
      assert.equal(fs.readFileSync(path.join(book, 'roman', 'Imported', '0001 Imported DOCX.txt'), 'utf8'), fixture.host.editor.content);
      assert.deepEqual(fs.readdirSync(fixture.library).filter(name => name.startsWith('Word-')), [path.basename(book)]);
      assert.equal(fixture.createRequests.length, 1);
      assert.equal(fixture.bridgeRequests.filter(row => row.commandId === 'cmd.project.lifecycle.open').length, 1);
      assert.equal(fixture.picks, 1);
      seed = {
        sourceProjectId: fixture.originalProjectId, projectId: actualOpen.projectId,
        documentId: actualOpen.documentId, publication: structuredClone(fixture.host.editor),
      };
    });
  }

  for (const variant of ['source changes before Create returns', 'cancelled Open', 'refused Open', 'tree without adopted scene',
    'foreign project then late success', 'foreign project then late refusal', 'replacement scene before reply',
    'same scene republished before reply', 'replacement during awaited tree error', 'replacement during awaited tree rejection',
    'closed attempt', 'replaced attempt',
    'wrong Open scene ID', 'missing Open scene ID', 'visible Save before cancelled Open',
    'visible Save during awaited tree', 'visible Save during rejected tree', 'visible warning before target Open reply']) {
    await t.test(variant, { timeout: 5000 }, async () => {
      const attempt = { requestId: 'original', projectId: seed.sourceProjectId, phase: 'ready' };
      const replacement = { requestId: 'newer', projectId: seed.projectId, phase: 'ready' };
      const create = Promise.withResolvers(), opening = Promise.withResolvers(), tree = Promise.withResolvers();
      const enteredOpen = Promise.withResolvers(), enteredTree = Promise.withResolvers();
      const statuses = [], calls = [];
      const context = vm.createContext({
        COMMAND_IDS: { PROJECT_IMPORT_DOCX_V1: 'create' }, EXTRA_COMMAND_IDS: { PROJECT_LIFECYCLE_OPEN: 'open' },
        COMMAND_BUS_ROUTE: 'command.bus', runCommand: null, currentProjectId: seed.sourceProjectId,
        currentDocumentId: 'tree-node-' + '0'.repeat(32), atlasPublicationEpoch: 0, heldCommandStatusMessage: false,
        pendingDocxImportAttempt: attempt, pendingDocxImportPreviewValue: { target: 'new-project', docxImportPreviewRef: 'issued' },
        pendingDocxImportPreviewPlan: { ok: true }, docxImportPreviewModal: null, hideDocxImportPreview() {},
        updateStatusText(message, options) { if (message) statuses.push([message, options]); },
        runCommandThroughBus(_runner, id) {
          calls.push(id);
          if (id === 'create') return create.promise;
          enteredOpen.resolve();
          return opening.promise;
        },
      });
      installDocxAdoptionModel(context);
      installDocxTerminalPresentation(context, () => { enteredTree.resolve(); return tree.promise; });
      if (variant.startsWith('visible ')) {
        Object.assign(context, { currentDocumentKind: 'scene', localEditGeneration: 3, lastAckedGeneration: 3,
          localDirty: false, initialDocumentFailureStatus: null, updateStatusIndicators() {} });
        const record = context.updateStatusText;
        vm.runInContext(sourceBetween('function updateStatusText(', 'function clearPeriodicBackupStatus(')
          + sourceBetween('function captureOrdinarySaveView(', 'function clearAcknowledgedSaveStatuses('), context);
        const updateStatusText = context.updateStatusText;
        context.updateStatusText = (message, options) => {
          updateStatusText(message, options);
          record(message, options);
        };
      }
      const showNewerSave = () => {
        context.rememberOrdinarySaveAttempt({ ordinarySaveAttempt: 1 });
        context.presentOrdinarySaveOutcome({ outcome: 'saved', attempt: 1, projectId: context.currentProjectId,
          documentId: context.currentDocumentId, generation: context.localEditGeneration, message: 'Сохранено' });
        assert.equal(context.statusElement.textContent, 'Сохранено');
        assert.equal(context.statusElement.style.visibility, 'visible');
        assert.equal(context.heldCommandStatusMessage, false);
        return context.statusElement.commandStatusRevision;
      };
      vm.runInContext(sourceBetween('function invalidateDocxImportAttempt(', 'function isMalformedDocxPackagePreview(')
        + sourceBetween('async function confirmDocxImportPreviewAndRun(', 'function summarizeTxtImportPreview('), context);
      const running = context.confirmDocxImportPreviewAndRun();
      const newerScene = { ...seed.publication, documentId: 'tree-node-' + 'e'.repeat(32) };
      if (variant === 'source changes before Create returns') {
        context.adoptDocxTestScene({ ...newerScene, projectId: seed.sourceProjectId });
      }
      create.resolve({ ok: true, value: { projectId: seed.projectId } });
      if (variant === 'source changes before Create returns') {
        await running;
        assert.deepEqual(calls, ['create']);
        assert.deepEqual(statuses.map(row => row[0]), ['Importing DOCX']);
        assert.equal(context.pendingDocxImportAttempt, null);
        return;
      }
      await enteredOpen.promise;
      if (variant === 'tree without adopted scene') {
        const projected = context.loadTreeForPresentation();
        tree.resolve({ ok: true, projectId: seed.projectId, root: null });
        await projected;
      } else if (['foreign project then late success', 'foreign project then late refusal'].includes(variant)) {
        context.adoptDocxTestScene({ ...newerScene, projectId: 'foreign' });
      } else if (!['cancelled Open', 'refused Open', 'visible Save before cancelled Open'].includes(variant)) {
        context.adoptDocxTestScene(seed.publication);
      }
      if (variant === 'replacement scene before reply') context.adoptDocxTestScene(newerScene);
      if (variant === 'same scene republished before reply') context.adoptDocxTestScene(seed.publication);
      if (variant === 'closed attempt') context.invalidateDocxImportAttempt();
      if (variant === 'replaced attempt') context.pendingDocxImportAttempt = replacement;
      let newerStatusRevision;
      let newerStatusText = 'Сохранено';
      if (variant === 'visible Save before cancelled Open') newerStatusRevision = showNewerSave();
      if (variant === 'visible warning before target Open reply') {
        newerStatusText = 'Предупреждение о сцене';
        context.updateStatusText(newerStatusText, { visible: true, transient: true });
        newerStatusRevision = context.statusElement.commandStatusRevision;
      }
      if (['cancelled Open', 'visible Save before cancelled Open'].includes(variant)) {
        opening.resolve({ ok: true, value: { opened: false, projectId: seed.projectId } });
      }
      else if (['refused Open', 'foreign project then late refusal'].includes(variant)) {
        opening.resolve({ ok: false, error: { code: 'OPEN_FAILED' } });
      } else {
        const documentId = variant === 'wrong Open scene ID' ? newerScene.documentId
          : variant === 'missing Open scene ID' ? undefined : seed.documentId;
        opening.resolve({ ok: true, value: { opened: true, projectId: seed.projectId, documentId } });
      }
      if (variant.startsWith('replacement during awaited tree')) {
        await enteredTree.promise;
        context.adoptDocxTestScene(newerScene);
        if (variant.endsWith('rejection')) tree.reject(new Error('late tree failure'));
        else tree.resolve({ ok: false });
      }
      if (variant === 'visible warning before target Open reply') {
        await enteredTree.promise;
        tree.resolve({ ok: true, projectId: seed.projectId, root: null });
      }
      if (['visible Save during awaited tree', 'visible Save during rejected tree'].includes(variant)) {
        await enteredTree.promise;
        newerStatusRevision = showNewerSave();
        if (variant === 'visible Save during rejected tree') tree.reject(new Error('late tree failure'));
        else tree.resolve({ ok: true, projectId: seed.projectId, root: null });
      }
      await running;
      const expected = ['cancelled Open', 'refused Open'].includes(variant) ? [fallback] : [];
      const newerStatus = newerStatusRevision ? [newerStatusText] : [];
      assert.deepEqual(statuses.map(row => row[0]), ['Importing DOCX', ...expected, ...newerStatus]);
      if (newerStatusRevision) {
        assert.equal(context.statusElement.commandStatusRevision, newerStatusRevision);
        assert.equal(context.statusElement.textContent, newerStatusText);
        assert.equal(context.statusElement.style.visibility, 'visible');
        assert.equal(context.currentDocumentId,
          variant === 'visible Save before cancelled Open' ? 'tree-node-' + '0'.repeat(32) : seed.documentId);
      }
      if (expected.length) {
        assert.equal(statuses.at(-1)[1].visible, true);
        assert.equal(statuses.at(-1)[1].transient, true);
      }
      assert.deepEqual(calls, ['create', 'open']);
      assert.equal(context.pendingDocxImportAttempt, variant === 'replaced attempt' ? replacement : null);
    });
  }
});
