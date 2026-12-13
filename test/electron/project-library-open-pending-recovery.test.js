'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const sha = data => createHash('sha256').update(data).digest('hex');
const hostPath = require.resolve('../support/atlas-reader-main.cjs');
const { readSessionContinuityV1 } = require('../../src/core/session-continuity-v1.cjs');
const { commitPathFor, journalPathFor, readVerifiedCopiedNotesLineage, readVerifiedProjectTransaction, treeCommitPathFor } =
  require('../../src/core/project-transaction-v1.cjs');
const updatedCopyText = 'Saved text of the copied note only.';
const oldText = 'Cafe\u0301 🧭 anchor\nThe manuscript carries a canonical footnote.';
const prefix = 'Начало 🦉 — ';
const nextText = prefix + oldText;
const oldOffset = 'Cafe\u0301 🧭'.length;
const nextOffset = oldOffset + prefix.length;
const originalBody = 'Неизменная авторская сноска 📘';
const get = file => fs.readFileSync(file);
const json = file => JSON.parse(get(file));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const send = (host, id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
const queryNotes = (host, projectId) => host.invoke('ui:workspace-query-bridge', 'query.projectNotes', { projectId });
const ok = async (host, id, payload) => {
  const reply = await send(host, id, payload);
  assert.equal(reply.ok, true, JSON.stringify({ id, reply }));
  return reply.value;
};

async function loadHost(root, initializeFirst = false, nativeStartup = false) {
  const stock = get(hostPath).toString('utf8');
  const temp = "const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));";
  const ready = 'h.url = url.href; return new Promise(() => {});';
  const create = 'h.main = compiled.exports; h.main.createWindow();';
  const adapt = (source, before, after) => {
    assert.equal(source.split(before).length, 2);
    return source.replace(before, after);
  };
  let source = adapt(stock, temp, 'const root = process.argv[3];');
  source = adapt(source,
    "const documents = path.join(root, 'Documents'), userData = path.join(root, 'userData');",
    "const documents = path.join(root, 'Documents'), userData = process.argv[4] || path.join(root, 'userData');");
  source = adapt(source, 'fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });');
  if (initializeFirst) {
    source = adapt(source, create, 'h.main = compiled.exports; h.startCold = async () => { ' +
      'const previousLoad = Module._load; ' +
      'Module._load = function(id, ...args) { return id === "electron" ? electron : previousLoad.call(this, id, ...args); }; ' +
      'try { await h.main.initializeApp(); h.main.createWindow(); } finally { Module._load = previousLoad; } ' +
      '};');
  }
  if (nativeStartup) {
    source = adapt(source, 'function Window() {', 'h.ready = Promise.withResolvers(); h.terminal = Promise.withResolvers(); h.events = []; function Window() { h.events.push({ kind: "window" }); this.show = () => {};');
    source = adapt(source, 'whenReady: () => new Promise(() => {})', 'whenReady: () => h.ready.promise');
    source = adapt(source, 'quit() {}, exit() {}', 'quit() { h.events.push({ kind: "quit" }); h.terminal.resolve(); }, exit(code) { h.events.push({ kind: "exit", code }); h.terminal.resolve(); }');
    source = adapt(source, create, 'h.main = compiled.exports; h.electron = electron;');
    source = adapt(source, "if (channel === 'editor:set-text') h.editor = { ...payload, generation: h.editor.generation };", "if (channel === 'editor:set-text') { h.editor = { ...payload, generation: h.editor.generation }; h.events?.push({ kind: 'editor', projectId: payload.projectId }); } ");
  }
  source = adapt(source, ready, 'h.url = url.href; return Promise.resolve();');
  assert.equal(root, process.argv[3]);
  const compiled = new Module(hostPath, module);
  compiled.filename = hostPath;
  compiled.paths = Module._nodeModulePaths(path.dirname(hostPath));
  compiled._compile(source, hostPath);
  const host = await compiled.exports({ after() {}, diagnostic() {} });
  if (initializeFirst) await host.startCold();
  return host;
}

async function dirty(host, content) {
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, content, plainText: content, generation };
  const reply = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return generation;
}

function bookFiles(host,title,sceneId) {
  const book=path.join(host.documents,'craftsman',title);
  const manifestPath=path.join(book,'project.craftsman.json');
  const scenePath=path.join(book,json(manifestPath).treeIdentity.nodes[sceneId].bindingKey.slice(5));
  return {manifestPath,scenePath,notesPath:path.join(book,'notes.craftsman.json'),
    markerPath:commitPathFor(scenePath),journalPath:journalPathFor(manifestPath)};
}
const healthyText='Другая сохранённая здоровая книга 🌳';
const newerDraft='Новый черновик в открытой книге B';
const alternateText = 'Другая сцена той же книги 🌿';
const healthyName='Healthy alternate book';
const conflictName='Recoverable interrupted Save book';
const materialNames=['manifestPath','scenePath','notesPath','markerPath','journalPath'];
function material(files) {
  return Object.fromEntries(materialNames.map(key=>[key,fs.existsSync(files[key])?sha(get(files[key])):null]));
}

function divergentNotes(conflict) {
  const changed = json(conflict.files.notesPath);
  const footnote = changed.notes.find(note => note.id === conflict.noteId);
  const body = 'A third valid Notes version';
  footnote.body = body;
  footnote.manuscript.body.content[0].content[0].text = body;
  const { validateManuscriptDocument } = require('../../src/core/word-manuscript-notes-v1.cjs');
  assert.equal(validateManuscriptDocument(changed, conflict.projectId).notes[0].body, body);
  const bytes = Buffer.from(JSON.stringify(changed, null, 2) + '\n');
  const pending = json(conflict.files.journalPath);
  assert.notEqual(sha(bytes), sha(pending.noteState.beforeText));
  assert.notEqual(sha(bytes), sha(pending.noteState.afterText));
  return bytes;
}

