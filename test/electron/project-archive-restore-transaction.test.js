'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');

const projectName = 'Synthetic Archive Restore';
const emptyName = 'Карты маршрута';
const beforeText = 'Лена нашла карту 🧭.\nОткрыла следующую главу.';
const afterText = 'Лена сохранила маршрут 🧭.\nОткрыла следующую главу.';
const manifestName = 'project.craftsman.json';
const locationName = '.yalken-location.v1.json';
const commitSuffix = '.wp201-commit.json';
const attachments = {
  'materials/Заметки/Справка.wp201-commit.json': 'Обычное вложение, не JSON 🔖.',
  'materials/Заметки/История.txt.wp201-commit.json': '{"title":"Обычное вложение без парного документа"}',
};
const manifestAt = book => path.join(book, manifestName);
const archiveAt = (root, name) => path.join(root, name + '.zip');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function snapshot(root, includeIdentity = false) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    assert.ok(stat.isDirectory() || stat.isFile(), relative);
    const content = stat.isDirectory() ? 'directory' : sha(fs.readFileSync(file));
    return [relative, includeIdentity ? [content, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs] : content];
  }));
}

async function openHost() {
  // Keep the registered Main, stock archive ports and native publisher. Capture
  // only the harness's Electron dialog so the pickers can return test paths.
  const originalRequire = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function(id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
      return value;
    };
    host = await openMain({ after() {}, diagnostic() {} });
  } finally {
    Module.prototype.require = originalRequire;
  }
  assert.ok(dialog);
  const library = path.join(host.documents, 'craftsman');
  const book = path.join(library, projectName);
  const command = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  const success = async (id, payload) => {
    const result = await command(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  };
  async function save(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await success('cmd.project.save', {});
  }
  const materials = async () => {
    const result = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'materials' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.root.children;
  };
  return { host, dialog, library, book, command, success, save, materials };
}

async function exportArchive(host, root, name) {
  const filePath = archiveAt(root, name);
  host.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  const result = await host.success('cmd.project.exportFullArchiveV1', { requestId: name, confirmed: true });
  const bytes = fs.readFileSync(filePath);
  assert.equal(result.exported, true);
  assert.equal(result.publication.writeHandleClosed, true);
  assert.equal(result.bytesWritten, bytes.length);
  assert.equal(result.archiveSha256, sha(bytes));
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
  assert.equal(bytes.readUInt16LE(bytes.length - 2), 0);
  return result.archiveSha256;
}

async function createArchives(root, host) {
  const { projectId, documentId } = await host.success('cmd.project.lifecycle.create', { projectName });
  const category = (await host.materials()).find(node => node.label === 'Заметки');
  const { nodeId } = await host.success('cmd.project.tree.createNode', {
    projectId, parentNodeId: category.nodeId, kind: 'folder', name: emptyName,
  });
  for (const [name, content] of Object.entries(attachments)) fs.writeFileSync(path.join(host.book, name), content);
  await exportArchive(host, root, 'no-marker');
  await host.save(beforeText);
  const roster = snapshot(host.book);
  const scenes = Object.keys(roster).filter(name => name.startsWith('roman/') && name.endsWith('.txt'));
  assert.equal(scenes.length, 1);
  const scene = scenes[0];
  const folder = 'materials/Заметки/' + emptyName;
  assert.equal(roster[folder], 'directory');
  assert.deepEqual(fs.readdirSync(path.join(host.book, folder)), []);
  assert.equal(fs.existsSync(path.join(host.book, locationName)), false);
  const markerFile = path.join(host.book, scene + commitSuffix);
  const markerBytes = fs.readFileSync(markerFile);
  const marker = JSON.parse(markerBytes);
  assert.equal(marker.manifestPath, manifestAt(host.book));
  assert.equal(marker.scenePath, path.join(host.book, scene));
  assert.equal(marker.sceneDigest, roster[scene]);
  assert.equal(marker.manifestDigest, roster[manifestName]);
  await exportArchive(host, root, 'unbound');
  assert.deepEqual(snapshot(host.book), roster);
  // Build the negative inputs separately so unrelated files cannot cause their rejection.
  for (const name of Object.keys(attachments)) fs.unlinkSync(path.join(host.book, name));
  fs.writeFileSync(markerFile, JSON.stringify({ ...marker, scenePath: path.join(host.book, 'other.txt') }));
  await exportArchive(host, root, 'wrong-member');
  fs.writeFileSync(markerFile, JSON.stringify({ ...marker, sceneDigest: '0'.repeat(64) }));
  await exportArchive(host, root, 'wrong-digest');
  fs.writeFileSync(markerFile, markerBytes);
  const otherScene = 'roman/Imported/02 Синтетика.txt';
  const otherFile = path.join(host.book, otherScene);
  const foreignRoot = path.join(root, 'unrelated-logical-book');
  fs.writeFileSync(otherFile, beforeText);
  fs.writeFileSync(otherFile + commitSuffix, JSON.stringify({
    ...marker, scenePath: path.join(foreignRoot, otherScene), manifestPath: manifestAt(foreignRoot),
  }));
  await exportArchive(host, root, 'conflicting-roots');
  fs.unlinkSync(otherFile + commitSuffix);
  fs.unlinkSync(otherFile);
  for (const [name, content] of Object.entries(attachments)) fs.writeFileSync(path.join(host.book, name), content);
  assert.deepEqual(snapshot(host.book), roster);
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({
    projectId, documentId, directoryId: nodeId, scene, folder, roster, book: host.book,
  }));
}

