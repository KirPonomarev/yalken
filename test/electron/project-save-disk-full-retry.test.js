'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const hostPath = require.resolve('../support/atlas-reader-main.cjs');
const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');
const { createProjectLocationAdapter } = require('../../src/core/project-location-v1.cjs');
const original = 'Saved revision. Cafe\u0301';
const draft = 'Editor draft. Élan 🧭\nKeep this after retry.';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const invoke = (host, id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
const success = (outcome, key) => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.value?.[key], true, JSON.stringify(outcome));
  return outcome.value;
};

async function verifyFreshOpen(root, projectId, documentId, scenePath) {
  assert.match(path.basename(root), /^wse-main-/u);
  let source = fs.readFileSync(hostPath, 'utf8');
  const match = "const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));";
  assert.equal(source.split(match).length, 2);
  source = source.replace(match, 'const root = process.argv[3];')
    .replace('fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });');
  const shim = new Module(hostPath, module);
  shim.filename = hostPath;
  shim.paths = Module._nodeModulePaths(path.dirname(hostPath));
  shim._compile(source, hostPath);
  const h = await shim.exports({ after() {}, diagnostic() {} });
  const opened = success(await invoke(h, 'cmd.project.lifecycle.open', { projectId }), 'opened');
  assert.equal(opened.projectId, projectId);
  assert.equal(opened.documentId, documentId);
  assert.equal(h.editor.content, draft);
  assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(draft));
  process.stdout.write(JSON.stringify({pid:process.pid,projectId,documentId,sha256:hash(fs.readFileSync(scenePath))}));
}

