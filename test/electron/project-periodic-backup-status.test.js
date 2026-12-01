'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { readVerifiedProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');

const statusType = 'periodic-scene-backup';
const backupWarning = 'Не удалось создать резервную копию сцены.';
const otherWarning = 'Не удалось экспортировать DOCX (E_REVIEW_DOCX_EXPORT_FAILED).';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function extract(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, end);
  return source.slice(from, to);
}

function openStatusProjection(identity) {
  const renderer = fs.readFileSync('src/renderer/editor.js', 'utf8');
  const preload = fs.readFileSync('src/preload.js', 'utf8');
  const html = fs.readFileSync('src/renderer/index.html', 'utf8');
  const styles = fs.readFileSync('src/renderer/styles.css', 'utf8');
  const footer = extract(html, '<footer class="status-dock"', '</footer>');
  assert.match(html, /<body class="literal-stage-a">/u);
  assert.match(footer, /role="status" aria-live="polite"/u);
  assert.match(footer, /<div class="status-dock__center">\s*<span id="status"/u);
  assert.match(styles, /\.literal-stage-a\s+\.status-dock__center\s*\{\s*visibility:\s*hidden;/u);

  const statusElement = { textContent: 'Готово', style: { visibility: '' } };
  const context = vm.createContext({
    statusElement, window: {},
    currentProjectId: identity.projectId, currentDocumentId: identity.documentId, localEditGeneration: identity.generation,
    heldCommandStatusMessage: false, initialDocumentFailureStatus: null,
    warningStateElement: null, perfHintElement: null, inspectorSnapshotElement: null,
    ipcRenderer: {
      on(channel, callback) {
        assert.equal(channel, 'status-update');
        context.deliver = value => callback({}, value);
      },
    },
  });
  const reader = extract(preload, '  onStatusUpdate: (callback) => {', '\n  onRecoveryRestored:');
  const helpers = ['updateStatusText', 'clearPeriodicBackupStatus', 'presentPeriodicBackupStatus',
    'updateWarningStateText', 'updatePerfHintText', 'updateInspectorSnapshot'].map(name =>
    extract(renderer, 'function ' + name + '(', '\n}') + '\n}').join('\n');
  const subscriber = extract(renderer, '  window.electronAPI.onStatusUpdate((status) => {', '\n  window.electronAPI.onSetDirty');
  vm.runInContext('window.electronAPI = ({' + reader + '});\n' + helpers + '\n' + subscriber, context);

  return {
    deliver: context.deliver,
    view: () => [statusElement.textContent, statusElement.style.visibility || 'hidden'],
  };
}

async function openMainWithPeriodicBackup(t) {
  const mainPath = path.resolve('src/main.js');
  const source = fs.readFileSync(mainPath, 'utf8');
  assert.match(source, /setInterval\(\(\) => \{\s*createBackup\(\);\s*\}, 60000\);/u);
  const compile = Module.prototype._compile;
  let host;
  try {
    Module.prototype._compile = function (script, filename) {
      if (filename === mainPath) {
        assert.ok(script.endsWith(source));
        script += '\nmodule.exports.runPeriodicBackupForTest = createBackup;\n';
      }
      return compile.call(this, script, filename);
    };
    host = await openMain(t);
  } finally {
    Module.prototype._compile = compile;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.equal(typeof host.main.runPeriodicBackupForTest, 'function');
  return host;
}

function readPhysical(file) {
  const info = fs.lstatSync(file, { bigint: true });
  assert.ok(info.isFile() && info.nlink === 1n, file);
  return {
    bytes: fs.readFileSync(file), ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
  };
}

test('periodic backup failure is visible after a durable Save and preserves the prior copy', { timeout: 30000 }, async t => {
  const host = await openMainWithPeriodicBackup(t);
  const publications = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function (channel, payload) {
    if (channel === 'status-update' || (channel === 'set-dirty' && payload?.ack)) {
      publications.push({ channel, payload: structuredClone(payload) });
    }
    return send.call(this, channel, payload);
  };
  const command = async (id, payload) => {
    const reply = await host.invoke('ui:command-bridge', id, payload);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };

  const projectName = 'Synthetic Periodic Backup Status';
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName });
  assert.deepEqual([host.editor.projectId, host.editor.documentId], [projectId, documentId]);
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const binding = manifest.treeIdentity.nodes[documentId];
  assert.deepEqual([manifest.projectId, binding.kind, binding.present], [projectId, 'scene', true]);
  assert.match(binding.bindingKey, /^file:roman\/Imported\/[^/]+\.txt$/u);
  const scene = path.join(book, binding.bindingKey.slice('file:'.length));
  const marker = scene + '.wp201-commit.json';
  const backups = path.join(book, 'backups');
  const sceneName = path.basename(scene);
  const copies = () => fs.readdirSync(backups, { recursive: true }).filter(relative => {
    const name = path.basename(relative);
    return /^\d{13}_/u.test(name) && name.slice(14) === sceneName;
  }).sort();

  async function save(text) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content: text, plainText: text, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    const from = publications.length;
    await command('cmd.project.save', {});
    const pushes = publications.slice(from).filter(({ channel }) => channel === 'set-dirty');
    assert.equal(pushes.length, 1);
    assert.deepEqual([pushes[0].payload.state, pushes[0].payload.ack.kind, pushes[0].payload.ack.savedGeneration],
      [false, 'SAVED', generation]);
    const shot = await readVerifiedProjectTransaction({ manifestPath, scenePath: scene });
    assert.deepEqual([shot.revision, shot.sceneDigest, shot.manifestDigest],
      [generation, sha256(text), sha256(fs.readFileSync(manifestPath))]);
    assert.deepEqual(fs.readFileSync(scene), Buffer.from(text));
    return shot;
  }

  const textA = 'Synthetic earlier scene 🧭.';
  const textB = 'Synthetic saved scene 🪶 e\u0301.';
  await save(textA);
  assert.deepEqual(await host.main.runPeriodicBackupForTest(), { success: true });
  const oldList = copies();
  assert.equal(oldList.length, 1);
  const previous = path.join(backups, oldList[0]);
  const cohort = path.dirname(previous);
  assert.match(path.basename(cohort), /^[0-9a-f]{64}$/u);
  assert.equal(fs.realpathSync(cohort), cohort);
  assert.deepEqual(fs.readFileSync(previous), Buffer.from(textA));

  async function refuseCopy(text, { denyStatusManifest = false } = {}) {
    const stockWrite = fs.promises.writeFile;
    const stockRead = fs.promises.readFile;
    let refused;
    let writeRefusals = 0;
    let manifestRefusals = 0;
    fs.promises.writeFile = async function (target, bytes, ...args) {
      if (typeof target === 'string' && path.dirname(target) === cohort) {
        const match = /^(\d{13})_(.+)\.[0-9a-f]{10}\.tmp$/u.exec(path.basename(target));
        if (match?.[2] === sceneName && Buffer.from(bytes).equals(Buffer.from(text))) {
          writeRefusals += 1;
          assert.equal(fs.existsSync(path.join(cohort, match[1] + '_' + sceneName)), false);
          refused = target;
          throw Object.assign(new Error('Synthetic periodic backup write denied'), { code: 'EACCES' });
        }
      }
      return stockWrite.call(this, target, bytes, ...args);
    };
    if (denyStatusManifest) {
      fs.promises.readFile = async function (target, ...args) {
        // The producer has already consumed its manifest and refused the payload.
        // Only the subsequent status binding read sees this fault.
        if (refused && target === manifestPath) {
          manifestRefusals += 1;
          throw Object.assign(new Error('Synthetic periodic backup status manifest read denied'), { code: 'EACCES' });
        }
        return stockRead.call(this, target, ...args);
      };
    }
    try {
      assert.equal(await host.main.runPeriodicBackupForTest(), undefined);
    } finally {
      fs.promises.writeFile = stockWrite;
      if (denyStatusManifest) fs.promises.readFile = stockRead;
    }
    assert.equal(writeRefusals, 1, 'one temporary copy write was refused');
    assert.equal(fs.existsSync(refused), false);
    assert.equal(manifestRefusals, denyStatusManifest ? 1 : 0);
  }

  const saved = await save(textB);
  const identity = { projectId, documentId, generation: host.editor.generation };
  assert.deepEqual(publications.at(-1), { channel: 'status-update', payload: 'Сохранено' });
  assert.deepEqual(copies(), oldList);
  const physical = () => [scene, manifestPath, marker, previous].map(readPhysical);
  const before = physical();
  const from = publications.length;
  await refuseCopy(textB);
  assert.deepEqual(copies(), oldList);
  assert.deepEqual(physical(), before);
  assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath: scene }), saved);
  const failure = { type: statusType, outcome: 'failed', ...identity };
  assert.deepEqual(publications.slice(from), [{ channel: 'status-update', payload: failure }]);

  const renderer = openStatusProjection(identity);
  const unrelated = openStatusProjection(identity);
  renderer.deliver(failure);
  unrelated.deliver(failure);
  assert.deepEqual(renderer.view(), [backupWarning, 'visible']);
  unrelated.deliver(otherWarning);
  unrelated.deliver(failure);
  assert.deepEqual(unrelated.view(), [otherWarning, 'visible']);

  for (const laterIdentity of [
    { ...identity, projectId: 'other-book' },
    { ...identity, documentId: 'other-scene' },
    { ...identity, generation: identity.generation + 1 },
  ]) {
    const later = openStatusProjection(laterIdentity);
    later.deliver(failure);
    assert.deepEqual(later.view(), ['Готово', 'hidden']);
  }

  const retryFrom = publications.length;
  assert.deepEqual(await host.main.runPeriodicBackupForTest(), { success: true });
  const written = { type: statusType, outcome: 'written', ...identity };
  assert.deepEqual(publications.slice(retryFrom), [{ channel: 'status-update', payload: written }]);
  renderer.deliver(written);
  unrelated.deliver(written);
  assert.deepEqual(renderer.view(), ['Готово', 'hidden']);
  assert.deepEqual(unrelated.view(), [otherWarning, 'visible']);
  assert.deepEqual(physical(), before);
  const newList = copies().filter(relative => !oldList.includes(relative));
  assert.equal(newList.length, 1);
  const secondCopy = path.join(backups, newList[0]);
  assert.deepEqual(fs.readFileSync(secondCopy), Buffer.from(textB));

  await t.test('a current backup failure retains the generic status if the status manifest cannot be read', async () => {
    const textC = 'Synthetic scene for the status fallback.';
    const savedC = await save(textC);
    const previousCopies = copies();
    const beforeFallback = [...physical(), readPhysical(secondCopy)];
    const fallbackFrom = publications.length;

    await refuseCopy(textC, { denyStatusManifest: true });

    assert.deepEqual(publications.slice(fallbackFrom), [{ channel: 'status-update', payload: 'Ошибка' }]);
    assert.deepEqual(copies(), previousCopies);
    assert.deepEqual([...physical(), readPhysical(secondCopy)], beforeFallback);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath: scene }), savedC);
  });
});
