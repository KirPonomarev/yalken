'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createProjectLocationAdapter } = require('../../src/core/project-location-v1.cjs');
const {
  commitPathFor, commitProjectTransaction, journalPathFor, recoverProjectTransaction,
} = require('../../src/core/project-transaction-v1.cjs');

const baseline = 'Saved original scene. Café.';
const newer = 'Another writer published a newer scene. Élan 🧭.';
const draft = 'Current editor draft. 👩‍🔬';
const digest = value => createHash('sha256').update(value).digest('hex');

async function openMain(t, profileRoot) {
  const harnessPath = require.resolve('../support/atlas-reader-main.cjs');
  if (!profileRoot) return require(harnessPath)(t);

  assert.match(path.basename(profileRoot), /^wse-main-/u);
  let source = fs.readFileSync(harnessPath, 'utf8');
  const fixtureRoot = "const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));";
  assert.equal(source.split(fixtureRoot).length, 2);
  source = source.replace(fixtureRoot, 'const root = process.argv[3];')
    .replace('fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });');
  const harness = new Module(harnessPath, module);
  harness.filename = harnessPath;
  harness.paths = Module._nodeModulePaths(path.dirname(harnessPath));
  harness._compile(source, harnessPath);
  return harness.exports(t);
}

function command(host, id, payload = {}) {
  return host.invoke('ui:command-bridge', id, payload);
}

function requireOutcome(response, key) {
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(response.value?.[key], true, JSON.stringify(response));
  return response.value;
}

async function dirty(host, content, generation) {
  host.editor = { ...host.editor, content, generation };
  const result = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(result.ok, true, JSON.stringify(result));
}

function observeEditor(host) {
  const events = [];
  const send = host.window.webContents.send.bind(host.window.webContents);
  host.window.webContents.send = (channel, payload) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') events.push({ channel, payload });
    return send(channel, payload);
  };
  return events;
}

async function savedBook(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const events = observeEditor(host);
  const name = 'Synthetic scene publication';
  const { projectId } = requireOutcome(await command(host, 'cmd.project.lifecycle.create', { projectName: name }), 'created');
  const { documentId } = requireOutcome(await command(host, 'cmd.project.lifecycle.open', { projectId }), 'opened');
  await dirty(host, baseline, 1);
  events.length = 0;
  requireOutcome(await command(host, 'cmd.project.save'), 'ok');
  const acknowledgements = events.filter(({ payload }) => payload?.ack?.kind === 'SAVED');
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].payload.ack.savedGeneration, 1);

  const book = path.join(host.documents, 'craftsman', name);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const relative = fs.readdirSync(book, { recursive: true }).find(file => file.endsWith('.txt')
    && fs.readFileSync(path.join(book, file), 'utf8') === baseline);
  assert.ok(relative, 'ordinary Save published the baseline scene');
  const scenePath = path.join(book, relative);
  const commitBytes = fs.readFileSync(commitPathFor(scenePath));
  assert.equal(JSON.parse(commitBytes).sceneDigest, digest(baseline));
  await dirty(host, draft, 2);
  events.length = 0;
  return { host, scenePath, manifestPath, projectId, documentId, commitBytes, events };
}

function replaceScene(scenePath) {
  const replacement = scenePath + '.fixture-next';
  fs.writeFileSync(replacement, newer, { flag: 'wx' });
  fs.renameSync(replacement, scenePath);
  assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(newer));
}

function assertRefusal(book, result, causeCode, causePhase, expectedScene = newer) {
  assert.deepEqual({
    ok: result.ok,
    reason: result.value?.error?.reason,
    details: result.value?.error?.details,
    scene: fs.readFileSync(book.scenePath, 'utf8'),
    editor: book.host.editor.content,
    generation: book.host.editor.generation,
    editorEvents: book.events,
  }, {
    ok: false, reason: 'PROJECT_TRANSACTION_FAILED', details: { causeCode, causePhase },
    scene: expectedScene, editor: draft, generation: 2, editorEvents: [],
  });
  assert.equal(book.host.editor.projectId, book.projectId);
  assert.equal(book.host.editor.documentId, book.documentId);
  assert.deepEqual(fs.readFileSync(commitPathFor(book.scenePath)), book.commitBytes);
}

function assertNoOwnTemp(scenePath) {
  const prefix = path.basename(scenePath) + '.p2-';
  assert.equal(fs.readdirSync(path.dirname(scenePath)).some(name => name.startsWith(prefix)), false);
}