async function setup(root, control) {
  const host=await loadHost(root);
  const conflict=await ok(host,'cmd.project.lifecycle.create',{projectName:conflictName});
  await dirty(host,oldText);
  await ok(host,'cmd.project.save',{});
  let alternateId = null;
  if (control === 'newer-document' || control === 'cold-tree-proof') {
    const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId:conflict.projectId, tab:'roman' });
    assert.equal(tree.ok, true);
    const chapter = tree.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
    const alternate = await ok(host, 'cmd.project.tree.createNode', {
      projectId:conflict.projectId, parentNodeId:chapter.nodeId, kind:'scene', name:'Якорь второй сцены',
    });
    alternateId = alternate.nodeId;
    assert.notEqual(alternateId, conflict.documentId);
    await ok(host, 'cmd.project.document.open', { projectId:conflict.projectId, nodeId:alternateId });
    await dirty(host, alternateText);
    await ok(host, 'cmd.project.save', {});
    if (control === 'cold-tree-proof') {
      const before = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId: conflict.projectId, tab: 'roman' });
      const renamed = await ok(host, 'cmd.project.tree.renameNode', {
        projectId: conflict.projectId, nodeId: alternateId, name: 'Якорь после переименования', expectedTreeRevision: before.treeRevision,
      });
      assert.equal(renamed.nodeId, alternateId);
    }
    await ok(host, 'cmd.project.document.open', { projectId:conflict.projectId, nodeId:conflict.documentId });
  }
  const source=await queryNotes(host,conflict.projectId);
  assert.equal(source.manuscriptAuthoring.available,true,JSON.stringify(source));
  const authored=await ok(host,'cmd.project.notes.create',{
    projectId:conflict.projectId,subjectId:source.manuscriptAuthoring.subjectId,
    expectedSceneSha256:source.manuscriptAuthoring.expectedSceneSha256,expectedDocumentHash:source.documentHash,
    manuscript:{kind:'footnote',offsetUtf16:oldOffset,bodyJson:JSON.stringify({
      type:'doc',content:[{type:'paragraph',content:[{type:'text',text:originalBody}]}],
    })},
  });
  assert.equal(authored.receipt.noteId,authored.note.id);
  let targetName = conflictName;
  if (control === 'relocated') {
    targetName = 'Relocated pending recovery book';
    const renamed = await ok(host, 'cmd.project.lifecycle.rename', { projectId: conflict.projectId, projectName: targetName });
    assert.equal(renamed.renamed, true);
  }
  const healthy=await ok(host,'cmd.project.lifecycle.create',{projectName:healthyName});
  await dirty(host,healthyText);
  await ok(host,'cmd.project.save',{});
  if (control === 'cold-tree-proof') {
    const before = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId: healthy.projectId, tab: 'roman' });
    const renamed = await ok(host, 'cmd.project.tree.renameNode', {
      projectId: healthy.projectId, nodeId: healthy.documentId, name: 'Здоровая переименованная сцена', expectedTreeRevision: before.treeRevision,
    });
    assert.equal(renamed.nodeId, healthy.documentId);
  }
  assert.equal(host.editor.projectId,healthy.projectId);
  const snapshot={healthy:{projectId:healthy.projectId,documentId:healthy.documentId,
    files:bookFiles(host,healthyName,healthy.documentId)},
    conflict:{projectId:conflict.projectId,documentId:conflict.documentId,
      noteId:authored.note.id,alternateId,files:bookFiles(host,targetName,conflict.documentId)}};
  assert.equal(get(snapshot.healthy.files.scenePath).toString('utf8'),healthyText);
  if (control === 'notes-publication') {
    const projectId = healthy.projectId;
    const { note } = await ok(host, 'cmd.project.notes.create', { projectId, title: 'Copy note', body: 'Original attached body' });
    await ok(host, 'cmd.project.notes.attachToScene', { projectId, noteId: note.id, nodeId: healthy.documentId });
    const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId, tab: 'roman' });
    const copy = await ok(host, 'cmd.project.tree.copyNode', {
      projectId, nodeId: healthy.documentId, name: 'Copied scene', expectedTreeRevision: tree.treeRevision,
    });
    const copied = (await queryNotes(host, projectId)).notes.find(item => item.attachment.nodeId === copy.nodeId);
    assert.ok(copied && copied.id !== note.id);
    snapshot.copy = { nodeId: copy.nodeId, noteId: copied.id, donorNoteId: note.id, title: copied.title,
      revision: copy.treeRevision, files: bookFiles(host, healthyName, copy.nodeId) };
    const reader = { manifestPath: snapshot.healthy.files.manifestPath };
    const initialMarkers = [];
    for (const files of [snapshot.healthy.files, snapshot.copy.files]) {
      initialMarkers.push(await readVerifiedProjectTransaction({ ...reader, scenePath: files.scenePath }));
    }
    assert.equal(initialMarkers[0].transactionId, initialMarkers[1].transactionId);
    await ok(host, 'cmd.project.document.open', { projectId, nodeId: copy.nodeId });
  }
  write(path.join(root,'SETUP.json'),snapshot);
}

