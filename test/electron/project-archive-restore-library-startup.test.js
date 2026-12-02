'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const { readProjectArchivePayload } = require('../../src/export/archive/projectArchiveExportHandler.js');

const projectName = 'роман';
const emptyName = 'Карты маршрута';
const beforeText = 'Лена нашла карту 🧭.\nОткрыла следующую главу.';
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

function loadStockHost() {
  const filename = path.resolve('test/support/atlas-reader-main.cjs');
  let source = fs.readFileSync(filename,'utf8');
  const replacements = [
    ["async function selectedKnowledgeActualMain(t) {","async function selectedKnowledgeActualMain(t, existingRoot, coldStart) {"],
    ["const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));",
      "const root = existingRoot || fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));"],
    ["const documents = path.join(root, 'Documents'), userData = path.join(root, 'userData');",
      "const documents = path.join(root,'Documents'), appData = path.join(root,'AppData'), userData = path.join(appData,'craftsman');"],
    ["fs.mkdirSync(userData);","fs.mkdirSync(userData,{recursive:true});"],
    ["  function Window() {", [
      "const ready = Promise.withResolvers(), menuReady = Promise.withResolvers(), editorReady = Promise.withResolvers();",
      "let activeUserData = userData;",
      "h.lifecycleEvents = [];",
      "h.profilePath = () => activeUserData;",
      "h.cold = { ready, menuReady, editorReady };",
      "function Window() {"
    ].join(String.fromCharCode(10))],
    ["if (channel === 'editor:set-text') h.editor = { ...payload, generation: h.editor.generation };",
      "if (channel === 'editor:set-text') { h.editor = { ...payload, generation: h.editor.generation }; editorReady.resolve(h.editor); }"],
    ["h.url = url.href; return new Promise(() => {});","h.url = url.href; return coldStart ? Promise.resolve() : new Promise(() => {});"],
    ["whenReady: () => new Promise(() => {}), on() {}, setPath() {},",
      "whenReady: () => ready.promise, on() {}, setPath(key,value) { if (key==='userData') activeUserData=value; },"],
    ["getPath: key => key === 'documents' ? documents : key === 'userData' ? userData : root,",
      "getPath: key => key==='documents' ? documents : key==='userData' ? activeUserData : key==='appData' ? appData : root,"],
    ["quit() {}, exit() {}, setName() {},",
      "quit() { h.lifecycleEvents.push({kind:'quit'}); menuReady.reject(new Error('Main quit before Library')); }, exit(code) { h.lifecycleEvents.push({kind:'exit',code}); menuReady.reject(new Error('Main exited '+code)); }, setName() {},"],
    ["Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },",
      "Menu: { buildFromTemplate: () => ({}), setApplicationMenu() { menuReady.resolve(); } },"],
    ["dialog: { showMessageBox: async () => ({ response: 0 }),",
      "dialog: { showErrorBox(title,message) { h.lifecycleEvents.push({kind:'errorBox',title,message}); }, showMessageBox: async options => { h.lifecycleEvents.push({kind:'messageBox',title:options?.title ?? null}); return { response: 0 }; },"],
    ["h.main = compiled.exports; h.main.createWindow();",
      "h.main = compiled.exports; h.electron=electron; h.dialog=electron.dialog; if (!coldStart) h.main.createWindow();"],
  ];
  for (const [before,after] of replacements) {
    assert.equal(source.split(before).length,2,before);
    source=source.replace(before,after);
  }
  const runtime = new Module(filename,module);
  runtime.filename=filename;
  runtime.paths=Module._nodeModulePaths(path.dirname(filename));
  runtime._compile(source,filename);
  return runtime.exports;
}

function timeout(promise, label) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error(label)),5000);
  })]).finally(()=>clearTimeout(timer));
}

