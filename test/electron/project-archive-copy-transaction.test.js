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

const donorName = 'Synthetic Archive Donor';
const copyName = 'Synthetic Archive Copy';
const beforeText = 'Лена нашла карту 🧭.';
const afterText = 'Лена сохранила маршрут 🧭.';
const manifestName = 'project.craftsman.json';
const pendingName = manifestName + '.wp201-transaction.json';
const suffix = '.wp201-commit.json';
const stateDir = '.stage10-local';
const sessionName = 'product-session.v2.json';
const authorityName = 'command-receipt-authority-store.v2.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifestAt = book => path.join(book, manifestName);
const archiveAt = (root, name) => path.join(root, name + '.zip');

async function openHost(coldRoot = '') {
  const originalRequire = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function(id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) {
        dialog = value.dialog;
        // The new Main uses the recipient's existing profile, including its
        // own anchor produced by the real Copy command in the first process.
        if (coldRoot) value.app.getPath = key => key === 'documents' ? path.join(coldRoot, 'Documents')
          : key === 'userData' ? path.join(coldRoot, 'userData') : coldRoot;
      }
      return value;
    };
    host = await openMain({ after() {}, diagnostic() {} });
  } finally {
    Module.prototype.require = originalRequire;
  }
  const root = coldRoot || host.root;
  const library = path.join(root, 'Documents', 'craftsman');
  if (coldRoot) require('../../src/utils/fileManager.js').getDocumentsPath = () => library;
  const call = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function command(id, payload) {
    const result = await call(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  }
  async function save(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    return command('cmd.project.save', {});
  }
  return { host, dialog, root, library, call, command, save };
}

function inputGuard(donor, archive) {
  const snapshot = () => fs.readdirSync(donor.book, { recursive: true }).sort().map(relative => {
    const file = path.join(donor.book, relative), stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isFile() ? sha(fs.readFileSync(file)) : 'directory', stat.ino, stat.mtimeNs, stat.ctimeNs];
  });
  const before = snapshot(), archiveSha = sha(fs.readFileSync(archive));
  return () => {
    assert.deepEqual(snapshot(), before);
    assert.equal(sha(fs.readFileSync(archive)), archiveSha);
  };
}

async function createArchives(root, h) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  await h.save(beforeText);
  const book = path.join(h.library, donorName);
  const scenes = fs.readdirSync(book, { recursive: true }).filter(name => name.startsWith('roman/') && name.endsWith('.txt'));
  assert.equal(scenes.length, 1);
  const [scene] = scenes;
  const marker = fs.readFileSync(path.join(book, scene + suffix));
  const old = JSON.parse(marker);
  const historyName = '.yalken-wp201.inherited-' + sha(marker) + '.json';
  assert.equal(old.manifestPath, manifestAt(book));
  assert.equal(old.scenePath, path.join(book, scene));
  assert.equal(old.manifestDigest, sha(fs.readFileSync(manifestAt(book))));
  assert.equal(old.sceneDigest, sha(fs.readFileSync(path.join(book, scene))));
  async function exportArchive(name) {
    const filePath = archiveAt(root, name);
    h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    const result = await h.command('cmd.project.exportFullArchiveV1', { requestId: name, confirmed: true });
    const bytes = fs.readFileSync(filePath);
    assert.equal(result.publication.writeHandleClosed, true);
    assert.equal(result.archiveSha256, sha(bytes));
    assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
  }
  await exportArchive('ordinary');
  fs.writeFileSync(path.join(book, historyName), 'Independent attachment\n');
  await exportArchive('collision');
  fs.unlinkSync(path.join(book, historyName));
  // A mixed set must keep both original live paths; it is ineligible as a unit.
  const otherScene = path.join(path.dirname(scene), '02 Синтетика.txt');
  fs.writeFileSync(path.join(book, otherScene), beforeText);
  const unsupported = JSON.stringify({ ...old, schemaVersion: 'yalken.project-transaction.commit.v2',
    scenePath: path.join(book, otherScene), resources: [{ path: manifestAt(book), bytes: 1, digest: old.manifestDigest }] });
  fs.writeFileSync(path.join(book, otherScene + suffix), unsupported);
  await exportArchive('unsupported');
  fs.unlinkSync(path.join(book, otherScene + suffix));
  fs.unlinkSync(path.join(book, otherScene));
  const pending = JSON.stringify({ schemaVersion: 'yalken.project-transaction.journal.v1', scenePath: old.scenePath });
  fs.writeFileSync(path.join(book, pendingName), pending);
  await exportArchive('pending');
  fs.unlinkSync(path.join(book, pendingName));
  const { buildTransactionIntentPath, writeMarkdownWithTransactionRecovery } = await import('../../src/io/markdown/index.mjs');
  const scenePath = path.join(book, scene), intentPath = buildTransactionIntentPath(scenePath);
  const interruption = new Error('Synthetic interruption before manuscript publication');
  await assert.rejects(writeMarkdownWithTransactionRecovery(scenePath, afterText, {
    now: () => 1700000000000,
    afterStage: ({ stage }) => {
      assert.equal(stage, 'INTENT_CREATED');
      throw interruption;
    },
  }), error => error === interruption);
  assert.equal(json(intentPath).state, 'INTENT_CREATED');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), beforeText);
  const manuscriptIntent = fs.readFileSync(intentPath, 'utf8');
  await exportArchive('manuscript-intent');
  fs.unlinkSync(intentPath);
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({ projectId, documentId, book, scene,
    historyName, markerSha: sha(marker), otherMarker: otherScene + suffix, unsupported, pending,
    intentMember: path.relative(book, intentPath), manuscriptIntent }));
}