async function notesPublication(root, control) {
  const { healthy, copy, conflict } = json(path.join(root, 'SETUP.json'));
  const host = await loadHost(root, true);
  const projectId = healthy.projectId;
  await ok(host, 'cmd.project.document.open', { projectId, nodeId: copy.nodeId });
  assert.equal(host.editor.projectId, projectId);
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const anchorDir = path.join(root, 'userData', 'stage10-integrity-anchors', stage10ProjectPathIdentity(projectId).canonicalKey);
  const authorityPath = path.join(path.dirname(healthy.files.manifestPath), '.stage10-local', 'command-receipt-authority-store.v2.json');
  const sessionPath = path.join(path.dirname(authorityPath), 'product-session.v2.json');
  const anchorPath = path.join(anchorDir, 'integrity-anchor.v1.json');
  const previousAnchorPath = path.join(anchorDir, 'integrity-anchor.recovery.v1.json');
  const transactionPath = path.join(anchorDir, 'pending-transaction.v1.json');
  const notesPath = healthy.files.notesPath;
  const protectedFacts = () => ({
    a: material(conflict.files), donor: material(healthy.files), copy: material(copy.files),
    tree: sha(get(treeCommitPathFor(healthy.files.manifestPath))),
    head: sha(get(anchorPath)), authority: sha(get(authorityPath)),
    preimages: fs.readdirSync(path.join(path.dirname(notesPath), 'backups', 'notes-recovery')).sort(),
  });
  const before = protectedFacts();
  const authors = json(sessionPath);
  const authorityFiles = [authorityPath, sessionPath, anchorPath, previousAnchorPath];
  const saveAuthority = name => write(path.join(root, `AUTHORITY-${name}.json`),
    Object.fromEntries(authorityFiles.map(file => [file, get(file).toString('base64')])));
  if (control === 'before-notes') saveAuthority('legacy');
  const request = { projectId, noteId: copy.noteId, title: copy.title, body: updatedCopyText };
  if (control === 'after-notes') {
    assert.equal(json(authorityPath).receipts.at(-1).status, 'PREPARED');
    const blockedUpdate = await send(host, 'cmd.project.notes.update', { ...request, body: 'Different pending writer' });
    const blockedCopy = await send(host, 'cmd.project.tree.copyNode', {
      projectId, nodeId: copy.nodeId, name: 'Forbidden second copy', expectedTreeRevision: copy.revision,
    });
    for (const blocked of [blockedUpdate, blockedCopy]) {
      assert.equal(blocked.ok, false, JSON.stringify(blocked));
      assert.equal(blocked.value?.code, 'E_NOTES_PUBLICATION_PENDING', JSON.stringify(blocked));
    }
    assert.deepEqual(protectedFacts(), before);
  }
  const rename = fsp.rename;
  const withholdAck = control === 'finish-without-ack';
  const transport = { handlerCalls: 0, deliveredReplies: 0 };
  let intercepted = 0;
  fsp.rename = async (from, to) => {
    if ((control === 'before-notes' && to === notesPath)
      || (control === 'after-notes' && to === transactionPath
        && json(from).nextBundle.authorityStore.receipts.at(-1).status === 'COMMITTED')) {
      intercepted++;
      throw Object.assign(new Error('Fixture interruption before owned publication'), { code: 'EIO' });
    }
    return rename(from, to);
  };
  let reply;
  try {
    if (withholdAck) {
      const channel = 'ui:command-bridge';
      const registeredHandler = host.handlers.get(channel);
      const mainReply = Promise.withResolvers();
      const countDelivery = () => { transport.deliveredReplies++; };
      host.handlers.set(channel, (...args) => {
        assert.equal(++transport.handlerCalls, 1);
        registeredHandler(...args).then(mainReply.resolve, mainReply.reject);
        // The real handler completes, but the client never receives its reply.
        return new Promise(() => {});
      });
      try {
        void send(host, 'cmd.project.notes.update', request).then(countDelivery, countDelivery);
        reply = await mainReply.promise;
      } finally {
        host.handlers.set(channel, registeredHandler);
      }
    } else {
      reply = await send(host, 'cmd.project.notes.update', request);
    }
  } finally { fsp.rename = rename; }
  const authorityStore = json(authorityPath);
  const phase = authorityStore.receipts.at(-1);
  const after = protectedFacts();
  const note = json(notesPath).notes.find(item => item.id === copy.noteId);
  assert.deepEqual(json(sessionPath).eventLog, authors.eventLog);
  assert.deepEqual(json(sessionPath).coreState, authors.coreState);
  assert.deepEqual(after.a, before.a);
  assert.equal(after.donor.markerPath, before.donor.markerPath);
  assert.equal(after.copy.markerPath, before.copy.markerPath);
  assert.equal(after.donor.scenePath, before.donor.scenePath);
  assert.equal(after.copy.scenePath, before.copy.scenePath);
  assert.equal(after.tree, before.tree);
  if (withholdAck) {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(intercepted, 0);
    assert.equal(phase.status, 'COMMITTED');
    assert.equal(after.donor.notesPath, before.donor.notesPath);
    assert.equal(reply.value.note.id, copy.noteId);
  } else {
    assert.equal(intercepted, 1, JSON.stringify(reply));
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(phase.status, 'PREPARED');
  }
  assert.equal(note.body, control === 'before-notes' ? 'Original attached body' : updatedCopyText);
  assert.equal(json(notesPath).notes.find(item => item.id === copy.donorNoteId).body, 'Original attached body');
  assert.equal(fs.existsSync(transactionPath), false);
  if (control === 'after-notes') saveAuthority(control);
  if (withholdAck) {
    for (const files of [healthy.files, copy.files]) {
      await assert.rejects(readVerifiedProjectTransaction(files),
        { code: 'E_PROJECT_TRANSACTION_NOTE_READBACK', phase: 'READBACK' });
    }
    const intent = phase.details.intent;
    for (const control of [
      { noteId: copy.donorNoteId }, { copyId: intent.donorId },
      { beforeNotesDigest: 'a'.repeat(64) }, { afterNotesDigest: 'b'.repeat(64) },
    ]) {
      assert.equal(await readVerifiedCopiedNotesLineage({
        manifestPath: healthy.files.manifestPath, projectId, noteId: control.noteId ?? copy.noteId,
        authority: { ...intent, ...control },
      }), null);
    }
    const { validateStage10IntegrityAnchor } = await import('../../src/product/stage10IntegrityAnchor.mjs');
    const { verifyNotesPublicationAuthority } = await import('../../src/product/stage10CommandReceiptAuthorityHead.mjs');
    const session = json(sessionPath);
    const anchor = json(anchorPath);
    const verifiedAnchor = validateStage10IntegrityAnchor(anchor, {
      projectId, session, authorityStore, previousAnchor: json(previousAnchorPath),
    });
    assert.equal(verifiedAnchor.ok, true, JSON.stringify(verifiedAnchor.error));
    const authority = verifyNotesPublicationAuthority(authorityStore, session.eventLog);
    assert.equal(authority.pending, null);
    assert.deepEqual(authority.committed?.receipt, phase);
    assert.equal(sha(get(notesPath)), intent.afterNotesDigest);
    assert.equal(fs.existsSync(path.join(anchorDir, 'project-transaction.lease')), false);
    assert.deepEqual(transport, { handlerCalls: 1, deliveredReplies: 0 });
    write(path.join(root, 'COMMITTED-WITHOUT-ACK.json'), {
      pid: process.pid, projectId, phase: phase.status, receiptId: phase.receiptId,
      anchorDigest: anchor.integrityAnchorDigest, notesDigest: intent.afterNotesDigest,
      stage10JournalAbsent: !fs.existsSync(transactionPath), ...transport,
    });
    process.exit(78);
  }
}

async function writer(root, control){
  const baseline=json(path.join(root,'SETUP.json'));
  const host=await loadHost(root,true);
  const {healthy,conflict}=baseline;
  await ok(host,'cmd.project.document.open',{projectId:healthy.projectId,nodeId:healthy.documentId});
  assert.equal(host.editor.content,healthyText);
  // Ordinary named Open is initially demonstrated with the same healthy A.
  const opened=await ok(host,'cmd.project.lifecycle.open',{projectId:conflict.projectId});
  assert.equal(opened.documentId,conflict.documentId);
  assert.equal(host.editor.content,oldText);
  const {files}=conflict;
  const before=material(files);
  const sent=[];
  const priorSend=host.window.webContents.send.bind(host.window.webContents);
  host.window.webContents.send=(channel,payload)=>{
    if(channel==='set-dirty'&&payload?.ack?.kind==='SAVED')sent.push(payload.ack.savedGeneration);
    return priorSend(channel,payload);
  };
  await dirty(host,nextText);
  const rename=fsp.rename;
  const notesPublished = control === 'notes-published';
  const cutPath = notesPublished ? files.markerPath : files.notesPath;
  fsp.rename=async(from,to)=>{
    if(to===cutPath && path.dirname(from)===path.dirname(cutPath)){
      const raw=get(files.journalPath),journal=JSON.parse(raw);
      assert.equal(journal.noteState.mode,'MANUSCRIPT_POINT_REBASE_V1');
      assert.equal(sha(journal.noteState.beforeText),before.notesPath);
      assert.equal(get(files.scenePath).toString('utf8'),nextText);
      assert.equal(sha(get(files.notesPath)), sha(notesPublished ? journal.noteState.afterText : journal.noteState.beforeText));
      assert.equal(sha(get(files.markerPath)),before.markerPath);
      assert.deepEqual(sent,[]);
      write(path.join(root,'CUT.json'),{writerPid:process.pid,before,atCut:material(files),savedAcks:sent,transactionId:journal.transactionId});
      fs.writeFileSync(path.join(root,'CUT-JOURNAL.json'),raw);
      process.exit(77);
    }
    return rename(from,to);
  };
  const refused=await send(host,'cmd.project.save',{});
  throw Error('Did not hit the selected Notes recovery cut: '+JSON.stringify(refused));
}