async function openHost(existingRoot, coldStart = false) {
  const host = await loadStockHost()({ after() {}, diagnostic() {} }, existingRoot, coldStart);
  const profileRoot=host.root, library=path.join(host.documents,'craftsman');
  const book=path.join(library,projectName), settingsPath=path.join(host.profilePath(),'settings.json');
  const command=(id,payload)=>host.invoke('ui:command-bridge',id,payload);
  const success=async(id,payload)=>{
    const result=await command(id,payload);
    assert.equal(result.ok,true,JSON.stringify({id,result}));
    return result.value;
  };
  async function save(content) {
    const generation=host.editor.generation+1;
    host.editor={...host.editor,content,plainText:content,generation};
    const dirty=await host.invoke('ui:save-lifecycle-signal-bridge','signal.localDirty.set',{state:true,generation});
    assert.equal(dirty.ok,true,JSON.stringify(dirty));
    return success('cmd.project.save',{});
  }
  const materials=async()=>{
    const result=await host.invoke('ui:workspace-query-bridge','query.projectTree',{tab:'materials'});
    assert.equal(result.ok,true,JSON.stringify(result));
    return result.root.children;
  };
  async function startFresh() {
    const originalLoad=Module._load;
    Module._load=function(id,issuer,...args) {
      if (id==='electron' && issuer?.filename===path.resolve('src/main.js')) return host.electron;
      return originalLoad.call(this,id,issuer,...args);
    };
    try {
      host.cold.ready.resolve();
      await timeout(host.cold.menuReady.promise,'Main did not publish menu');
      assert.ok(host.window);
      assert.equal(host.profilePath(),path.dirname(settingsPath));
      assert.ok(!host.lifecycleEvents.some(event=>['quit','exit','errorBox','messageBox'].includes(event.kind)));
      return await timeout(host.cold.editorReady.promise,'Main did not publish initial editor');
    } finally {
      Module._load=originalLoad;
    }
  }
  return {host,dialog:host.dialog,profileRoot,library,book,settingsPath,command,success,save,materials,startFresh};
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
  const changedAttachment = Object.keys(attachments)[0];
  const attachmentPath = path.join(host.book, changedAttachment);
  fs.writeFileSync(attachmentPath, 'Changed archive attachment.');
  await exportArchive(host, root, 'changed');
  fs.writeFileSync(attachmentPath, attachments[changedAttachment]);
  assert.deepEqual(snapshot(host.book), roster);
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({
    projectId, documentId, directoryId: nodeId, scene, folder, roster, book: host.book,
    profileRoot: host.profileRoot,
  }));
}

function targetAnchors(profileRoot, projectId) {
  const folder=path.join(profileRoot,'AppData','craftsman','stage10-integrity-anchors');
  if (!fs.existsSync(folder)) return {};
  return Object.fromEntries(fs.readdirSync(folder,{recursive:true}).sort()
    .filter(name=>path.basename(name)==='integrity-anchor.v1.json')
    .map(name=>[name,fs.readFileSync(path.join(folder,name))])
    .filter(([,bytes])=>JSON.parse(bytes).projectId===projectId)
    .map(([name,bytes])=>[name,sha(bytes)]));
}

function inventoryDigest(value) {
  return sha(JSON.stringify(value,(_,item)=>typeof item==='bigint'?String(item):item));
}

async function importPreview(host,root,requestId) {
  const file=archiveAt(root,'unbound');
  host.dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});
  return host.success('cmd.project.importFullArchiveV1',{requestId});
}

function settingsBytes(host) {
  return fs.existsSync(host.settingsPath) ? fs.readFileSync(host.settingsPath) : null;
}

function restoreIntent(requestId) {
  return { requestId, confirmed: true, mode: 'restore', openAfterImport: false, restoreToLibrary: true };
}

async function assertRefusals(host, root) {
  const before = snapshot(host.profileRoot);
  const invalid = await host.command('cmd.project.importFullArchiveV1', {
    ...restoreIntent('invalid'), openAfterImport: true,
  });
  assert.equal(invalid.value?.error?.reason, 'project_archive_library_restore_invalid_intent', JSON.stringify(invalid));
  const noPreview = await host.command('cmd.project.importFullArchiveV1', restoreIntent('unissued-request'));
  assert.equal(noPreview.value?.error?.code, 'E_PROJECT_ARCHIVE_LIBRARY_RESTORE_PREVIEW_STALE', JSON.stringify(noPreview));

  const changingArchive = archiveAt(root, 'switchable');
  fs.copyFileSync(archiveAt(root, 'unbound'), changingArchive);
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [changingArchive] });
  const preview = await host.success('cmd.project.importFullArchiveV1', { requestId: 'changed-archive' });
  assert.equal(preview.preview, true);
  fs.copyFileSync(archiveAt(root, 'changed'), changingArchive);
  const changed = await host.command('cmd.project.importFullArchiveV1', restoreIntent('changed-archive'));
  assert.equal(changed.value?.error?.code, 'E_PROJECT_ARCHIVE_LIBRARY_RESTORE_PREVIEW_STALE', JSON.stringify(changed));
  assert.deepEqual(snapshot(host.profileRoot), before);
}

