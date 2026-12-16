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

async function ordinarySourcePair(t, target, length) {
  const f = await fixture(t);
  const { projectId } = f.active;
  const title = 'а'.repeat(length - 2) + '🦊';
  const { note: b } = await f.ok('cmd.project.notes.create', { projectId, title: 'B', body: 'B0' });
  const { note: s } = await f.ok('cmd.project.notes.create', { projectId, title: 'S', body: 'S0' });
  const source = JSON.parse(fs.readFileSync(f.activeFile));
  const row = source.notes.find(n => n.id === (target === 'B' ? b.id : s.id));
  row.title = title;
  const raw = Buffer.from(JSON.stringify(source) + '\n');
  fs.writeFileSync(f.activeFile, raw);
  const list = await f.query(projectId);
  assert.equal(list.notesSourceSha256, sha(raw));
  assert.equal(list.notes.find(n => n.id === row.id).title, title.slice(0, 512));
  const recovery = recoveryBytes(f.activeFile);
  let stages = 0;
  observePrimaryStaging(t, f.activeFile, () => { stages++; });
  const result = await f.call('cmd.project.notes.update', {
    projectId, noteId: b.id, title: list.notes.find(n => n.id === b.id).title, body: 'B1',
    editorMode: 'tiptap', expectedNotesSourceSha256: list.notesSourceSha256,
  });
  assert.deepEqual(fs.readFileSync(f.oldFile), f.oldBytes);
  if (length === 512) {
    assert.equal(result.ok, true);
    assert.equal(result.value.note.body, 'B1');
    assert.equal(stages, 1);
    source.notes.find(n => n.id === b.id).body = 'B1';
    source.notes.find(n => n.id === b.id).updatedAtUtc = result.value.note.updatedAtUtc;
    assert.deepEqual(JSON.parse(fs.readFileSync(f.activeFile)), source);
    return;
  }
  assert.equal(result.ok, false);
  assert.deepEqual(result.value, { ok: false, code: 'E_NOTES_SOURCE_FIELDS_UNSAFE',
    reason: 'NOTES_SOURCE_FIELDS_UNSAFE', op: 'cmd.project.notes.update' });
  assert.equal(stages, 0);
  assert.deepEqual(recoveryBytes(f.activeFile), recovery);
  assert.deepEqual(fs.readFileSync(f.activeFile), raw);
  assert.deepEqual(await f.query(projectId), list);
}

test('Ordinary Update preserves a complete 512-unit source title', async t => {
  await ordinarySourcePair(t, 'B', 512);
});

test('Ordinary Update rejects a truncated title on its own row before recovery', async t => {
  await ordinarySourcePair(t, 'B', 513);
});

test('Ordinary Update rejects a truncated neighboring title before recovery', async t => {
  await ordinarySourcePair(t, 'S', 513);
});