async function observer(root, control) {
  const {healthy,conflict}=json(path.join(root,'SETUP.json'));
  const host=await loadHost(root,true);
  await ok(host,'cmd.project.document.open',{projectId:healthy.projectId,nodeId:healthy.documentId});
  assert.equal(host.editor.content,healthyText);
  const library=await host.invoke('ui:workspace-query-bridge','query.projectLibrary',{});
  assert.equal(library.ok,true,JSON.stringify(library));
  assert.ok(library.entries.some(row=>row.projectId===healthy.projectId));
  assert.ok(library.entries.some(row=>row.projectId===conflict.projectId));
  const settingsPath = path.join(root, 'userData', 'settings.json');
  const settingsBefore = sha(get(settingsPath));
  const selected = () => {
    const result = readSessionContinuityV1(json(settingsPath));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.record?.projectId || result.projectId;
  };
  assert.equal(selected(), healthy.projectId);
  const before = material(conflict.files), healthyBefore = material(healthy.files);
  const open = () => send(host, 'cmd.project.lifecycle.open', { projectId: conflict.projectId });
  let reply, foreignMaterial, continuedScope;
  if (control === 'foreign-manifest' || control === 'late-notes') {
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    const openFile = fsp.open;
    const prefix = conflict.files.manifestPath + '.p2-';
    let entered = false;
    fsp.open = async (file, ...args) => {
      const handle = await openFile(file, ...args);
      if (!entered && typeof file === 'string' && file.startsWith(prefix) && args[0] === 'wx') {
        entered = true;
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          held.resolve();
          await release.promise;
        };
      }
      return handle;
    };
    const pending = open();
    try {
      await Promise.race([held.promise, pending.then(result => {
        throw Error('Library Open never synced its recovery manifest temp: ' + JSON.stringify(result));
      })]);
      const key = control === 'foreign-manifest' ? 'manifestPath' : 'notesPath';
      const target = conflict.files[key];
      const external = target + '.external-fixture';
      if (control === 'foreign-manifest') {
        const next = json(target);
        next.projectName = 'Newer external manifest for the same book';
        write(external, next);
      } else {
        fs.writeFileSync(external, divergentNotes(conflict));
      }
      foreignMaterial = { key, hash:sha(get(external)) };
      assert.notEqual(foreignMaterial.hash, before[key]);
      fs.renameSync(external, target);
    } finally {
      release.resolve();
      fsp.open = openFile;
    }
    reply = await pending;
    assert.equal(fs.readdirSync(path.dirname(prefix)).some(name => name.startsWith(path.basename(prefix))), false);
  } else if (control === 'newer-document') {
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    const readFile = fsp.readFile;
    let entered = false;
    fsp.readFile = async (file, ...args) => {
      const atPublication = !entered && file === conflict.files.scenePath
        && new Error().stack.includes('openProjectDocumentFile');
      const bytes = await readFile(file, ...args);
      if (atPublication) {
        entered = true;
        assert.equal(fs.existsSync(conflict.files.journalPath), false);
        held.resolve();
        await release.promise;
      }
      return bytes;
    };
    const pending = open();
    try {
      await Promise.race([held.promise, pending.then(result => {
        throw Error('Library Open never reached the recovered publication read: ' + JSON.stringify(result));
      })]);
      const switched = await ok(host, 'cmd.project.document.open', {
        projectId:conflict.projectId, nodeId:conflict.alternateId,
      });
      assert.equal(switched.documentId, conflict.alternateId);
      assert.equal(host.editor.content, alternateText);
    } finally {
      release.resolve();
      fsp.readFile = readFile;
    }
    reply = await pending;
    const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab:'roman' });
    assert.equal(tree.ok, true, JSON.stringify(tree));
    continuedScope = tree.projectId || tree.root?.projectId;
    assert.equal(continuedScope, conflict.projectId, JSON.stringify(tree));
  } else if (control === 'newer-draft' || control === 'newer-open') {
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    const readFile = fsp.readFile;
    let entered = false;
    fsp.readFile = async (file, ...options) => {
      const bytes = await readFile(file, ...options);
      if (!entered && file === conflict.files.scenePath && options[0] === 'utf8') {
        entered = true;
        held.resolve();
        await release.promise;
      }
      return bytes;
    };
    const pending = open();
    try {
      await Promise.race([held.promise, pending.then(result => {
        throw Error('Library Open never entered the target recovery read: ' + JSON.stringify(result));
      })]);
      if (control === 'newer-draft') await dirty(host, newerDraft);
      else await ok(host, 'cmd.project.lifecycle.open', { projectId: healthy.projectId });
    } finally {
      release.resolve();
      fsp.readFile = readFile;
    }
    reply = await pending;
  } else {
    reply = await open();
  }
  const after = material(conflict.files), healthyAfter = material(healthy.files);
  const outcome = {
    observerPid:process.pid, reply, before, after, healthyBefore, healthyAfter, settingsBefore,
    settingsAfter:sha(get(settingsPath)), selectedAfter:selected(), foreignMaterial, continuedScope,
    editor:{ id:host.editor.documentId, projectId:host.editor.projectId, content:host.editor.content },
  };
  if (reply.ok === true && outcome.after.journalPath === null) {
    const model = await queryNotes(host, conflict.projectId);
    outcome.note = model.notes.find(note => note.id === conflict.noteId);
    const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
    const authority = createMainProjectManifestAuthority({anchorRoot:path.join(root,'userData','stage10-integrity-anchors')});
    outcome.marker = await readVerifiedProjectTransaction({
      manifestPath:conflict.files.manifestPath, scenePath:conflict.files.scenePath,
      verifyManifestContinuation:request => authority.verifyManifestContinuation({ ...request, projectId:conflict.projectId }),
    });
    const reopen = await ok(host, 'cmd.project.document.open', {
      projectId:conflict.projectId, nodeId:conflict.documentId,
    });
    outcome.reopen = { documentId:reopen.documentId, content:host.editor.content, persisted:material(conflict.files) };
  }
  write(path.join(root,'LIBRARY-OPEN.json'),outcome);
}