async function restoreToLibrary(host, root, donor, requestId) {
  const beforeSettings = settingsBytes(host);
  const previousEditor = { ...host.host.editor };
  const preview = await importPreview(host, root, requestId);
  assert.equal(preview.restoreAvailable, true);
  const result = await host.success('cmd.project.importFullArchiveV1', restoreIntent(requestId));
  assert.equal(result.imported, true);
  assert.equal(result.opened, false);
  assert.equal(result.mode, 'restore');
  assert.equal(result.projectId, donor.projectId);
  assert.equal(result.projectName, projectName);
  assert.deepEqual(settingsBytes(host), beforeSettings);
  assert.deepEqual(host.host.editor, previousEditor);
  const name = fs.readdirSync(host.library).find(entry => {
    const manifest = manifestAt(path.join(host.library, entry));
    return fs.existsSync(manifest) && json(manifest).projectId === donor.projectId;
  });
  assert.ok(name);
  assert.notEqual(name.normalize('NFC').toLowerCase(), 'роман');
  const restoredBook = path.join(host.library, name);
  const restored = snapshot(restoredBook);
  const archiveRoster = { ...restored };
  delete archiveRoster[locationName];
  assert.deepEqual(archiveRoster, donor.roster);
  return { restoredBook, restored };
}

async function restoreInFreshProfile(root, host, donor) {
  assert.equal(settingsBytes(host), null);
  await assertRefusals(host, root);
  const { restoredBook, restored } = await restoreToLibrary(host, root, donor, 'fresh-restore-in-library');
  fs.writeFileSync(path.join(root, 'recipient.json'), JSON.stringify({
    root: host.profileRoot, restoredBook, restored, pid: process.pid,
    donorInventory: inventoryDigest(snapshot(donor.book, true)),
    archiveSha256: sha(fs.readFileSync(archiveAt(root, 'unbound'))),
  }));
}

async function restoreAlongsideDirtyDraft(root, host, donor) {
  const projectName = 'Prior trusted book';
  const current = await host.success('cmd.project.lifecycle.create', { projectName });
  const currentRoot = path.join(host.library, projectName);
  await host.save('Existing committed scene.');
  const authored = snapshot(currentRoot);
  const settings = settingsBytes(host);
  await importPreview(host, root, 'before-editor-change');
  const generation = host.host.editor.generation + 1;
  host.host.editor = { ...host.host.editor, content: 'Current unsaved draft.', generation };
  const dirty = await host.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const stale = await host.command('cmd.project.importFullArchiveV1', restoreIntent('before-editor-change'));
  assert.equal(stale.value?.error?.code, 'E_PROJECT_ARCHIVE_LIBRARY_RESTORE_PREVIEW_STALE', JSON.stringify(stale));
  assert.deepEqual(fs.readdirSync(host.library), [projectName]);
  await restoreToLibrary(host, root, donor, 'after-editor-change');
  assert.equal(host.host.editor.projectId, current.projectId);
  assert.equal(host.host.editor.content, 'Current unsaved draft.');
  assert.equal(host.host.editor.generation, generation);
  assert.deepEqual(settingsBytes(host), settings);
  assert.deepEqual(snapshot(currentRoot), authored);
}

function isStagedLocationRead(host, file, flags) {
  return typeof file === 'string' && path.basename(file) === locationName
    && file.startsWith(host.library + path.sep)
    && flags === (fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
}

async function preserveForeignJournal(root, host) {
  const requestId = 'replace-journal-before-publication';
  await importPreview(host, root, requestId);
  const journalPath = path.join(host.library, '.project-lifecycle-journal.v1.json');
  const open = fs.promises.open;
  let foreignBytes;
  fs.promises.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (!foreignBytes && isStagedLocationRead(host, file, flags)) {
      // The bound location is read only when the completed staging tree is synced.
      const journal = json(journalPath);
      assert.equal(journal.phase, 'importing-to-temp');
      foreignBytes = Buffer.from(JSON.stringify({ ...journal, tempRoot: journal.tempRoot + '.foreign' }));
      fs.writeFileSync(journalPath, foreignBytes);
    }
    return handle;
  };
  try {
    const result = await host.command('cmd.project.importFullArchiveV1', restoreIntent(requestId));
    assert.ok(foreignBytes, 'expected a competing journal before native publication');
    assert.equal(result.value?.error?.code, 'E_PROJECT_ARCHIVE_IMPORT_JOURNAL_STALE', JSON.stringify(result));
    assert.equal(result.value?.error?.details?.publication?.namePublished, false);
    assert.deepEqual(fs.readdirSync(host.library), [path.basename(journalPath)]);
    assert.deepEqual(fs.readFileSync(journalPath), foreignBytes);
  } finally {
    fs.promises.open = open;
  }
}

