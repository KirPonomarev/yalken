'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { journalPathFor, readVerifiedProjectTreeMutation } = require('../../src/core/project-transaction-v1.cjs');

const command = 'cmd.project.exportPdfV1';
const first = 'Перенесённая сцена · Cafe\u0301 🧭\nעברית · العربية';
const second = 'Соседняя сцена · Ω 👩🏽‍💻\n最後';
const bookName = 'Synthetic Book PDF';
const captureStop = 'SOURCE_CAPTURE_STOPPED_BEFORE_NATIVE_LOAD';

function bookBytes(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    return [relative, fs.lstatSync(file).isFile() ? fs.readFileSync(file).toString('base64') : null];
  }));
}

async function fixture(t) {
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

  const capture = { urls: [], prints: 0, closed: 0 };
  const requireModule = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function (id, ...args) {
      const result = requireModule.call(this, id, ...args);
      if (id !== 'electron' || this.filename !== path.resolve('src/main.js')) return result;
      dialog = result.dialog;
      const StockWindow = result.BrowserWindow;
      function BrowserWindow(options) {
        if (options?.webPreferences?.javascript !== false) return new StockWindow(options);
        this.isDestroyed = () => false;
        this.destroy = () => { capture.closed++; };
        this.webContents = { on() {}, setWindowOpenHandler() {},
          printToPDF() { capture.prints++; throw Error('Unexpected native print'); } };
        this.loadURL = async url => { capture.urls.push(url); throw Error(captureStop); };
      }
      Object.setPrototypeOf(BrowserWindow, StockWindow);
      return { ...result, BrowserWindow };
    };
    host = await harness.exports(t);
  } finally {
    Module.prototype.require = requireModule;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  if (!host.startupNotice) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Synthetic editor startup did not finish')), 5000);
    host.notifyStartup = () => { clearTimeout(timer); resolve(); };
  });

  const call = (id, input = {}) => host.invoke('ui:command-bridge', id, input);
  async function ok(id, input) {
    const reply = await call(id, input);
    assert.equal(reply.ok, true, JSON.stringify({ id, reply }));
    return reply.value;
  }
  async function save(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
      state: true, generation,
    });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await ok('cmd.project.save');
  }
  const { projectId, documentId } = await ok('cmd.project.lifecycle.create', { projectName: bookName });
  await save(first);
  const book = path.join(host.documents, 'craftsman', bookName);
  const manifest = path.join(book, 'project.craftsman.json');
  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  const binding = id => JSON.parse(fs.readFileSync(manifest, 'utf8')).treeIdentity.nodes[id];
  const relative = id => binding(id).bindingKey.slice('file:'.length);
  const create = (parentNodeId, kind, name) => ok('cmd.project.tree.createNode', { projectId, parentNodeId, kind, name });
  async function navigator() {
    const reply = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman', projectId });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply;
  }
  async function open(nodeId) {
    assert.equal((await ok('cmd.project.document.open', { projectId, nodeId })).documentId, nodeId);
    assert.equal(host.editor.documentId, nodeId);
  }
  async function move(nodeId, targetId) {
    const before = await navigator();
    const receipt = await ok('cmd.project.tree.moveNode', { projectId, nodeId,
      targetParentNodeId: targetId, targetIndex: 0, expectedTreeRevision: before.treeRevision });
    assert.equal(receipt.nodeId, nodeId);
    assert.equal((await navigator()).treeRevision, before.treeRevision + 1);
  }
  const origin = (await navigator()).root.children.find(row => row.kind === 'roman-root');
  const chapter = origin.children.find(row => row.children?.some(child => child.nodeId === documentId));

  async function readPrintInput(onPick) {
    let picks = 0;
    dialog.showSaveDialog = async () => {
      picks++;
      await onPick?.();
      return { canceled: false, filePath: path.join(external, 'book.pdf') };
    };
    const reply = await call(command, { confirmed: true });
    assert.equal(capture.prints, 0);
    assert.deepEqual(fs.readdirSync(external), []);
    assert.equal(capture.closed, capture.urls.length);
    return { reply, picks, urls: [...capture.urls] };
  }
  return { projectId, documentId, book, manifest, origin, chapter, binding, relative,
    create, navigator, open, save, move, readPrintInput };
}

