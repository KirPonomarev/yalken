'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { journalPathFor, readVerifiedProjectTransaction, readVerifiedProjectTreeMutation } =
  require('../../src/core/project-transaction-v1.cjs');
const { composeObservablePayload, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');

const all = 'cmd.project.exportAllScenesTxtV1';
const selected = 'cmd.project.exportSelectedScenesTxtV1';
const selectedQuery = 'query.selectedScenesTxtExportScope';
const first = 'Перенесённая сцена · Cafe\u0301 🧭\nעברית · العربية';
const second = 'Соседняя сцена · Ω 👩🏽‍💻\n最後';
const manifestName = 'project.craftsman.json';
const initialBookName = 'Synthetic All Scenes TXT';
const manifestOf = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const rows = node => node.kind === 'scene' ? [node.nodeId] : (node.children || []).flatMap(rows);

function bookBytes(book) {
  return Object.fromEntries(fs.readdirSync(book, { recursive: true }).sort().map(relative => {
    const file = path.join(book, relative);
    return [relative, fs.lstatSync(file).isFile() ? fs.readFileSync(file).toString('base64') : null];
  }));
}

async function fixture(t, { initialContent = first, initialDoc } = {}) {
  const filename = require.resolve('../support/atlas-reader-main.cjs');
  const harness = new Module(filename, module);
  harness.filename = filename;
  harness.paths = Module._nodeModulePaths(path.dirname(filename));
  const stock = fs.readFileSync(filename, 'utf8');
  const loadPending = 'h.url = url.href; return new Promise(() => {});';
  const snapshot = "if (channel === 'editor:snapshot-request')";
  for (const marker of [loadPending, snapshot]) assert.equal(stock.split(marker).length, 2, marker);
  harness._compile(stock.replace(loadPending, 'h.url = url.href; return Promise.resolve();').replace(snapshot,
    "if (channel === 'set-dirty') { h.startupNotice = true; h.notifyStartup?.(); }\n        " + snapshot), filename);
  const originalRequire = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function (id, ...args) {
      const result = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = result.dialog;
      return result;
    };
    host = await harness.exports(t);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  if (!host.startupNotice) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Synthetic editor startup did not finish')), 5000);
    host.notifyStartup = () => { clearTimeout(timer); resolve(); };
  });
  const call = (id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
  async function ok(id, payload) {
    const result = await call(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  }
  async function edit(content, doc) {
    const generation = host.editor.generation + 1;
    const plainText = doc ? parseObservablePayload(content).text : content;
    host.editor = { ...host.editor, content, plainText, generation, ...(doc ? { doc } : {}) };
    const signal = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(signal.ok, true, JSON.stringify(signal));
  }
  async function save(content, doc) {
    await edit(content, doc);
    return ok('cmd.project.save');
  }
  const { projectId, documentId } = await ok('cmd.project.lifecycle.create', { projectName: initialBookName });
  await save(initialContent, initialDoc);
  const book = path.join(host.documents, 'craftsman', initialBookName), manifest = path.join(book, manifestName);
  const binding = id => manifestOf(manifest).treeIdentity.nodes[id];
  const relative = id => binding(id).bindingKey.slice('file:'.length);
  const sceneFile = id => path.join(book, relative(id));
  const query = (id, payload = {}) => host.invoke('ui:workspace-query-bridge', id, payload);
  async function navigator() {
    const wire = await query('query.projectTree', { tab: 'roman', projectId });
    assert.equal(wire.ok, true, JSON.stringify(wire));
    return wire;
  }
  const origin = (await navigator()).root.children.find(row => row.kind === 'roman-root');
  const chapter = origin.children.find(row => row.children?.some(child => child.nodeId === documentId));
  const create = (parentNodeId, kind, name) => ok('cmd.project.tree.createNode', { projectId, parentNodeId, kind, name });
  async function open(nodeId) {
    assert.equal((await ok('cmd.project.document.open', { projectId, nodeId })).documentId, nodeId);
    assert.equal(host.editor.documentId, nodeId);
  }
  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  async function exportAll(name, texts) {
    const outPath = path.join(external, name);
    const before = bookBytes(book);
    let picks = 0;
    dialog.showSaveDialog = async (_window, options) => {
      assert.equal(options.title, 'Экспорт TXT всех сцен');
      picks++;
      return { canceled: false, filePath: outPath };
    };
    const result = await ok(all);
    const bytes = fs.readFileSync(outPath);
    const expected = Buffer.from(texts.join('\n\n'));
    assert.equal(picks, 1);
    assert.deepEqual(bookBytes(book), before);
    assert.equal(result.sceneCount, texts.length);
    assert.equal(result.bytesWritten, expected.length);
    assert.deepEqual(bytes, expected);
    assert.equal(fs.statSync(outPath).mode & 0o777, 0o666 & ~process.umask());
  }
  return { host, call, ok, edit, save, query, navigator, create, open, exportAll, dialog, external, projectId,
    documentId, book, manifest, chapter, origin, relative, sceneFile, binding };
}

async function selectionRequest(f, nodeIds) {
  const wire = await f.query(selectedQuery);
  assert.equal(wire.ok, true, JSON.stringify(wire));
  return { confirmed: true, requestId: wire.scope.requestId, selectedSceneIds: nodeIds.map(f.relative) };
}

async function exportFromNavigatorSelection(f, nodeId, name, text) {
  class Element {
    constructor() { this.children = []; this.dataset = {}; }
    set innerHTML(_value) { this.children = []; }
    appendChild(child) { this.children.push(child); }
    addEventListener() {}
    querySelectorAll() { return this.children.flatMap(row => row.children.filter(child => child instanceof Input && child.checked)); }
  }
  class Input extends Element {}
  const confirm = new Element(), list = new Element();
  const outPath = path.join(f.external, name), before = bookBytes(f.book);
  let picked = 0, scope, payload;
  f.dialog.showSaveDialog = async () => {
    picked++;
    return { canceled: false, filePath: outPath };
  };
  const renderer = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  const start = renderer.indexOf('let selectedScenesTxtExportRequestId');
  const end = renderer.indexOf('function getDocxImportPreviewPlanFromValue(', start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({
    HTMLElement: Element, HTMLInputElement: Input,
    document: { createElement: tag => tag === 'input' ? new Input() : new Element() },
    selectedScenesTxtExportList: list, selectedScenesTxtExportConfirmButtons: [confirm],
    selectedScenesTxtExportSummary: new Element(), selectedScenesTxtExportModal: new Element(),
    openSimpleModal() {}, closeSimpleModal() {}, updateStatusText() {},
    EXTRA_COMMAND_IDS: { PROJECT_EXPORT_SELECTED_SCENES_TXT: selected },
    SELECTED_SCENES_TXT_EXPORT_SCOPE_QUERY_ID: selectedQuery,
    getNavigatorSelectionDescriptor: () => ({ projectId: f.projectId, selectedIds: [nodeId] }),
    async invokeWorkspaceQueryBridge(id, input) {
      const result = await f.query(id, { ...input });
      scope = result.scope;
      return result;
    },
    async dispatchUiCommand(id, input) {
      assert.equal(id, selected);
      payload = JSON.parse(JSON.stringify(input));
      const reply = await f.call(id, payload);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.value.sceneCount, 1);
      assert.equal(reply.value.bytesWritten, Buffer.byteLength(text));
      return reply;
    },
  });
  vm.runInContext(renderer.slice(start, end), context);
  await context.openSelectedScenesTxtExportFlow();
  assert.ok(scope.sceneCandidates.some(candidate => candidate.nodeId === nodeId), 'selected stable scene must have a checkbox');
  assert.deepEqual(scope.defaultSceneIds, [f.relative(f.host.editor.documentId)]);
  assert.equal(confirm.disabled, false);
  assert.deepEqual(list.querySelectorAll().map(input => input.value), [f.relative(nodeId)]);
  await context.confirmSelectedScenesTxtExportAndRun();
  assert.equal(picked, 1);
  assert.deepEqual(fs.readFileSync(outPath), Buffer.from(text));
  assert.deepEqual(bookBytes(f.book), before);
  return payload;
}

test('Current TXT exports only the saved scene after cross-chapter Move and stable-ID Open', async t => {
  const title = 'Cafe\u0301 🧭';
  const paragraph = 'Маршрут שלום. 👩🏽‍💻';
  const doc = { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: title }] },
    { type: 'paragraph', content: [
      { type: 'text', text: 'Маршрут ' },
      { type: 'text', text: 'שלום', marks: [{ type: 'bold' }] },
      { type: 'text', text: '. 👩🏽‍💻' },
    ] },
  ] };
  const draft = composeObservablePayload({ doc });
  const expected = Buffer.from(title + '\n' + paragraph, 'utf8');
  const f = await fixture(t, { initialContent: draft, initialDoc: doc });
  const current = 'cmd.project.exportCurrentSceneTxtV1';
  const lastPath = f.sceneFile(f.documentId);
  const original = fs.readFileSync(lastPath);
  const saved = await readVerifiedProjectTransaction({ manifestPath: f.manifest, scenePath: lastPath });
  assert.equal(saved.scenePath, lastPath);
  assert.deepEqual(original, Buffer.from(draft, 'utf8'));
  const { nodeId: sibling } = await f.create(f.chapter.nodeId, 'scene', 'Соседняя сцена');
  const siblingBefore = fs.readFileSync(f.sceneFile(sibling));
  const { nodeId: destination } = await f.create(f.origin.nodeId, 'chapter-folder', 'Новая глава');
  const { treeRevision } = await f.navigator();
  const moved = await f.ok('cmd.project.tree.moveNode', { projectId: f.projectId, nodeId: f.documentId,
    targetParentNodeId: destination, targetIndex: 0, expectedTreeRevision: treeRevision });
  assert.equal(moved.nodeId, f.documentId);
  assert.equal(moved.treeRevision, treeRevision + 1);
  assert.equal(f.binding(f.documentId).kind, 'scene');
  assert.equal(path.posix.dirname(f.relative(f.documentId)), f.relative(destination));
  assert.equal(fs.existsSync(lastPath), false);
  assert.deepEqual(fs.readFileSync(f.sceneFile(f.documentId)), original);
  assert.deepEqual(fs.readFileSync(f.sceneFile(sibling)), siblingBefore);
  await f.open(f.documentId);
  assert.equal(f.host.editor.projectId, f.projectId);
  assert.equal(f.host.editor.content, original.toString('utf8'));

  const outPath = path.join(f.external, 'current-moved.txt');
  const expectedDefault = path.join(f.host.documents, 'craftsman', path.basename(f.sceneFile(f.documentId)));
  const before = bookBytes(f.book);
  const defaults = [];
  f.dialog.showSaveDialog = async (_window, options) => {
    defaults.push(options.defaultPath);
    return { canceled: false, filePath: outPath };
  };
  const response = await f.call(current);
  t.diagnostic(JSON.stringify({ result: response, picks: defaults.length, targetExists: fs.existsSync(outPath) }));
  assert.deepEqual(bookBytes(f.book), before);
  if (!response.ok) {
    assert.equal(defaults.length, 0);
    assert.equal(fs.existsSync(outPath), false);
  }
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(response.value.exported, true);
  assert.deepEqual(defaults, [expectedDefault]);
  const fd = fs.openSync(outPath, 'r');
  try {
    assert.deepEqual(fs.readFileSync(fd), expected);
    assert.equal(response.value.bytesWritten, expected.length);
    assert.equal(fs.readSync(fd, Buffer.alloc(1), 0, 1, null), 0);
  } finally { fs.closeSync(fd); }

  const heldTarget = path.join(f.external, 'current-picked-before-tree-change.txt');
  const priorTarget = Buffer.from('Selected existing export.');
  fs.writeFileSync(heldTarget, priorTarget, { flag: 'wx' });
  let beforeRefusal;
  f.dialog.showSaveDialog = async (_window, options) => {
    defaults.push(options.defaultPath);
    // Stand in for a pending transaction that appears while the picker is open.
    fs.writeFileSync(journalPathFor(f.manifest), '{}', { flag: 'wx' });
    beforeRefusal = bookBytes(f.book);
    return { canceled: false, filePath: heldTarget };
  };
  const refused = await f.call(current);
  t.diagnostic(JSON.stringify({ stale: refused }));
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.value?.error?.code, 'E_EXPORT_CURRENT_SCENE_TXT_SOURCE_UNAVAILABLE');
  assert.equal(refused.value?.error?.reason, 'txt_context_stale');
  assert.deepEqual(defaults, [expectedDefault, expectedDefault]);
  assert.deepEqual(fs.readdirSync(f.external).sort(), [outPath, heldTarget].map(file => path.basename(file)).sort());
  assert.deepEqual(fs.readFileSync(heldTarget), priorTarget);
  assert.deepEqual(fs.readFileSync(outPath), expected);
  assert.deepEqual(bookBytes(f.book), beforeRefusal);
});