async function prepareInterruptedSave(t, { located = false } = {}) {
  const h = await require(hostPath)(t);
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const events = [];
  const sceneSaveOutcomes = [];
  const send = h.window.webContents.send.bind(h.window.webContents);
  h.window.webContents.send = (channel, payload) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') events.push({ channel, payload });
    if (channel === 'status-update' && payload?.type === 'ordinary-scene-save') sceneSaveOutcomes.push(payload);
    send(channel, payload);
  };
  const name = 'Synthetic disk full';
  const { projectId } = success(await invoke(h, 'cmd.project.lifecycle.create', { projectName: name }), 'created');
  const { documentId } = success(await invoke(h, 'cmd.project.lifecycle.open', { projectId }), 'opened');
  const book = path.join(h.documents, 'craftsman', name);
  const manifest = path.join(book, 'project.craftsman.json');
  const journal = journalPathFor(manifest);
  const historicalRoot = located ? path.join(h.root, 'Historical book location') : null;
  if (historicalRoot) {
    const location = createProjectLocationAdapter({ fsAdapter: fsp, path, sha256: hash });
    const historicalManifest = path.join(historicalRoot, path.basename(manifest));
    const record = location.createLocationRecord({ manifestPath: historicalManifest }, projectId, manifest);
    fs.writeFileSync(location.locationPathFor(manifest), JSON.stringify(record));
  }
  async function dirty(content, generation) {
    h.editor = { ...h.editor, content, plainText: content, generation };
    const result = await h.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  const acks = () => events.filter(({ payload }) => payload?.ack?.kind === 'SAVED')
    .map(({ payload }) => payload.ack.savedGeneration);
  await dirty(original, 1);
  events.length = 0;
  success(await invoke(h, 'cmd.project.save'), 'ok');
  assert.deepEqual(acks(), [1]);
  const relative = fs.readdirSync(book, { recursive: true }).find(file => file.endsWith('.txt')
    && fs.readFileSync(path.join(book, file), 'utf8') === original);
  assert.ok(relative);
  const scene = path.join(book, relative);
  const marker = commitPathFor(scene);
  const historicalScene = historicalRoot && path.join(historicalRoot, relative);
  const historicalBytes = Buffer.from('Unrelated file at the historical location.');
  if (historicalScene) {
    fs.mkdirSync(path.dirname(historicalScene), { recursive: true });
    fs.writeFileSync(historicalScene, historicalBytes);
  }
  const markerBefore = fs.readFileSync(marker);
  const manifestBefore = fs.readFileSync(manifest);
  const currentBefore = fs.readFileSync(scene);
  assert.equal(JSON.parse(markerBefore).sceneDigest, hash(currentBefore));
  assert.equal(fs.existsSync(journal), false);

  await dirty(draft, 2);
  events.length = 0;
  sceneSaveOutcomes.length = 0;
  const open = fsp.open;
  let fault = null;
  fsp.open = async function (filename, flags, ...args) {
    const handle = await open.call(this, filename, flags, ...args);
    const ownedTemp = typeof filename === 'string' && filename.startsWith(scene + '.p2-')
      && filename.endsWith('.tmp') && flags === 'wx';
    if (ownedTemp && fault === null) {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = async bytes => {
        assert.deepEqual(Buffer.from(bytes), Buffer.from(draft));
        const prefix = Buffer.from(bytes).subarray(0, 6);
        await writeFile(prefix);
        fault = { errno: 'ENOSPC', bytesInTemp: fs.statSync(filename).size, journalPresent: fs.existsSync(journal) };
        throw Object.assign(new Error('Synthetic ENOSPC while writing owned scene temp'), {code:'ENOSPC'});
      };
    }
    return handle;
  };
  let failure;
  try {
    failure = await invoke(h, 'cmd.project.save');
  } finally {
    fsp.open = open;
  }
  assert.deepEqual(fault, { errno:'ENOSPC', bytesInTemp:6, journalPresent:true });
  assert.equal(failure.ok, false, JSON.stringify(failure));
  assert.equal(failure.value?.error?.reason, 'PROJECT_TRANSACTION_FAILED', JSON.stringify(failure));
  assert.deepEqual(failure.value?.error?.details, { causeCode:'E_SAVE_TEMP_WRITE', causePhase:'TEMP_WRITE' });
  assert.equal(sceneSaveOutcomes.length, 1);
  const failureStatus = sceneSaveOutcomes[0];
  assert.ok(Number.isSafeInteger(failureStatus.attempt) && failureStatus.attempt > 0);
  assert.deepEqual(failureStatus, { type:'ordinary-scene-save', outcome:'failed', message:'Ошибка сохранения',
    attempt:failureStatus.attempt, projectId, documentId, generation:2 });
  assert.deepEqual(events, []);
  assert.equal(h.editor.content, draft);
  assert.equal(h.editor.generation, 2);
  assert.equal(h.editor.documentId, documentId);
  assert.equal(h.editor.projectId, projectId);
  assert.deepEqual(fs.readFileSync(scene), currentBefore);
  assert.deepEqual(fs.readFileSync(marker), markerBefore);
  assert.ok(!fs.readdirSync(path.dirname(scene)).some(name => name.startsWith(path.basename(scene)+'.p2-')));
  const pending = fs.readFileSync(journal);
  const parsed = JSON.parse(pending);
  assert.deepEqual(Buffer.from(parsed.before.sceneBase64, 'base64'), currentBefore);
  assert.deepEqual(Buffer.from(parsed.after.sceneBase64, 'base64'), Buffer.from(draft));
  assert.deepEqual(Buffer.from(parsed.before.manifestBase64, 'base64'), manifestBefore);
  assert.deepEqual(fs.readFileSync(manifest), Buffer.from(parsed.after.manifestBase64, 'base64'));

  return { h, projectId, documentId, scene, manifest, journal, marker, currentBefore,
    markerBefore, manifestBefore, pending, dirty, events, acks, fault, failure, historicalScene, historicalBytes, sceneSaveOutcomes };
}

async function observeRetry(fixture, when, action) {
  const readFile = fsp.readFile;
  let observed = false;
  fsp.readFile = async function (filename, ...args) {
    if (!observed && when(filename, new Error().stack)) {
      observed = true;
      await action();
    }
    return readFile.call(this, filename, ...args);
  };
  try {
    const outcome = await invoke(fixture.h, 'cmd.project.save');
    assert.equal(observed, true, 'the intended retry boundary was reached');
    assert.equal(outcome.ok, false, JSON.stringify(outcome));
    assert.deepEqual(fixture.acks(), []);
    assert.deepEqual(fs.readFileSync(fixture.marker), fixture.markerBefore);
    return outcome.value.error.details;
  } finally {
    fsp.readFile = readFile;
  }
}