async function coldAlternative(root, control) {
  const { healthy, copy, conflict } = json(path.join(root, 'SETUP.json'));
  const host = await loadHost(root, false, true);
  const { electron } = host;
  const userData = process.argv[4] || path.join(root, 'userData');
  const settingsPath = path.join(userData, 'settings.json');
  const indexPath = path.join(userData, 'project-library-index.v1.json');
  const settingsBefore = sha(get(settingsPath));
  const indexBefore = sha(get(indexPath));
  const rawA = material(conflict.files);
  const rawB = material(healthy.files);
  const rawCopy = copy ? material(copy.files) : null;
  const exactOptionalBytes = file => fs.existsSync(file) ? sha(get(file)) : null;
  const treeReceipts = () => [conflict, healthy].map(book => exactOptionalBytes(treeCommitPathFor(book.files.manifestPath)));
  const treeBefore = treeReceipts();
  const selected = () => {
    const current = readSessionContinuityV1(json(settingsPath));
    assert.equal(current.ok, true);
    return current.record?.projectId || current.projectId;
  };
  assert.equal(selected(), control === 'reopen' ? healthy.projectId : conflict.projectId);
  electron.dialog.showErrorBox = (title, message) => host.events.push({ kind: 'errorBox', title, message });
  electron.dialog.showMessageBox = async options => {
    host.events.push({ kind: 'choice', buttons: options.buttons });
    assert.equal(host.window, undefined);
    assert.equal(sha(get(settingsPath)), settingsBefore);
    assert.equal(sha(get(indexPath)), indexBefore);
    return { response: control === 'cancel' ? 0 : 1 };
  };
  electron.dialog.showOpenDialog = async () => {
    host.events.push({ kind: 'picker' });
    const target = control === 'alias' ? path.join(host.documents, 'craftsman', 'Alternate alias') : path.dirname(healthy.files.manifestPath);
    return { canceled: false, filePaths: [target] };
  };
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const anchorDir = path.join(userData, 'stage10-integrity-anchors', stage10ProjectPathIdentity(healthy.projectId).canonicalKey);
  const lateJournal = path.join(anchorDir, control === 'late-copy' ? 'import-copy-intent.v1.json' : 'pending-transaction.v1.json');
  const foreignManifest = path.join(host.documents, 'craftsman', 'Duplicate during admission', 'project.craftsman.json');
  const actualOpen = fsp.open, actualRename = fsp.rename, actualRead = fsp.readFile;
  let injectedSettingsSha = null, renameCalls = 0, held = false;
  const replaceSettings = () => {
    const update = { ...json(settingsPath), fontSize: 31 };
    const temp = settingsPath + '.fixture-new';
    write(temp, update);
    injectedSettingsSha = sha(get(temp));
    fs.renameSync(temp, settingsPath);
  };
  if (['late-settings', 'late-stage10', 'late-copy', 'late-duplicate', 'late-notes-proof', 'parent-sync'].includes(control)) {
    fsp.open = async (target, ...args) => {
      const handle = await actualOpen(target, ...args);
      if (!held && typeof target === 'string' && target.startsWith(settingsPath + '.p2-') && args[0] === 'wx'
        && control !== 'parent-sync') {
        held = true;
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          if (control === 'late-settings') replaceSettings();
          else if (control === 'late-duplicate') {
            fs.mkdirSync(path.dirname(foreignManifest));
            const bytes = get(healthy.files.manifestPath);
            fs.writeFileSync(foreignManifest, bytes, { flag: 'wx' });
            injectedSettingsSha = sha(bytes);
          } else if (control === 'late-notes-proof') {
            const notes = json(healthy.files.notesPath);
            notes.notes[0].body = 'A different postimage arrived during Settings staging.';
            write(healthy.files.notesPath, notes);
          } else write(lateJournal, { fixture: control });
        };
      }
      if (!held && control === 'parent-sync' && renameCalls && target === userData && args[0] === 'r') {
        held = true;
        handle.sync = async () => { throw Object.assign(new Error('fixture parent sync failure'), { code: 'EIO' }); };
      }
      return handle;
    };
  }
  fsp.rename = async (from, to) => {
    const result = await actualRename(from, to);
    if (to === settingsPath && from.startsWith(settingsPath + '.p2-')) renameCalls++;
    return result;
  };
  if (control === 'readback') fsp.readFile = async (target, ...args) => {
    if (!held && renameCalls && target === settingsPath) { held = true; replaceSettings(); }
    return actualRead(target, ...args);
  };
  const previous = Module._load;
  Module._load = function(id, ...args) { return id === 'electron' ? electron : previous.call(this, id, ...args); };
  try {
    host.ready.resolve();
    const delay = require('node:timers/promises').setTimeout;
    await Promise.race([host.terminal.promise, (async () => {
      for (let attempts = 0; attempts < 200 && !host.events.some(event => event.kind === 'editor' || event.kind === 'quit'); attempts++) await delay(15);
      assert.ok(host.events.some(event => event.kind === 'editor' || event.kind === 'quit'), JSON.stringify(host.events));
    })()]);
    const result = { events: host.events, selected: selected(), settingsBefore, settingsAfter: sha(get(settingsPath)), indexBefore, indexAfter: sha(get(indexPath)), rawA, rawB, afterA: material(conflict.files), afterB: material(healthy.files), editor: host.editor, held, renameCalls, injectedSettingsSha, treeBefore, treeAfter: treeReceipts(),
      pendingBytes: exactOptionalBytes(lateJournal), ownedSettingsTemps: fs.readdirSync(userData).filter(name => name.startsWith('settings.json.p2-')),
    };
    if (control === 'choose' && host.editor.projectId === healthy.projectId) {
      assert.equal(host.editor.documentId, healthy.documentId);
      assert.equal(host.editor.content, healthyText);
      const edited = healthyText + ' После запуска.';
      await dirty(host, edited);
      await ok(host, 'cmd.project.save', {});
      assert.equal(get(healthy.files.scenePath).toString('utf8'), edited);
      result.saved = { content: edited, documentId: host.editor.documentId };
    }
    if (control === 'choose-notes-publication') {
      assert.equal(result.selected, healthy.projectId, JSON.stringify(result.events));
      assert.equal(result.editor.documentId, healthy.documentId);
      const projection = await queryNotes(host, healthy.projectId);
      assert.equal(projection.ok, true, JSON.stringify(projection));
      assert.equal(projection.state, 'ready');
      assert.equal(projection.projectId, healthy.projectId);
      const matches = projection.notes.filter(note => note.id === copy.noteId);
      assert.equal(matches.length, 1);
      const [copied] = matches;
      assert.equal(copied.attachment.nodeId, copy.nodeId);
      assert.equal(copied.body, updatedCopyText);
      assert.equal(host.editor.documentId, healthy.documentId);
      assert.deepEqual(material(conflict.files), rawA);
      assert.deepEqual(material(healthy.files), rawB);
      assert.deepEqual(material(copy.files), rawCopy);
      assert.equal(sha(get(settingsPath)), result.settingsAfter);
      result.notesWitness = { projectId: projection.projectId, noteId: copied.id,
        attachmentNodeId: copied.attachment.nodeId, body: copied.body };
    }
    write(path.join(root, 'COLD-ALTERNATIVE.json'), result);
  } finally {
    Module._load = previous;
    fsp.open = actualOpen;
    fsp.rename = actualRename;
    fsp.readFile = actualRead;
  }
}

