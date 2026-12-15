'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const crypto = require('node:crypto');
const harnessPath = path.resolve('test/support/atlas-reader-main.cjs');
const harness = fs.readFileSync(harnessPath, 'utf8');
const pending = 'h.url = url.href; return new Promise(() => {});';
assert.equal(harness.split(pending).length, 2);
const shim = new Module(harnessPath, module);
shim.filename = harnessPath;
shim.paths = Module._nodeModulePaths(path.dirname(harnessPath));
shim._compile(harness.replace(pending, 'h.url = url.href; return Promise.resolve();'), harnessPath);
const sha = raw => crypto.createHash('sha256').update(raw).digest('hex');

async function fixture(t) {
  const host = await shim.exports(t);
  t.after(() => fs.rmSync(host.root,{recursive:true,force:true}));
  const call = (id,input = {}) => host.invoke('ui:command-bridge',id,input);
  const ok = async (id,input) => {
    const result = await call(id,input);
    assert.equal(result.ok,true,JSON.stringify({id,result}));
    return result.value;
  };
  const query = projectId => host.invoke('ui:workspace-query-bridge','query.projectNotes',{projectId,includeDeleted:true});
  const prior = await ok('cmd.project.lifecycle.create',{projectName:'Роман'});
  const {note: priorNote} = await ok('cmd.project.notes.create',{title:'Default omitted-ID control',body:'Original default value'});
  const active = await ok('cmd.project.lifecycle.create',{projectName:'Active writer fixture'});
  assert.equal(host.editor.projectId,active.projectId);
  const root = path.join(host.documents,'craftsman');
  const oldFile = path.join(root,'Роман','notes.craftsman.json');
  const activeFile = path.join(root,'Active writer fixture','notes.craftsman.json');
  assert.equal(fs.existsSync(activeFile),false);
  const oldBytes = fs.readFileSync(oldFile);
  assert.equal(JSON.parse(oldBytes).notes.find(row=>row.id===priorNote.id).body,'Original default value');
  return {host,call,ok,query,prior,priorNote,active,oldFile,activeFile,oldBytes};
}

function recoveryBytes(notesFile) {
  const dir = path.join(path.dirname(notesFile),'backups','notes-recovery');
  if (!fs.existsSync(dir)) return null;
  return Object.fromEntries(fs.readdirSync(dir).sort().map(name=>[name,sha(fs.readFileSync(path.join(dir,name)))]));
}

test('Active named project owns Create, Attach, Update, Delete and Restore Notes', async t => {
  const f = await fixture(t);
  const {projectId,documentId:nodeId} = f.active;
  const activeBefore = await f.query(projectId);
  assert.equal(activeBefore.ok,true);
  assert.equal(activeBefore.projectId,projectId);
  const {note} = await f.ok('cmd.project.notes.create',{projectId,title:'Active note',body:'First body'});
  const payload = {projectId,noteId:note.id};
  const beforeAttachment = fs.readFileSync(f.activeFile);
  const recovery = recoveryBytes(f.activeFile);
  const foreign = await f.call('cmd.project.notes.attachToScene',{...payload,nodeId:f.prior.documentId});
  assert.equal(foreign.value?.code,'E_NOTES_SCENE_NODE_INVALID');
  assert.deepEqual(fs.readFileSync(f.activeFile),beforeAttachment);
  assert.deepEqual(recoveryBytes(f.activeFile),recovery);
  await f.ok('cmd.project.notes.attachToScene',{...payload,nodeId});
  await f.ok('cmd.project.notes.update',{...payload,body:'Retained named text 📎'});
  await f.ok('cmd.project.notes.delete',payload);
  assert.equal((await f.query(projectId)).notes.find(row=>row.id===note.id).deleted,true);
  await f.ok('cmd.project.notes.restore',payload);
  const raw = JSON.parse(fs.readFileSync(f.activeFile,'utf8')).notes.find(row=>row.id===note.id);
  assert.equal(raw.deleted,false);
  assert.equal(raw.body,'Retained named text 📎');
  assert.equal(raw.attachment.nodeId,nodeId);
  assert.deepEqual(fs.readFileSync(f.oldFile),f.oldBytes);
});

test('An explicit stale project ID cannot mutate the default book while another book is active', async t => {
  const f = await fixture(t);
  const oldRecovery = recoveryBytes(f.oldFile);
  const activeRecovery = recoveryBytes(f.activeFile);
  const result = await f.call('cmd.project.notes.update',{
    projectId:f.prior.projectId,noteId:f.priorNote.id,body:'Must not write'
  });
  assert.equal(result.ok,false,JSON.stringify(result));
  assert.equal(result.value?.code,'E_NOTES_PROJECT_MISMATCH');
  assert.equal(f.host.editor.projectId,f.active.projectId);
  assert.equal(fs.existsSync(f.activeFile),false);
  assert.deepEqual(fs.readFileSync(f.oldFile),f.oldBytes);
  assert.deepEqual(recoveryBytes(f.oldFile),oldRecovery);
  assert.deepEqual(recoveryBytes(f.activeFile),activeRecovery);
});