test('All TXT and the Selected chooser follow the same canonical scene order after a cross-chapter Move', async t => {
  const f = await fixture(t);
  const { nodeId: destination } = await f.create(f.origin.nodeId, 'chapter-folder', 'Новая глава');
  const { nodeId: neighbour } = await f.create(f.chapter.nodeId, 'scene', 'Соседняя сцена');
  await f.open(neighbour);
  await f.save(second);
  await f.open(f.documentId);
  const before = await f.navigator(), oldFile = f.sceneFile(f.documentId);
  assert.deepEqual(rows(before.root), [neighbour, f.documentId]);
  await f.exportAll('ordinary.txt', [second, first]);
  await exportFromNavigatorSelection(f, neighbour, 'ordinary-selected.txt', second);

  const move = await f.ok('cmd.project.tree.moveNode', { projectId: f.projectId, nodeId: f.documentId,
    targetParentNodeId: destination, targetIndex: 0, expectedTreeRevision: before.treeRevision });
  const after = await f.navigator();
  assert.equal(move.nodeId, f.documentId);
  assert.equal(after.treeRevision, before.treeRevision + 1);
  assert.deepEqual(rows(after.root), [f.documentId, neighbour]);
  assert.equal(path.posix.dirname(f.relative(f.documentId)), f.relative(destination));
  assert.equal(fs.existsSync(oldFile), false);
  assert.deepEqual(fs.readFileSync(f.sceneFile(f.documentId)), Buffer.from(first));
  assert.deepEqual(fs.readFileSync(f.sceneFile(neighbour)), Buffer.from(second));

  await f.exportAll('after-move.txt', [first, second]);
  const spent = await exportFromNavigatorSelection(f, f.documentId, 'moved-selected.txt', first);
  assert.equal((await f.call(selected, spent)).value?.error?.reason, 'txt_selection_stale');

  const ordered = path.join(f.external, 'explicit-two.txt');
  const beforeMultiple = bookBytes(f.book);
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: ordered });
  const explicit = await selectionRequest(f, [neighbour, f.documentId]);
  assert.equal((await f.ok(selected, explicit)).sceneCount, 2);
  assert.deepEqual(fs.readFileSync(ordered), Buffer.from(first + '\n\n' + second));
  assert.deepEqual(bookBytes(f.book), beforeMultiple);
});