async function refuseEditDuringPublicationRead(root, host, boundary) {
  const projectName = 'Trusted draft owner';
  const current = await host.success('cmd.project.lifecycle.create', { projectName });
  await host.save('Existing committed text.');
  const currentRoot = path.join(host.library, projectName);
  const authored = snapshot(currentRoot);
  const settings = settingsBytes(host);
  const requestId = 'draft-edit-before-' + boundary;
  await importPreview(host, root, requestId);
  const journalPath = path.join(host.library, '.project-lifecycle-journal.v1.json');
  const { defaultHelperPath } = require('../../src/main/projectArchiveDarwinPublication.cjs');
  const helperPath = defaultHelperPath();
  const { open, readFile } = fs.promises;
  let stagingSynced = false;
  let publicationJournalReads = 0;
  let editDuringRead = false;
  const generation = host.host.editor.generation + 1;
  fs.promises.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (isStagedLocationRead(host, file, flags)) stagingSynced = true;
    return handle;
  };
  fs.promises.readFile = async (file, ...args) => {
    const bytes = await readFile(file, ...args);
    // The first read is in the outer publication gate, the second in the
    // native publisher's final assertCurrent before it launches rename.
    const heldRead = boundary === 'helper'
      ? file === helperPath
      : stagingSynced && file === journalPath && ++publicationJournalReads === 2;
    if (heldRead && !editDuringRead) {
      editDuringRead = true;
      host.host.editor = { ...host.host.editor, content: 'Latest unsaved draft.', generation };
      const dirty = await host.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
      assert.equal(dirty.ok, true, JSON.stringify(dirty));
    }
    return bytes;
  };
  try {
    const result = await host.command('cmd.project.importFullArchiveV1', restoreIntent(requestId));
    assert.ok(editDuringRead, 'expected an editor change during read before ' + boundary);
    assert.equal(result.value?.error?.code, 'E_PROJECT_ARCHIVE_LIBRARY_RESTORE_PREVIEW_STALE', JSON.stringify(result));
    assert.equal(result.value?.error?.details?.publication?.namePublished, false);
    assert.deepEqual(fs.readdirSync(host.library), [projectName]);
    assert.deepEqual(snapshot(currentRoot), authored);
    assert.deepEqual(settingsBytes(host), settings);
    assert.equal(host.host.editor.projectId, current.projectId);
    assert.equal(host.host.editor.content, 'Latest unsaved draft.');
    assert.equal(host.host.editor.generation, generation);
  } finally {
    fs.promises.open = open;
    fs.promises.readFile = readFile;
  }
}

async function readLibrary(host, projectIds) {
  const result = await host.host.invoke('ui:workspace-query-bridge', 'query.projectLibrary', {});
  assert.equal(result.ok, true, JSON.stringify(result));
  const entries = result.entries ?? result.projectLibrary?.entries ?? result.value?.entries;
  assert.ok(Array.isArray(entries));
  for (const id of projectIds) assert.ok(entries.some(entry => entry.projectId === id), id);
}

async function coldStartAndCopy(root, host, donor, recipient) {
  assert.notEqual(process.pid, recipient.pid);
  assert.equal(settingsBytes(host), null);
  const initial = await host.startFresh();
  assert.notEqual(initial.projectId, donor.projectId);
  await readLibrary(host, [donor.projectId]);

  const old = await host.command('cmd.project.lifecycle.open', { projectId: donor.projectId });
  assert.equal(old.ok, false);
  assert.equal(old.value?.code, 'E_STAGE10_APPLICATION_BOOTSTRAP_FAILED_CLOSED', JSON.stringify(old));
  assert.equal(old.value?.reason, 'PERSISTENCE_SPLIT_STATE_DETECTED');
  assert.deepEqual(snapshot(recipient.restoredBook), recipient.restored);
  assert.deepEqual(targetAnchors(host.profileRoot, donor.projectId), {});

  const requestId = 'explicit-copy-after-restore';
  const preview = await importPreview(host, root, requestId);
  assert.equal(preview.restoreAvailable, false);
  assert.equal(preview.copyAvailable, true);
  const copy = await host.success('cmd.project.importFullArchiveV1', {
    requestId, mode: 'copy', confirmed: true, openAfterImport: true,
  });
  assert.equal(copy.imported, true);
  assert.equal(copy.opened, true);
  assert.notEqual(copy.projectId, donor.projectId);
  assert.equal(copy.sourceProjectId, donor.projectId);
  assert.equal(host.host.editor.projectId, copy.projectId);
  assert.equal(host.host.editor.content, beforeText);
  assert.equal(Object.keys(targetAnchors(host.profileRoot, copy.projectId)).length, 1);
  await readLibrary(host, [donor.projectId, copy.projectId]);
  assert.deepEqual(snapshot(recipient.restoredBook), recipient.restored);
  assert.deepEqual(targetAnchors(host.profileRoot, donor.projectId), {});
  assert.equal(inventoryDigest(snapshot(donor.book, true)), recipient.donorInventory);
  assert.equal(sha(fs.readFileSync(archiveAt(root, 'unbound'))), recipient.archiveSha256);
}