test('Ordinary Update distinguishes physical sources with identical projections and keeps direct body updates', async t => {
  const f = await fixture(t);
  const { projectId, documentId: nodeId } = f.active;
  const { note: b } = await f.ok('cmd.project.notes.create', { projectId, title: 'B', body: 'B0' });
  const { note: s } = await f.ok('cmd.project.notes.create', { projectId, title: 'S', body: 'S0' });
  await f.ok('cmd.project.notes.attachToScene', { projectId, noteId: s.id, nodeId });
  const source = JSON.parse(fs.readFileSync(f.activeFile));
  const other = source.notes.find(n => n.id === s.id);
  const id = 'cmd.project.notes.update';
  let stages = 0;
  observePrimaryStaging(t, f.activeFile, () => { stages++; });
  const before = recoveryBytes(f.activeFile);
  async function display(doc) {
    const bytes = Buffer.from(JSON.stringify(doc));
    fs.writeFileSync(f.activeFile, bytes);
    const list = await f.query(projectId);
    assert.equal(list.notesSourceSha256, sha(bytes));
    return { bytes, list };
  }
  async function reject(doc, payload) {
    const { bytes, list } = await display(doc);
    const reply = await f.call(id, { projectId, noteId: b.id, ...payload,
      expectedNotesSourceSha256: list.notesSourceSha256 });
    assert.equal(reply.ok, false);
    assert.equal(reply.value.code, 'E_NOTES_SOURCE_FIELDS_UNSAFE');
    assert.equal(stages, 0);
    assert.deepEqual(recoveryBytes(f.activeFile), before);
    assert.deepEqual(fs.readFileSync(f.activeFile), bytes);
    return list;
  }
  const edit = { title: 'B', body: 'B1' };
  const full = 'а'.repeat(510) + '🦊';
  other.title = full + 'X';
  const refused = await reject(source, edit);
  other.title = full;
  const { list } = await display(source);
  assert.deepEqual(list.notes, refused.notes);
  assert.equal(list.documentHash, refused.documentHash);
  assert.notEqual(list.notesSourceSha256, refused.notesSourceSha256);
  const duplicate = structuredClone(source);
  duplicate.notes.push({ ...other, body: 'hidden' });
  await reject(duplicate, edit);
  await reject(source, { ...edit, title: full + 'X' });
  const split = 'а'.repeat(511) + ' X';
  await reject({ ...source, notes: source.notes.map(n => n.id === b.id ? { ...n, title: split } : n) },
    { title: split.slice(0, 511), body: 'B1' });
  await reject({ ...source, notes: source.notes.map(n => n.id === s.id ? { ...n, body: 'x'.repeat(200001) } : n) }, edit);
  await display(source);
  const direct = await f.ok(id, { projectId, noteId: b.id, body: 'B1' });
  assert.equal(direct.note.title, 'B');
  assert.equal(direct.note.body, 'B1');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.activeFile)).notes.find(n => n.id === s.id), other);
  const legacy = JSON.parse(fs.readFileSync(f.activeFile));
  delete legacy.notes.find(n => n.id === b.id).createdAtUtc;
  const fresh = await display(legacy);
  const body = '  новая строка\n🦊  ';
  const both = await f.ok(id, { projectId, noteId: b.id, title: ' ' + full + ' ', body,
    expectedNotesSourceSha256: fresh.list.notesSourceSha256 });
  assert.deepEqual([both.note.title, both.note.body], [full, body]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.activeFile)).notes.find(n => n.id === s.id), other);
  assert.equal(stages, 2);
});