test('All TXT excludes chapter files, foreign leaves and occupied Trash reservations', async t => {
  const f = await fixture(t);
  const { nodeId: chapterFile } = await f.create(f.chapter.nodeId, 'chapter-file', 'Не сцена');
  fs.writeFileSync(f.sceneFile(chapterFile), 'Chapter document must not be exported');
  const identity = await import('../../src/core/projectTreeIdentity.mjs');
  const registry = manifestOf(f.manifest);
  const reservedName = 'roman/Imported/99_Reserved.txt';
  const retiredId = identity.createDeterministicTreeNodeId(f.projectId, 'file:' + reservedName);
  registry.treeIdentity.nodes[retiredId] = {
    present: false, kind: 'scene', bindingKey: 'virtual:trashed:' + retiredId,
    trashReservation: { schemaVersion: 'PROJECT_TREE_SCENE_PATH_RESERVATION_V1', relativePath: reservedName },
  };
  const oldRetired = 'roman/Imported/98_Retired.txt';
  registry.treeIdentity.nodes[identity.createDeterministicTreeNodeId(f.projectId, 'file:' + oldRetired)] = {
    present: false, kind: 'scene', bindingKey: 'file:' + oldRetired,
  };
  assert.equal(identity.readProjectTreeTrashReservations(registry.treeIdentity).has(
    identity.projectTreeTrashReservationKey(reservedName)), true);
  fs.writeFileSync(f.manifest, JSON.stringify(registry, null, 2) + '\n');
  fs.writeFileSync(path.join(f.book, 'roman', 'Imported', '99_reserved.txt'),
    'Foreign bytes at a reserved path alias', { flag: 'wx' });
  fs.writeFileSync(path.join(f.book, 'roman', 'Imported', '98_retired.txt'),
    'Foreign bytes at a retired binding alias', { flag: 'wx' });

  const authored = await f.create(f.origin.nodeId, 'chapter-folder', 'Авторская глава');
  const unknownFolder = path.join(f.sceneFile(authored.nodeId), 'ordinary materials');
  fs.mkdirSync(unknownFolder);
  fs.writeFileSync(path.join(unknownFolder, 'unbound.txt'), 'Unbound foreign text');
  fs.writeFileSync(path.join(f.book, 'materials', 'material.txt'), 'Reference text');
  assert.equal((await readVerifiedProjectTreeMutation({ manifestPath: f.manifest, projectId: f.projectId })).treeRevision, 0);
  await f.exportAll('only-scenes.txt', [first]);
  const scoped = await f.query(selectedQuery);
  assert.deepEqual(scoped.scope.sceneCandidates.map(candidate => candidate.nodeId), [f.documentId]);
  const before = bookBytes(f.book);
  let picks = 0;
  f.dialog.showSaveDialog = async () => { picks++; return { canceled: true }; };
  const denial = await f.call(selected, { confirmed: true, requestId: scoped.scope.requestId,
    selectedSceneIds: [f.relative(f.documentId), 'roman/Imported/99_reserved.txt',
      path.relative(f.book, path.join(unknownFolder, 'unbound.txt'))] });
  assert.equal(denial.value?.error?.code, 'E_EXPORT_SELECTED_SCENES_TXT_SELECTION_INVALID');
  assert.equal(picks, 0);
  assert.deepEqual(fs.readdirSync(f.external), ['only-scenes.txt']);
  assert.deepEqual(bookBytes(f.book), before);
});