async function restoreInOriginalProfile(root, host, donor) {
  const priorAnchor = targetAnchors(host.profileRoot, donor.projectId);
  assert.equal(Object.keys(priorAnchor).length, 1);
  const parkedBook = path.join(root, 'parked-original');
  fs.renameSync(donor.book, parkedBook);
  const archive = archiveAt(root, 'unbound');
  const originalArchive = sha(fs.readFileSync(archive));
  const originalBytes = snapshot(parkedBook, true);
  await restoreToLibrary(host, root, donor, 'known-profile-restore');
  assert.deepEqual(targetAnchors(host.profileRoot, donor.projectId), priorAnchor);
  const opened = await host.success('cmd.project.lifecycle.open', { projectId: donor.projectId });
  assert.equal(opened.opened, true);
  assert.equal(opened.documentId, donor.documentId);
  assert.equal(opened.stage10Bootstrap?.ok, true);
  assert.equal(host.host.editor.content, beforeText);
  assert.deepEqual(snapshot(parkedBook, true), originalBytes);
  assert.equal(sha(fs.readFileSync(archive)), originalArchive);
}

const trustArchiveName = 'Synthetic Atlas V3 Restore';
const trustArchiveKey = 'trust-v3';
const trustReason = 'archive_restore_integrity_required';
const trustCode = 'E_PROJECT_ARCHIVE_RESTORE_INTEGRITY_REQUIRED';
const futureField = { schemaVersion: 'future.atlas.panel.v1', rows: [{ id: 'future-row-1', label: 'Safe future row' }] };

async function createPairedV3(root, host) {
  const { projectId, documentId } = await host.success('cmd.project.lifecycle.create', { projectName: trustArchiveName });
  const book = path.join(host.library, trustArchiveName);
  const manifest = json(manifestAt(book));
  manifest.atlas = { schemaVersion: 'atlas.author.v1', entities: {}, decisions: {}, futureAtlasPanel: futureField };
  // Synthetic unknown value has no editor command. The registered exporter
  // must capture this exact project-owned value and the real Stage-10 pair.
  fs.writeFileSync(manifestAt(book), JSON.stringify(manifest));
  const archiveSha256 = await exportArchive(host, root, trustArchiveKey);
  const archive = readProjectArchivePayload(fs.readFileSync(archiveAt(root, trustArchiveKey)));
  assert.equal(archive.manifest.schemaVersion, 'yalken-project-archive.v3');
  const authority = archive.entries.find(file => file.relativePath === '.stage10-local/command-receipt-authority-store.v2.json');
  assert.ok(archive.entries.some(file => file.relativePath === '.stage10-local/product-session.v2.json'));
  const anchorRoot = path.join(path.dirname(host.settingsPath), 'stage10-integrity-anchors');
  const anchor = Object.keys(targetAnchors(host.profileRoot, projectId));
  assert.equal(anchor.length, 1);
  const donor = { projectId, documentId, book, archiveSha256, profileRoot: host.profileRoot, anchorRoot,
    anchorFile: path.join(anchorRoot, anchor[0]), generation: JSON.parse(authority.buffer).currentHead.authorityGeneration,
    roster: snapshot(book) };
  fs.writeFileSync(path.join(root, 'trust-donor.json'), JSON.stringify(donor));
  return donor;
}

async function trustPreview(host, root, requestId, donor) {
  const file = archiveAt(root, trustArchiveKey);
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  const preview = await host.success('cmd.project.importFullArchiveV1', { requestId });
  assert.equal(preview.preview, true);
  assert.equal(preview.imported, false);
  assert.equal(preview.collision, false);
  assert.equal(preview.copyAvailable, true);
  assert.equal(preview.archiveManifest.archiveSha256, donor.archiveSha256);
  assert.equal(preview.graphPackagePreview.attachmentCount, 3);
  return preview;
}

function assertTrustRefusal(result) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, trustReason);
  assert.equal(result.reason, trustReason);
  assert.equal(result.value?.error?.code, trustCode);
  assert.equal(result.value?.error?.op, 'cmd.project.importFullArchiveV1');
  assert.equal(result.value?.error?.reason, trustReason);
}