function readProvenance(book, donor, projectId) {
  const parent = path.join(book, stateDir, 'recovery', 'import-copy-source');
  const pairs = fs.readdirSync(parent);
  assert.equal(pairs.length, 1);
  const folder = path.join(parent, pairs[0]), file = path.join(folder, 'provenance.v1.json');
  const provenance = json(file);
  assert.equal(provenance.role, 'HISTORICAL_ONLY');
  assert.equal(provenance.sourceProjectId, donor.projectId);
  assert.equal(provenance.projectId, projectId);
  for (const name of [sessionName, authorityName]) {
    assert.deepEqual(fs.readFileSync(path.join(folder, name)), fs.readFileSync(path.join(donor.book, stateDir, name)));
  }
  assert.deepEqual(Object.keys(json(path.join(book, stateDir, sessionName)).coreState.data.projects), [projectId]);
  return sha(fs.readFileSync(file));
}

function readAnchor(root) {
  const trust = path.join(root, 'userData', 'stage10-integrity-anchors');
  const files = fs.readdirSync(trust, { recursive: true }).filter(name => name.endsWith('/integrity-anchor.v1.json'));
  assert.equal(files.length, 1);
  return sha(fs.readFileSync(path.join(trust, files[0])));
}

async function copyArchive(root, phase, h, donor) {
  const filePath = archiveAt(root, phase), unchanged = inputGuard(donor, filePath);
  assert.deepEqual(fs.readdirSync(h.library), []);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'userData')), []);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  const request = { requestId: phase, mode: 'copy' };
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.equal(preview.archiveManifest.projectId, donor.projectId);
  assert.equal(preview.copyAvailable, true);
  const result = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport: phase === 'ordinary', projectName: copyName });
  const book = path.join(h.library, copyName);
  if (phase === 'collision') {
    assert.equal(result.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION', JSON.stringify(result));
    assert.deepEqual(fs.readdirSync(h.library), []);
  } else if (['unsupported', 'pending', 'manuscript-intent'].includes(phase)) {
    assert.equal(result.ok, true, JSON.stringify(result));
    const activeMarker = path.join(book, donor.scene + suffix);
    assert.ok(fs.existsSync(activeMarker), phase + ' preserves the active source marker');
    assert.equal(sha(fs.readFileSync(activeMarker)), donor.markerSha);
    assert.equal(fs.existsSync(path.join(book, donor.historyName)), false);
    const [member, bytes] = {
      unsupported: [donor.otherMarker, donor.unsupported],
      pending: [pendingName, donor.pending],
      'manuscript-intent': [donor.intentMember, donor.manuscriptIntent],
    }[phase];
    assert.equal(fs.readFileSync(path.join(book, member), 'utf8'), bytes);
  } else {
    assert.equal(result.ok, true, JSON.stringify(result));
    const { projectId, sourceProjectId, opened, documentId } = result.value;
    assert.equal(sourceProjectId, donor.projectId);
    assert.notEqual(projectId, donor.projectId);
    assert.equal(opened, true);
    assert.equal(documentId, donor.documentId);
    assert.equal(json(manifestAt(book)).copiedFromProjectId, donor.projectId);
    assert.equal(fs.readFileSync(path.join(book, donor.scene), 'utf8'), beforeText);
    fs.writeFileSync(path.join(root, 'copy.json'), JSON.stringify({ pid: process.pid, root: h.root, projectId, book,
      provenance: readProvenance(book, donor, projectId), anchor: readAnchor(h.root) }));
  }
  unchanged();
}