test('All TXT refuses when a tree journal is pending before the picker', async t => {
  const f = await fixture(t);
  fs.writeFileSync(journalPathFor(f.manifest), '{}', { flag: 'wx' });
  const before = bookBytes(f.book);
  let picks = 0;
  f.dialog.showSaveDialog = async () => { picks++; return { canceled: true }; };
  const refusal = await f.call(all);
  assert.equal(refusal.ok, false, JSON.stringify(refusal));
  assert.equal(refusal.value?.error?.code, 'E_EXPORT_ALL_SCENES_TXT_SCOPE_UNAVAILABLE');
  assert.equal(picks, 0);
  assert.deepEqual(fs.readdirSync(f.external), []);
  assert.deepEqual(bookBytes(f.book), before);
});

test('All TXT refuses a tree revision change while the Save picker is open', async t => {
  const f = await fixture(t);
  const { nodeId: neighbour } = await f.create(f.chapter.nodeId, 'scene', 'Соседняя сцена');
  await f.open(neighbour);
  await f.save(second);
  await f.open(f.documentId);
  const oldRevision = (await f.navigator()).treeRevision;
  const outPath = path.join(f.external, 'keep.txt');
  fs.writeFileSync(outPath, 'Existing output');
  let rightAfterRename, picks = 0;
  f.dialog.showSaveDialog = async () => {
    picks++;
    await f.ok('cmd.project.tree.renameNode', { projectId: f.projectId, nodeId: neighbour, name: 'Свежая сцена',
      expectedTreeRevision: oldRevision });
    rightAfterRename = bookBytes(f.book);
    return { canceled: false, filePath: outPath };
  };
  const refusal = await f.call(all);
  assert.equal(refusal.ok, false, JSON.stringify(refusal));
  assert.equal(refusal.value?.error?.code, 'E_EXPORT_ALL_SCENES_TXT_SOURCE_UNAVAILABLE');
  assert.equal(refusal.value?.error?.reason, 'txt_context_stale');
  assert.equal(picks, 1);
  assert.equal((await f.navigator()).treeRevision, oldRevision + 1);
  assert.deepEqual(bookBytes(f.book), rightAfterRename);
  assert.deepEqual(fs.readdirSync(f.external), ['keep.txt']);
  assert.equal(fs.readFileSync(outPath, 'utf8'), 'Existing output');
});