async function refuseUntrustedPairedV3(root, host, donor) {
  const profile = snapshot(host.profileRoot, true), editor = { ...host.host.editor };
  for (const libraryIntent of [true, false]) {
    const requestId = libraryIntent ? 'untrusted-library-restore' : 'untrusted-direct-restore';
    const preview = await trustPreview(host, root, requestId, donor);
    assert.equal(preview.restoreAvailable, false);
    assert.equal(preview.restoreUnavailableReason, trustReason);
    assert.deepEqual(snapshot(host.profileRoot, true), profile);
    const intent = restoreIntent(requestId);
    if (!libraryIntent) delete intent.restoreToLibrary;
    const result = await host.command('cmd.project.importFullArchiveV1', intent);
    assertTrustRefusal(result);
    assert.deepEqual(result.value.error, { code: trustCode, op: 'cmd.project.importFullArchiveV1', reason: trustReason });
    assert.deepEqual(snapshot(host.profileRoot, true), profile);
    assert.deepEqual(host.host.editor, editor);
    assert.equal(sha(fs.readFileSync(archiveAt(root, trustArchiveKey))), donor.archiveSha256);
  }
}

async function copyAfterPairedRefusal(root, host, donor) {
  const requestId = 'copy-after-untrusted-restore';
  await trustPreview(host, root, requestId, donor);
  const original = snapshot(donor.book, true);
  const copied = await host.success('cmd.project.importFullArchiveV1', { requestId, confirmed: true, mode: 'copy' });
  assert.equal(copied.sourceProjectId, donor.projectId);
  assert.notEqual(copied.projectId, donor.projectId);
  const copiedBook = path.join(host.library, copied.projectName);
  assert.deepEqual(json(manifestAt(copiedBook)).atlas.futureAtlasPanel, futureField);
  const recovery = path.join(copiedBook, '.stage10-local', 'recovery', 'import-copy-source');
  const provenance = fs.readdirSync(recovery, { recursive: true }).find(file => path.basename(file) === 'provenance.v1.json');
  assert.ok(provenance);
  assert.equal(json(path.join(recovery, provenance)).role, 'HISTORICAL_ONLY');
  assert.deepEqual(snapshot(donor.book, true), original);
  assert.equal(sha(fs.readFileSync(archiveAt(root, trustArchiveKey))), donor.archiveSha256);
}

async function holdPairedV3AtNativeHandoff(root, host, donor, libraryIntent) {
  const requestId = libraryIntent ? 'late-library-restore' : 'late-direct-restore';
  const preview = await trustPreview(host, root, requestId, donor);
  assert.equal(preview.restoreAvailable, true);
  const before = fs.readdirSync(host.library).sort(), editor = { ...host.host.editor };
  const { defaultHelperPath } = require('../../src/main/projectArchiveDarwinPublication.cjs');
  const { readFile } = fs.promises;
  let withdrewAnchor = false;
  fs.promises.readFile = async (file, ...args) => {
    const bytes = await readFile(file, ...args);
    if (file === defaultHelperPath() && !withdrewAnchor) {
      fs.renameSync(donor.anchorFile, path.join(root, 'withdrawn-anchor.json'));
      withdrewAnchor = true;
    }
    return bytes;
  };
  try {
    const intent = restoreIntent(requestId);
    if (!libraryIntent) delete intent.restoreToLibrary;
    const result = await host.command('cmd.project.importFullArchiveV1', intent);
    assert.ok(withdrewAnchor, 'anchor must change at the native handoff');
    assertTrustRefusal(result);
    assert.equal(result.value.error.details.publication.namePublished, false);
    assert.deepEqual(fs.readdirSync(host.library).sort(), before);
    assert.deepEqual(host.host.editor, editor);
  } finally { fs.promises.readFile = readFile; }
}

async function withdrawPairedV3TrustDuringPreview(root, host, donor) {
  const before = snapshot(host.profileRoot);
  const anchor = fs.readFileSync(donor.anchorFile);
  const withdrawn = path.join(root, 'preview-withdrawn-anchor.json');
  const anchorMember = path.relative(host.profileRoot, donor.anchorFile);
  const equals = Buffer.prototype.equals;
  let queued = false;
  Buffer.prototype.equals = function(other) {
    const equal = equals.call(this, other);
    if (!queued && equal && equals.call(this, anchor)) {
      queued = true;
      // Match the successful local anchor comparison and change the physical
      // input while Main yields to the independent Copy eligibility check.
      queueMicrotask(() => fs.renameSync(donor.anchorFile, withdrawn));
    }
    return equal;
  };
  try {
    const preview = await trustPreview(host, root, 'trust-changed-during-copy-check', donor);
    assert.ok(queued && fs.existsSync(withdrawn));
    assert.equal(preview.restoreAvailable, false);
    assert.equal(preview.restoreUnavailableReason, trustReason);
    assert.deepEqual(fs.readFileSync(withdrawn), anchor);
    delete before[anchorMember];
    assert.deepEqual(snapshot(host.profileRoot), before);
    assert.equal(sha(fs.readFileSync(archiveAt(root, trustArchiveKey))), donor.archiveSha256);
  } finally { Buffer.prototype.equals = equals; }
}