function printScenes({ reply, picks, urls }) {
  assert.equal(picks, 1);
  assert.equal(urls.length, 1, JSON.stringify(reply));
  assert.equal(reply.value?.error?.details?.message, captureStop);
  const prefix = 'data:text/html;charset=utf-8,';
  assert.ok(urls[0].startsWith(prefix));
  const html = decodeURIComponent(urls[0].slice(prefix.length));
  assert.match(html, /<h1>[^<]+<\/h1>/u);
  assert.match(html, /@page\s*\{\s*size: 210mm 297mm;\s*margin: 25\.4mm 25\.4mm 25\.4mm 25\.4mm;/u);
  assert.match(html, /content: counter\(page\);/u);
  const scenes = [...html.matchAll(/<section class="yalken-pdf-scene" data-scene-id="([^"]*)">\s*<h1>[^<]+<\/h1>\s*<p>([\s\S]*?)<\/p>\s*<\/section>/gu)];
  assert.equal((html.match(/class="yalken-pdf-scene-separator"/gu) || []).length, scenes.length - 1);
  return scenes.map(([, sceneId, body]) => [sceneId, body.replaceAll('<br>', '\n')]);
}

test('ordinary registered PDF print input keeps the saved text and book page profile', async t => {
  const f = await fixture(t);
  const before = bookBytes(f.book);
  assert.deepEqual(printScenes(await f.readPrintInput()), [[f.relative(f.documentId), first]]);
  assert.deepEqual(bookBytes(f.book), before);
});

test('registered PDF print input follows a live scene to its new chapter in canonical order', async t => {
  const f = await fixture(t);
  const { nodeId: chapter } = await f.create(f.origin.nodeId, 'chapter-folder', 'Новая глава');
  const { nodeId: neighbor } = await f.create(f.chapter.nodeId, 'scene', 'Соседняя сцена');
  await f.open(neighbor);
  await f.save(second);
  await f.open(f.documentId);

  const oldPath = f.relative(f.documentId);
  await f.move(f.documentId, chapter);
  const movedPath = f.relative(f.documentId);
  const neighborPath = f.relative(neighbor);
  assert.equal(path.dirname(movedPath), f.relative(chapter));
  assert.equal(f.binding(f.documentId).kind, 'scene');
  assert.equal(f.binding(f.documentId).present, true);
  assert.equal(fs.existsSync(path.join(f.book, oldPath)), false);
  assert.deepEqual(fs.readFileSync(path.join(f.book, movedPath)), Buffer.from(first));
  assert.deepEqual(fs.readFileSync(path.join(f.book, neighborPath)), Buffer.from(second));
  const before = bookBytes(f.book);
  assert.deepEqual(printScenes(await f.readPrintInput()), [[movedPath, first], [neighborPath, second]]);
  assert.deepEqual(bookBytes(f.book), before);
});

test('registered PDF print input excludes chapter documents, unbound text and retired or reserved paths', async t => {
  const f = await fixture(t);
  const { nodeId: chapterFile } = await f.create(f.chapter.nodeId, 'chapter-file', 'Отдельный документ главы');
  fs.writeFileSync(path.join(f.book, f.relative(chapterFile)), 'Separate chapter document');
  const { nodeId: chapter } = await f.create(f.origin.nodeId, 'chapter-folder', 'Авторская глава');
  const unboundFolder = path.join(f.book, f.relative(chapter), 'Материалы главы');
  fs.mkdirSync(unboundFolder);
  fs.writeFileSync(path.join(unboundFolder, 'unbound.txt'), 'Unbound chapter material');

  const identity = await import('../../src/core/projectTreeIdentity.mjs');
  const manifest = JSON.parse(fs.readFileSync(f.manifest, 'utf8'));
  const reserved = 'roman/Imported/99_Reserved.txt';
  const retired = 'roman/Imported/98_Retired.txt';
  const reservedId = identity.createDeterministicTreeNodeId(f.projectId, 'file:' + reserved);
  const retiredId = identity.createDeterministicTreeNodeId(f.projectId, 'file:' + retired);
  manifest.treeIdentity.nodes[reservedId] = {
    present: false, kind: 'scene', bindingKey: 'virtual:trashed:' + reservedId,
    trashReservation: { schemaVersion: 'PROJECT_TREE_SCENE_PATH_RESERVATION_V1', relativePath: reserved },
  };
  manifest.treeIdentity.nodes[retiredId] = { present: false, kind: 'scene', bindingKey: 'file:' + retired };
  fs.writeFileSync(f.manifest, JSON.stringify(manifest, null, 2) + '\n');
  for (const leaf of ['99_reserved.txt', '98_retired.txt']) {
    fs.writeFileSync(path.join(f.book, 'roman', 'Imported', leaf), 'Unrelated bytes at ' + leaf, { flag: 'wx' });
  }
  assert.equal((await readVerifiedProjectTreeMutation({ manifestPath: f.manifest, projectId: f.projectId })).treeRevision, 0);
  const before = bookBytes(f.book);
  assert.deepEqual(printScenes(await f.readPrintInput()), [[f.relative(f.documentId), first]]);
  assert.deepEqual(bookBytes(f.book), before);
});

test('registered PDF export refuses a genuine tree change while the picker is open', async t => {
  const f = await fixture(t);
  const { nodeId: chapter } = await f.create(f.origin.nodeId, 'chapter-folder', 'Новая глава');
  const { nodeId: neighbor } = await f.create(f.chapter.nodeId, 'scene', 'Соседняя сцена');
  await f.open(neighbor);
  await f.save(second);
  await f.open(f.documentId);

  let afterMove;
  const { reply, picks, urls } = await f.readPrintInput(async () => {
    await f.move(neighbor, chapter);
    afterMove = bookBytes(f.book);
  });
  assert.equal(picks, 1);
  assert.deepEqual(urls, []);
  assert.equal(reply.value?.error?.code, 'E_EXPORT_PDF_TARGET_FORBIDDEN');
  assert.equal(reply.value?.error?.reason, 'pdf_context_stale');
  assert.deepEqual(bookBytes(f.book), afterMove);
  assert.deepEqual(fs.readFileSync(path.join(f.book, f.relative(f.documentId))), Buffer.from(first));
});

test('registered PDF export refuses a pending tree transaction before picker and print input', async t => {
  const f = await fixture(t);
  fs.writeFileSync(journalPathFor(f.manifest), '{}', { flag: 'wx' });
  const before = bookBytes(f.book);
  const { reply, picks, urls } = await f.readPrintInput();
  assert.equal(reply.value?.error?.code, 'E_EXPORT_PDF_SOURCE_UNAVAILABLE');
  assert.equal(reply.value?.error?.details?.message, 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED@ADMIT');
  assert.equal(picks, 0);
  assert.deepEqual(urls, []);
  assert.deepEqual(bookBytes(f.book), before);
});