test('A Notes request whose source read is held cannot finish after a real project switch', async t => {
  const f = await fixture(t);
  await f.ok('cmd.project.lifecycle.open',{projectId:f.prior.projectId});
  assert.equal(f.host.editor.projectId,f.prior.projectId);
  const oldRecovery = recoveryBytes(f.oldFile);
  const activeRecovery = recoveryBytes(f.activeFile);
  const read = fs.promises.readFile;
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  let entered = false;
  t.mock.method(fs.promises,'readFile',async function(file,...args) {
    const result = await read.call(this,file,...args);
    if (file === f.oldFile && !entered) {
      entered = true;
      held.resolve();
      await release.promise;
    }
    return result;
  });
  const update = f.call('cmd.project.notes.update',{
    projectId:f.prior.projectId,noteId:f.priorNote.id,body:'Held before selection changed'
  });
  try {
    await Promise.race([held.promise,update.then(result=>assert.fail(JSON.stringify(result)))]);
    await f.ok('cmd.project.lifecycle.open',{projectId:f.active.projectId});
    assert.equal(f.host.editor.projectId,f.active.projectId);
  } finally { release.resolve(); }
  const result = await update;
  assert.equal(result.ok,false,JSON.stringify(result));
  assert.equal(result.value?.code,'E_NOTES_PROJECT_STALE');
  assert.equal(fs.existsSync(f.activeFile),false);
  assert.deepEqual(fs.readFileSync(f.oldFile),f.oldBytes);
  assert.deepEqual(recoveryBytes(f.oldFile),oldRecovery);
  assert.deepEqual(recoveryBytes(f.activeFile),activeRecovery);
});

function observePrimaryStaging(t, notesPath, onStage) {
  const isPrimaryTemp = file => typeof file === 'string' && path.dirname(file) === path.dirname(notesPath)
    && path.basename(file).startsWith('notes.craftsman.json.') && file.endsWith('.tmp');
  const write = fs.promises.writeFile;
  const open = fs.promises.open;
  t.mock.method(fs.promises,'writeFile',async function(file,...args) {
    const result = await write.call(this,file,...args);
    if (isPrimaryTemp(file)) onStage();
    return result;
  });
  t.mock.method(fs.promises,'open',async function(file,...args) {
    const handle = await open.call(this,file,...args);
    if (isPrimaryTemp(file)) {
      const writeHandle = handle.writeFile.bind(handle);
      handle.writeFile = async (...args) => {
        const result = await writeHandle(...args);
        onStage();
        return result;
      };
    }
    return handle;
  });
  return isPrimaryTemp;
}

test('A newer Notes file appearing during staging is not overwritten', async t => {
  const f = await fixture(t);
  await f.ok('cmd.project.lifecycle.open',{projectId:f.prior.projectId});
  const newer = JSON.parse(f.oldBytes);
  newer.notes.find(note=>note.id===f.priorNote.id).body = 'Newer external bytes';
  const newerBytes = Buffer.from(JSON.stringify(newer, null, 2) + '\n');
  let replaced = false;
  const isPrimaryTemp = observePrimaryStaging(t,f.oldFile,() => {
    if (!replaced) {
      replaced = true;
      fs.writeFileSync(f.oldFile,newerBytes);
    }
  });
  const update = await f.call('cmd.project.notes.update',{
    projectId:f.prior.projectId,noteId:f.priorNote.id,body:'Old pending mutation'
  });
  assert.equal(replaced,true);
  const onDisk = fs.readFileSync(f.oldFile);
  t.diagnostic(JSON.stringify({code:update.value?.code,expected:sha(newerBytes),onDisk:sha(onDisk)}));
  assert.equal(update.ok,false,JSON.stringify(update));
  assert.equal(update.value?.code,'E_NOTES_REVISION_STALE');
  assert.deepEqual(onDisk,newerBytes);
  assert.equal(fs.readdirSync(path.dirname(f.oldFile)).some(name=>isPrimaryTemp(path.join(path.dirname(f.oldFile),name))),false);
});