async function withdrawPairedV3TrustDuringIndex(root, host, donor, boundary) {
  const index = path.join(path.dirname(host.settingsPath), 'project-library-index.v1.json');
  const oldIndex = json(index);
  oldIndex.entries = oldIndex.entries.filter(entry => entry.projectId !== donor.projectId);
  fs.writeFileSync(index, JSON.stringify(oldIndex));
  const indexBytes = fs.readFileSync(index);
  const journal = path.join(host.library, '.project-lifecycle-journal.v1.json');
  const editor = { ...host.host.editor };
  const preview = await trustPreview(host, root, 'trusted-before-index', donor);
  assert.equal(preview.restoreAvailable, true);
  const { lstat, readFile } = fs.promises;
  const withdrawn = path.join(root, 'index-withdrawn-anchor.json');
  let changed = false;
  const withdraw = () => {
    if (changed) return;
    assert.ok(fs.existsSync(manifestAt(donor.book)), 'native directory publication must already have happened');
    fs.renameSync(donor.anchorFile, withdrawn);
    changed = true;
  };
  if (boundary === 'read') {
    fs.promises.readFile = async (file, ...args) => {
      const bytes = await readFile(file, ...args);
      if (file === index) withdraw();
      return bytes;
    };
  } else {
    fs.promises.lstat = async (file, ...args) => {
      const stat = await lstat(file, ...args);
      if (typeof file === 'string' && file.startsWith(index + '.') && file.endsWith('.tmp')) withdraw();
      return stat;
    };
  }
  let result;
  try { result = await host.command('cmd.project.importFullArchiveV1', restoreIntent('trusted-before-index')); }
  finally { fs.promises.lstat = lstat; fs.promises.readFile = readFile; }
  assert.ok(changed && fs.existsSync(withdrawn));
  assertTrustRefusal(result);
  assert.equal(result.value.error.details.publication.namePublished, true);
  assert.equal(result.value.error.details.publication.readbackVerified, true);
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.ok(!fs.readdirSync(path.dirname(index)).some(name => name.startsWith(path.basename(index) + '.')));
  assert.deepEqual(snapshot(donor.book), donor.roster);
  assert.deepEqual(host.host.editor, editor);
  const pending = json(journal);
  assert.equal(pending.phase, 'final-moved');
  assert.equal(pending.projectId, donor.projectId);
  assert.equal(pending.targetRoot, donor.book);
  assert.equal(pending.publication.namePublished, true);
  assert.equal(fs.existsSync(pending.tempRoot), false);
  const library = await host.host.invoke('ui:workspace-query-bridge', 'query.projectLibrary', {});
  assert.equal(library.state, 'unavailable');
  assert.equal(library.unavailableReason, 'E_PROJECT_ARCHIVE_IMPORT_RECOVERY_REQUIRED');
  assert.deepEqual(library.entries, []);
  assert.deepEqual(fs.readFileSync(index), indexBytes);
  assert.deepEqual(json(journal), pending);
}