async function restore(root, name, host) {
  const donor = json(path.join(root, 'donor.json'));
  const file = archiveAt(root, name);
  const donorBefore = snapshot(donor.book, true);
  const archiveDigest = sha(fs.readFileSync(file));
  const assertInputsUnchanged = () => {
    assert.deepEqual(snapshot(donor.book, true), donorBefore);
    assert.equal(sha(fs.readFileSync(file)), archiveDigest);
  };
  const request = { requestId: name, mode: 'restore' };
  assert.deepEqual(fs.readdirSync(host.library), []);
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  const preview = await host.success('cmd.project.importFullArchiveV1', request);
  assert.equal(preview.restoreAvailable, true);
  assert.equal(preview.collision, false);
  assert.equal(preview.archiveManifest.projectId, donor.projectId);
  assert.equal(preview.archiveManifest.archiveSha256, archiveDigest);
  assert.equal(fs.existsSync(host.book), false);
  const confirmed = { ...request, confirmed: true, openAfterImport: true };
  if (['wrong-member', 'wrong-digest', 'conflicting-roots'].includes(name)) {
    const rejected = await host.command('cmd.project.importFullArchiveV1', confirmed);
    assert.equal(rejected.value?.error?.code, 'E_PROJECT_ARCHIVE_RESTORE_LOCATION_INVALID', JSON.stringify(rejected));
    assert.equal(rejected.value.error.details.publication.namePublished, false);
    assert.deepEqual(fs.readdirSync(host.library), []);
    assertInputsUnchanged();
    return;
  }
  const restored = await host.success('cmd.project.importFullArchiveV1', confirmed);
  assert.equal(restored.mode, 'restore');
  assert.equal(restored.opened, true);
  assert.equal(restored.projectId, donor.projectId);
  assert.equal(restored.documentId, donor.documentId);
  assert.notEqual(host.book, donor.book);
  assert.deepEqual(fs.readdirSync(path.join(host.book, donor.folder)), []);
  const directory = (await host.materials()).flatMap(node => node.children).find(node => node.label === emptyName);
  assert.equal(directory.nodeId, donor.directoryId);
  for (const [name, content] of Object.entries(attachments)) {
    assert.equal(fs.readFileSync(path.join(host.book, name), 'utf8'), content);
  }
  if (name === 'no-marker') {
    assert.equal(fs.existsSync(path.join(host.book, locationName)), false);
    await host.save(afterText);
    assert.equal(fs.readFileSync(path.join(host.book, donor.scene), 'utf8'), afterText);
    assertInputsUnchanged();
    return;
  }
  assert.equal(host.host.editor.content, name === 'unbound' ? beforeText : afterText);
  if (name === 'unbound') {
    const roster = snapshot(host.book);
    assert.equal(restored.archiveManifest.fileCount, Object.values(donor.roster).filter(value => value !== 'directory').length);
    delete roster[locationName];
    assert.deepEqual(roster, donor.roster);
  }
  const edited = name === 'already-bound' ? afterText + '\nЕщё одна строка.' : afterText;
  await host.save(edited);
  assert.equal(fs.readFileSync(path.join(host.book, donor.scene), 'utf8'), edited);
  assert.equal(host.host.editor.documentId, donor.documentId);
  assert.equal(json(manifestAt(host.book)).projectId, donor.projectId);
  const location = json(path.join(host.book, locationName));
  assert.equal(location.logicalManifestPath, manifestAt(donor.book));
  assert.equal(location.physicalManifestPath, manifestAt(host.book));
  assert.equal(location.projectId, donor.projectId);
  assertInputsUnchanged();
  if (name === 'unbound') await exportArchive(host, root, 'already-bound');
}

if (process.argv[2] === '--archive-restore-phase') {
  const [root, phase] = process.argv.slice(3);
  openHost().then(host => phase === 'donor' ? createArchives(root, host) : restore(root, phase, host))
    .catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('Full Archive Restore keeps saved scenes editable in a separate project library', {
    skip: process.platform !== 'darwin' && 'Archive Restore uses the macOS directory publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-restore-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const phase of ['donor', 'unbound', 'already-bound', 'no-marker', 'wrong-member', 'wrong-digest', 'conflicting-roots']) {
      const result = spawnSync(process.execPath, [__filename, '--archive-restore-phase', root, phase], {
        env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, phase + '\n' + result.stdout + '\n' + result.stderr);
    }
  });
}