test('An edit between the two final preimage reads is not overwritten', async t => {
  const f = await fixture(t);
  await f.ok('cmd.project.lifecycle.open',{projectId:f.prior.projectId});
  const manifest = path.join(path.dirname(f.oldFile),'project.craftsman.json');
  const newer = JSON.parse(f.oldBytes);
  newer.notes.find(note=>note.id===f.priorNote.id).body = 'Newer while manifest read is held';
  const newerBytes = Buffer.from(JSON.stringify(newer,null,2) + '\n');
  let staged = false;
  let replaced = false;
  const notesRead = Promise.withResolvers();
  observePrimaryStaging(t,f.oldFile,() => { staged = true; });
  const read = fs.promises.readFile;
  t.mock.method(fs.promises,'readFile',async function(file,...args) {
    const actual = await read.call(this,file,...args);
    if (!staged || replaced) return actual;
    if (file === f.oldFile) notesRead.resolve();
    if (file === manifest) {
      await notesRead.promise;
      replaced = true;
      fs.writeFileSync(f.oldFile,newerBytes);
    }
    return actual;
  });
  const update = await f.call('cmd.project.notes.update',{
    projectId:f.prior.projectId,noteId:f.priorNote.id,body:'Earlier proposed update'
  });
  assert.equal(replaced,true);
  const onDisk = fs.readFileSync(f.oldFile);
  t.diagnostic(JSON.stringify({code:update.value?.code,newer:sha(newerBytes),onDisk:sha(onDisk)}));
  assert.equal(update.value?.code,'E_NOTES_REVISION_STALE',JSON.stringify(update));
  assert.deepEqual(onDisk,newerBytes);
});

test('Ordinary Notes Update binds the displayed source before any recovery or publication', async t => {
  const f = await fixture(t);
  const { projectId } = f.active;
  const { note } = await f.ok('cmd.project.notes.create', { projectId, title: 'A', body: 'B0' });
  const first = await f.query(projectId);
  const raw = fs.readFileSync(f.activeFile);
  assert.equal(first.notesSourceSha256, sha(raw));
  const request = { projectId, noteId: note.id, title: 'A', body: 'B1', editorMode: 'tiptap' };
  const id = 'cmd.project.notes.update';
  const before = recoveryBytes(f.activeFile);
  let stages = 0;
  observePrimaryStaging(t, f.activeFile, () => { stages++; });
  async function rejected(payload, expected) {
    const reply = await f.call(id, payload);
    assert.equal(reply.ok, false);
    assert.equal(reply.value?.code, 'E_NOTES_REVISION_STALE');
    assert.equal(stages, 0);
    assert.deepEqual(fs.readFileSync(f.activeFile), expected);
    assert.deepEqual(recoveryBytes(f.activeFile), before);
  }
  await rejected(request, raw);
  for (const invalid of [null, '', '0'.repeat(63), 'z'.repeat(64), [first.notesSourceSha256]]) {
    await rejected({ ...request, expectedNotesSourceSha256: invalid }, raw);
  }
  const changed = JSON.parse(raw);
  changed.notes.find(row => row.id === note.id).title = 'C';
  const other = Buffer.from(JSON.stringify(changed) + '\n');
  fs.writeFileSync(f.activeFile, other);
  const newer = await f.query(projectId);
  assert.equal(newer.notesSourceSha256, sha(other));
  assert.equal(first.notes[0].contentHash, newer.notes[0].contentHash);
  await rejected({ ...request, expectedNotesSourceSha256: first.notesSourceSha256 }, other);
  // A legacy source can acquire a different default timestamp on the next read.
  delete changed.notes[0].createdAtUtc;
  const legacy = Buffer.from(JSON.stringify(changed));
  fs.writeFileSync(f.activeFile, legacy);
  const displayed = await f.query(projectId);
  assert.equal(displayed.notesSourceSha256, sha(legacy));
  const saved = await f.ok(id, { ...request, title: 'C', expectedNotesSourceSha256: displayed.notesSourceSha256 });
  assert.equal(saved.note.title, 'C');
  assert.equal(saved.note.body, 'B1');
  const current = await f.query(projectId);
  assert.equal(current.notesSourceSha256, sha(fs.readFileSync(f.activeFile)));
  assert.notEqual(current.notesSourceSha256, displayed.notesSourceSha256);
  assert.equal(current.notes[0].body, 'B1');
  assert.deepEqual(fs.readFileSync(f.oldFile), f.oldBytes);
});

test('Ordinary Notes Update rechecks the pinned version under the writer lease', async t => {
  const f = await fixture(t);
  const { projectId } = f.active;
  const { note } = await f.ok('cmd.project.notes.create', { projectId, title: 'A', body: 'B0' });
  const displayed = await f.query(projectId);
  const raw = fs.readFileSync(f.activeFile);
  const before = recoveryBytes(f.activeFile);
  // Even a semantically equivalent reserialization is a distinct physical source.
  const newer = Buffer.concat([raw, Buffer.from('\n')]);
  const read = fs.promises.readFile;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', async function (file, ...args) {
    const bytes = await read.call(this, file, ...args);
    if (file === f.activeFile && ++reads === 1) fs.writeFileSync(file, newer);
    return bytes;
  });
  const result = await f.call('cmd.project.notes.update', {
    projectId, noteId: note.id, title: 'A', body: 'B1', expectedNotesSourceSha256: displayed.notesSourceSha256,
  });
  assert.ok(reads >= 2);
  assert.equal(result.ok, false);
  assert.equal(result.value?.code, 'E_NOTES_REVISION_STALE');
  assert.deepEqual(fs.readFileSync(f.activeFile), newer);
  assert.deepEqual(recoveryBytes(f.activeFile), before);
});