async function runPairedV3Phase(root, phase) {
  if (phase === 'trust-donor') return createPairedV3(root, await openHost());
  if (phase === 'trust-unbound') {
    const donor = json(path.join(root, 'trust-donor.json'));
    const host = await openHost();
    await refuseUntrustedPairedV3(root, host, donor);
    return copyAfterPairedRefusal(root, host, donor);
  }
  if (phase === 'trust-matching' || phase === 'trust-cold') {
    const donor = json(path.join(root, 'trust-donor.json'));
    const host = await openHost(donor.profileRoot);
    if (phase === 'trust-cold') {
      assert.notEqual(host.host.editor.projectId, donor.projectId);
      const opened = await host.success('cmd.project.lifecycle.open', { projectId: donor.projectId });
      assert.equal(opened.opened, true);
      assert.equal(opened.documentId, donor.documentId);
      assert.equal(opened.stage10Bootstrap.ok, true);
      assert.equal(host.host.editor.content, '');
      assert.deepEqual(snapshot(donor.book), donor.roster);
      assert.deepEqual(json(manifestAt(donor.book)).atlas.futureAtlasPanel, futureField);
      return;
    }
    fs.renameSync(donor.book, path.join(root, 'trust-parked'));
    const trust = targetAnchors(host.profileRoot, donor.projectId);
    const preview = await trustPreview(host, root, 'matching-restore', donor);
    assert.equal(preview.restoreAvailable, true);
    const result = await host.success('cmd.project.importFullArchiveV1', restoreIntent('matching-restore'));
    assert.equal(result.projectId, donor.projectId);
    assert.equal(result.opened, false);
    assert.deepEqual(snapshot(donor.book), donor.roster);
    assert.deepEqual(targetAnchors(host.profileRoot, donor.projectId), trust);
    return;
  }
  const host = await openHost(), donor = await createPairedV3(root, host);
  if (phase === 'trust-stale-generation') {
    await host.success('atlas.entity.create', { projectId: donor.projectId, editorMode: 'tiptap',
      entityId: 'later-entity', name: 'Later entity', entityKind: 'character' });
    assert.ok(json(donor.anchorFile).authorityGeneration > donor.generation);
  }
  if (phase === 'trust-legacy-key') {
    const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
    const { legacyKey } = stage10ProjectPathIdentity(donor.projectId);
    fs.renameSync(path.dirname(donor.anchorFile), path.join(donor.anchorRoot, legacyKey));
  }
  fs.renameSync(donor.book, path.join(root, 'held-trust-donor'));
  if (phase === 'trust-preview-publication') return withdrawPairedV3TrustDuringPreview(root, host, donor);
  if (phase === 'trust-index-read' || phase === 'trust-index-final') {
    return withdrawPairedV3TrustDuringIndex(root, host, donor, phase === 'trust-index-read' ? 'read' : 'publish');
  }
  if (phase === 'trust-late-library' || phase === 'trust-late-direct') {
    return holdPairedV3AtNativeHandoff(root, host, donor, phase === 'trust-late-library');
  }
  return refuseUntrustedPairedV3(root, host, donor);
}

if (process.argv[2] === '--restore-library-phase') {
  const [root, phase] = process.argv.slice(3);
  async function run() {
    if (phase.startsWith('trust-')) return runPairedV3Phase(root, phase);
    if (phase === 'donor') return createArchives(root, await openHost());
    const donor = json(path.join(root, 'donor.json'));
    if (phase === 'cold-copy') {
      const recipient = json(path.join(root, 'recipient.json'));
      return coldStartAndCopy(root, await openHost(recipient.root, true), donor, recipient);
    }
    if (phase === 'original-profile') return restoreInOriginalProfile(root, await openHost(donor.profileRoot), donor);
    if (phase === 'dirty-draft') return restoreAlongsideDirtyDraft(root, await openHost(), donor);
    if (phase === 'foreign-journal') return preserveForeignJournal(root, await openHost());
    if (phase === 'final-journal-edit') return refuseEditDuringPublicationRead(root, await openHost(), 'journal');
    if (phase === 'native-handoff-edit') return refuseEditDuringPublicationRead(root, await openHost(), 'helper');
    return restoreInFreshProfile(root, await openHost(), donor);
  }
  run().then(() => process.stdout.write('', () => process.exit(0)), error => {
    console.error(error);
    process.exit(1);
  });
} else {
  function disposeArchiveTestRoot(root) {
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
    }
    fs.rmSync(root, { recursive: true, force: true });
  }

  test('paired V3 Restore verifies local trust before publication in both confirmation routes', {
    skip: process.platform !== 'darwin' && 'Archive publication uses the macOS no-replace publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-restore-trust-'));
    t.after(() => disposeArchiveTestRoot(root));
    for (const phase of ['trust-donor', 'trust-unbound', 'trust-matching', 'trust-cold', 'trust-legacy-key',
      'trust-stale-generation', 'trust-late-library', 'trust-late-direct', 'trust-preview-publication',
      'trust-index-read', 'trust-index-final']) {
      const sharesDonor = ['trust-donor', 'trust-unbound', 'trust-matching', 'trust-cold'].includes(phase);
      const phaseRoot = sharesDonor ? root : fs.mkdtempSync(path.join(root, 'case-'));
      runArchiveTestPhase(phaseRoot, phase);
    }
  });

  function runArchiveTestPhase(root, phase) {
    const result = spawnSync(process.execPath, [__filename, '--restore-library-phase', root, phase], {
      env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, [phase, result.stdout, result.stderr].join('\n'));
  }

  test('Restore to Library preserves identity, keeps the next startup available, and leaves trust checks in place', {
    skip: process.platform !== 'darwin' && 'Archive publication uses the macOS no-replace publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-restore-library-'));
    t.after(() => disposeArchiveTestRoot(root));
    for (const phase of ['donor', 'empty-recipient', 'cold-copy', 'dirty-draft', 'foreign-journal',
      'final-journal-edit', 'native-handoff-edit', 'original-profile']) {
      runArchiveTestPhase(root, phase);
    }
  });
}