for (const variant of ['owned', 'replaced', 'modified', 'cleanup-replaced', 'selected']) {
  const command = variant === 'selected' ? selected : all;
  test(`${variant === 'selected' ? 'Selected' : 'All'} TXT handles a late refusal with ${variant} staging`, async t => {
    const f = await fixture(t);
    const outPath = path.join(f.external, 'book.txt'), sibling = path.join(f.external, 'book.txt.fedcba1234.tmp');
    fs.writeFileSync(outPath, 'Existing output');
    fs.writeFileSync(sibling, 'Foreign sibling');
    const before = bookBytes(f.book);
    f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: outPath });
    const originalWrite = fsp.writeFile, originalOpen = fsp.open, originalRename = fsp.rename;
    let stage, seen = 0, renames = 0, replacedDuringCleanup = false;
    const isStage = file => typeof file === 'string' && path.dirname(file) === f.external && file !== sibling && file.endsWith('.tmp');
    async function holdAfterWrite(file) {
      assert.equal(++seen, 1);
      stage = file;
      assert.deepEqual(fs.readFileSync(file), Buffer.from(first));
      if (variant === 'replaced') {
        fs.renameSync(file, path.join(f.host.root, 'original-stage'));
        fs.writeFileSync(file, 'Foreign replacement', { flag: 'wx' });
      } else if (variant === 'modified') {
        fs.writeFileSync(file, 'Foreign in-place change');
      }
      if (variant !== 'modified') await f.edit(first + '\nНесохранённый черновик');
    }
    t.mock.method(fsp, 'writeFile', async function (file, data, ...args) {
      const result = await originalWrite.call(this, file, data, ...args);
      if (isStage(file)) await holdAfterWrite(file);
      return result;
    });
    t.mock.method(fsp, 'open', async function (file, flags, ...args) {
      const handle = await originalOpen.call(this, file, flags, ...args);
      if (flags === 'wx' && isStage(file)) {
        const write = handle.writeFile.bind(handle), stat = handle.stat.bind(handle);
        let written = false, sealed = false;
        handle.writeFile = async (...input) => {
          const result = await write(...input);
          written = true;
          return result;
        };
        handle.stat = async (...input) => {
          const version = await stat(...input);
          if (written && !sealed) {
            sealed = true;
            await holdAfterWrite(file);
          }
          return version;
        };
      }
      return handle;
    });
    t.mock.method(fsp, 'rename', function (from, to, ...args) {
      if (to === outPath) renames++;
      return originalRename.call(this, from, to, ...args);
    });
    if (variant === 'cleanup-replaced') {
      const lstat = fsp.lstat;
      t.mock.method(fsp, 'lstat', async function (file, ...args) {
        const observed = await lstat.call(this, file, ...args);
        if (file === stage && !replacedDuringCleanup) {
          replacedDuringCleanup = true;
          fs.renameSync(file, path.join(f.host.root, 'original-stage'));
          fs.writeFileSync(file, 'Foreign replacement', { flag: 'wx' });
        }
        return observed;
      });
    }
    const parameters = command === selected ? await selectionRequest(f, [f.documentId]) : {};
    const refusal = await f.call(command, parameters);
    assert.equal(seen, 1);
    assert.equal(renames, 0);
    assert.equal(refusal.ok, false, JSON.stringify(refusal));
    assert.equal(refusal.value?.error?.code, variant === 'modified' ? 'E_EXPORT_ALL_SCENES_TXT_WRITE_FAILED'
      : command === selected ? 'E_EXPORT_SELECTED_SCENES_TXT_TARGET_FORBIDDEN' : 'E_EXPORT_ALL_SCENES_TXT_TARGET_FORBIDDEN');
    assert.equal(refusal.value?.error?.reason, variant === 'modified' ? 'txt_write_failed' : 'txt_context_stale');
    assert.equal(fs.readFileSync(outPath, 'utf8'), 'Existing output');
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'Foreign sibling');
    assert.deepEqual(bookBytes(f.book), before);
    if (variant === 'owned' || variant === 'selected') assert.deepEqual(fs.readdirSync(f.external).sort(), ['book.txt', 'book.txt.fedcba1234.tmp']);
    else assert.equal(fs.readFileSync(stage, 'utf8'), variant === 'modified' ? 'Foreign in-place change' : 'Foreign replacement');
    if (variant === 'cleanup-replaced') assert.equal(replacedDuringCleanup, true);
  });
}

