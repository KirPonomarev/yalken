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

const vm = require('node:vm');

const { pathToFileURL } = require('node:url');
const source = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
const sceneText = 'Cafe\u0301 🧪\nТекст';

function sourceBetween(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}

async function openFixture(t, { transformAcceptReply = reply => reply } = {}) {
  const host = await shim.exports(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.equal(await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(false), 3500);
    host.notifyStartup = () => { clearTimeout(timeout); resolve(true); };
    if (host.editor.kind === 'empty') host.notifyStartup();
  }), true);
  const invoke = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  const name = 'Synthetic TXT Auto Open';
  const created = check(await invoke('cmd.project.lifecycle.create', { projectName: name }), result => result.value?.created);
  const { projectId } = created.value;
  const root = path.join(host.documents, 'craftsman', name);
  const manifest = () => JSON.parse(fs.readFileSync(path.join(root, 'project.craftsman.json'), 'utf8'));
  const tree = async () => check(await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId, tab: 'roman' }), result => result.ok).root;
  const commands = path.resolve('src/renderer/commands');
  const commandModule = file => import(pathToFileURL(path.join(commands, file)).href);
  const [{ createCommandRegistry }, { createCommandRunner }, { runCommandThroughBus }, { registerProjectCommands, COMMAND_IDS }] = await Promise.all([
    commandModule('registry.mjs'), commandModule('runCommand.mjs'), commandModule('commandBusGuard.mjs'), commandModule('projectCommands.mjs'),
  ]);
  const registry = createCommandRegistry();
  registerProjectCommands(registry, {
    electronAPI: {
      async invokeUiCommandBridge({ commandId, payload }) {
        const reply = await invoke(commandId, payload);
        return commandId === 'cmd.project.txt.importSafeCreate' ? transformAcceptReply(reply) : reply;
      },
    },
  });
  const run = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const openings = [];
  const accepted = [];
  const status = [];
  const context = vm.createContext({
    COMMAND_IDS, currentProjectId: projectId, currentDocumentId: host.editor.documentId, localEditGeneration: host.editor.generation,
    treeRoot: await tree(), atlasPublicationEpoch: 0, crypto: require('node:crypto'),
    window: { confirm: () => true },
    updateStatusText(message) { status.push(message); }, renderTree() {},
    async dispatchUiCommand(id, payload) {
      const result = await runCommandThroughBus(run, id, { ...payload, editorMode: 'tiptap' }, { route: 'command.bus' });
      if (payload?.accept === true && result.ok) accepted.push(result.value);
      return result;
    },
    async loadTree() { context.treeRoot = await tree(); },
    async openDocumentNode(node) {
      openings.push(node.nodeId);
      const opened = await invoke('cmd.project.document.open', { projectId: context.currentProjectId, nodeId: node.nodeId });
      if (opened.ok && opened.value?.documentId === node.nodeId) {
        context.currentDocumentId = node.nodeId;
        context.atlasPublicationEpoch++;
        return true;
      }
      return false;
    },
  });
  for (const fragment of [
    sourceBetween('function getEffectiveDocumentId(', 'const NAVIGATOR_SELECTABLE_KINDS'),
    sourceBetween('function getEffectiveDocumentKind(', 'function getTreeNodeExpandKey('),
    sourceBetween('async function openImportedTxtSceneAfterAccept(', 'function summarizeDocxImportPreview('),
    sourceBetween('function summarizeTxtImportPreview(', 'function applyCollabGate('),
  ]) vm.runInContext(fragment, context);

  async function importText(sourceTitle) {
    const donor = path.join(host.root, sourceTitle + '.txt');
    const raw = Buffer.from(sceneText.replace('\n', '\r\n'));
    fs.writeFileSync(donor, raw);
    host.openDialog = async () => ({ canceled: false, filePaths: [donor] });
    await context.openTxtImportPreviewFlow();
    assert.deepEqual(fs.readFileSync(donor), raw);
    const imported = path.join(root, 'roman', 'Imported');
    const prefix = sourceTitle + ' ';
    const importedFile = fs.readdirSync(imported).find(name =>
      name.startsWith(prefix) && /^[a-f0-9]{10}\.txt$/u.test(name.slice(prefix.length)));
    assert.ok(importedFile, sourceTitle);
    const bindingKey = 'file:roman/Imported/' + importedFile;
    const matches = Object.entries(manifest().treeIdentity.nodes).filter(([, binding]) => binding.bindingKey === bindingKey);
    assert.equal(matches.length, 1);
    assert.equal(matches[0][1].kind, 'scene');
    assert.equal(matches[0][1].present, true);
    assert.equal(fs.readFileSync(path.join(imported, importedFile), 'utf8'), sceneText);
    return matches[0][0];
  }
  return { host, projectId, context, openings, accepted, importText, status };
}

