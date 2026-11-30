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

async function setup(t, mockCreateFailures = []) {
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
  const [{ createCommandRegistry }, { createCommandRunner }, { runCommandThroughBus },
    { registerProjectCommands, COMMAND_IDS, EXTRA_COMMAND_IDS }] = await Promise.all([
    moduleAt('registry.mjs'), moduleAt('runCommand.mjs'), moduleAt('commandBusGuard.mjs'), moduleAt('projectCommands.mjs'),
  ]);
  const registry = createCommandRegistry();
  const createRequests = [];
  let lastMainCreate;
  let lastImport;
  registerProjectCommands(registry, {
    electronAPI: {
      async invokeUiCommandBridge({ commandId, payload }) {
        const accepting = commandId === EXTRA_COMMAND_IDS.PROJECT_LIFECYCLE_CREATE && payload.action === 'create';
        if (accepting) createRequests.push(payload);
        if (accepting && mockCreateFailures.length > 0) return mockCreateFailures.shift();
        const result = await command(commandId, payload);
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
    pendingDocxImportAttempt: null, pendingDocxImportPreviewValue: null, pendingDocxImportPreviewPlan: null,
    docxImportPreviewModal: {}, docxImportPreviewMessage: {}, docxImportPreviewLoss: null,
    docxImportPreviewConfirmButtons: [button],
    summarizeDocxImportPreview() { return 'Synthetic preview'; },
    openSimpleModal() {}, closeSimpleModal() {}, async loadTree() {},
    updateStatusText(message) { messages.push(message); },
    async dispatchUiCommand(id, payload) {
      const result = await runCommandThroughBus(runner, id, { ...payload, editorMode: 'tiptap' }, { route: 'command.bus' });
      if (id === COMMAND_IDS.PROJECT_IMPORT_DOCX_V1 && payload.accept) lastImport = result;
      if (id === EXTRA_COMMAND_IDS.PROJECT_LIFECYCLE_OPEN && result.value?.opened) {
        context.currentProjectId = result.value.projectId;
      }
      return result;
    },
  });
  vm.runInContext(sourceBetween('function getDocxImportPreviewPlanFromValue(', 'function normalizeDocxImportCreatedSceneIds('), context);
  vm.runInContext(sourceBetween('function invalidateDocxImportAttempt(', 'function summarizeTxtImportPreview('), context);

  return {
    context, button, messages, createRequests, host, library, originalProjectId,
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

test('expired DOCX preview reselects the source instead of retrying the same import', async t => {
  const fixture = await setup(t);
  const { context } = fixture;
  await context.openDocxImportPreviewFlow();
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