test('All TXT preserves a new destination installed during the final stage check', async t => {
  const f = await fixture(t);
  const target = path.join(f.external, 'book.txt');
  const previous = path.join(f.external, 'old-book.txt');
  const replacement = path.join(f.external, 'new-book.txt');
  fs.writeFileSync(target, 'Original destination');
  fs.writeFileSync(replacement, 'Independent new destination');
  const before = bookBytes(f.book);
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  const originalLstat = fsp.lstat, originalRename = fsp.rename;
  let changed = false, destinationRenames = 0;
  t.mock.method(fsp, 'lstat', async function (file, ...args) {
    const stat = await originalLstat.call(this, file, ...args);
    if (!changed && typeof file === 'string' && path.dirname(file) === f.external && file.endsWith('.tmp')) {
      assert.deepEqual(fs.readFileSync(file), Buffer.from(first));
      changed = true;
      fs.renameSync(target, previous);
      fs.renameSync(replacement, target);
    }
    return stat;
  });
  t.mock.method(fsp, 'rename', function (from, to, ...args) {
    if (to === target) destinationRenames++;
    return originalRename.call(this, from, to, ...args);
  });
  const refusal = await f.call(all);
  assert.equal(changed, true);
  assert.equal(destinationRenames, 0);
  assert.equal(refusal.ok, false, JSON.stringify(refusal));
  assert.equal(refusal.value?.error?.code, 'E_EXPORT_ALL_SCENES_TXT_TARGET_FORBIDDEN');
  assert.equal(refusal.value?.error?.reason, 'txt_context_stale');
  assert.equal(fs.readFileSync(target, 'utf8'), 'Independent new destination');
  assert.equal(fs.readFileSync(previous, 'utf8'), 'Original destination');
  assert.deepEqual(fs.readdirSync(f.external).sort(), ['book.txt', 'old-book.txt']);
  assert.deepEqual(bookBytes(f.book), before);
});

test('All TXT may replace the same selected destination through its case alias', async t => {
  const f = await fixture(t);
  const original = path.join(f.external, 'book.txt'), alias = path.join(f.external, 'Book.txt');
  fs.writeFileSync(original, 'Selected existing output');
  const selected = fs.existsSync(alias) ? alias : original;
  f.dialog.showSaveDialog = async () => ({ canceled: false, filePath: selected });
  const result = await f.ok(all);
  assert.equal(result.outPath, selected);
  assert.deepEqual(fs.readFileSync(selected), Buffer.from(first));
  assert.equal(fs.readdirSync(f.external).length, 1);
});
