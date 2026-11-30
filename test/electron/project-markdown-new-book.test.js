'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { composeObservablePayload, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const openMain = require('../support/atlas-reader-main.cjs');

const input = '## Cafe\u0301 🧭\n\nМаршрут **שלום**.\n';
const requestId = 'markdown-existing-project-regression';
const previewCommand = 'cmd.project.markdown.previewLocalFile';
const acceptCommand = 'cmd.project.markdown.acceptLocalPreview';
const importCommand = 'cmd.project.importMarkdownV1';
const importChannel = 'm:cmd:project:import:markdownV1:v1';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isFile() ? sha256(fs.readFileSync(file)) : 'directory',
      stat.ino, stat.mtimeNs, stat.ctimeNs];
  });
}

async function fixture(t) {
  const originalRequire = Module.prototype.require;
  let host;
  let dialog;
  try {
    Module.prototype.require = function (id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
      return value;
    };
    host = await openMain(t);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.ok(dialog);

  const call = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function command(id, payload) {
    const result = await call(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  }
  async function save(content, doc) {
    const generation = host.editor.generation + 1;
    const plainText = doc ? parseObservablePayload(content).text : content;
    host.editor = { ...host.editor, content, plainText, doc, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
      state: true, generation,
    });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await command('cmd.project.save', {});
  }

  const library = path.join(host.documents, 'craftsman');
  await command('cmd.project.lifecycle.create', { projectName: 'Synthetic Markdown Neighbor' });
  await save('Соседний текст 🪶');
  const current = await command('cmd.project.lifecycle.create', { projectName: 'Synthetic Markdown Current' });
  await save('Открытая рукопись 🧭');
  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  const source = path.join(external, 'incoming.md');
  fs.writeFileSync(source, input, { flag: 'wx' });
  let picked = 0;
  dialog.showOpenDialog = async (_window, options) => {
    picked++;
    assert.deepEqual(options.properties, ['openFile']);
    assert.deepEqual(options.filters[0].extensions, ['md', 'markdown']);
    return { canceled: false, filePaths: [source] };
  };
  return { host, dialog, call, command, save, current, library, external, picks: () => picked };
}

async function expectNoLegacyWrite(t, h, effect, op) {
  const before = snapshot(h.host.root);
  const libraryBefore = fs.readdirSync(h.library).sort();
  const editorBefore = structuredClone(h.host.editor);
  const response = await effect();
  const libraryAfter = fs.readdirSync(h.library).sort();
  const error = response.error || response.value?.error;
  if (error?.reason !== 'markdown_existing_project_create_not_allowed') {
    t.diagnostic(JSON.stringify({ op, response, libraryBefore, libraryAfter }));
  }
  assert.deepEqual(libraryAfter, libraryBefore, 'legacy mutation changed the project library');
  assert.deepEqual(snapshot(h.host.root), before, 'legacy mutation wrote to the fixture');
  assert.deepEqual(h.host.editor, editorBefore);
  assert.ok(response.ok === false || response.ok === 0, JSON.stringify(response));
  assert.deepEqual(error, {
    code: 'MDV1_SECURITY_VIOLATION', op, reason: 'markdown_existing_project_create_not_allowed',
  });
}

for (const [route, invoke] of [
  ['command bridge', (h, payload) => h.call(importCommand, payload)],
  ['direct channel', (h, payload) => h.host.handlers.get(importChannel)(h.host.event(), payload)],
]) {
  test('existing-book Markdown safe create refuses before writing through the ' + route, async t => {
    const h = await fixture(t);
    const before = snapshot(h.host.root);
    const preview = await h.command(importCommand, { text: input, sourceName: 'incoming.md', preview: true });
    assert.equal(preview.previewResult.writeEffects, false);
    assert.deepEqual(snapshot(h.host.root), before);
    const payload = { safeCreate: true, previewPayload: preview.previewResult };
    await expectNoLegacyWrite(t, h, () => invoke(h, payload), importChannel);
  });
}

test('valid local preview survives legacy Accept refusal and creates one writable new Markdown book', async t => {
  const h = await fixture(t);
  const before = snapshot(h.host.root);
  const libraryBefore = fs.readdirSync(h.library).sort();
  const currentBook = path.join(h.library, 'Synthetic Markdown Current');
  const neighborBook = path.join(h.library, 'Synthetic Markdown Neighbor');
  const protectedBefore = [snapshot(currentBook), snapshot(neighborBook), snapshot(h.external)];
  const preview = await h.command(previewCommand, { requestId });
  assert.equal(h.picks(), 1);
  assert.equal(preview.previewResult.writeEffects, false);
  assert.equal(preview.lossReport.count, 0);
  assert.deepEqual(snapshot(h.host.root), before);
  await expectNoLegacyWrite(t, h, () => h.call(acceptCommand, {
    requestId, previewId: preview.previewId,
  }), acceptCommand);

  const created = await h.command('cmd.project.lifecycle.create', {
    requestId, markdownImportPreviewRef: preview.previewId, action: 'create',
  });
  assert.equal(created.created, true);
  assert.equal(created.target, 'new-project');
  assert.notEqual(created.projectId, h.current.projectId);
  const folder = 'Markdown-' + created.projectId;
  const libraryExpected = [...libraryBefore, folder].sort();
  assert.deepEqual(fs.readdirSync(h.library).sort(), libraryExpected);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: created.projectId });
  assert.equal(opened.projectId, created.projectId);
  const book = path.join(h.library, folder);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const binding = manifest.treeIdentity.nodes[opened.documentId];
  assert.equal(binding.kind, 'scene');
  assert.match(binding.bindingKey, /^file:roman\/Imported\//u);
  const scene = path.join(book, binding.bindingKey.slice('file:'.length));
  const raw = fs.readFileSync(scene, 'utf8');
  const [plan] = preview.previewResult.safeCreatePlan.entries;
  assert.equal(raw, plan.content);
  assert.equal(h.host.editor.content, raw);
  const parsed = parseObservablePayload(raw);
  assert.equal(parsed.issue, null);
  assert.deepEqual(parsed.doc.content, [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Cafe\u0301 🧭' }] },
    { type: 'paragraph', content: [
      { type: 'text', text: 'Маршрут ' },
      { type: 'text', text: 'שלום', marks: [{ type: 'bold' }] },
      { type: 'text', text: '.' },
    ] },
  ]);
  const added = 'Сцена сохранена 🧭';
  const edited = { ...parsed.doc, content: [...parsed.doc.content,
    { type: 'paragraph', content: [{ type: 'text', text: added }] }] };
  const next = composeObservablePayload({ doc: edited });
  await h.save(next, edited);
  const savedBytes = fs.readFileSync(scene);
  assert.equal(savedBytes.toString('utf8'), next);
  const receipt = JSON.parse(fs.readFileSync(scene + '.wp201-commit.json', 'utf8'));
  assert.equal(receipt.sceneDigest, sha256(savedBytes));
  assert.equal(receipt.manifestDigest, sha256(fs.readFileSync(manifestPath)));
  const reopened = await h.command('cmd.project.lifecycle.open', { projectId: created.projectId });
  assert.equal(reopened.projectId, created.projectId);
  assert.equal(reopened.documentId, opened.documentId);
  assert.equal(h.host.editor.content, next);

  const output = path.join(h.host.root, 'roundtrip.md');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
  const exported = await h.command('cmd.project.markdown.exportLocalFile', { requestId: 'export-new-markdown' });
  const exportedBytes = fs.readFileSync(output);
  assert.equal(exported.exported, true);
  assert.equal(exported.canonicalSavedSceneSource, true);
  assert.equal(exported.bytesWritten, exportedBytes.length);
  assert.equal(exported.lossReport.count, 0);
  assert.equal(exportedBytes.toString('utf8'), input + '\n' + added + '\n');
  assert.deepEqual(fs.readdirSync(h.library).sort(), libraryExpected);
  assert.deepEqual([snapshot(currentBook), snapshot(neighborBook), snapshot(h.external)], protectedBefore);
});