if (process.argv[2] === 'readback') {
  verifyFreshOpen(...process.argv.slice(3)).catch(error => {
    process.stderr.write(error.stack + '\n');
    process.exitCode = 1;
  });
} else {
  async function checkExplicitRetry(t, located) {
    const { h, projectId, documentId, scene, manifest, journal, marker, currentBefore,
      markerBefore, pending, events, acks, fault, failure, historicalScene, historicalBytes, sceneSaveOutcomes } = await prepareInterruptedSave(t, { located });
    events.length = 0;
    const retry = await invoke(h, 'cmd.project.save');
    success(retry,'ok');
    assert.deepEqual(acks(), [2]);
    assert.equal(sceneSaveOutcomes.length, 2);
    const [rejectedStatus, savedStatus] = sceneSaveOutcomes;
    assert.ok(savedStatus.attempt > rejectedStatus.attempt);
    assert.deepEqual([savedStatus.outcome,savedStatus.projectId,savedStatus.documentId,savedStatus.generation], ['saved',projectId,documentId,2]);
    assert.match(savedStatus.message,/^Сохранено(?:\. |$)/u);
    assert.deepEqual(fs.readFileSync(scene), Buffer.from(draft));
    const newMarker = JSON.parse(fs.readFileSync(marker,'utf8'));
    assert.equal(newMarker.revision, 2);
    assert.equal(newMarker.sceneDigest, hash(Buffer.from(draft)));
    assert.equal(newMarker.manifestDigest, hash(fs.readFileSync(manifest)));
    assert.equal(fs.existsSync(journal), false);
    if (historicalScene) {
      assert.equal(newMarker.scenePath, historicalScene);
      assert.deepEqual(fs.readFileSync(historicalScene), historicalBytes);
    }
    const cold = JSON.parse(execFileSync(process.execPath,[__filename,'readback',h.root,projectId,documentId,scene],
      {encoding:'utf8',timeout:10000}));
    assert.notEqual(cold.pid, process.pid);
    assert.equal(cold.sha256,newMarker.sceneDigest);
    t.diagnostic(JSON.stringify({fault, refusal:failure.value.error, unchangedSceneSha256:hash(currentBefore),
      unchangedMarkerSha256:hash(markerBefore), pendingJournalSha256:hash(pending), refusedAck:[],
      retryAck:acks(), cold, expectedGeneration:2, head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()}));
  }

  test('ordinary Save on ENOSPC keeps old durable bytes and dirty draft, then retries with one durable ACK',
    t => checkExplicitRetry(t, false));

  test('ordinary Save retry follows the physical binding of the same located scene',
    t => checkExplicitRetry(t, true));

  test('a fresh external manifest after recovery does not become Save authority', async t => {
    const f = await prepareInterruptedSave(t);
    let foreign;
    const result = await observeRetry(f,
      (filename, stack) => filename === f.manifest && !fs.existsSync(f.journal)
        && (stack.includes('readProjectManifestRawAtPath') || stack.includes('resolveProjectBindingForFile')),
      () => {
        assert.deepEqual(fs.readFileSync(f.manifest), f.manifestBefore);
        const peerManifest = JSON.parse(f.manifestBefore);
        assert.equal(peerManifest.projectId, f.projectId);
        assert.equal(typeof peerManifest.createdAtUtc, 'string');
        delete peerManifest.createdAtUtc;
        foreign = Buffer.from(JSON.stringify(peerManifest));
        fs.writeFileSync(f.manifest, foreign);
      });
    assert.deepEqual(result, { causeCode: 'E_PROJECT_TRANSACTION_MANIFEST_CAS', causePhase: 'ADMIT' });
    assert.deepEqual(fs.readFileSync(f.manifest), foreign);
    assert.deepEqual(fs.readFileSync(f.scene), f.currentBefore);
    assert.equal(f.h.editor.content, draft);
    assert.equal(fs.existsSync(f.journal), false);
  });

  test('a newer scene published after recovery survives the strict scene CAS', async t => {
    const f = await prepareInterruptedSave(t);
    const foreign = Buffer.from('Independent scene revision after recovery. 🪶');
    const result = await observeRetry(f,
      (filename, stack) => filename === f.manifest && !fs.existsSync(f.journal)
        && stack.includes('readProjectManifestRawAtPath'),
      () => fs.writeFileSync(f.scene, foreign));
    assert.deepEqual(result, { causeCode: 'E_PROJECT_TRANSACTION_SCENE_CAS', causePhase: 'ADMIT' });
    assert.deepEqual(fs.readFileSync(f.scene), foreign);
    assert.deepEqual(fs.readFileSync(f.manifest), f.manifestBefore);
    assert.equal(f.h.editor.content, draft);
    assert.equal(fs.existsSync(f.journal), false);
  });

  test('an edit made during recovery stops the older Save and leaves the pending journal', async t => {
    const f = await prepareInterruptedSave(t);
    const newerDraft = 'Newer editor draft while checking recovery. ✍️';
    const staged = fs.readFileSync(f.manifest);
    const result = await observeRetry(f,
      (filename, stack) => filename === f.journal && stack.includes('recoverProjectTransaction'),
      () => f.dirty(newerDraft, 3));
    assert.equal(result.causeCode, 'E_SAVE_AUTHORING_TARGET_STALE');
    assert.deepEqual(fs.readFileSync(f.journal), f.pending);
    assert.deepEqual(fs.readFileSync(f.manifest), staged);
    assert.deepEqual(fs.readFileSync(f.scene), f.currentBefore);
    assert.equal(f.h.editor.content, newerDraft);
    assert.equal(f.h.editor.generation, 3);
  });

  test('a changed journal cannot authorize the pending Save recovery', async t => {
    const f = await prepareInterruptedSave(t);
    const staged = fs.readFileSync(f.manifest);
    const replacement = Buffer.from(f.pending);
    assert.equal(replacement.at(-1), 0x0a);
    replacement[replacement.length - 1] = 0x20;
    const result = await observeRetry(f,
      (filename, stack) => filename === f.journal && stack.includes('recoverProjectTransaction'),
      () => fs.writeFileSync(f.journal, replacement));
    assert.deepEqual(result, { causeCode: 'E_PROJECT_TRANSACTION_RECOVERY_STALE', causePhase: 'RECOVER' });
    assert.deepEqual(fs.readFileSync(f.journal), replacement);
    assert.deepEqual(fs.readFileSync(f.manifest), staged);
    assert.deepEqual(fs.readFileSync(f.scene), f.currentBefore);
    assert.equal(f.h.editor.content, draft);
  });

  test('a newer edit during the retry scene temp sync refuses publication of the older draft', async t => {
    const f = await prepareInterruptedSave(t);
    const newerDraft = 'Edit arrived during the retry scene temp sync.';
    const open = fsp.open;
    let synced = false;
    fsp.open = async function (filename, flags, ...args) {
      const handle = await open.call(this, filename, flags, ...args);
      if (typeof filename === 'string' && filename.startsWith(f.scene + '.p2-') && flags === 'wx') {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          assert.deepEqual(fs.readFileSync(filename), Buffer.from(draft));
          assert.equal(fs.existsSync(f.journal), true);
          synced = true;
          await f.dirty(newerDraft, 3);
        };
      }
      return handle;
    };
    let result;
    try {
      result = await invoke(f.h, 'cmd.project.save');
    } finally {
      fsp.open = open;
    }
    assert.equal(synced, true);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.value.error.details.causeCode, 'E_SAVE_AUTHORING_TARGET_STALE');
    assert.deepEqual(f.acks(), []);
    assert.deepEqual(fs.readFileSync(f.scene), f.currentBefore);
    assert.deepEqual(fs.readFileSync(f.marker), f.markerBefore);
    assert.ok(!fs.readdirSync(path.dirname(f.scene)).some(name => name.startsWith(path.basename(f.scene) + '.p2-')));
    const pending = JSON.parse(fs.readFileSync(f.journal, 'utf8'));
    assert.deepEqual(Buffer.from(pending.before.sceneBase64, 'base64'), f.currentBefore);
    assert.deepEqual(Buffer.from(pending.after.sceneBase64, 'base64'), Buffer.from(draft));
    assert.deepEqual(fs.readFileSync(f.manifest), Buffer.from(pending.after.manifestBase64, 'base64'));
    assert.equal(f.h.editor.content, newerDraft);
    assert.equal(f.h.editor.generation, 3);
  });
}