if(process.argv[2]){
  const [,,role,root]=process.argv;
  const run = role === 'notes-publication' ? notesPublication(root, process.argv[5])
    : role === 'cold-alternative' ? coldAlternative(root, process.argv[5])
    : role === 'setup' ? setup(root, process.argv[5]) : role === 'writer' ? writer(root, process.argv[5]) : observer(root, process.argv[5]);
  run.then(()=>process.exit(0),error=>{process.stderr.write(String(error?.stack||error?.message||JSON.stringify(error)));process.exit(1);});
}else{
  const test=require('node:test');
  test('a Notes selection port cannot inherit the clean reopen reader from its underlying adapter', async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yalken-cold-notes-one-shot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const { createStage10MainPersistenceAdapter } = await import('../../src/product/stage10MainPersistenceAdapter.mjs');
    const { createStage10ApplicationBootstrap } = await import('../../src/product/stage10ApplicationBootstrap.mjs');
    const adapter = createStage10MainPersistenceAdapter({
      projectRoot: path.join(root, 'book-b'),
      anchorRoot: path.join(root, 'profile', 'anchors'),
    });
    const selected = 'project-notes-choice-b';
    const foreign = 'project-notes-choice-a';
    const reads = [];
    let consumed = false;
    const bootstrap = createStage10ApplicationBootstrap({ persistencePort: {
      ...adapter,
      readStage10VerifiedCleanReopen() { assert.fail('caller property must not select a reader'); },
      readStage10State(id) {
        reads.push(id);
        if (consumed || id !== selected) throw Object.assign(new Error('stale choice'), { code: 'E_COLD_NOTES_SELECTION_STALE' });
        consumed = true;
        return null;
      },
    } });
    assert.equal(await bootstrap.tryReopenCleanProjectRuntime({ projectId: selected }), null);
    assert.deepEqual(reads, []);
    await assert.rejects(bootstrap.reopenProjectRuntime({ projectId: foreign }), { code: 'E_COLD_NOTES_SELECTION_STALE' });
    // The test port presents no bundle. Only its selected read can reach the usual missing-state check.
    await assert.rejects(bootstrap.reopenProjectRuntime({ projectId: selected }), { code: 'E_STAGE10_PERSISTED_BUNDLE_MISSING' });
    await assert.rejects(bootstrap.reopenProjectRuntime({ projectId: selected }), { code: 'E_COLD_NOTES_SELECTION_STALE' });
    assert.deepEqual(reads, [foreign, selected, selected]);
    assert.deepEqual(fs.readdirSync(root), []);
  });

  test('An anchored copied Notes update excludes other writers and qualifies the cold chooser', async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yalken-cold-notes-publication-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = (role, control = '', status = 0, profile = '') => {
      const actual = spawnSync(process.execPath, [__filename, role, root, profile, control], { encoding: 'utf8', timeout: 20000 });
      assert.equal(actual.status, status, JSON.stringify({ role, control, stdout: actual.stdout, stderr: actual.stderr }));
    };
    run('setup', 'notes-publication');
    for (const phase of ['before-notes', 'after-notes']) run('notes-publication', phase);
    run('notes-publication', 'finish-without-ack', 78);
    const committed = json(path.join(root, 'COMMITTED-WITHOUT-ACK.json'));
    assert.equal(committed.phase, 'COMMITTED');
    assert.equal(committed.stage10JournalAbsent, true);
    assert.equal(committed.handlerCalls, 1);
    assert.equal(committed.deliveredReplies, 0);
    t.diagnostic(JSON.stringify({ committedWithoutAck: committed }));
    run('writer', '', 77);
    const { healthy, copy, conflict } = json(path.join(root, 'SETUP.json'));
    assert.equal(committed.projectId, healthy.projectId);
    fs.writeFileSync(conflict.files.notesPath, divergentNotes(conflict));
    const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
    const owner = json(path.join(root, 'userData', 'stage10-integrity-anchors', stage10ProjectPathIdentity(conflict.projectId).canonicalKey, 'project-transaction.lease', 'owner.v3.json'));
    const remaining = owner.monotonicExpiresAtMs - Number(process.hrtime.bigint() / 1000000n);
    assert.ok(remaining <= 15000);
    if (remaining > 0) await require('node:timers/promises').setTimeout(remaining + 150);
    const prepared = json(path.join(root, 'AUTHORITY-after-notes.json'));
    const original = Object.fromEntries(Object.keys(prepared).map(file => [file, get(file)]));
    const finalNotes = get(healthy.files.notesPath);
    const originalScene = get(healthy.files.scenePath);
    for (const control of ['legacy', 'pending', 'unanchored', 'scene-damaged', 'late-notes-proof']) {
      const profile = path.join(root, `proof-${control}`);
      const activeProfile = path.join(root, 'userData');
      fs.cpSync(activeProfile, profile, { recursive: true, dereference: false });
      try {
        if (['legacy', 'pending', 'unanchored'].includes(control)) {
          const input = control === 'legacy' ? json(path.join(root, 'AUTHORITY-legacy.json')) : prepared;
          for (const [file, value] of Object.entries(input)) {
            if (file.startsWith(activeProfile + path.sep)) {
              fs.writeFileSync(path.join(profile, path.relative(activeProfile, file)), Buffer.from(value, 'base64'));
            } else if (control !== 'unanchored') {
              fs.writeFileSync(file, Buffer.from(value, 'base64'));
            }
          }
        } else if (control === 'scene-damaged') {
          fs.writeFileSync(healthy.files.scenePath, 'A different damaged donor scene.');
        }
        run('cold-alternative', control, 0, profile);
        const check = json(path.join(root, 'COLD-ALTERNATIVE.json'));
        assert.equal(check.selected, conflict.projectId, JSON.stringify({ control, events: check.events }));
        assert.equal(check.renameCalls, 0);
        assert.equal(check.settingsAfter, check.settingsBefore);
        assert.deepEqual(check.afterA, check.rawA);
        assert.equal(check.events.some(event => event.kind === 'window' || event.kind === 'editor'), false);
        assert.equal(check.events.at(-1).kind, 'quit');
        if (control === 'late-notes-proof') assert.equal(check.held, true);
        else assert.deepEqual(check.afterB, check.rawB);
        if (control === 'pending') assert.match(check.events.find(event => event.kind === 'errorBox').message, /E_NOTES_PUBLICATION_PENDING/u);
        if (control === 'legacy') assert.match(check.events.find(event => event.kind === 'errorBox').message, /E_PROJECT_TRANSACTION_NOTE_READBACK/u);
      } finally {
        for (const [file, value] of Object.entries(original)) {
          if (!file.startsWith(activeProfile + path.sep)) fs.writeFileSync(file, value);
        }
        fs.writeFileSync(healthy.files.notesPath, finalNotes);
        fs.writeFileSync(healthy.files.scenePath, originalScene);
      }
    }
    run('cold-alternative', 'choose-notes-publication');
    const result = json(path.join(root, 'COLD-ALTERNATIVE.json'));
    assert.equal(result.selected, healthy.projectId, JSON.stringify(result.events));
    assert.equal(result.editor.documentId, healthy.documentId);
    assert.equal(result.editor.content, healthyText);
    assert.equal(result.renameCalls, 1);
    assert.deepEqual(result.afterA, result.rawA);
    assert.deepEqual(result.afterB, result.rawB);
    assert.deepEqual(result.notesWitness, { projectId: healthy.projectId, noteId: copy.noteId,
      attachmentNodeId: copy.nodeId, body: updatedCopyText });
    t.diagnostic(JSON.stringify({ firstDonor: result.editor.documentId, registeredNotes: result.notesWitness }));
  });
  const scenarios = [
    { label:'restores an interrupted Save before publishing the target book', control:'recoverable' },
    { label:'restores the exact Notes bytes when an interrupted Save already published them', control:'notes-published' },
    { label:'recovers a logical WAL only at a physically relocated book', control:'relocated' },
    { label:'preserves the active book when the target Notes bytes diverged', control:'divergent-notes', code:'E_PROJECT_TRANSACTION_NOTE_CAS' },
    { label:'leaves a newer draft in the active book intact', control:'newer-draft', code:'E_PROJECT_OPEN_CONTEXT_STALE' },
    { label:'allows a newer Library Open to supersede the pending request', control:'newer-open', code:'E_PROJECT_OPEN_CONTEXT_STALE' },
    { label:'does not replace a newer document in the recovered book', control:'newer-document', code:'E_PROJECT_OPEN_CONTEXT_STALE' },
    { label:'preserves a newer manifest arriving during recovery staging', control:'foreign-manifest', code:'E_PROJECT_TRANSACTION_MANIFEST_PUBLISH' },
    { label:'refuses recovery if Notes change during manifest staging', control:'late-notes', code:'E_PROJECT_TRANSACTION_NOTE_CAS' },
    { label:'preserves the target when the local anchor is missing', control:'missing-anchor', code:'E_STAGE10_LIBRARY_RECOVERY_OWNER' },
    { label:'preserves the target when a different project owns the anchor', control:'foreign-anchor', code:'E_STAGE10_LIBRARY_RECOVERY_OWNER' },
    { label:'does not run scene recovery ahead of a Stage10 journal', control:'stage10-pending', code:'E_STAGE10_LIBRARY_RECOVERY_PENDING' },
    { label:'does not run scene recovery ahead of a Copy intent', control:'copy-pending', code:'E_STAGE10_LIBRARY_RECOVERY_PENDING' },
    { label:'does not recover a manifest from a future schema', control:'future-schema', code:'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED' },
  ];
  for (const {label, control, code} of scenarios) {
    test('Library Open ' + label, async t => {
      const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yalken-library-recovery-'));
      t.after(() => fs.rmSync(root, { recursive:true, force:true }));
      const run = (role, profile) => {
        const args = [__filename, role, root];
        args.push(profile || '', control);
        return spawnSync(process.execPath, args, { encoding:'utf8', timeout:15_000 });
      };
      const baseline = run('setup');
      assert.equal(baseline.status, 0, baseline.stderr);
      const {healthy,conflict} = json(path.join(root,'SETUP.json'));
      // Both synthetic clients share the managed books. The second runtime
      // inherits an exact copy of the previously created local profile.
      const writerProfile = path.join(root, 'writer-profile');
      fs.cpSync(path.join(root,'userData'),writerProfile,{recursive:true,dereference:false});
      const writer = run('writer', writerProfile);
      assert.equal(writer.status, 77, writer.stderr);
      const cut = json(path.join(root,'CUT.json'));
      assert.deepEqual(cut.savedAcks, []);
      assert.deepEqual(material(conflict.files), cut.atCut);
      const pending = json(conflict.files.journalPath);
      assert.equal(sha(get(conflict.files.notesPath)), sha(control === 'notes-published' ? pending.noteState.afterText : pending.noteState.beforeText));
      const logicalManifest = pending.manifestPath;
      if (control === 'relocated') {
        assert.notEqual(logicalManifest, conflict.files.manifestPath);
        assert.equal(fs.existsSync(path.dirname(logicalManifest)), false);
      }
      if (control === 'divergent-notes') fs.writeFileSync(conflict.files.notesPath, divergentNotes(conflict));
      const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
      const anchorDirectory = projectId => path.join(root, 'userData', 'stage10-integrity-anchors',
        stage10ProjectPathIdentity(projectId).canonicalKey);
      const directory = anchorDirectory(conflict.projectId);
      const anchorPath = path.join(directory, 'integrity-anchor.v1.json');
      const stage10Journal = path.join(directory, 'pending-transaction.v1.json');
      const copyIntent = path.join(directory, 'import-copy-intent.v1.json');
      if (control === 'missing-anchor') fs.unlinkSync(anchorPath);
      if (control === 'foreign-anchor') {
        fs.copyFileSync(path.join(anchorDirectory(healthy.projectId), 'integrity-anchor.v1.json'), anchorPath);
      }
      if (control === 'stage10-pending') write(stage10Journal, {fixture:'unfinished Stage10'});
      if (control === 'copy-pending') write(copyIntent, {fixture:'unfinished Copy'});
      if (control === 'future-schema') {
        const manifest = json(conflict.files.manifestPath);
        manifest.schemaVersion += 1;
        write(conflict.files.manifestPath, manifest);
      }
      const pendingAuthority = () => Object.fromEntries([anchorPath, stage10Journal, copyIntent]
        .map(file => [path.basename(file), fs.existsSync(file) ? sha(get(file)) : null]));
      const targetBefore = material(conflict.files), ownershipBefore = pendingAuthority();
      const observed = run('observer');
      assert.equal(observed.status, 0, observed.stderr);
      const outcome = json(path.join(root,'LIBRARY-OPEN.json'));
      assert.notEqual(outcome.observerPid,cut.writerPid);
      assert.deepEqual(outcome.before,targetBefore);
      assert.deepEqual(outcome.healthyAfter,outcome.healthyBefore);
      if (code) {
        assert.equal(outcome.reply.ok, false, JSON.stringify(outcome.reply));
        assert.equal(outcome.reply.value?.code, code, JSON.stringify(outcome.reply));
        if (control === 'newer-document') {
          assert.deepEqual(outcome.after, cut.before);
          assert.equal(outcome.selectedAfter, conflict.projectId);
          assert.equal(outcome.continuedScope, conflict.projectId);
          assert.deepEqual(outcome.editor, {id:conflict.alternateId,projectId:conflict.projectId,content:alternateText});
        } else {
          const changed = outcome.foreignMaterial;
          const expected = changed ? { ...targetBefore, [changed.key]:changed.hash } : targetBefore;
          assert.deepEqual(outcome.after,expected);
          if (control !== 'newer-open') assert.equal(outcome.settingsAfter,outcome.settingsBefore);
          assert.equal(outcome.selectedAfter,healthy.projectId);
          assert.deepEqual(pendingAuthority(), ownershipBefore);
          assert.deepEqual(outcome.editor, {id:healthy.documentId,projectId:healthy.projectId,
            content:control === 'newer-draft' ? newerDraft : healthyText});
        }
      } else {
        assert.equal(outcome.reply.ok,true,JSON.stringify(outcome.reply));
        assert.equal(outcome.reply.value.recoveryChecked,true);
        assert.equal(outcome.selectedAfter,conflict.projectId);
        assert.deepEqual(outcome.editor,{id:conflict.documentId,projectId:conflict.projectId,content:oldText});
        assert.deepEqual(outcome.after,cut.before);
        assert.equal(outcome.marker.sceneDigest,sha(oldText));
        assert.equal(outcome.note.id,conflict.noteId);
        assert.equal(outcome.note.body,originalBody);
        assert.equal(outcome.note.manuscript.reference.offsetUtf16,oldOffset);
        assert.equal(outcome.note.manuscript.reference.sourceTextSha256,sha(oldText));
        assert.deepEqual(outcome.reopen,{documentId:conflict.documentId,content:oldText,persisted:cut.before});
        if (control === 'relocated') assert.equal(fs.existsSync(path.dirname(logicalManifest)), false);
      }
    });
  }

  test('Cold Notes conflict offers another book and opens only the admitted book', async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yalken-cold-notes-other-book-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const run = (role, control = '', profile = '') => spawnSync(process.execPath, [__filename, role, root, profile, control], { encoding: 'utf8', timeout: 15000 });
    const initial = run('setup', 'cold-tree-proof');
    assert.equal(initial.status, 0, initial.stderr);
    const interrupted = run('writer');
    assert.equal(interrupted.status, 77, interrupted.stderr);
    const { healthy, conflict } = json(path.join(root, 'SETUP.json'));
    fs.writeFileSync(conflict.files.notesPath, divergentNotes(conflict));
    const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
    const owner = json(path.join(root, 'userData', 'stage10-integrity-anchors', stage10ProjectPathIdentity(conflict.projectId).canonicalKey, 'project-transaction.lease', 'owner.v3.json'));
    const remaining = owner.monotonicExpiresAtMs - Number(process.hrtime.bigint() / 1000000n);
    assert.ok(remaining <= 15000, JSON.stringify(owner));
    if (remaining > 0) await require('node:timers/promises').setTimeout(remaining + 150);
    fs.symlinkSync(path.dirname(healthy.files.manifestPath), path.join(root, 'Documents', 'craftsman', 'Alternate alias'), 'dir');
    const failures = ['cancel', 'missing-owner', 'foreign-owner', 'alias', 'foreign-scene', 'foreign-tree', 'late-settings', 'late-stage10', 'late-copy', 'late-duplicate', 'parent-sync', 'readback'];
    for (const control of failures) await t.test(control, () => {
      const profile = path.join(root, `profile-${control}`);
      fs.cpSync(path.join(root, 'userData'), profile, { recursive: true, dereference: false });
      const ownershipRoot = path.join(profile, 'stage10-integrity-anchors');
      const ownerFile = id => path.join(ownershipRoot, stage10ProjectPathIdentity(id).canonicalKey, 'integrity-anchor.v1.json');
      if (control === 'missing-owner') fs.unlinkSync(ownerFile(healthy.projectId));
      if (control === 'foreign-owner') fs.copyFileSync(ownerFile(conflict.projectId), ownerFile(healthy.projectId));
      const receiptFor = control === 'foreign-scene' ? files => files.markerPath
        : control === 'foreign-tree' ? files => treeCommitPathFor(files.manifestPath) : null;
      const alteredReceipt = receiptFor ? receiptFor(healthy.files) : '';
      const originalReceipt = alteredReceipt && fs.existsSync(alteredReceipt) ? get(alteredReceipt) : null;
      if (alteredReceipt) fs.copyFileSync(receiptFor(conflict.files), alteredReceipt);
      let stopped;
      try { stopped = run('cold-alternative', control, profile); }
      finally {
        if (alteredReceipt && originalReceipt !== null) fs.writeFileSync(alteredReceipt, originalReceipt);
        if (alteredReceipt && originalReceipt === null) fs.unlinkSync(alteredReceipt);
      }
      if (control === 'late-duplicate') {
        const foreign = path.join(root, 'Documents', 'craftsman', 'Duplicate during admission', 'project.craftsman.json');
        assert.deepEqual(get(foreign), get(healthy.files.manifestPath));
        fs.unlinkSync(foreign);
        fs.rmdirSync(path.dirname(foreign));
      }
      assert.equal(stopped.status, 0, `${control}: ${stopped.stderr}`);
      const check = json(path.join(root, 'COLD-ALTERNATIVE.json'));
      assert.equal(check.events[0].kind, 'choice', `${control}: ${JSON.stringify(check.events)}`);
      assert.equal(check.events.at(-1).kind, 'quit');
      assert.equal(check.events.some(event => event.kind === 'window' || event.kind === 'editor'), false, control);
      assert.deepEqual(check.afterA, check.rawA, control);
      assert.deepEqual(check.afterB, check.rawB, control);
      assert.deepEqual(check.treeAfter, check.treeBefore, control);
      assert.equal(check.indexAfter, check.indexBefore, control);
      assert.deepEqual(check.ownedSettingsTemps, [], control);
      if (control === 'parent-sync' || control === 'readback') {
        assert.equal(check.held, true, control);
        assert.equal(check.renameCalls, 1, control);
        assert.equal(check.selected, healthy.projectId, control);
        assert.match(check.events.find(event => event.kind === 'errorBox').message, /мог быть записан/u);
        if (control === 'readback') assert.equal(check.settingsAfter, check.injectedSettingsSha);
      } else {
        assert.equal(check.renameCalls, 0, control);
        assert.equal(check.selected, conflict.projectId, control);
        assert.equal(check.settingsAfter, control === 'late-settings' ? check.injectedSettingsSha : check.settingsBefore, control);
        if (control.startsWith('late-')) assert.equal(check.held, true, control);
        if (control === 'late-stage10' || control === 'late-copy') {
          assert.equal(check.pendingBytes, sha(JSON.stringify({ fixture: control }, null, 2) + '\n'));
        }
        if (control === 'cancel') assert.deepEqual(check.events.map(event => event.kind), ['choice', 'quit']);
        const expectedRefusal = {
          'foreign-scene': 'E_PROJECT_TRANSACTION_COMMIT_READBACK',
          'foreign-tree': 'E_TREE_COHORT_RECEIPT',
          'late-duplicate': 'E_COLD_NOTES_PROJECT_TARGET',
        }[control];
        if (expectedRefusal) assert.ok(check.events.some(event => event.kind === 'errorBox' && event.message.includes(expectedRefusal)),
          `${control}: ${JSON.stringify(check.events)}`);
      }
    });
    const chosen = run('cold-alternative', 'choose');
    assert.equal(chosen.status, 0, chosen.stderr);
    const observed = json(path.join(root, 'COLD-ALTERNATIVE.json'));
    assert.deepEqual(observed.events.map(event => event.kind), ['choice', 'picker', 'window', 'editor'], JSON.stringify(observed.events));
    assert.equal(observed.selected, healthy.projectId);
    assert.equal(observed.editor.documentId, healthy.documentId);
    assert.deepEqual(observed.afterA, observed.rawA);
    assert.deepEqual(observed.afterB, observed.rawB);
    assert.deepEqual(observed.saved, { content: healthyText + ' После запуска.', documentId: healthy.documentId });
    const reopened = run('cold-alternative', 'reopen');
    assert.equal(reopened.status, 0, reopened.stderr);
    const cold = json(path.join(root, 'COLD-ALTERNATIVE.json'));
    assert.deepEqual(cold.events.map(event => event.kind), ['window', 'editor']);
    assert.equal(cold.editor.documentId, healthy.documentId);
    assert.equal(cold.editor.content, observed.saved.content);
    assert.deepEqual(cold.afterA, observed.rawA);
  });
}