test('Ordinary Update distinguishes a field edit from line endings removed by the form', async t => {
  const f = await fixture(t);
  const { projectId } = f.active;
  const { note } = await f.ok('cmd.project.notes.create', { projectId, title: 'T', body: 'B0' });
  const doc = JSON.parse(fs.readFileSync(f.activeFile));
  const row = doc.notes.find(n => n.id === note.id);
  const id = 'cmd.project.notes.update';
  const base = { projectId, noteId: note.id };
  let stages = 0;
  observePrimaryStaging(t, f.activeFile, () => { stages++; });
  for (const newline of ['\r\n', '\r', '\n']) {
    const original = 'A' + newline + 'B';
    for (const singleLine of [true, false]) {
      row.title = singleLine ? original : 'T';
      row.body = singleLine ? 'B0' : original;
      const raw = Buffer.from(JSON.stringify(doc));
      fs.writeFileSync(f.activeFile, raw);
      const list = await f.query(projectId);
      assert.equal(list.notesSourceSha256, sha(raw));
      const request = { ...base, editorMode: 'tiptap', expectedNotesSourceSha256: list.notesSourceSha256 };
      const recovery = recoveryBytes(f.activeFile);
      const before = stages;
      if (singleLine || newline !== '\n') {
        const folded = singleLine ? { title: 'AB', body: 'B1' } : { title: 'T1', body: 'A\nB' };
        const refused = await f.call(id, { ...request, ...folded });
        assert.equal(refused.ok, false);
        assert.equal(refused.value.code, 'E_NOTES_SOURCE_FIELDS_UNSAFE');
        assert.equal(stages, before);
        assert.deepEqual(recoveryBytes(f.activeFile), recovery);
        assert.deepEqual(fs.readFileSync(f.activeFile), raw);
      }
      const fields = singleLine ? { title: original, body: 'B1' } : { title: 'T1', body: original };
      const result = await f.ok(id, { ...request, ...fields });
      const stored = JSON.parse(fs.readFileSync(f.activeFile)).notes.find(n => n.id === note.id);
      for (const key of ['title', 'body']) {
        assert.equal(result.note[key], fields[key]);
        assert.equal(stored[key], fields[key]);
      }
    }
  }
  const direct = await f.ok(id, { ...base, body: 'A\nB\nC' });
  assert.equal(direct.note.body, 'A\nB\nC');
  assert.equal(direct.note.title, 'T1');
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

function ordinaryRow(id, title, deleted = false) {
  const stamp = '2026-07-18T20:00:00.000Z';
  return { schemaVersion: 1, id, scope: 'inbox', title, body: id + ' body', deleted,
    createdAtUtc: stamp, updatedAtUtc: stamp, ...(deleted ? { deletedAtUtc: stamp } : {}),
    attachment: { scope: 'inbox', extra: { private: 1 } }, future: { keep: [1, 2] } };
}

async function sourceFixture(t) {
  const f = await fixture(t);
  const { projectId } = f.active;
  const file = f.activeFile;
  let stages = 0;
  observePrimaryStaging(t, file, () => { stages++; });
  function seed(notes, fields = {}) {
    const source = { schemaVersion: 1, projectId, notes, ...fields };
    fs.writeFileSync(file, JSON.stringify(source) + '\n');
    return source;
  }
  async function refuse(op, payload, code = 'E_NOTES_SOURCE_FIELDS_UNSAFE') {
    const raw = fs.readFileSync(file);
    const backups = recoveryBytes(file);
    const count = stages;
    const id = 'cmd.project.notes.' + op;
    const result = await f.call(id, { projectId, ...payload });
    assert.equal(result.ok, false, op);
    assert.deepEqual(result.value, { ok: false, code, op: id, reason: code.slice(2) });
    assert.equal(stages, count);
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(recoveryBytes(file), backups);
    assert.deepEqual(fs.readFileSync(f.oldFile), f.oldBytes);
  }
  return { ...f, projectId, seed, refuse, stageCount: () => stages, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('Inbox Create preserves existing title at 512 units and refuses truncation before recovery', async t => {
  const f = await sourceFixture(t);
  const payload = { projectId: f.projectId, scope: 'inbox', title: 'New', body: 'N0' };
  const s = ordinaryRow('note-S', 'а'.repeat(510) + '🦊');
  f.seed([s]);
  const { note, receipt } = await f.ok('cmd.project.notes.create', payload);
  assert.equal(note.id, receipt.noteId);
  assert.deepEqual(f.read().notes.filter(row => row.id !== note.id), [s]);
  f.seed([{ ...s, title: 'а'.repeat(511) + '🦊' }]);
  await f.refuse('create', payload);
});

test('Inbox Create accepts a missing file and an empty array without discarding a populated object', async t => {
  const f = await sourceFixture(t);
  const payload = { projectId: f.projectId, scope: 'inbox', title: 'First', body: 'N0' };
  for (const empty of [false, true]) {
    if (empty) f.seed([]);
    else assert.equal(fs.existsSync(f.activeFile), false);
    const { note } = await f.ok('cmd.project.notes.create', payload);
    assert.deepEqual(f.read().notes.map(row => row.id), [note.id]);
  }
  f.seed({ S: ordinaryRow('note-S', 'S') });
  await f.refuse('create', payload);
});

test('Inbox Create permits an insertion but refuses to reorder or silently replace existing IDs', async t => {
  const f = await sourceFixture(t);
  const b = ordinaryRow('note-' + '0'.repeat(32), 'B');
  const s = ordinaryRow('note-' + 'f'.repeat(32), 'S');
  s.conversions = [{ kind: 'scene', sceneId: 'old', createdAtUtc: s.createdAtUtc, extra: 7 }];
  const payload = { projectId: f.projectId, scope: 'inbox', title: 'N', body: 'N0' };
  f.seed([b, s]);
  const list = await f.query(f.projectId);
  const { note, receipt } = await f.ok('cmd.project.notes.create', payload);
  assert.equal(note.id, receipt.noteId);
  assert.match(note.id, /^note-[0-9a-f]{32}$/);
  const rows = f.read().notes;
  assert.deepEqual(rows.map(row => row.id), [b.id, note.id, s.id]);
  assert.deepEqual(rows.filter(row => row.id !== note.id), [b, s]);
  f.seed([s, b]);
  const reordered = await f.query(f.projectId);
  assert.equal(reordered.documentHash, list.documentHash);
  assert.notEqual(reordered.notesSourceSha256, list.notesSourceSha256);
  await f.refuse('create', payload);
  for (const other of [{ ...s, id: b.id }, { ...s, id: '' }, null]) {
    f.seed([b, other]);
    await f.refuse('create', payload);
  }
  f.seed([s], { projectId: f.prior.projectId });
  await f.refuse('create', payload);
  const legacy = { ...s };
  delete legacy.createdAtUtc;
  f.seed([legacy]);
  await f.ok('cmd.project.notes.create', payload);
  const { createdAtUtc, ...retained } = f.read().notes.find(row => row.id === s.id);
  assert.ok(createdAtUtc);
  assert.deepEqual(retained, legacy);
});

test('Ordinary Delete and Restore change only the target state and never truncate a neighbor', async t => {
  const f = await sourceFixture(t);
  for (const op of ['delete', 'restore']) {
    const b = ordinaryRow('note-B', 'B', op === 'restore');
    const s = ordinaryRow('note-S', 'а'.repeat(510) + '🦊');
    const payload = { projectId: f.projectId, noteId: b.id };
    f.seed([b, s]);
    const result = await f.ok('cmd.project.notes.' + op, payload);
    const expected = { ...b, deleted: op === 'delete', updatedAtUtc: result.note.updatedAtUtc };
    if (expected.deleted) expected.deletedAtUtc = expected.updatedAtUtc;
    else delete expected.deletedAtUtc;
    assert.equal(result.note.deleted, expected.deleted);
    assert.deepEqual(f.read().notes, [expected, s]);
    const unsafe = { ...s, title: 'а'.repeat(511) + '🦊' };
    for (const current of [b, expected]) {
      f.seed([current, unsafe]);
      await f.refuse(op, payload);
    }
    f.seed([{ ...b, title: unsafe.title }, s]);
    await f.refuse(op, payload);
  }
});

test('Ordinary Restore rejects a retained tombstone but accepts an already active note', async t => {
  const f = await sourceFixture(t);
  const b = ordinaryRow('note-B', 'B');
  const s = ordinaryRow('note-S', 'S');
  const payload = { projectId: f.projectId, noteId: b.id };
  f.seed([b, s]);
  const active = await f.ok('cmd.project.notes.restore', payload);
  assert.equal(active.note.deleted, false);
  assert.deepEqual(f.read().notes, [b, s]);
  f.seed([{ ...ordinaryRow(b.id, 'B', true), tombstone: true }, s]);
  await f.refuse('restore', payload, 'E_NOTES_RESTORE_NOT_APPLIED');
  const list = await f.query(f.projectId);
  assert.equal(list.counts.deleted, 1);
  assert.equal(list.notes.find(row => row.id === b.id).deleted, true);
});

async function sceneBindings(f) {
  const { createDeterministicTreeNodeId } = await import('../../src/core/projectTreeIdentity.mjs');
  const root = path.dirname(f.activeFile);
  const file = path.join(root, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const long = 'roman/' + 'a'.repeat(120) + '/' + 'b'.repeat(125) + '.txt';
  assert.equal(long.length, 256);
  const bindings = [long, long + '.txt', 'roman/Other/short.txt'].map(sceneId => {
    const bindingKey = 'file:' + sceneId;
    const nodeId = createDeterministicTreeNodeId(f.projectId, bindingKey);
    const target = path.join(root, sceneId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'Same body', { flag: 'wx' });
    manifest.treeIdentity.nodes[nodeId] = { bindingKey, kind: 'scene', present: true };
    return { scope: 'scene', sceneId, nodeId };
  });
  assert.equal(new Set(bindings.map(b => b.nodeId)).size, 3);
  fs.writeFileSync(file, JSON.stringify(manifest) + '\n');
  return bindings;
}

test('Ordinary Attach binds both full scene identifiers and preserves source fields through reattachment', async t => {
  const f = await sourceFixture(t);
  const [a, longer, short] = await sceneBindings(f);
  const b = ordinaryRow('note-B', 'B');
  const s = ordinaryRow('note-S', 'а'.repeat(510) + '🦊');
  b.conversions = [{ kind: 'scene', sceneId: 'old', createdAtUtc: b.createdAtUtc }];
  const payload = { projectId: f.projectId, noteId: b.id, nodeId: a.nodeId };
  const attached = binding => ({ ...b, ...binding, attachment: { ...b.attachment, ...binding } });
  const selected = attached({ ...short, scope: 'selection' });
  selected.attachment.anchor = { kind: 'text-range', start: 0, end: 2, quoteHash: 'ab' };
  for (const row of [b, selected, attached(longer), attached(short)]) {
    f.seed([row, s]);
    const { note } = await f.ok('cmd.project.notes.attachToScene', payload);
    assert.deepEqual(f.read().notes, [{ ...attached(a), updatedAtUtc: note.updatedAtUtc }, s]);
    assert.deepEqual(note.attachment, attached(a).attachment);
  }
  f.seed([attached(a), s]);
  await f.refuse('attachToScene', { ...payload, nodeId: longer.nodeId });
  const oversized = 'а'.repeat(511) + '🦊';
  f.seed([b, { ...s, title: oversized }]);
  await f.refuse('attachToScene', payload);
  f.seed([{ ...b, title: oversized }, s]);
  await f.refuse('attachToScene', payload);
});

test('Ordinary row actions reject an obsolete displayed source even if the target ID still matches', async t => {
  const f = await sourceFixture(t);
  const [a, , short] = await sceneBindings(f);
  const s = ordinaryRow('note-S', 'S');
  const attach = (row, binding) => ({ ...row, ...binding, attachment: { ...row.attachment, ...binding } });
  for (const op of ['delete', 'restore', 'attachToScene']) {
    const b = ordinaryRow('note-B', 'B', op === 'restore');
    const first = op === 'attachToScene' ? attach(b, a) : b;
    const later = op === 'attachToScene' ? attach(b, short) : { ...b, body: 'B2' };
    const payload = { projectId: f.projectId, noteId: b.id,
      ...(op === 'attachToScene' ? { nodeId: f.active.documentId } : {}) };
    f.seed([first, s]);
    const prior = await f.query(f.projectId);
    f.seed([later, s]);
    const current = await f.query(f.projectId);
    assert.notEqual(current.notesSourceSha256, prior.notesSourceSha256);
    const form = { ...payload, editorMode: 'tiptap' };
    await f.refuse(op, form, 'E_NOTES_REVISION_STALE');
    for (const pin of [prior.notesSourceSha256, '', 'invalid']) {
      await f.refuse(op, { ...payload, expectedNotesSourceSha256: pin }, 'E_NOTES_REVISION_STALE');
      await f.refuse(op, { ...form, expectedNotesSourceSha256: pin }, 'E_NOTES_REVISION_STALE');
    }
    const accepted = await f.ok('cmd.project.notes.' + op, { ...form, expectedNotesSourceSha256: current.notesSourceSha256 });
    assert.equal(accepted.note.id, b.id);
    assert.equal(accepted.note.body, later.body);
    assert.equal(accepted.note.deleted, op === 'delete');
    if (op === 'attachToScene') assert.equal(accepted.note.attachment.nodeId, payload.nodeId);
    assert.deepEqual(f.read().notes[1], s);
  }
});

test('Ordinary Notes holds the initial physical source through the queue for direct commands', async t => {
  const f = await sourceFixture(t);
  const s = ordinaryRow('note-S', 'S');
  const read = fs.promises.readFile;
  let replace, reads;
  t.mock.method(fs.promises, 'readFile', async function (file, ...args) {
    const bytes = await read.call(this, file, ...args);
    if (file === f.activeFile && ++reads === 1) fs.writeFileSync(file, replace);
    return bytes;
  });
  for (const op of ['delete', 'restore', 'attachToScene', 'create']) {
    const b = ordinaryRow('note-B', 'B', op === 'restore');
    const source = f.seed([b, s]);
    const backups = recoveryBytes(f.activeFile);
    replace = Buffer.from(JSON.stringify({ ...source, notes: [{ ...b, body: 'B2' }, s] }) + '\n');
    reads = 0;
    const payload = op === 'create' ? { scope: 'inbox', title: 'N', body: 'New' }
      : { noteId: b.id, ...(op === 'attachToScene' ? { nodeId: f.active.documentId } : {}) };
    const reply = await f.call('cmd.project.notes.' + op, { projectId: f.projectId, ...payload });
    assert.equal(reply.ok, false, op);
    assert.equal(reply.value.code, 'E_NOTES_REVISION_STALE');
    assert.ok(reads >= 2);
    assert.deepEqual(fs.readFileSync(f.activeFile), replace);
    assert.deepEqual(recoveryBytes(f.activeFile), backups);
    assert.equal(f.stageCount(), 0);
  }
});

test('Ordinary Notes retains legacy project binding only when the source has no conflicting owner', async t => {
  const f = await sourceFixture(t);
  const b = ordinaryRow('note-B', 'B'), s = ordinaryRow('note-S', 'S');
  f.seed([b, s], { projectId: undefined });
  const list = await f.query(f.projectId);
  const payload = { projectId: f.projectId, noteId: b.id, title: 'B', body: 'B1', expectedNotesSourceSha256: list.notesSourceSha256 };
  const accepted = await f.ok('cmd.project.notes.update', payload);
  assert.equal(accepted.note.body, 'B1');
  assert.equal(f.read().projectId, f.projectId);
  assert.deepEqual(f.read().notes[1], s);
  f.seed([b, s], { projectId: f.prior.projectId });
  const latest = await f.query(f.projectId);
  await f.refuse('update', { ...payload, expectedNotesSourceSha256: latest.notesSourceSha256 });
});