async function coldReadback(profileRoot) {
  const witness = JSON.parse(fs.readFileSync(path.join(profileRoot, 'scene-conflict-witness.json'), 'utf8'));
  const journalPath = journalPathFor(witness.manifestPath);
  const journal = fs.readFileSync(journalPath);
  const publishedManifest = Buffer.from(JSON.parse(journal).after.manifestBase64, 'base64');
  assert.deepEqual(fs.readFileSync(witness.manifestPath), publishedManifest);
  await assert.rejects(recoverProjectTransaction({
    ...witness, publishManifest: () => assert.fail('divergent recovery must not publish'),
  }), { code: 'E_PROJECT_TRANSACTION_RECOVERY_DIVERGENCE', phase: 'RECOVER' });
  assert.deepEqual(fs.readFileSync(witness.manifestPath), publishedManifest);
  const host = await openMain({ after() {}, diagnostic() {} }, profileRoot);
  const opened = requireOutcome(await command(host, 'cmd.project.lifecycle.open', { projectId: witness.projectId }), 'opened');
  assert.equal(opened.projectId, witness.projectId);
  assert.equal(opened.documentId, witness.documentId);
  assert.equal(host.editor.content, newer);
  assert.deepEqual(fs.readFileSync(witness.scenePath), Buffer.from(newer));
  assert.deepEqual(fs.readFileSync(witness.manifestPath), publishedManifest);
  assert.deepEqual(fs.readFileSync(journalPath), journal);
}