async function coldSave(root, h, donor, copy) {
  const unchanged = inputGuard(donor, archiveAt(root, 'ordinary'));
  assert.notEqual(process.pid, copy.pid);
  assert.equal(readAnchor(h.root), copy.anchor);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.equal(opened.stage10Bootstrap?.ok, true);
  assert.equal(opened.documentId, donor.documentId);
  assert.equal(h.host.editor.content, beforeText);
  const scene = path.join(copy.book, donor.scene), historical = path.join(copy.book, donor.historyName);
  const hadActiveMarker = fs.existsSync(scene + suffix);
  await h.save(afterText);
  assert.equal(hadActiveMarker, false);
  assert.equal(fs.readFileSync(scene, 'utf8'), afterText);
  assert.deepEqual(fs.readFileSync(historical), fs.readFileSync(path.join(donor.book, donor.scene + suffix)));
  const newMarker = json(scene + suffix);
  assert.equal(newMarker.scenePath, scene);
  assert.equal(newMarker.manifestPath, manifestAt(copy.book));
  assert.equal(newMarker.sceneDigest, sha(fs.readFileSync(scene)));
  assert.equal(newMarker.manifestDigest, sha(fs.readFileSync(manifestAt(copy.book))));
  assert.equal(readProvenance(copy.book, donor, copy.projectId), copy.provenance);
  assert.equal(readAnchor(h.root), copy.anchor);
  unchanged();
  console.log(JSON.stringify({ sourceProjectId: donor.projectId, projectId: copy.projectId, documentId: donor.documentId,
    copyPid: copy.pid, coldOpenPid: process.pid, historicalMarkerSha256: donor.markerSha,
    sceneSha256: newMarker.sceneDigest, manifestSha256: newMarker.manifestDigest,
    provenanceSha256: copy.provenance, anchorSha256: copy.anchor }));
}

if (process.argv[2] === '--archive-copy-phase') {
  const [root, phase] = process.argv.slice(3);
  async function run() {
    const copy = phase === 'cold-save' ? json(path.join(root, 'copy.json')) : null;
    const h = await openHost(copy?.root);
    if (phase === 'donor') return createArchives(root, h);
    const donor = json(path.join(root, 'donor.json'));
    if (copy) return coldSave(root, h, donor, copy);
    return copyArchive(root, phase, h, donor);
  }
  run().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('Full Archive Copy keeps donor history and saves the copied scene after cold Open', {
    skip: process.platform !== 'darwin' && 'Archive Copy uses the macOS directory publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-copy-'));
    t.after(() => {
      for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    for (const phase of ['donor', 'ordinary', 'cold-save', 'unsupported', 'pending', 'manuscript-intent', 'collision']) {
      const child = spawnSync(process.execPath, [__filename, '--archive-copy-phase', root, phase], {
        env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, phase + '\n' + child.stderr);
      if (child.stdout.trim()) t.diagnostic(child.stdout.trim());
    }
  });
}