test('TXT import opens the exact published node when different source files share one display name', async t => {
  const fixture = await openFixture(t);
  const first = await fixture.importText('Flow Scene');
  assert.deepEqual(fixture.openings, [first]);
  const second = await fixture.importText('01_Flow Scene');
  assert.notEqual(second, first);
  const { context } = fixture;
  const firstNode = context.findTreeNodeById(context.treeRoot, first);
  const secondNode = context.findTreeNodeById(context.treeRoot, second);
  assert.equal(firstNode.label, secondNode.label, 'both actual imported nodes must have the same visible label');
  assert.deepEqual(fixture.openings, [first, second]);
  assert.equal(fixture.host.editor.documentId, second);
  assert.equal(fixture.host.editor.content, sceneText);
  assert.deepEqual(fixture.accepted.at(-1).publicSceneLocator, { projectId: fixture.projectId, nodeId: second });
  assert.equal(fixture.accepted.at(-1).receipt.projectId, fixture.projectId);
});

for (const returnToOriginalBook of [false, true]) {
  const change = returnToOriginalBook ? 'switches books and returns' : 'switches books';
  test(`a published TXT scene is preserved when the editor ${change} before automatic open`, async t => {
    const fixture = await openFixture(t);
    const loadTree = fixture.context.loadTree;
    const originalDocument = fixture.host.editor.documentId;
    fixture.context.loadTree = async () => {
      await loadTree();
      fixture.context.currentProjectId = 'project-00000000-0000-4000-8000-000000000000';
      fixture.context.atlasPublicationEpoch++;
      if (returnToOriginalBook) {
        fixture.context.currentProjectId = fixture.projectId;
        fixture.context.atlasPublicationEpoch++;
      }
    };
    const nodeId = await fixture.importText('Stale result');
    assert.deepEqual(fixture.openings, []);
    assert.equal(fixture.host.editor.documentId, originalDocument);
    assert.equal(fixture.context.findTreeNodeById(fixture.context.treeRoot, nodeId).kind, 'scene');
    assert.equal(fixture.accepted.at(-1).publicSceneLocator?.projectId, fixture.projectId);
  });
}

test('a saved TXT import with an absent node witness does not open another scene', async t => {
  const fixture = await openFixture(t, {
    transformAcceptReply(reply) {
      const { publicSceneLocator, ...value } = reply.value;
      return { ...reply, value };
    },
  });
  const previous = fixture.host.editor.documentId;
  const nodeId = await fixture.importText('Missing locator');
  assert.equal(fixture.context.findTreeNodeById(fixture.context.treeRoot, nodeId).kind, 'scene');
  assert.equal(fixture.accepted.at(-1).created, true);
  assert.deepEqual(fixture.openings, []);
  assert.equal(fixture.host.editor.documentId, previous);
  assert.match(fixture.status.at(-1), /Imported TXT scenes: 1/u);
});

test('automatic open respects an unfinished comment and leaves the imported scene saved', async t => {
  const fixture = await openFixture(t);
  const { documentId, content } = fixture.host.editor;
  fixture.host.editor.commentAuthoringPending = true;
  const nodeId = await fixture.importText('Blocked authoring switch');
  assert.deepEqual(fixture.openings, [nodeId]);
  assert.equal(fixture.host.editor.documentId, documentId);
  assert.equal(fixture.host.editor.content, content);
  assert.equal(fixture.host.editor.commentAuthoringPending, true);
  assert.equal(fixture.accepted.at(-1).created, true);
  assert.match(fixture.status.at(-1), /imported-txt-scene-open-failed/u);
});