if (process.argv[2] === 'cold-readback') {
  coldReadback(process.argv[3]).catch(error => {
    process.stderr.write(error.stack + '\n');
    process.exitCode = 1;
  });
} else {
  test('ordinary Save refuses a newer scene observed when the project transaction admits the write', async t => {
    const book = await savedBook(t);
    const readFile = fsp.readFile;
    let replaced = false;
    fsp.readFile = function (target, ...args) {
      if (target === book.scenePath && !replaced && new Error().stack.includes('project-transaction-v1.cjs')) {
        replaced = true;
        replaceScene(book.scenePath);
      }
      return readFile.call(this, target, ...args);
    };
    let result;
    try {
      result = await command(book.host, 'cmd.project.save');
    } finally {
      fsp.readFile = readFile;
    }
    assert.equal(replaced, true);
    assertRefusal(book, result, 'E_PROJECT_TRANSACTION_SCENE_CAS', 'ADMIT');
    assert.equal(fs.existsSync(journalPathFor(book.manifestPath)), false);
  });

  test('ordinary Save refuses a newer scene written while its own scene file is staging', async t => {
    const book = await savedBook(t);
    const journalPath = journalPathFor(book.manifestPath);
    let journalBytes;
    const open = fsp.open;
    fsp.open = async function (target, flags, ...args) {
      const handle = await open.call(this, target, flags, ...args);
      if (typeof target === 'string' && target.startsWith(book.scenePath + '.p2-') && flags === 'wx') {
        assert.equal(journalBytes, undefined);
        assert.equal(fs.fstatSync(handle.fd).size, 0);
        journalBytes = fs.readFileSync(journalPath);
        assert.deepEqual(fs.readFileSync(book.scenePath), Buffer.from(baseline));
        replaceScene(book.scenePath);
      }
      return handle;
    };
    let result;
    try {
      result = await command(book.host, 'cmd.project.save');
    } finally {
      fsp.open = open;
    }
    assert.ok(journalBytes, 'the normal transaction staged its scene');
    assertRefusal(book, result, 'E_PROJECT_TRANSACTION_SCENE_CAS', 'SCENE_PUBLISH');
    assertNoOwnTemp(book.scenePath);
    assert.deepEqual(fs.readFileSync(journalPath), journalBytes);
    const journal = JSON.parse(journalBytes);
    assert.deepEqual(Buffer.from(journal.before.sceneBase64, 'base64'), Buffer.from(baseline));
    assert.deepEqual(Buffer.from(journal.after.sceneBase64, 'base64'), Buffer.from(draft));
    const publishedManifest = Buffer.from(journal.after.manifestBase64, 'base64');
    assert.deepEqual(fs.readFileSync(book.manifestPath), publishedManifest);
    const { projectId, documentId, manifestPath, scenePath } = book;
    fs.writeFileSync(path.join(book.host.root, 'scene-conflict-witness.json'),
      JSON.stringify({ projectId, documentId, manifestPath, scenePath }));
    execFileSync(process.execPath, [__filename, 'cold-readback', book.host.root], { timeout: 10000, encoding: 'utf8' });
    assert.deepEqual(fs.readFileSync(book.manifestPath), publishedManifest);
    assert.deepEqual(fs.readFileSync(journalPath), journalBytes);
  });

  test('ordinary Save refuses a replacement inode with the same scene bytes and mode',
    { skip: process.platform === 'win32' }, async t => {
      const book = await savedBook(t);
      const incumbent = fs.lstatSync(book.scenePath);
      const journalPath = journalPathFor(book.manifestPath);
      const open = fsp.open;
      let journalBytes;
      let replacement;
      fsp.open = async function (target, flags, ...args) {
        const handle = await open.call(this, target, flags, ...args);
        if (typeof target === 'string' && target.startsWith(book.scenePath + '.p2-') && flags === 'wx') {
          assert.equal(replacement, undefined);
          assert.equal(fs.fstatSync(handle.fd).size, 0);
          journalBytes = fs.readFileSync(journalPath);
          const next = book.scenePath + '.fixture-same';
          fs.writeFileSync(next, baseline, { flag: 'wx' });
          fs.chmodSync(next, incumbent.mode & 0o777);
          fs.renameSync(next, book.scenePath);
          replacement = fs.lstatSync(book.scenePath);
        }
        return handle;
      };
      let result;
      try {
        result = await command(book.host, 'cmd.project.save');
      } finally {
        fsp.open = open;
      }
      assert.ok(replacement, 'the ordinary transaction staged a save');
      assert.notEqual(replacement.ino, incumbent.ino);
      assert.equal(replacement.mode, incumbent.mode);
      assertRefusal(book, result, 'E_SAVE_ATOMIC_PUBLISH', 'ATOMIC_PUBLISH', baseline);
      const after = fs.lstatSync(book.scenePath);
      assert.deepEqual([after.dev, after.ino, after.mode], [replacement.dev, replacement.ino, replacement.mode]);
      assertNoOwnTemp(book.scenePath);
      assert.deepEqual(fs.readFileSync(journalPath), journalBytes);
    });

  async function refuseSceneChangedDuringFinalRead(t, change, expectedScene, expectedMode) {
    const book = await savedBook(t);
    fs.chmodSync(book.scenePath, 0o640);
    const incumbent = fs.lstatSync(book.scenePath);
    const journalPath = journalPathFor(book.manifestPath);
    const { open, readFile } = fsp;
    let staged = false;
    let journalBytes;
    fsp.open = async function (target, flags, ...args) {
      const handle = await open.call(this, target, flags, ...args);
      if (typeof target === 'string' && target.startsWith(book.scenePath + '.p2-') && flags === 'wx') staged = true;
      return handle;
    };
    fsp.readFile = async function (target, ...args) {
      const observed = await readFile.call(this, target, ...args);
      if (staged && target === book.scenePath && args.length === 0 && !journalBytes) {
        assert.deepEqual(observed, Buffer.from(baseline));
        journalBytes = fs.readFileSync(journalPath);
        change(book.scenePath);
      }
      return observed;
    };
    let result;
    try {
      result = await command(book.host, 'cmd.project.save');
    } finally {
      fsp.open = open;
      fsp.readFile = readFile;
    }
    assert.ok(journalBytes, 'the staged publication read the original bytes before the change');
    assertRefusal(book, result, 'E_SAVE_ATOMIC_PUBLISH', 'ATOMIC_PUBLISH', expectedScene);
    const after = fs.lstatSync(book.scenePath);
    assert.deepEqual([after.dev, after.ino, after.mode & 0o777], [incumbent.dev, incumbent.ino, expectedMode]);
    assert.equal(after.size, incumbent.size);
    assert.deepEqual(fs.readFileSync(journalPath), journalBytes);
    assertNoOwnTemp(book.scenePath);
  }

  test('ordinary Save retains restrictive mode changed during the final scene read',
    { skip: process.platform === 'win32' }, async t => {
      await refuseSceneChangedDuringFinalRead(t, scene => fs.chmodSync(scene, 0o600), baseline, 0o600);
    });

  test('ordinary Save refuses an in-place same-size edit during the final scene read',
    { skip: process.platform === 'win32' }, async t => {
      const replacement = baseline.replace('original', 'external');
      await refuseSceneChangedDuringFinalRead(t, scene => {
        fs.writeFileSync(scene, replacement);
        const changedTime = new Date('2001-01-01T00:00:00Z');
        fs.utimesSync(scene, changedTime, changedTime);
      }, replacement, 0o640);
    });

  test('unbound scene publication keeps filesystem adapter methods on their original receiver', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'save-adapter-receiver-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const projectId = 'synthetic-save-adapter';
    const manifestPath = path.join(root, 'project.craftsman.json');
    const scenePath = path.join(root, 'scene.txt');
    const manifestText = JSON.stringify({ projectId, schemaVersion: 1 });
    fs.writeFileSync(manifestPath, manifestText);
    fs.writeFileSync(scenePath, baseline);

    const receiverCalls = [];
    const adapter = Object.create(fsp);
    const method = (name, implementation) => ({ value(...args) {
      assert.equal(this, adapter, `${name} receiver`);
      receiverCalls.push(name);
      return implementation(...args);
    } });
    Object.defineProperties(adapter, {
      open: method('open', (...args) => fsp.open(...args)),
      readFile: method('readFile', (...args) => fsp.readFile(...args)),
      rename: method('rename', (...args) => fsp.rename(...args)),
      syncDirectory: method('syncDirectory', async directory => {
        const handle = await fsp.open(directory, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
      }),
    });
    const receipt = await commitProjectTransaction({
      projectId, manifestPath, scenePath, fsAdapter: adapter,
      manifestContent: manifestText, expectedManifestContent: manifestText,
      sceneContent: draft, expectedSceneContent: baseline, revision: 1,
      publishManifest: () => assert.fail('unchanged manifest must not be written'),
    });
    assert.equal(receipt.success, true);
    assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(draft));
    assert.deepEqual(new Set(receiverCalls), new Set(['open', 'readFile', 'rename', 'syncDirectory']));
  });

  test('a relocated scene is compared after physical rename path checks', async t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'save-location-conflict-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const original = path.join(root, 'Original');
    const relocated = path.join(root, 'Relocated');
    const projectId = 'synthetic-save-location';
    const originalManifest = path.join(original, 'project.craftsman.json');
    const manifestText = JSON.stringify({ projectId, schemaVersion: 1 });
    const originalScene = path.join(original, 'scene.txt');
    fs.mkdirSync(original);
    fs.writeFileSync(originalManifest, manifestText);
    fs.writeFileSync(originalScene, baseline);

    const location = createProjectLocationAdapter({ fsAdapter: fsp, path, sha256: digest });
    const manifestPath = path.join(relocated, 'project.craftsman.json');
    const binding = location.createLocationRecord({ manifestPath: originalManifest }, projectId, manifestPath);
    fs.writeFileSync(location.locationPathFor(originalManifest), JSON.stringify(binding));
    fs.renameSync(original, relocated);
    fs.mkdirSync(original);
    fs.writeFileSync(originalScene, 'Foreign scene at the old path.');
    const scenePath = path.join(relocated, 'scene.txt');
    const unchangedManifest = {
      projectId, manifestPath, scenePath, manifestContent: manifestText, expectedManifestContent: manifestText,
      publishManifest: () => assert.fail('unchanged manifest must not be written'),
    };
    const successful = await commitProjectTransaction({
      ...unchangedManifest, expectedSceneContent: baseline, sceneContent: draft, revision: 1,
    });
    assert.equal(successful.success, true);
    assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(draft));
    const oldCommit = fs.readFileSync(commitPathFor(scenePath));
    assert.equal(JSON.parse(oldCommit).scenePath, originalScene);

    let tempCreated = false;
    let destinationChecked = false;
    let replaced = false;
    const metadataPath = location.locationPathFor(manifestPath);
    const adapter = {
      ...fsp,
      async open(file, flags, ...args) {
        const handle = await fsp.open(file, flags, ...args);
        if (file.startsWith(scenePath + '.p2-') && flags === 'wx') tempCreated = true;
        return handle;
      },
      async lstat(file) {
        if (file === scenePath && tempCreated) destinationChecked = true;
        return fsp.lstat(file);
      },
      async readFile(file, ...args) {
        const value = await fsp.readFile(file, ...args);
        if (file === metadataPath && destinationChecked && !replaced) {
          replaceScene(scenePath);
          replaced = true;
        }
        return value;
      },
    };
    await assert.rejects(commitProjectTransaction({
      ...unchangedManifest, fsAdapter: adapter, expectedSceneContent: draft, sceneContent: baseline, revision: 2,
    }), { code: 'E_PROJECT_TRANSACTION_SCENE_CAS', phase: 'SCENE_PUBLISH' });
    assert.equal(replaced, true, 'replacement followed the destination path check');
    assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(newer));
    assert.deepEqual(fs.readFileSync(commitPathFor(scenePath)), oldCommit);
    assert.equal(fs.readFileSync(originalScene, 'utf8'), 'Foreign scene at the old path.');
    assertNoOwnTemp(scenePath);
  });
}
