const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const afterPack = require('../scripts/after-pack.cjs');
const resources = require('../scripts/build-atlas-language-resources.cjs');
const productEvidence = () => import('./support/product-required-evidence.mjs');

test('packaging refuses private-only language resources before touching input or destination', async () => {
  const previous = process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES;
  const synthetic = path.join(os.tmpdir(), 'absent-yalken-language-resource-fixture');
  process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES = synthetic;
  try {
    await assert.rejects(afterPack({}), /E_ATLAS_RESOURCE_PUBLIC_BINARY_DISTRIBUTION_DENIED/);
    await assert.rejects(resources.copyVerifiedAtlasLanguageResources({
      sourceDirectory: synthetic, outputDirectory: synthetic,
    }), /E_ATLAS_RESOURCE_PUBLIC_BINARY_DISTRIBUTION_DENIED/);
  } finally {
    if (previous === undefined) delete process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES;
    else process.env.YALKEN_ATLAS_LANGUAGE_RESOURCES = previous;
  }
});

test('menu pins verify both public source inputs, artifact bytes and the lock', (t) => {
  const bundled = path.resolve(__dirname, '..');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yalken-menu-public-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const moduleName = 'src/menu/menu-artifact-lock.js';
  const configName = 'src/menu/menu-config.v2.json';
  const localeName = 'src/menu/menu-locale.catalog.v1.json';
  const ops = 'src/runtime-governance/docs/OPS/';
  const artifactName = ops + 'ARTIFACTS/menu/menu.normalized.json';
  const lockName = ops + 'LOCKS/MENU_ARTIFACT_LOCK.json';
  const copy = (name) => {
    const destination = path.join(temp, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(bundled, name), destination);
  };
  [moduleName, 'src/core/io/path-boundary.js', configName, localeName, artifactName,
    lockName, ops + 'STATUS/MENU_ARTIFACT_VERIFY_CANON.json'].forEach(copy);
  const { evaluateMenuArtifactLockState } = require(path.join(temp, moduleName));
  const verify = () => evaluateMenuArtifactLockState({ mode: 'promotion' });
  assert.equal(verify().result, 'PASS');
  for (const name of [configName, localeName, artifactName]) {
    fs.appendFileSync(path.join(temp, name), '\n');
    const result = verify();
    assert.equal(result.result, 'FAIL');
    const expected = name === artifactName ? 'ARTIFACT_BYTES_HASH_MISMATCH' : 'MENU_SOURCE_HASH_MISMATCH';
    assert(result.issues.some(issue => issue.code === expected));
    copy(name);
  }
  const lock = JSON.parse(fs.readFileSync(path.join(temp, lockName)));
  delete lock.lockedFromSourceSha256;
  lock.lockedFromCommit = 'untrusted';
  fs.writeFileSync(path.join(temp, lockName), JSON.stringify(lock));
  assert(verify().issues.some(issue => issue.code === 'MENU_SOURCE_HASH_MISMATCH'));
});

test('required Product preserves one stock producer and downstream independence after a scoped failure', () => {
  const workflow = fs.readFileSync(path.resolve(__dirname, '../.github/workflows/product.yml'), 'utf8');
  const block = id => workflow.split('      - name: ').find(step => step.includes('        id: ' + id + '\n'));
  const independent = "!cancelled() && steps.seal.outcome == 'success'";
  for (const name of ['archive', 'mac05', 'mac07']) {
    assert.ok(block(name)?.includes(independent), name);
    assert.ok(!block(name).includes('success()'), name);
    assert.ok(block(name).includes('product-required-evidence.mjs ' + name), name);
  }
  assert.ok(block('archive').includes("env.PRODUCT_ARCHIVE_REQUIRED == 'true'"));
  assert.match(workflow, /github\.run_attempt == '1'/);
  assert.match(workflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main' && github\.ref_protected/);
  assert.equal((workflow.match(/electron-builder --mac --dir --publish never/gu) || []).length, 1);
  assert.equal((workflow.match(/Verify packaged editor, licenses and native components/gu) || []).length, 1);
  assert.match(workflow, /name: Product tests and macOS application\n/);
  assert.match(workflow, /timeout-minutes: 20\n/);
  for (const name of ['mac16', 'mac14', 'mac05', 'mac07']) assert.match(block(name), /timeout-minutes: 3\n/);
  assert.match(block('review'), /timeout-minutes: 2\n/);
  assert.ok(block('tests').includes('npm --ignore-scripts test'));
  assert.match(workflow, /name: Require independent Product evidence\n\s+if: \$\{\{ !cancelled\(\) \}\}/);
  assert.doesNotMatch(workflow, /continue-on-error|TMPDIR/);
});

const head = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const asar = 'c'.repeat(64);
const sealed = { head, tree, bundle: { asar, roles: 534 } };
const eof = { outcome: { code: 0, signal: null }, alreadyExited: false };
const processResult = (rows, code = 0) => ({
  pid: 123, code, signal: null, stdout: rows.map(value => JSON.stringify(value)).join('\n') + '\n',
});
const archiveReceipt = {
  status: 'APP_TRANSFER_READBACK_PASS', members: 535, metadataCompanions: 0, archiveBytes: 1234,
  nativeChanges: { inode: 535 }, archiveSha256: 'd'.repeat(64), manifestSha256: 'e'.repeat(64), asarSha256: asar,
};
const recovery = {
  dev: '1', ino: '2', uid: '3', gid: '4', mode: '16832', nlink: '2', mtimeNs: '100', ctimeNs: '101',
};
const qualifiedRecovery = { ...recovery, mtimeNs: '103', ctimeNs: '104' };
const physical = {
  revision: 2, transactionId: '1'.repeat(64), wireId: 'roman/Imported/inert.txt',
  scenePath: '/private/inert-scene.txt', manifestPath: '/private/inert-manifest.json',
  ...Object.fromEntries(['manifest', 'scene', 'marker'].map((role, index) => [role, {
    ...recovery, nlink: '1', size: '20', sha256: String(index + 2).repeat(64),
  }])),
};
const continuity = { projectId: 'inert-project', wireId: physical.wireId, revision: 2 };
const markdownReceipts = [
  { phase: 'mac05-markdown-warm-saved', requestId: 'inert-request', attempt: 1, projectId: continuity.projectId,
    documentId: 'inert-document', documentEpoch: 2, generation: 2, ack: {
      kind: 'SAVED', reason: 'private-ack-value', savedGeneration: 2, latestEditGeneration: 2,
    }, physical, continuity },
  { phase: 'mac05-markdown-exit', name: 'warm', ...eof },
  { phase: 'mac05-markdown-warm-closed', pid: 7, physical, continuity },
  { phase: 'mac05-markdown-exit', name: 'cold', ...eof },
  { phase: 'mac05-markdown-complete', head, tree, asarSha256: 'sha256:' + asar, warmPid: 7, coldPid: 8,
    projectId: continuity.projectId, documentId: 'inert-document', physical, continuation: continuity, wireObserved: false },
];
const docxTraces = [
  { phase: 'preview', ordinal: 0, correlationSha256: '1'.repeat(64), requestSha256: '2'.repeat(64),
    receipts: 1, receiptOrdinal: 1, receiptLine: 220, readOrdinal: 2, readCalls: 2, firstBytes: 16777216,
    distinctRefs: true, correlations: 3, sourceSha256: '3'.repeat(64), paragraphSha256: '4'.repeat(64),
    paragraphCount: 5, writeEffects: false, contents: 'private-docx-value' },
  { phase: 'over-limit', ordinal: 1, correlationSha256: '5'.repeat(64), requestSha256: '6'.repeat(64),
    receipts: 1, receiptOrdinal: 1, receiptLine: 220, readOrdinal: null, readCalls: 0, firstBytes: 0,
    correlations: 1, maxBytes: 16777216 },
];
const docxReceipts = [
  { phase: 'mac07-owned-docx-preview-visible', positive: true, over: true, noWrite: true, traces: docxTraces },
  { phase: 'mac07-owned-docx-eof', ...eof },
  { phase: 'mac07-owned-docx-draft-at-eof', saved: true, revision: 1 },
];

test('Product requires the finalized MAC-07 size refusal from the same sealed stock child', async () => {
  const { runProductConsumer, aggregateProduct } = await productEvidence();
  const executable = 'f'.repeat(64), build = { ...sealed, run: '81', attempt: '1', bundle: { ...sealed.bundle, executable } };
  const scope = { head, tree, asarSha256: asar, executableSha256: executable, run: '81', attempt: '1', driverPid: 123, appPid: 124,
    profileSha256: '9'.repeat(64), terminalInputIdentitySha256: '7'.repeat(64), sceneSha256: '8'.repeat(64) };
  const { contents: _private, ...legacyPositive } = docxTraces[0];
  const positive = { ...legacyPositive,
    sourceSha256: 'c6154dc6f8f5d79dc8330869e5f5cb5c15473d24aa7445b49d52e4e323e5e302',
    paragraphSha256: '475c1995be2873c25b38191830c5c6451dba074543ab0bf3be12349814a073d6' };
  const over = { ...docxTraces[1], phase: 'size-refused', receipts: 0, receiptOrdinal: null, receiptLine: null,
    decision: 'FILE_TOO_LARGE', sourceBytes: 16777217, sourceIdentitySha256: '7'.repeat(64),
    descriptorClosed: true, jobSettled: true, readPortEntered: false, workerEntered: false, publicationEntered: false,
    previewStart: 4, previewEnd: 5, sceneSha256: '8'.repeat(64), producerPid: 124 };
  const qualified = (trace = over, binder = scope) => [
    { ...docxReceipts[0], scope: binder, traces: [positive, trace] },
    { ...docxReceipts[1], scope },
    { ...docxReceipts[2], scope },
  ];
  const run = (rows, code = 0, observed = build) => runProductConsumer('mac07', build, async () => observed,
    async () => ({ ...processResult(rows, code), mac07Finalized: true }));
  const accepted = await run(qualified());
  assert.equal(accepted.status, 'PASS');
  assert.equal(accepted.receipts[0].traces[1].decision, 'FILE_TOO_LARGE');

  for (const patch of [
    { ordinal: 0 }, { decision: 'UNKNOWN' }, { sourceBytes: 16777216 }, { maxBytes: 16777217 },
    { sourceIdentitySha256: '1'.repeat(64) }, { sceneSha256: '1'.repeat(64) }, { descriptorClosed: false },
    { jobSettled: false }, { readPortEntered: true }, { workerEntered: true }, { publicationEntered: true },
    { producerPid: 125 }, { previewStart: 5 }, { previewEnd: 33 }, { receipts: 1 }, { receiptLine: 220 },
    { readCalls: 1 }, { correlations: 2 }, { requestSha256: positive.requestSha256 },
    { correlationSha256: positive.correlationSha256 }, { extra: 'private' },
  ]) assert.equal((await run(qualified({ ...over, ...patch }))).status, 'MISSING');
  for (const key of ['sourceBytes', 'sourceIdentitySha256', 'jobSettled', 'descriptorClosed', 'producerPid', 'readPortEntered']) {
    const incomplete = { ...over };
    delete incomplete[key];
    assert.equal((await run(qualified(incomplete))).status, 'MISSING');
  }
  for (const patch of [{ driverPid: 125 }, { appPid: 125 }, { head: 'a'.repeat(39) }, { tree: '4'.repeat(40) },
    { asarSha256: '9'.repeat(64) }, { executableSha256: '9'.repeat(64) }, { run: '82' }, { attempt: '2' }]) {
    assert.equal((await run(qualified(over, { ...scope, ...patch }))).status, 'MISSING');
  }
  assert.equal((await run(docxReceipts)).status, 'MISSING', 'a current stock child cannot fall back to the historical proof');
  assert.equal((await run(qualified(docxTraces[1]))).status, 'MISSING');
  const rows = qualified();
  assert.equal((await run([rows[0], rows[0], ...rows.slice(1)])).status, 'MISSING');
  assert.equal((await run([rows[1], rows[0], rows[2]])).status, 'MISSING');
  assert.equal((await run([...rows, { phase: 'mac07-owned-docx-first-failure' }])).status, 'MISSING');
  assert.equal((await run(rows.slice(0, -1))).status, 'MISSING');
  assert.equal((await run(rows, 1)).status, 'FAIL');
  assert.equal((await run(rows, 0, { ...build, attempt: '2' })).status, 'BLOCKED');
  const actual = processResult(rows);
  for (const stdout of [actual.stdout + '{"phase":"mac07-owned-docx-preview-visible"\n',
    actual.stdout.replace('"positive":true', '"positive":false,"positive":true')]) {
    assert.equal((await runProductConsumer('mac07', build, async () => build,
      async () => ({ ...actual, mac07Finalized: true, stdout }))).status, 'MISSING');
  }

  const outcomes = Object.fromEntries(['seal', 'mac16', 'tests', 'review', 'mac14', 'archive', 'mac05', 'mac07']
    .map(name => [name, 'success']));
  const seals = Object.fromEntries(['mac16', 'archive', 'mac05', 'mac07'].map(name => [name, asar]));
  for (const status of ['failure', 'skipped', undefined]) {
    assert.equal(aggregateProduct({ ...outcomes, mac07: status }, seals, asar, true).status, 'FAIL');
  }
  assert.equal(aggregateProduct(outcomes, { ...seals, mac07: '0'.repeat(64) }, asar, true).status, 'FAIL');
});

const historyReceipts = [
  { phase: 'mac16-history-package', head, tree, asarSha256: asar },
  { phase: 'mac16-history-eof', phaseName: 'prep', ...eof },
  { phase: 'mac16-history-cancel', sceneId: 'inert-scene', snapshotId: 'inert-snapshot', transactionId: '1'.repeat(64) },
  { phase: 'mac16-history-restored', sceneId: 'inert-scene', snapshotId: 'inert-snapshot',
    revision: 2, transactionId: '2'.repeat(64), noteOffsetUtf16: 49 },
  { phase: 'mac16-history-undone', sceneId: 'inert-scene', revision: 2, transactionId: 'd'.repeat(64), noteOffsetUtf16: 82 },
  { phase: 'mac16-history-eof', phaseName: 'warm', ...eof },
  { phase: 'mac16-history-closed-readback', stage: 'raw-warm-eof', transactionId: 'd'.repeat(64), recovery },
  { phase: 'mac16-history-cold-recovery-stamps', role: '/private/recovery', raw: recovery, qualified: qualifiedRecovery },
  { phase: 'mac16-history-cold', sceneId: 'inert-scene', transactionId: 'd'.repeat(64), wireObserved: false },
  { phase: 'mac16-history-eof', phaseName: 'cold', ...eof },
  { phase: 'mac16-history-closed-readback', stage: 'qualified-cold-eof', transactionId: 'd'.repeat(64), recovery: qualifiedRecovery },
];

test('Product accepts completed stock evidence and allows a later compatible consumer after isolated failure', async () => {
  const { runProductConsumer } = await productEvidence();
  const queue = [
    ['mac16', [{ phase: 'mac16-history-first-failure', operand: 'profile-create', detail: 'private' }], 1, 'FAIL'],
    ['archive', [archiveReceipt], 0, 'PASS'],
    ['archive', [{ ...archiveReceipt, metadataCompanions: 1 }], 0, 'PASS'],
    ['archive', [{ status: 'APP_TRANSFER_STOP', code: 'ARCHIVE_GZIP' }], 1, 'FAIL'],
    ['mac05', markdownReceipts, 0, 'PASS'],
    ['mac07', docxReceipts, 0, 'PASS'],
    ['mac16', [...Array(45).fill({ phase: 'mac16-history-caret' }), ...historyReceipts], 0, 'PASS'],
  ];
  for (const [name, rows, exit, expected] of queue) {
    const calls = [];
    const result = await runProductConsumer(name, sealed, async () => { calls.push('guard'); return sealed; },
      async () => { calls.push('stock'); return processResult(rows, exit); });
    assert.deepEqual(calls, ['guard', 'stock', 'guard']);
    assert.deepEqual([result.status, result.original, result.started, result.completed], [expected, true, true, exit === 0]);
    assert.ok(!JSON.stringify(result).includes('private'));
    if (expected !== 'PASS') continue;
    const receipt = phase => result.receipts.find(row => row.phase === phase);
    if (name === 'archive') {
      assert.equal(result.receipts[0].physicalRoles, 535);
      assert.equal(result.receipts[0].metadataCompanions, rows[0].metadataCompanions);
    } else if (name === 'mac16') {
      assert.deepEqual(result.receipts.flatMap(row => row.noteOffsetUtf16 ?? []), [49, 82]);
      assert.equal(result.receipts.filter(row => row.phase === 'mac16-history-eof').length, 3);
      const undone = receipt('mac16-history-undone').transactionId;
      assert.equal(receipt('mac16-history-cold').transactionId, undone);
      assert.deepEqual(result.receipts.filter(row => row.phase === 'mac16-history-closed-readback')
        .map(row => row.transactionId), [undone, undone]);
    } else if (name === 'mac05') {
      const saved = receipt('mac05-markdown-warm-saved');
      assert.deepEqual(saved.strictCounts, [1, 1, 1]);
      assert.equal(saved.physical.marker.sha256, physical.marker.sha256);
      assert.deepEqual(saved.physical, receipt('mac05-markdown-complete').physical);
      assert.ok(!Object.hasOwn(saved.physical, 'wireId'));
    } else {
      const [positive, over] = receipt('mac07-owned-docx-preview-visible').traces;
      assert.ok(positive.receiptOrdinal < positive.readOrdinal);
      assert.deepEqual([over.readOrdinal, over.readCalls, over.firstBytes], [null, 0, 0]);
    }
  }
});

test('Product blocks unknown actors and drift, and a zero exit cannot replace a stock terminal receipt', async () => {
  const { runProductConsumer } = await productEvidence();
  const run = name => runProductConsumer(name, sealed, async () => sealed, async () => processResult([]));
  for (const name of ['mac16', 'archive', 'mac05', 'mac07']) assert.equal((await run(name)).status, 'MISSING');
  const untouched = () => assert.fail('unqualified state started a stock consumer');
  for (const code of ['APP_ACTOR_PRESENT', 'APP_ACTOR_UNKNOWN']) {
    const result = await runProductConsumer('mac05', sealed, async () => { throw Object.assign(new Error(), { code }); }, untouched);
    assert.deepEqual([result.status, result.code, result.started], ['BLOCKED', code, false]);
  }
  const drift = { ...sealed, bundle: { ...sealed.bundle, asar: 'f'.repeat(64) } };
  assert.equal((await runProductConsumer('archive', sealed, async () => drift, untouched)).status, 'BLOCKED');
  let visits = 0;
  const after = await runProductConsumer('archive', sealed, async () => visits++ ? drift : sealed,
    async () => processResult([archiveReceipt]));
  assert.deepEqual([after.status, after.code, after.started], ['BLOCKED', 'PRODUCT_IDENTITY_DRIFT', true]);
  for (const row of [{ ...archiveReceipt, members: 534 }, { ...archiveReceipt, nativeChanges: { inode: 0 } },
    ...[undefined, -1, 0.5, '0', false, null, Number.MAX_SAFE_INTEGER + 1].map(metadataCompanions =>
      ({ ...archiveReceipt, metadataCompanions }))]) {
    const result = await runProductConsumer('archive', sealed, async () => sealed, async () => processResult([row]));
    assert.equal(result.status, 'MISSING');
  }
  const withoutEof = await runProductConsumer('mac07', sealed, async () => sealed,
    async () => processResult(docxReceipts.filter(row => row.phase !== 'mac07-owned-docx-eof')));
  assert.equal(withoutEof.status, 'MISSING');
  const foreignUndo = historyReceipts.map(row => row.stage === 'qualified-cold-eof'
    ? { ...row, transactionId: 'f'.repeat(64) } : row);
  const unbound = await runProductConsumer('mac16', sealed, async () => sealed,
    async () => processResult(foreignUndo));
  assert.equal(unbound.status, 'MISSING');
  const foreignMarker = markdownReceipts.map(row => row.phase === 'mac05-markdown-complete'
    ? { ...row, physical: { ...physical, marker: { ...physical.marker, sha256: 'f'.repeat(64) } } } : row);
  const wrongAck = markdownReceipts.map(row => row.phase === 'mac05-markdown-warm-saved'
    ? { ...row, ack: { ...row.ack, savedGeneration: 1 } } : row);
  const foreignTrace = docxReceipts.map(row => row.traces
    ? { ...row, traces: [row.traces[0], { ...row.traces[1], requestSha256: row.traces[0].requestSha256 }] } : row);
  const wrongReadOrder = docxReceipts.map(row => row.traces
    ? { ...row, traces: [{ ...row.traces[0], readOrdinal: row.traces[0].receiptOrdinal }, row.traces[1]] } : row);
  const overRead = docxReceipts.map(row => row.traces
    ? { ...row, traces: [row.traces[0], { ...row.traces[1], readCalls: 1 }] } : row);
  for (const [name, rows] of [['mac05', foreignMarker], ['mac05', wrongAck], ['mac07', foreignTrace],
    ['mac07', wrongReadOrder], ['mac07', overRead]]) {
    const result = await runProductConsumer(name, sealed, async () => sealed, async () => processResult(rows));
    assert.equal(result.status, 'MISSING');
    assert.ok(!result.receipts.some(row => row.strictCounts || row.traces));
  }
});

test('Product stays red for mandatory failure, skipped, missing or different seal, and preserves cancellation', async () => {
  const { aggregateProduct } = await productEvidence();
  const roles = ['seal', 'mac16', 'tests', 'review', 'mac14', 'archive', 'mac05', 'mac07'];
  const all = Object.fromEntries(roles.map(role => [role, 'success']));
  const seals = Object.fromEntries(['mac16', 'archive', 'mac05', 'mac07'].map(role => [role, asar]));
  const aggregate = (outcomes, receipts = seals, required = true) => aggregateProduct(outcomes, receipts, asar, required);
  assert.equal(aggregate(all).status, 'PASS');
  for (const role of roles) {
    for (const outcome of ['failure', 'skipped', undefined]) {
      assert.equal(aggregate({ ...all, [role]: outcome }).status, 'FAIL', role);
    }
  }
  assert.equal(aggregate({ ...all, archive: 'cancelled' }).status, 'CANCELLED');
  assert.equal(aggregate(all, { ...seals, mac16: undefined }).status, 'FAIL');
  assert.equal(aggregate(all, { ...seals, mac07: 'f'.repeat(64) }).status, 'FAIL');
  assert.equal(aggregate({ ...all, archive: 'skipped' }, seals, false).results.archive, 'NOT_APPLICABLE');
  assert.equal(aggregate({ ...all, archive: 'skipped' }, seals, false).status, 'PASS');
});

test('Product retains the first qualified History refusal and its exact observed prefix inside the cap', async () => {
  const { runProductConsumer } = await productEvidence();
  const row = { phase: 'mac16-history-first-failure', phaseName: 'warm', checkpoint: 'current-setup',
    failure: 'exception', operand: 'caret-native-accept-text' };
  const link = { part: 'TEXT', inputAcknowledged: true, reply: 'RENDERER_RESULT', rendererStatus: 'UNKNOWN',
    rendererReason: 'edit-result', eventLinked: true, transactionLinked: true, updateLinked: true,
    hostFrame: 'CURRENT', lastProven: 'RENDERER_UPDATE' };
  const firstFalse = { state: 'FIRST_FALSE', firstFalse: 'FRAME', passed: ['PAGE'], remaining: 'NOT_EVALUATED' };
  const run = (rows, code = 1) => runProductConsumer('mac16', sealed, async () => sealed,
    async () => processResult(rows, code));
  const before = await run([row]);
  const midway = await run([{ ...row, finishLink: link }]);
  const finished = await run([...Array(43).fill({ phase: 'mac16-history-caret' }),
    { ...row, finishLink: { ...link, postUpdate: { ...firstFalse, privatePayload: '/private/inert.txt' } } }]);
  for (const result of [before, midway, finished]) assert.equal(result.status, 'FAIL');
  assert.equal(before.receipts[0].finishLink, undefined);
  assert.deepEqual(midway.receipts[0].finishLink, link);
  assert.equal(finished.receipts.length, 40);
  assert.deepEqual(finished.receipts.at(-1).finishLink, { ...link, postUpdate: firstFalse });
  assert.doesNotMatch(JSON.stringify(finished), /privatePayload|inert\.txt/u);
  for (const state of ['UNKNOWN', 'UNAVAILABLE']) {
    const result = await run([{ ...row, finishLink: { ...link, postUpdate: { state } } }]);
    assert.deepEqual(result.receipts[0].finishLink.postUpdate, { state });
  }
  const foreign = await run([{ ...row, finishLink: { ...link, part: 'ENTER' } }]);
  assert.equal(foreign.receipts[0].finishLink, undefined);
  const badPrefix = await run([{ ...row, finishLink: { ...link, postUpdate: { ...firstFalse, passed: ['SCENE'] } } }]);
  assert.deepEqual(badPrefix.receipts[0].finishLink, link);
  const success = await run([...historyReceipts, { ...row, finishLink: link }], 0);
  assert.equal(success.status, 'PASS');
  assert.equal(success.receipts.find(receipt => receipt.phase === row.phase).finishLink, undefined);
});

test('Product keeps MAC-05 independent ACK evidence and preserves unknown comparisons', async () => {
  const { runProductConsumer } = await productEvidence();
  const ack = { ordinal: 1, producer: 'ORDINARY', attempt: 9, request: 'EXACT_ORDINARY_SNAPSHOT',
    saved: 7, latest: 7, revision: 7, transactionClass: 1, idempotent: false, receiptLink: 'DURABLE_RECEIPT_AT_SEND' };
  const row = { phase: 'mac05-markdown-save-ack-provenance', failurePhase: 'SAVE_ASSERTION',
    owner: 'OWNED_WARM', comparison: 'UNKNOWN', commonCut: 'UNPROVEN', deliveryLink: 'UNKNOWN',
    main: { observed: 1, count: 'RECORDS_OBSERVED', unbound: 0, retained: 1, rows: [ack] },
    renderer: { observed: 2, count: 'CALLBACKS_OBSERVED', retained: 2, capped: false, rows: [
      { ordinal: 1, owner: 'BOUND', saved: 7, latest: 7 }, { ordinal: 2, owner: 'BOUND', saved: 7, latest: 7 },
    ] } };
  const run = value => runProductConsumer('mac05', sealed, async () => sealed, async () => processResult([value], 1));
  const result = await run({ ...row, main: { ...row.main, rows: [{ ...ack, rawPath: '/private/record.txt' }] } });
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.receipts[0], row);
  const absent = { phase: row.phase, failurePhase: 'SIGNAL_WAIT', owner: 'UNKNOWN', comparison: 'UNKNOWN', deliveryLink: 'UNKNOWN' };
  assert.deepEqual((await run(absent)).receipts[0], absent);
  const cappedMain = { observed: 9, count: 'AT_LEAST', unbound: 0, retained: 8,
    rows: Array.from({ length: 8 }, (_, i) => ({ ...ack, ordinal: i + 1 })) };
  const cappedRenderer = { observed: 11, count: 'CALLBACKS_OBSERVED', retained: 8, capped: true,
    rows: Array.from({ length: 8 }, (_, i) => ({ ...row.renderer.rows[0], ordinal: i + 1 })) };
  const capped = { ...row, main: cappedMain, renderer: cappedRenderer };
  assert.deepEqual((await run(capped)).receipts[0], capped);
  const injected = await run({ ...row, main: { ...row.main, rows: [{ ...ack, request: '/private/record' }] } });
  assert.equal(injected.receipts[0].main, undefined);
  assert.deepEqual(injected.receipts[0].renderer, row.renderer);
});

test('Product retains MAC-07 qualified failure facts without a payload or invented attribution', async () => {
  const { runProductConsumer } = await productEvidence();
  const rearm = { main: 'present', isolated: 'observed', correlation: 'match', callsite: 'match',
    predicate: 'read-after-rearm', operands: { ordinal: 0, receipts: 1, receiptOrdinal: 2, receiptLine: 30,
      readOrdinal: 1, readCalls: 2, firstBytes: 1 } };
  const write = { producer: 'ordinary-save', timing: 'within-preview-bounds', revision: 3,
    transactionSha256: 'a'.repeat(64), writeStart: 2, writeEnd: 3, previewStart: 1, previewEnd: 4 };
  const unknown = { producer: 'unknown', timing: 'unknown', reason: 'physical-unverified' };
  const row = { phase: 'mac07-owned-docx-first-failure', checkpoint: 'preview-isolated-rearm',
    failure: 'assertion', ordinal: 0, rearm, write: unknown };
  const run = value => runProductConsumer('mac07', sealed, async () => sealed, async () => processResult([value], 1));
  const result = await run({ ...row, write: { ...unknown, path: '/private/scene' },
    rearm: { ...rearm, operands: { ...rearm.operands, privateNote: 'inert' } } });
  assert.equal(result.status, 'FAIL');
  assert.deepEqual(result.receipts[0], row);
  const physical = { phase: row.phase, checkpoint: 'protected-files', failure: 'assertion', ordinal: 0, write };
  assert.deepEqual((await run(physical)).receipts[0], physical);
  const unavailable = Object.fromEntries(Object.keys(rearm.operands).map(key => [key, 'unavailable']));
  const foreign = { ...row, rearm: { ...rearm, correlation: 'mismatch', predicate: 'correlation', operands: unavailable },
    write: { producer: 'unknown', timing: 'unknown', reason: 'writer-unjoined' } };
  assert.deepEqual((await run(foreign)).receipts[0], foreign);
  const unsafe = await run({ ...row, rearm: { ...foreign.rearm, operands: rearm.operands },
    write });
  assert.equal(unsafe.receipts[0].rearm, undefined);
  assert.equal(unsafe.receipts[0].write, undefined);
  assert.equal((await run({ ...physical, write: { ...write, timing: 'after-preview' } })).receipts[0].write, undefined);
});

// Feed the stock observer's installed conditions the three distinct V8 operands.
// No renderer, project command or native process is started by this control.
async function observeMac16Query(change = {}) {
  const { mac16NotesObserver } = await import('./support/packaged-scene-review-docx.mjs');
  const vm = require('node:vm');
  const observer = mac16NotesObserver();
  const bundle = 'd081fffad4f09a92eda410f90c042ed1c1c0b455916c5334ddb78c14e32c04a4';
  const frame = { sessionId: 'session', frameId: 'frame', loaderId: 'loader', targetId: 'page' };
  const url = 'file:///synthetic/editor.bundle.js';
  const note = { id: 'note-selected', leaf: 'selected', offset: 82, textHash: 'A', body: 'selected body' };
  const peer = { id: 'note-peer', leaf: 'peer', offset: 25, textHash: 'B', body: 'peer body' };
  const pin = { project: 'project-fixture', scene: 'scene-fixture', leaf: note.leaf, textHash: note.textHash,
    selectedNote: note, peerNote: peer, url };
  const points = [];
  const event = (method, params) => observer.event({ sessionId: frame.sessionId, method, params });
  const commands = [];
  const driver = { async send(method, params) {
    commands.push(method);
    if (method === 'Runtime.enable') event('Runtime.executionContextCreated', {
      context: { id: 7, auxData: { isDefault: true, frameId: frame.frameId } },
    });
    if (method === 'Debugger.enable') event('Debugger.scriptParsed', { url, executionContextId: 7, scriptId: '8', hash: bundle });
    if (method === 'Debugger.setBreakpoint') {
      points.push(params);
      return { actualLocation: params.location };
    }
  } };
  await observer.arm(driver, frame, pin, bundle);
  assert.equal(points.length, 4);
  const stack = point => ({ ...point.location, url });
  const entries = [note, peer].map(n => ({ id: n.id, body: n.body, manuscript: { kind: 'footnote',
    reference: { sceneId: n.leaf, offsetUtf16: n.offset, sourceTextSha256: n.textHash } } }));
  const r = { ok: true, projectId: pin.project, notes: entries, manuscriptAuthoring: { available: true, projectId: pin.project, sceneId: note.leaf,
    expectedSceneSha256: '5'.repeat(64), sourceTextSha256: note.textHash } };
  for (const [i, point] of points.entries()) {
    if (i === change.stopAt) break;
    const operand = { y: pin.project, w: pin.scene, t: pin.project, n: pin.scene, W: 2, Y: { ordinarySaveDocumentEpoch: 5 },
      te: false, e: i === 0 ? { ack: { kind: 'SAVED', savedGeneration: 2, latestEditGeneration: 2 } } : 4,
      P4: i === 2 && change.stale ? 5 : 4, r: i === 2 && change.foreign ? { ...r, projectId: 'other' } : r };
    operand.console = { debug(token, kind, value) {
      const callFrames = [stack(point)];
      if (i === 1 && !change.otherCaller) callFrames.push(stack(points[0]));
      event('Runtime.consoleAPICalled', { type: 'debug', executionContextId: 7, stackTrace: { callFrames },
        args: [token, kind, value].map(v => ({ value: v })) });
    } };
    assert.equal(vm.runInNewContext(point.condition, operand), false);
  }
  if (change.navigate) event('Page.frameNavigated', { frame: { id: frame.frameId, loaderId: 'later' } });
  const observation = await observer.finish(5, 2);
  assert.equal(commands.at(-1), 'Debugger.disable');
  return observation;
}

const firstNotesRefresh = 'async function Refresh(msg,back){if(!ready||!project||!scene)return;let request=++latest,t=project,n=scene,g=generation,pub=publication,q=Begin(msg),r=await Bridge(Notes,{projectId:t});request!==latest||t!==project||n!==scene||g!==generation||pub!==publication||Accept(q,back,r)&&Adopt(r!=null&&r.ok&&r.projectId===t?r:null)}';
const firstNotesSource = [
  'var Module=CommonJS((entry,exports)=>{var Table=Object.freeze({PROJECT_NOTES:"query.projectNotes"});exports.exports=Object.freeze({WORKSPACE_QUERY_IDS:Table})});',
  'var Import=Wrap(Module());var{WORKSPACE_QUERY_IDS:Catalog,OTHER:extra}=Import.default,Notes=Catalog.PROJECT_NOTES,other=extra;',
  'async function Bridge(key,args={}){return window.electronAPI.invokeWorkspaceQueryBridge({queryId:key,payload:args})}',
  'var spare=0,latest=0;',
  'function Publish(){let i=++publication;if(range){let a=project,b=scene,c=generation;requestAnimationFrame(()=>{i!==publication||a!==project||b!==scene||c!==generation||select()})}}',
  firstNotesRefresh,
  'window.electronAPI.onSetDirty(message=>{if(message&&typeof message=="object"){let ack=message.ack;if(ack&&ack.kind==="SAVED"){if(ack.savedGeneration===generation){old=ack.savedGeneration,dirty=!1,update()}}else dirty=!!message.state}else dirty=!!message;dirty||Refresh(message),done()});',
].join('\n');

const saveSitesSource = [
  firstNotesSource,
  'function Current(v){return status&&kind==="scene"&&v.projectId===project&&v.documentId===scene&&v.generation===generation&&v.documentEpoch===(status.ordinarySaveDocumentEpoch||0)}',
  'function Adopt(p){Apply(ownedEditor,p,position)}',
  'function Apply(ed,projection,pos){ed.view.dispatch(ed.state.tr.setMeta(plugin,Set.create(ed.state.doc,widgets)).setMeta("addToHistory",!1))}',
  'var plugin=new Key("manuscriptNoteReferences");',
  'window.electronAPI.onEditorSnapshotRequest(req=>{remember(req),window.electronAPI.sendEditorSnapshotResponse(req.requestId,compose(req))});',
  'async function Signal(signal,payload){let owner=signal==="signal.autoSave.request"?Capture():null,outcome=await window.electronAPI.invokeSaveLifecycleSignalBridge({signalId:signal,payload:payload});return signal==="signal.autoSave.request"&&(refreshComments(),Complete(owner,outcome)),outcome}',
].join('\n');

test('MAC-16 computes the first renderer Notes call from emitted source and refuses a different producer', async () => {
  const { mac16FirstNotesBinding } = await import('./support/packaged-scene-review-docx.mjs');
  const bind = text => mac16FirstNotesBinding(Buffer.from(text));
  const result = bind(firstNotesSource);
  const lines = firstNotesSource.split('\n');
  for (const [site, expected] of [['ack', 'Refresh(message)'], ['request', 'Bridge(Notes'], ['bridge', 'invokeWorkspaceQueryBridge']]) {
    const point = result.sites[site];
    assert.ok(lines[point.lineNumber].startsWith(expected, point.columnNumber));
  }
  const { location, request, queryProject, queryScene, response } = result.fulfilled;
  assert.ok(lines[location.lineNumber].startsWith('latest||t!==project||n!==scene', location.columnNumber));
  assert.deepEqual([request, queryProject, queryScene, response], ['request', 't', 'n', 'r']);
  assert.notEqual(bind(firstNotesSource.replaceAll('Bridge', 'Query')).hash, result.hash);
  assert.equal(bind(firstNotesSource.replace('g!==generation||', '')).failure, 'notes-binding-missing-chain');
  assert.equal(bind(firstNotesSource.replace('Accept(q,back,r)', 'Accept(q,back,old)')).failure, 'notes-binding-missing-chain');
  assert.equal(bind(firstNotesSource.replace('Refresh(message)', 'Refresh(other)')).failure, 'notes-binding-missing-ack-call');
  assert.equal(bind(saveSitesSource.replace('Complete(owner,outcome)', 'Complete(owner,other)')).detail, undefined);
  assert.equal(bind(firstNotesSource.replace('pub!==publication||', '')).failure, 'notes-binding-missing-chain');
  assert.equal(bind(firstNotesSource.replace('savedGeneration===generation', 'savedGeneration===other')).failure,
    'notes-binding-version-owner');
  assert.equal(bind(firstNotesSource.replace('++publication', '++other')).failure, 'notes-binding-missing-text-publication');
  assert.equal(bind(firstNotesSource.replace('query.projectNotes', 'query.projectTree')).failure, 'notes-binding-missing-project-notes');
  assert.equal(bind(firstNotesSource.replace('dirty||Refresh(message)', 'dirty||Foreign(message)')).failure, 'notes-binding-missing-ack-call');
  assert.equal(bind(firstNotesSource + '\n' + firstNotesRefresh.replace('Refresh(msg,back)', 'Other(msg,back)')).failure, 'notes-binding-ambiguous-chain');
  assert.equal(bind(firstNotesSource + ';latest=0').failure, 'notes-binding-counter-writes');
});

test('MAC-16 separates counter text from additional code without running the renderer', async () => {
  const { mac16FirstNotesBinding } = await import('./support/packaged-scene-review-docx.mjs');
  const bind = text => mac16FirstNotesBinding(Buffer.from(text));
  const plain = bind(firstNotesSource);
  assert.ok(plain.sites && plain.fulfilled);
  const text = firstNotesSource + '\nthrow Error("unrelated latest value")';
  for (const other of [
    firstNotesSource + ';latest=0',
    firstNotesSource + ';const alias=latest',
    firstNotesSource + ';`value ${latest}`',
    firstNotesSource + ';function extra(){return ++latest}',
    text + ';latest=0',
    text + ';const alias=latest',
    text + ';`value ${latest=0}`',
    text + ';const incomplete=',
    text.replace('var spare=0,latest=0;', '"var spare=0,latest=0;"'),
    text.replace(firstNotesRefresh, JSON.stringify(firstNotesRefresh) + ';'),
  ]) {
    assert.deepEqual(bind(other), { failure: 'notes-binding-counter-writes' });
  }
  for (const literal of [text, firstNotesSource + ";void 'latest'"]) {
    const actual = bind(literal);
    assert.equal(actual.failure, undefined);
    assert.equal(actual.hash, require('node:crypto').createHash('sha256').update(literal).digest('hex'));
    assert.deepEqual(actual.sites, plain.sites);
    assert.deepEqual(actual.fulfilled, plain.fulfilled);
  }
});

test('MAC-16 attributes the first renderer Notes call to its own SAVED callback', async () => {
  const vm = require('node:vm');
  const { mac16FirstNotesBinding, mac16FirstRendererCallObserver } = await import('./support/packaged-scene-review-docx.mjs');
  async function observe(sequence, { wrongScript = false, wrongBreakpoint = false, foreign = false, incomplete = false, endAfterCutoff = true,
    staleOwner = false, endCounter, wrongAwaitSite = false, locations, wrongAwaitContext = false, unprovedWindow = false,
    shifted = false, duringClose, shortOwners = false, inspect, pairing, autoFirst, wrongResult, changeView, preexisting, sameSnapshot, markerOwner, changedOwner } = {}) {
    const sites = mac16FirstNotesBinding(Buffer.from(pairing ? saveSitesSource : firstNotesSource));
    let time = 0;
    const witness = mac16FirstRendererCallObserver(() => time);
    const frame = { sessionId: 'session', frameId: 'frame', loaderId: 'loader', targetId: 'page' };
    const owner = { project: 'p', scene: 's', url: 'file:///synthetic/editor.bundle.js' };
    const physicalView = { isConnected: true };
    const editor = { view: { dom: physicalView } };
    physicalView.editor = editor;
    const row = { isConnected: true, dataset: { documentId: owner.scene } };
    const document = { querySelector: () => ({ ordinarySaveDocumentEpoch: 5 }),
      querySelectorAll: selector => selector.includes('data-active-document') ? [row] : [physicalView] };
    const wire = { serial: 3, ackCount: 0, last: { projectId: 'p', documentId: 's' } };
    const browser = { __mac16FocusOwner: { editor, view: physicalView }, __mac16FocusDocument: document, __mac16Authoring: wire };
    const points = [], objects = new Map(), commands = [], removed = [];
    const remote = value => {
      const type = typeof value;
      if (value === null || !['object', 'function'].includes(type)) return { type, value };
      const objectId = String(objects.size + 1);
      objects.set(objectId, value);
      return { type, objectId };
    };
    const source = point => ({ ...point, scriptId: 'script', url: owner.url });
    const event = (method, params) => witness.event({ sessionId: frame.sessionId, method, params });
    let stack = [], executionContextId = 7;
    const context = vm.createContext({ window: browser, document, project: 'p', scene: 's', generation: 2, dirty: false,
      publication: 9, latest: 0, key: 'query.projectNotes', args: { projectId: 'p' }, request: 0, t: 'p', n: 's', r: null,
      message: { state: false, ack: { kind: 'SAVED', savedGeneration: 2, latestEditGeneration: 2 } },
      console: { debug: (...args) => event('Runtime.consoleAPICalled', {
        type: 'debug', executionContextId, stackTrace: { callFrames: stack }, args: args.map(remote),
      }) } });
    async function sendBound(method, params) {
      commands.push(method);
      if (method === 'Runtime.enable') event('Runtime.executionContextCreated', {
        context: { id: 7, uniqueId: 'unique', auxData: { isDefault: true, frameId: frame.frameId } },
      });
      if (method === 'Debugger.enable') event('Debugger.scriptParsed', {
        url: owner.url, executionContextId: 7, scriptId: 'script', hash: wrongScript ? '0'.repeat(64) : sites.hash,
      });
      if (method === 'Runtime.evaluate') return { result: remote(vm.runInContext(params.expression, context)) };
      if (method === 'Debugger.getPossibleBreakpoints') {
        if (pairing) {
          const here = site => site.lineNumber === params.start.lineNumber && site.columnNumber === params.start.columnNumber;
          if (here(sites.detail.done)) return { locations: [params.start] };
          if (here(sites.detail.installed)) return { locations: [{ ...params.start, type: 'return' }] };
        }
        const awaitLocation = params.start.lineNumber === sites.fulfilled.location.lineNumber &&
          params.start.columnNumber === sites.fulfilled.location.columnNumber;
        if (awaitLocation && locations) return { locations: locations(params.start) };
        if (awaitLocation) return { locations: wrongAwaitSite
          ? [{ ...params.start, columnNumber: params.start.columnNumber - 'request!=='.length }] : [params.start] };
        return { locations: wrongBreakpoint ? [] : [{ ...params.start, type: 'call' }] };
      }
      if (method === 'Debugger.setBreakpoint') {
        points.push(params);
        if (shifted && points.length === 3) return { actualLocation: { ...params.location,
          columnNumber: params.location.columnNumber + 1 }, breakpointId: 'moved-await' };
        return { actualLocation: params.location };
      }
      if (method === 'Debugger.removeBreakpoint') removed.push(params.breakpointId);
      if (method === 'Runtime.callFunctionOn') {
        if (incomplete) return { exceptionDetails: {} };
        const reader = objects.get(params.objectId);
        const args = params.arguments.map(arg => arg.objectId ? objects.get(arg.objectId) : arg.value);
        const value = reader(...args);
        if (shortOwners) value.fulfilledOwners.pop();
        if (duringClose) await duringClose(finishReply);
        return { result: { value } };
      }
    }
    function finishReply(latest, continuation = {}) {
      stack = [source(sites.fulfilled.location)];
      Object.assign(context, { request: latest, latest: continuation.counter ?? latest,
        g: continuation.generation ?? context.generation, pub: continuation.publication ?? context.publication,
        r: continuation.result ?? { ok: continuation.valid !== false, projectId: 'p' } });
      const previous = browser.__mac16FocusOwner;
      if (continuation.foreign) browser.__mac16FocusOwner = { editor, view: physicalView };
      if (wrongAwaitContext) executionContextId = 8;
      assert.equal(vm.runInContext(points[2].condition, context), false);
      executionContextId = 7;
      browser.__mac16FocusOwner = previous;
    }
    // The test port holds the completion separately from the SAVED pushes.
    // The renderer receives no producer ID with either push.
    const sceneHash = 'a'.repeat(64), noteHash = 'b'.repeat(64);
    const status = { ordinarySaveDocumentEpoch: 5 };
    const physical = { authority: true, v5: true, notesExact: true, peerExact: true, revision: 2, scene: sceneHash };
    const snapshot = { requestId: '1'.repeat(16), ordinarySaveAttempt: 17 };
    function state(installed) {
      const set = { find: () => installed ? [{ from: 83, to: 83, spec: { key: 'id:' + noteHash + ':1' } }] : [] };
      const key = 'manuscriptNoteReferences$';
      const plugin = { key, spec: { key: { key } }, getState: () => set, props: { decorations: () => set } };
      return { [key]: set, plugins: [plugin], doc: { content: { size: 96 }, textBetween: () => 'x'.repeat(82) } };
    }
    function lifecycle(kind, fields = {}) {
      const d = sites.detail;
      stack = [source(d[kind])];
      if (kind === 'installed') stack.push(source(d.caller), source(d.setter));
      Object.assign(context, fields);
      const bp = points.find(p => p.location.lineNumber === d[kind].lineNumber && p.location.columnNumber === d[kind].columnNumber);
      assert.equal(vm.runInContext(bp.condition, context), false);
    }
    async function runPair() {
      const d = sites.detail;
      const auto = pairing !== 'REPEATED_NOTIFICATION';
      const start = () => {
        lifecycle('begin', { [d.signal]: 'signal.autoSave.request' });
        lifecycle('snapshot', { [d.snapshotArg]: { requestId: sameSnapshot ? snapshot.requestId : '2'.repeat(16) } });
      };
      const manual = () => {
        const view = { generation: 2, projectId: 'p', documentId: 's', documentEpoch: 5 };
        status.ordinarySaveCommandOwner = { ...view, id: 'command-A' };
        const attempt = snapshot.ordinarySaveAttempt;
        const pending = { ...view, attempt, [markerOwner ? 'commandOwnerAtMarker' : 'id']: 'command-A' };
        status.ordinarySavePending = pending;
        if (changedOwner === 'missing') {
          delete status.ordinarySaveCommandOwner;
          delete pending.id;
        }
        lifecycle('snapshot', { [d.snapshotArg]: snapshot });
        if (changedOwner === 'replaced' || changedOwner === 'new-attempt') {
          // A's failure arrives after B took the same view. Stock keeps A's
          // pending marker. It no longer witnesses an active ordinary Save.
          status.ordinarySaveCommandOwner = { ...view, id: 'command-B' };
          const source = fs.readFileSync(path.join(__dirname, '../src/renderer/editor.js'), 'utf8');
          const body = name => {
            const start = source.indexOf('function ' + name + '(');
            assert.ok(start >= 0);
            return source.slice(start, source.indexOf('\n}', start) + 2);
          };
          const present = new Function('statusElement', 'currentDocumentKind', 'currentProjectId', 'currentDocumentId',
            'localEditGeneration', [body('isOrdinarySaveViewCurrent'), body('ownsOrdinarySaveAttempt'),
              body('presentOrdinarySaveOutcome'), 'return presentOrdinarySaveOutcome;'].join('\n'))(status, 'scene', 'p', 's', 2);
          present({ attempt, projectId: 'p', outcome: 'failed-before-write', message: 'Ошибка сохранения' });
          assert.equal(status.ordinarySavePending, pending);
          if (changedOwner === 'new-attempt') status.ordinarySavePending = { ...view, id: 'command-B', attempt: attempt + 1 };
        }
      };
      const held = Promise.withResolvers();
      let busy = auto;
      const done = held.promise.then(() => {
        busy = false;
        lifecycle('done', { [d.signal]: 'signal.autoSave.request', [d.outcome]: { ok: true, ack: context.message.ack } });
      });
      if (auto && autoFirst) start();
      manual();
      if (auto && !autoFirst) start();
      return async () => {
        const release = async () => { held.resolve(); await done; };
        const reply = async (id, latest) => {
          const ref = { sceneId: 'leaf', sourceTextSha256: owner.textHash, offsetUtf16: 82 };
          const r = { ok: true, projectId: 'p', notes: [{ id: 'id', contentHash: noteHash, manuscript: { reference: ref } }, {}],
            manuscriptAuthoring: busy ? { available: false, reason: 'COMMENT_SAVE_SCENE_FIRST' }
              : { available: true, projectId: 'p', expectedSceneSha256: sceneHash, ...ref } };
          finishReply(id, { counter: latest, result: r });
          if (id === latest) {
            if (changeView) editor.view = { ...editor.view };
            editor.view.state = preexisting ? { ...editor.view.state } : state(!busy);
            lifecycle('installed', { [d.editor]: editor, [d.projection]: wrongResult ? structuredClone(r) : r });
          }
        };
        time = 6;
        if (pairing === 'RELEASE_FIRST') await release();
        await reply(18, 18);
        await reply(17, 18);
        if (pairing === 'BUSY') await release();
      };
    }
    if (pairing) {
      Object.assign(context, { status, kind: 'scene' });
      Object.assign(owner, { selectedNote: { id: 'id', offset: 82 }, leaf: 'leaf', textHash: 'c'.repeat(64) });
      document.querySelector = s => s === '#status' ? status : physicalView;
      physicalView.ownerDocument = document;
      editor.isDestroyed = false;
      editor.view.state = state(preexisting);
    }
    await witness.arm({ driver: frame, ownerFrame: frame, owner, sites, sendBound, isCurrent: () => true });
    const beforeSave = witness.awaitSiteShape;
    if (!wrongScript && !wrongBreakpoint) {
      assert.equal(points.length, pairing ? 7 : wrongAwaitSite ? 2 : 3);
      const release = pairing && await runPair();
      if (!unprovedWindow) witness.startWindow(20);
      for (const [kind, latest, stamp, continuation = {}] of sequence) {
        time = stamp;
        if (kind === 'read' || kind === 'visible') continue;
        if (kind === 'fulfilled') {
          if (wrongAwaitSite) continue;
          finishReply(latest, continuation);
          continue;
        }
        if (kind === 'reply' || kind === 'apply') {
          event('Runtime.consoleAPICalled', { args: [remote(kind)] });
          continue;
        }
        context.latest = latest;
        const ack = kind === 'ack';
        stack = ack ? [source(sites.sites.ack)] :
          [source(sites.sites.bridge), source(sites.sites.request), source(foreign ? sites.sites.bridge : sites.sites.ack)];
        assert.equal(vm.runInContext(points[ack ? 0 : 1].condition, context), false);
        if (ack) wire.ackCount++;
      }
      if (release) await release();
      if (endCounter !== undefined) context.latest = endCounter;
      if (staleOwner) browser.__mac16FocusOwner = { editor, view: physicalView };
      if (endAfterCutoff) witness.deadline(20);
    }
    const sample = await witness.finish({ epoch: 5, ack: 2, ackCount: wire.ackCount });
    assert.equal(commands.at(-1), 'Debugger.disable');
    if (pairing) sample.saveSequence = sample.saveSequence?.(physical, noteHash);
    inspect?.({ removed, points, sites, beforeSave });
    return sample;
  }
  const compare = ({ state, request, ackOrdinal, callbacks }) => [state, request, ackOrdinal, callbacks];
  const ack = ['ack', 6, 1], send = ['call', 7, 2], second = ['ack', 7, 3], callB = ['call', 8, 4];
  assert.deepEqual(compare(await observe([ack, send])), ['OBSERVED', 7, 1, 1]);
  assert.deepEqual(compare(await observe([ack, send, second, callB, ['reply', 8, 5], ['apply', 8, 6], ['reply', 7, 7]])),
    ['AMBIGUOUS_ACK', 7, 1, 2]);
  assert.deepEqual(compare(await observe([ack, ['ack', 6, 3], callB.map((v, i) => i === 1 ? 7 : v)])), ['AMBIGUOUS_ACK', 7, 2, 2]);
  assert.deepEqual(compare(await observe([ack, second, callB])), ['AMBIGUOUS_ACK', undefined, undefined, 2],
    'request 8 cannot establish the first renderer call when request 7 was not observed');
  assert.equal((await observe([ack, second, callB], { incomplete: true })).state, 'UNAVAILABLE');
  assert.equal((await observe([ack])).state, 'NO_SEND');
  assert.equal((await observe([ack], { endCounter: 7 })).state, 'UNAVAILABLE');
  assert.equal((await observe([ack], { incomplete: true })).state, 'UNAVAILABLE');
  assert.equal((await observe([ack], { endAfterCutoff: false })).state, 'UNAVAILABLE');
  assert.equal((await observe([ack, send], { wrongScript: true })).state, 'FOREIGN');
  assert.equal((await observe([ack, send], { wrongBreakpoint: true })).state, 'UNAVAILABLE');
  assert.equal((await observe([ack, send], { foreign: true })).state, 'FOREIGN');
  assert.equal((await observe([ack, send], { staleOwner: true })).state, 'FOREIGN');
  assert.equal((await observe([ack, ['call', 7, 21]])).state, 'LATE');
  assert.equal((await observe([ack, send, ['call', 7, 3]])).state, 'AMBIGUOUS_SEND');

  const response = ['fulfilled', 7, 4], attributed = { request: 7, ackOrdinal: 1 };
  for (const [marks, options, expected] of [
    [[ack, send, response], {}, 'RESOLVED_FRESH'],
    [[ack, send, ['fulfilled', 7, 4, { valid: false }]], {}, 'RESOLVED_FRESH_INVALID'],
    [[ack, send, ['fulfilled', 7, 4, { counter: 8 }]], {}, 'RESOLVED_STALE'],
    [[ack, send, ['fulfilled', 7, 4, { generation: 1 }]], {}, 'RESOLVED_STALE'],
    [[ack, send, ['fulfilled', 7, 4, { publication: 8 }]], {}, 'RESOLVED_STALE'],
    [[ack, send, ['fulfilled', 7, 4, { foreign: true }]], {}, 'FOREIGN'],
    [[ack, send, ['fulfilled', 7, 21]], {}, 'LATE'],
    [[ack, send, response, ['fulfilled', 7, 5]], {}, 'AMBIGUOUS'],
    [[ack, send, response], { wrongAwaitSite: true }, 'UNOBSERVED'],
    [[ack, send, response], { wrongAwaitContext: true }, 'UNOBSERVED'],
    [[ack, send, response], { incomplete: true }, 'UNOBSERVED'],
    [[ack, send, response], { unprovedWindow: true }, 'UNOBSERVED'],
    [[ack, send, ['read', 0, 19], ['fulfilled', 7, 21], ['visible', 0, 22]], { endAfterCutoff: false }, 'LATE'],
    [[ack, send, ['read', 0, 19], ['fulfilled', 7, 19], ['visible', 0, 22]], { endAfterCutoff: false }, 'RESOLVED_FRESH'],
    [[ack, send, ['fulfilled', 8, 4]], {}, 'UNOBSERVED'],
    [[ack, send], {}, 'UNOBSERVED'],
    [[ack, response, send], {}, 'UNOBSERVED'],
    [[ack, second, callB, ['fulfilled', 8, 5]], {}, 'UNOBSERVED'],
    [[ack, send, second, callB, ['fulfilled', 8, 5], ['fulfilled', 7, 6, { counter: 8 }]], {}, 'RESOLVED_STALE'],
  ]) {
    const actual = await observe(marks, options);
    assert.deepEqual(actual.notesAwait, { state: expected, ...(expected === 'UNOBSERVED' ? {} : attributed) });
    if (options.wrongAwaitSite || options.wrongAwaitContext) assert.equal(actual.state, 'OBSERVED');
    if (marks.includes(second)) assert.equal(actual.state, 'AMBIGUOUS_ACK');
  }
  // The target has already settled. Only the unrelated completion moves
  // across the final owner read. A second target still invalidates it.
  const reverse = [ack, send, response, ['ack', 7, 5], ['call', 8, 6]];
  const neighbor = await observe([...reverse, ['fulfilled', 8, 7]]);
  assert.equal(neighbor.notesAwait.state, 'RESOLVED_FRESH');
  const held = await observe(reverse, { duringClose: async deliver => {
    await Promise.resolve();
    deliver(8);
  } });
  assert.equal(held.state, 'AMBIGUOUS_ACK');
  assert.deepEqual(held.notesAwait, neighbor.notesAwait, 'another request must not erase the proven first settlement');
  for (const foreign of [false, true]) {
    const duplicate = await observe(reverse, { duringClose: deliver => deliver(7, { foreign }) });
    assert.equal(duplicate.notesAwait.state, 'UNOBSERVED');
  }
  const prior = ['fulfilled', 6, 0];
  const moved = await observe([prior, ack, send, ['fulfilled', 7, 4, { foreign: true }]]);
  assert.equal(moved.notesAwait.state, 'FOREIGN');
  assert.equal((await observe([prior, ack, send, response])).notesAwait.state, 'RESOLVED_FRESH');
  assert.equal((await observe([prior, ack, send, response], { shortOwners: true })).notesAwait.state, 'UNOBSERVED');
  const shifted = await observe([ack, send], { shifted: true, inspect: ({ removed, points, sites }) => {
    assert.deepEqual(removed, ['moved-await']);
    assert.equal(points[2].location.columnNumber, sites.fulfilled.location.columnNumber);
  } });
  assert.deepEqual(compare(shifted), ['OBSERVED', 7, 1, 1]);
  assert.equal(shifted.notesAwait.state, 'UNOBSERVED');
  assert.equal(shifted.awaitSetup, 'MOVED');
  assert.equal((await observe([ack, send], { wrongAwaitSite: true })).awaitSetup, 'NO_SITE');
  const other = start => ({ ...start, columnNumber: start.columnNumber + 1 });
  for (const [locations, shape] of [
    [() => [], 'EMPTY'], [s => [s], 'EXACT'], [s => [{ ...s, type: 'call' }], 'EXACT_TYPED'],
    [s => [other(s)], 'SINGLE_OTHER'], [s => [other(s), s], 'EXACT_PLUS_OTHER'],
    [s => [s, s], 'OTHER_OR_INVALID'], [s => [{ ...s, extra: 'private' }], 'OTHER_OR_INVALID'],
    [() => undefined, 'UNKNOWN'],
  ]) {
    const sample = await observe([ack, send], { locations, wrongAwaitSite: shape !== 'EXACT', inspect: ({ beforeSave }) => assert.equal(beforeSave, shape) });
    assert.deepEqual(compare(sample), ['OBSERVED', 7, 1, 1]);
    assert.deepEqual([sample.awaitSetup, sample.awaitCheck],
      shape === 'EXACT' ? ['BOUND', 'NO_EVENT'] : ['NO_SITE', 'NOT_ARMED']);
  }
  const silent = await observe([ack, send]);
  assert.equal(silent.awaitSetup, 'BOUND');
  assert.equal(silent.awaitCheck, 'NO_EVENT');
  assert.equal((await observe([ack, send, response])).awaitCheck, 'CHECKED');
  assert.equal((await observe([ack, send, response], { wrongAwaitContext: true })).awaitCheck, 'INVALID_EVENT');
  assert.equal((await observe([ack, send, ['fulfilled', 8, 4]])).awaitCheck, 'OTHER_REQUEST');
  const double = [['ack', 16, 1], ['call', 17, 2], ['ack', 17, 3], ['call', 18, 4]];
  const repeated = await observe(double, { pairing: 'REPEATED_NOTIFICATION' });
  assert.equal(repeated.saveSequence.snapshots, 1);
  assert.equal(repeated.saveSequence.overlap, 'UNKNOWN');
  assert.equal(repeated.saveSequence.rows[1].installed, 'MATCH');
  for (const autoFirst of [true, false]) {
    const held = await observe(double, { pairing: 'BUSY', autoFirst });
    const released = await observe(double, { pairing: 'RELEASE_FIRST', autoFirst });
    for (const sample of [held, released]) {
      assert.equal(sample.state, 'AMBIGUOUS_ACK');
      assert.equal(sample.saveSequence.order, 'REVERSE');
      assert.equal(sample.saveSequence.auto, 'SAVED');
      assert.equal(sample.saveSequence.overlap, 'OBSERVED');
      assert.equal(sample.saveSequence.snapshots, 2);
      assert.deepEqual(sample.saveSequence.rows.map(r => [r.request, r.ackOrdinal, r.settlement, r.dirty, r.duringAuto]),
        [[17, 1, 'RESOLVED_STALE', false, true], [18, 2, 'RESOLVED_FRESH', false, true]]);
      assert.equal(sample.saveSequence.rows[0].installed, 'UNOBSERVED');
    }
    assert.deepEqual(held.saveSequence.rows.map(r => r.source), ['COMMENT_SAVE_SCENE_FIRST', 'COMMENT_SAVE_SCENE_FIRST']);
    assert.equal(held.saveSequence.rows[1].installed, 'EMPTY');
    assert.equal(held.saveSequence.rows[1].note, 'MATCH');
    assert.equal(released.saveSequence.rows[1].source, 'MATCH');
    assert.equal(released.saveSequence.rows[1].installed, 'MATCH');
  }
  for (const markerOwner of [false, true]) {
    const current = await observe(double, { pairing: 'BUSY', markerOwner });
    assert.equal(current.saveSequence.overlap, 'OBSERVED');
    for (const changedOwner of ['replaced', 'new-attempt', ...(!markerOwner ? ['missing'] : [])]) {
      const stale = await observe(double, { pairing: 'BUSY', markerOwner, changedOwner });
      assert.equal(stale.state, 'AMBIGUOUS_ACK');
      assert.deepEqual(stale.saveSequence.rows, current.saveSequence.rows);
      assert.equal(stale.saveSequence.overlap, 'UNKNOWN', 'overlap requires the same current command and attempt');
      assert.doesNotMatch(JSON.stringify(stale), /command-[AB]/);
    }
  }
  const repeatedSnapshot = await observe(double, { pairing: 'BUSY', sameSnapshot: true });
  assert.equal(repeatedSnapshot.saveSequence, undefined);
  const twin = await observe(double, { pairing: 'RELEASE_FIRST', wrongResult: true });
  assert.equal(twin.saveSequence.rows[1].installed, 'UNOBSERVED');
  const sameSet = await observe(double, { pairing: 'RELEASE_FIRST', preexisting: true });
  assert.equal(sameSet.saveSequence.rows[1].installed, 'UNCHANGED');
  const switched = await observe(double, { pairing: 'RELEASE_FIRST', changeView: true });
  assert.equal(switched.state, 'FOREIGN');
  assert.equal(switched.saveSequence, undefined);

});

test('MAC-16 models a single refresh after a held autosave for the same publication only', async () => {
  // Keep the original policy model as an independent control alongside the actual signal path.
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/editor.js'), 'utf8');
  const begin = source.indexOf('function captureManuscriptSaveOwner()');
  const end = source.indexOf('async function createManuscriptNote()', begin);
  assert.ok(begin > 0 && end > begin);
  async function scenario(change = {}) {
    const current = { generation: 23, publication: {}, scene: 's', project: 'p', epoch: 5, dirty: false,
      sceneHash: 'scene', noteHash: 'note', textHash: 'same' };
    const pending = [], installed = [];
    const scope = {
      currentProjectId: current.project, currentDocumentId: current.scene, isTiptapMode: true,
      localEditGeneration: current.generation, editorTextPublicationSequence: 1, pendingManuscriptSaveQuery: null,
      manuscriptProjectionRequest: 6, NOTES_WORKSPACE_QUERY_ID: 'query.projectNotes',
      invokeWorkspaceQueryBridge() {
        const deferred = Promise.withResolvers();
        pending.push(deferred);
        return deferred.promise;
      },
      setTiptapManuscriptNoteProjection(value) { installed.push(value.manuscriptAuthoring); },
    };
    const refresh = require('node:vm').runInNewContext(source.slice(begin, end) + 'refreshManuscriptNoteReferences', scope);
    const available = { available: true, sourceTextSha256: current.textHash };
    const unavailable = { available: false, reason: 'COMMENT_SAVE_SCENE_FIRST' };
    const reply = manuscriptAuthoring => ({ ok: true, projectId: current.project, manuscriptAuthoring });
    if (change.reopen) {
      const old = refresh();
      const request = scope.manuscriptProjectionRequest;
      for (const id of ['other', current.scene]) {
        scope.currentDocumentId = id;
        scope.editorTextPublicationSequence++;
      }
      // A reopened A can already have an installed projection at the same edit generation.
      scope.setTiptapManuscriptNoteProjection(reply(available));
      pending[0].resolve(reply(unavailable));
      await old;
      assert.equal(scope.manuscriptProjectionRequest, request);
      assert.deepEqual(installed, [available]);
      return pending.length - 1;
    }
    const first = refresh(), latest = refresh();
    const pin = { ...current, request: scope.manuscriptProjectionRequest };
    pending[1].resolve(reply(change.accepted ? available : unavailable));
    await latest;
    pending[0].resolve(reply(unavailable));
    await first;
    assert.deepEqual(installed, [change.accepted ? available : unavailable]);
    Object.assign(current, change);
    let consumed = false;
    function complete() {
      if (consumed || current.dirty || installed.at(-1)?.reason !== 'COMMENT_SAVE_SCENE_FIRST' ||
          scope.manuscriptProjectionRequest !== pin.request ||
          Object.keys(pin).some(key => key !== 'request' && pin[key] !== current[key])) return;
      consumed = true;
      return refresh();
    }
    const completion = complete();
    complete();
    if (completion) {
      pending[2].resolve(reply(available));
      await completion;
      assert.equal(installed.at(-1), available);
    }
    return pending.length - 2;
  }
  assert.equal(await scenario(), 1);
  assert.equal(await scenario({ reopen: true }), 0);
  for (const change of [{ accepted: true }, { generation: 24 }, { publication: {} }, { epoch: 6 },
    { scene: 'other' }, { project: 'other' }, { dirty: true }, { sceneHash: 'other' }, { noteHash: 'other' }]) {
    assert.equal(await scenario(change), 0);
  }
});

test('MAC-16 joins one current blocked SAVED query to the renderer AutoSave completion', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/editor.js'), 'utf8');
  function section(start, end) {
    const at = source.indexOf(start), to = source.indexOf(end, at);
    assert.ok(at >= 0 && to > at);
    return source.slice(at, to);
  }
  const renderer = [
    section('async function invokeSaveLifecycleSignalBridge(', 'function resolveSceneFromImportResult('),
    section('function captureManuscriptSaveOwner(', 'async function createManuscriptNote()'),
    section('async function runNotesMutation(', 'async function createInboxNoteFromCapture('),
  ].join('\n');
  const ack = { kind: 'SAVED', savedGeneration: 3, latestEditGeneration: 3 };
  const saved = { state: false, ack };
  const blocked = { ok: true, projectId: 'p', manuscriptAuthoring: { available: false, reason: 'COMMENT_SAVE_SCENE_FIRST' } };
  const fresh = { ok: true, projectId: 'p', manuscriptAuthoring: { available: true, projectId: 'p' } };
  const changeOwner = {
    dirty: s => { s.localDirty = true; },
    edit: s => { s.localEditGeneration++; },
    scene: s => { s.currentDocumentId = 'other'; },
    project: s => { s.currentProjectId = 'other'; },
    reopen: s => { s.currentDocumentId = 'other'; s.editorTextPublicationSequence++;
      s.currentDocumentId = 's'; s.editorTextPublicationSequence++; },
    epoch: s => { s.statusElement.ordinarySaveDocumentEpoch++; },
    view: s => { s.primaryTiptapEditor.view = {}; },
  };
  function fixture() {
    const requests = [], installed = [], signals = [];
    let comments = 0;
    const s = {
      currentProjectId: 'p', currentDocumentId: 's', currentDocumentKind: 'scene', localDirty: false,
      statusElement: { ordinarySaveDocumentEpoch: 5 }, primaryTiptapEditor: { view: {} }, isTiptapMode: true,
      localEditGeneration: 3, lastAckedGeneration: 3, editorTextPublicationSequence: 4,
      pendingManuscriptSaveQuery: null, manuscriptProjectionRequest: 0, NOTES_WORKSPACE_QUERY_ID: 'query.projectNotes',
      window: { electronAPI: { invokeSaveLifecycleSignalBridge({ signalId }) {
        assert.equal(signalId, 'signal.autoSave.request');
        const signal = Promise.withResolvers(); signals.push(signal); return signal.promise;
      } } },
      refreshVisibleCommentProjection() { comments++; },
      invokeWorkspaceQueryBridge(id, payload) {
        assert.deepEqual([id, payload.projectId], ['query.projectNotes', 'p']);
        const query = Promise.withResolvers(); requests.push(query); return query.promise;
      },
      setTiptapManuscriptNoteProjection(value) { installed.push(value); },
      notesMutationPending: 0, notesWorkspaceState: {}, dispatchUiCommand: async () => ({ ok: true }),
      getNotesCommandResult: value => value, setNotesWorkspaceStatus() {}, refreshNotesWorkspace() {},
    };
    require('node:vm').runInNewContext(renderer, s);
    const start = () => s.invokeSaveLifecycleSignalBridge('signal.autoSave.request');
    async function finish(signal, value = { ok: true, ack }) {
      const prior = comments;
      signals.at(-1).resolve(value);
      assert.equal(await signal, value);
      assert.equal(comments, prior + 1);
    }
    async function receive(value, push) {
      const pending = s.refreshManuscriptNoteReferences(push);
      requests.at(-1).resolve(value);
      await pending;
    }
    return { s, requests, installed, start, finish, receive };
  }
  for (const [label, change] of Object.entries(changeOwner)) {
    for (const during of [false, true]) {
      const { s, start, finish, receive, requests, installed } = fixture();
      const signal = start();
      await receive(blocked, saved);
      if (!during) change(s);
      await finish(signal);
      assert.equal(requests.length, during ? 2 : 1, label);
      if (during) {
        change(s);
        requests[1].resolve(fresh);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(installed.includes(fresh), false, label);
    }
  }
  for (const [push, reply, completion] of [
    [undefined, blocked], [{ state: true, ack }, blocked], [saved, fresh],
    [saved, { ...blocked, projectId: 'other' }], [saved, { ok: false }],
    [saved, blocked, { ok: false, ack }], [saved, blocked, { ok: true }],
    [saved, blocked, { ok: true, ack: { ...ack, latestEditGeneration: 4 } }],
    [saved, blocked, { ok: true, ack: { ...ack, kind: 'PROTECTED' } }],
    [{ state: false, ack: { ...ack, savedGeneration: 2 } }, blocked],
  ]) {
    const { start, receive, finish, requests } = fixture();
    const signal = start();
    await receive(reply, push);
    await finish(signal, completion);
    assert.equal(requests.length, 1);
  }
  for (const inFlight of [false, true]) {
    const { start, receive, finish, requests, installed, s } = fixture();
    const signal = start();
    await receive(blocked, saved);
    await s.runNotesMutation('cmd.project.notes.update', {}, 'Updated');
    const changed = { ...fresh, documentHash: 'changed-body' };
    if (!inFlight) { requests[1].resolve(changed); await new Promise(resolve => setImmediate(resolve)); }
    await finish(signal);
    assert.equal(s.manuscriptProjectionRequest, 2);
    assert.equal(requests.length, 2);
    if (inFlight) { requests[1].resolve(changed); await new Promise(resolve => setImmediate(resolve)); }
    assert.equal(installed.filter(value => value === changed).length, 1);
    assert.equal(installed.at(-1), changed);
  }
  for (const result of [fresh, blocked, { ...fresh, projectId: 'foreign' }, { ok: false }]) {
    const { start, receive, finish, requests, installed } = fixture();
    // Two pushes can precede the renderer's own timer. A clean completion
    // names neither an independent Main interval nor a physical transaction.
    await receive(blocked, saved);
    await receive(blocked, saved);
    await finish(start());
    assert.equal(requests.length, 3);
    const before = installed.length;
    await finish(start());
    requests[2].resolve(result);
    await new Promise(resolve => setImmediate(resolve));
    await finish(start());
    assert.equal(requests.length, 3);
    assert.deepEqual(installed.slice(before), result === fresh ? [fresh] : []);
  }
});

test('MAC-16 preserves the post-Save observation and the original failure at the diagnostic cap', async () => {
  const { runProductConsumer } = await productEvidence();
  const sha = n => String(n).repeat(64);
  const modules = { collector: sha(1), observer: sha(2) };
  const query = await observeMac16Query();
  assert.equal(query.state, 'ACCEPTED');
  const seal = { ...sealed, run: '17', attempt: '1', roles: { 'src/renderer/editor.bundle.js': { sha256: query.bundle } } };
  const row = { phase: 'mac16-post-save', head, tree, asar, driverPid: 123, appPid: 456,
    run: '17', attempt: '1', observer: sha(2), project: 'project-fixture', scene: 'scene-fixture', peer: 'peer-fixture',
    note: 'note-selected', peerNote: 'note-peer', epoch: 5, ack: 2, ackCount: 1,
    physical: { revision: 2, transaction: sha(4), marker: sha(8), scene: sha(5), manifest: sha(6), notes: sha(7),
      afterDigest: sha(7), v5: true, authority: true, noteOffset: 82, peerOffset: 25, notesExact: true, peerExact: true },
    query, widget: 'EXPECTED', onScreen: true };
  const fail = { phase: 'mac16-history-first-failure', phaseName: 'warm', checkpoint: 'current-setup', operand: 'widget-missing' };
  async function observe(value, stop = fail, { prefixOnly = false, prefixQuery = value.query, realExit = false, modulePins = modules } = {}) {
    const rows = [{ phase: 'mac16-history-package', head, tree, asarSha256: asar },
      { phase: 'mac16-history-prepared', projectId: row.project, sceneId: row.scene, siblingId: row.peer,
        noteId: row.note, siblingNoteId: row.peerNote, transactionId: sha(8) }, ...Array(47).fill({ phase: 'mac16-history-caret' }),
      { ...value, phase: 'mac16-post-save-capture', query: prefixQuery, widget: 'UNOBSERVED' }, ...(prefixOnly ? [] : [value]), stop,
      { phase: 'mac16-history-eof', phaseName: 'warm', pid: 456, outcome: null, alreadyExited: false }];
    const result = await runProductConsumer('mac16', seal, async () => seal, async () => {
      if (!realExit) return { ...processResult(rows, 1), modules: modulePins };
      const child = require('node:child_process').spawnSync(process.execPath, ['-e',
        "for (const row of JSON.parse(require('node:fs').readFileSync(0))) {" +
        "if (row.driverPid) row.driverPid = process.pid; console.log(JSON.stringify(row)); } process.exitCode = 1;"],
      { input: JSON.stringify(rows), encoding: 'utf8' });
      assert.equal(child.status, 1);
      return { pid: child.pid, stdout: child.stdout, code: child.status, signal: child.signal, modules: modulePins };
    });
    assert.equal(result.status, 'FAIL');
    assert.equal(result.exit, 1);
    assert.equal(result.receipts.length, 40);
    assert.ok(result.receipts.some(r => r.operand === stop.operand));
    const receipt = result.receipts.find(r => r.phase === row.phase);
    assert.ok(receipt, 'original failure must retain the post-Save diagnostic');
    assert.equal(receipt.normalEof, false);
    return receipt;
  }
  const eofFailure = { ...fail, operand: 'eof-outcome' };
  const complete = await observe(row, eofFailure, { realExit: true });
  assert.equal(complete.grade, 'OBSERVED');
  const changedFrame = { ...row, query: { ...query, frame: sha(9) } };
  const foreign = await observe(changedFrame, eofFailure, { realExit: true, prefixQuery: query });
  assert.equal(foreign.grade, 'FOREIGN');
  for (const frame of [undefined, 'malformed']) {
    const incomplete = { ...query, frame };
    assert.equal((await observe(row, eofFailure, { prefixQuery: incomplete })).grade, 'PARTIAL');
    assert.equal((await observe({ ...row, query: incomplete }, eofFailure, { prefixQuery: query })).grade, 'PARTIAL');
  }
  const prefix = await observe(row, fail, { prefixOnly: true });
  assert.equal((await observe(row, fail, { modulePins: null })).grade, 'UNBOUND');
  assert.deepEqual([prefix.grade, prefix.capture, prefix.widget], ['PARTIAL', 'BEFORE_WIDGET', 'UNOBSERVED']);
  assert.equal((await observe({ ...row, onScreen: false })).grade, 'PARTIAL');
  assert.equal(complete.collector, sha(1));
  assert.equal(complete.physical.notes, sha(7));
  for (const [control, state] of [[{ stopAt: 0 }, 'NO_ACK'], [{ stopAt: 1 }, 'NO_SEND'], [{ stopAt: 3 }, 'NO_ACCEPT'],
    [{ otherCaller: true }, 'FOREIGN'], [{ foreign: true }, 'FOREIGN'], [{ navigate: true }, 'FOREIGN'], [{ stale: true }, 'STALE']]) {
    const sample = await observeMac16Query(control);
    assert.equal(sample.state, state);
    assert.equal((await observe({ ...row, query: sample })).grade, 'PARTIAL');
  }
  const partial = await observe({ ...row, query: await observeMac16Query({ stopAt: 2 }), widget: 'MISSING' });
  assert.deepEqual([partial.grade, partial.query.state, partial.widget], ['PARTIAL', 'NO_REPLY', 'MISSING']);
  assert.equal((await observe({ ...row, observer: sha(9) })).grade, 'FOREIGN');
  assert.equal((await observe({ ...row, scene: 'other-scene' })).grade, 'FOREIGN');
  assert.equal((await observe({ ...row, peerNote: row.note })).grade, 'FOREIGN');
  assert.equal((await observe({ ...row, driverPid: 333 })).grade, 'FOREIGN');
  assert.equal((await observe({ ...row, query: { ...row.query, reply: 6 } })).grade, 'PARTIAL');
  assert.equal((await observe({ ...row, physical: { ...row.physical, afterDigest: sha(9) } })).grade, 'PARTIAL');
  const unavailableQuery = { state: 'UNAVAILABLE', frame: query.frame };
  const decoration = { state: 'OBSERVED', ackState: 'EXACT', frame: query.frame, bundle: query.bundle, count: 1,
    matchesExpected: true, buttons: 0, expectedButton: false, onScreen: false };
  const missing = { ...row, query: unavailableQuery, widget: 'MISSING', onScreen: false, ownedDecoration: decoration };
  const owned = await observe(missing);
  assert.deepEqual([owned.grade, owned.query.state, owned.widget, owned.ownedDecoration],
    ['PARTIAL', 'UNAVAILABLE', 'MISSING', decoration]);
  const firstCall = { state: 'OBSERVED', callbacks: 1, frame: query.frame, bundle: query.bundle, request: 4, ackOrdinal: 1 };
  const notesAwait = { state: 'RESOLVED_FRESH', request: firstCall.request, ackOrdinal: firstCall.ackOrdinal };
  const supplemental = await observe({ ...missing, firstRendererCall: firstCall, notesAwait }, fail, { realExit: true });
  assert.deepEqual([supplemental.grade, supplemental.widget, supplemental.firstRendererCall, supplemental.notesAwait],
    ['PARTIAL', 'MISSING', firstCall, notesAwait]);
  for (const change of [{ request: 9 }, { ackOrdinal: 2 }, { state: 'REJECTED' }, { rawText: 'fixture-secret' }]) {
    const bad = await observe({ ...missing, firstRendererCall: firstCall, notesAwait: { ...notesAwait, ...change } });
    assert.deepEqual([bad.grade, bad.widget, bad.notesAwait], ['PARTIAL', 'MISSING', { state: 'UNOBSERVED' }]);
    assert.doesNotMatch(JSON.stringify(bad), /fixture-secret|rawText/);
  }
  const duplicate = { ...firstCall, state: 'AMBIGUOUS_ACK', callbacks: 2, ackOrdinal: 2 };
  assert.deepEqual((await observe({ ...missing, ackCount: 2, firstRendererCall: duplicate })).firstRendererCall, duplicate);
  const ambiguousCall = { state: 'AMBIGUOUS_ACK', callbacks: 2, frame: query.frame, bundle: query.bundle };
  const double = { ...missing, ackCount: 2, firstRendererCall: { ...duplicate, ackOrdinal: 1 },
    awaitSetup: 'BOUND', awaitCheck: 'CHECKED', notesAwait: { ...notesAwait, state: 'RESOLVED_STALE' },
    saveSequence: { snapshots: 2, ordinary: true, overlap: 'OBSERVED', auto: 'SAVED', order: 'REVERSE',
      rows: [{ request: 4, ackOrdinal: 1, settlement: 'RESOLVED_STALE', dirty: false, duringAuto: true,
        source: 'COMMENT_SAVE_SCENE_FIRST', note: 'MATCH', installed: 'UNOBSERVED' },
      { request: 5, ackOrdinal: 2, settlement: 'RESOLVED_FRESH', dirty: false, duringAuto: true,
        source: 'MATCH', note: 'MATCH', installed: 'MATCH' }] } };
  const joined = await observe(double);
  assert.deepEqual(joined.saveSequence, double.saveSequence);
  const stale = await observe({ ...double, saveSequence: { ...double.saveSequence, ordinary: false, overlap: 'UNKNOWN' } });
  assert.deepEqual([stale.grade, stale.widget, stale.firstRendererCall.state, stale.saveSequence.overlap],
    ['PARTIAL', 'MISSING', 'AMBIGUOUS_ACK', 'UNKNOWN']);
  assert.deepEqual([joined.grade, joined.widget, joined.firstRendererCall.state], ['PARTIAL', 'MISSING', 'AMBIGUOUS_ACK']);
  // Only one ordinary and one distinct non-ordinary snapshot can prove overlap.
  const [firstRow, secondRow] = double.saveSequence.rows;
  for (const change of [{ snapshots: 1 }, { snapshots: 0 }, { snapshots: 3 }, { snapshots: undefined },
    { ordinary: false }, { auto: 'UNKNOWN' }, { rows: [firstRow] }, { rows: [firstRow, firstRow] },
    { rows: [firstRow, { ...secondRow, duringAuto: null }] }]) {
    const refused = await observe({ ...double, saveSequence: { ...double.saveSequence, ...change } });
    assert.equal(refused.saveSequence, undefined);
    assert.deepEqual([refused.grade, refused.widget, refused.firstRendererCall, refused.notesAwait],
      ['PARTIAL', 'MISSING', joined.firstRendererCall, joined.notesAwait]);
  }
  const single = { ...double.saveSequence, snapshots: 1, overlap: 'UNKNOWN' };
  assert.deepEqual((await observe({ ...double, saveSequence: single })).saveSequence, single);
  for (const delta of [{ request: 4 }, { ackOrdinal: 1 }, { settlement: 'LATE' }, { rawText: 'fixture-secret' }]) {
    const rows = structuredClone(double.saveSequence.rows);
    Object.assign(rows[1], delta);
    const dropped = await observe({ ...double, saveSequence: { ...double.saveSequence, rows } });
    assert.equal(dropped.saveSequence, undefined);
    assert.doesNotMatch(JSON.stringify(dropped), /rawText|fixture-secret/);
  }
  for (const [awaitSetup, awaitCheck] of [['MOVED', 'NOT_ARMED'], ['BOUND', 'NO_EVENT'], ['BOUND', 'TARGET_MOVED']]) {
    const refusal = await observe({ ...missing, firstRendererCall: firstCall, notesAwait: { state: 'UNOBSERVED' },
      awaitSetup, awaitCheck });
    assert.deepEqual([refusal.awaitSetup, refusal.awaitCheck, refusal.notesAwait.state], [awaitSetup, awaitCheck, 'UNOBSERVED']);
  }
  assert.equal((await observe({ ...double, physical: { ...row.physical, authority: false } })).saveSequence, undefined);
  assert.equal((await observe({ ...double, awaitSetup: 'MOVED' })).notesAwait.state, 'UNOBSERVED');
  const withAttributedAwait = await observe({ ...missing, ackCount: 2, firstRendererCall: duplicate,
    notesAwait: { ...notesAwait, state: 'RESOLVED_STALE', ackOrdinal: 2 } });
  assert.deepEqual(withAttributedAwait.notesAwait, { ...notesAwait, state: 'RESOLVED_STALE', ackOrdinal: 2 });
  const withoutAttribution = await observe({ ...missing, ackCount: 2, firstRendererCall: ambiguousCall, notesAwait }, fail, { realExit: true });
  assert.deepEqual([withoutAttribution.grade, withoutAttribution.widget, withoutAttribution.firstRendererCall, withoutAttribution.notesAwait],
    ['PARTIAL', 'MISSING', ambiguousCall, { state: 'UNOBSERVED' }]);
  for (const [delta, state] of [[{ frame: sha(9) }, 'FOREIGN'], [{ rawText: 'fixture-secret' }, 'UNAVAILABLE']]) {
    const dropped = await observe({ ...missing, firstRendererCall: { ...firstCall, ...delta } });
    assert.deepEqual(dropped.firstRendererCall, { state });
    assert.doesNotMatch(JSON.stringify(dropped), /rawText|fixture-secret/);
  }
  for (const [changed, result] of [
    [{ ...decoration, count: 0, matchesExpected: false }, 'OBSERVED'],
    [{ ...decoration, frame: sha(9) }, 'FOREIGN'],
    [{ ...decoration, bundle: sha(9) }, 'FOREIGN'],
    [{ state: 'FOREIGN' }, 'FOREIGN'],
    [{ state: 'UNAVAILABLE' }, 'UNAVAILABLE'],
    [{ ...decoration, count: 0 }, 'UNAVAILABLE'],
    [{ ...decoration, rawText: 'fixture-secret' }, 'UNAVAILABLE'],
  ]) {
    const receipt = await observe({ ...missing, ownedDecoration: changed });
    assert.equal(receipt.ownedDecoration.state, result);
    assert.equal(receipt.grade, 'PARTIAL');
    assert.doesNotMatch(JSON.stringify(receipt), /fixture-secret|rawText/);
  }
  for (const ackCount of [0, 2]) {
    assert.equal((await observe({ ...missing, ackCount })).ownedDecoration.state, 'UNAVAILABLE');
  }
  const ambiguous = await observe({ ...missing, ackCount: 2, ownedDecoration: { ...decoration, ackState: 'AMBIGUOUS' } });
  assert.deepEqual([ambiguous.ownedDecoration.state, ambiguous.ownedDecoration.ackState,
    ambiguous.grade, ambiguous.query.state, ambiguous.widget], ['OBSERVED', 'AMBIGUOUS', 'PARTIAL', 'UNAVAILABLE', 'MISSING']);
  const noAuthority = await observe({ ...missing, physical: { ...row.physical, authority: false } });
  assert.equal(noAuthority.ownedDecoration.matchesExpected, null);
  assert.equal((await observe(missing, fail, { prefixOnly: true })).ownedDecoration.state, 'UNAVAILABLE');
  assert.equal((await observe(missing, fail, { prefixQuery: { state: 'UNAVAILABLE' } })).ownedDecoration.state, 'UNAVAILABLE');
  const noReply = { ...query, state: 'NO_REPLY', reply: null, accept: null };
  assert.equal((await observe({ ...missing, query: noReply })).ownedDecoration.state, 'OBSERVED');
  const shown = { ...decoration, buttons: 1, expectedButton: true, onScreen: true };
  const visible = await observe({ ...missing, widget: 'EXPECTED', onScreen: true, ownedDecoration: shown });
  assert.deepEqual([visible.grade, visible.query.state, visible.ownedDecoration], ['PARTIAL', 'UNAVAILABLE', shown]);

  const bounded = await observe({ ...row, leaked: '/private/fixture', query: { ...row.query, rawText: 'private text' } });
  assert.doesNotMatch(JSON.stringify(bounded), /private|rawText|leaked/);
});

test('MAC-16 starts the original widget read before physical diagnostics and preserves its first error', async () => {
  const { mac16ObserveSaveWindow } = await import('./support/packaged-scene-review-docx.mjs');
  const error = Error('widget-missing');
  const calls = [], samples = [];
  const observed = { physical: {} };
  const observer = {
    snapshot() { calls.push('capture'); return { state: 'NO_REPLY' }; },
    finish() { calls.push('finish'); return { state: 'NO_ACCEPT' }; },
  };
  await assert.rejects(mac16ObserveSaveWindow(observed, observer, {
    async save() { calls.push('save'); return 'saved-transaction'; },
    async widget() { calls.push('widget'); throw error; },
    async physical(durable) { calls.push('physical'); assert.equal(durable, 'saved-transaction'); throw Error('diagnostic read'); },
    firstFailure(value) { assert.equal(value, error); calls.push('first-error'); },
    emit(phase, value) { samples.push([phase, structuredClone(value)]); },
  }), e => e === error);
  assert.deepEqual(calls, ['save', 'widget', 'physical', 'capture', 'first-error', 'finish']);
  assert.deepEqual(samples.map(([phase]) => phase), ['mac16-post-save-capture', 'mac16-post-save']);
  assert.equal(samples[0][1].query.state, 'NO_REPLY');
  assert.equal(samples[1][1].physical.readFailed, true);
  assert.equal(samples[1][1].query.state, 'NO_ACCEPT');
});

// Exercise the real Notes listeners and publication code. Keep only the DOM,
// transport and rich-text host synthetic, with independently settled requests.
function notesWorkspaceFixture() {
  const vm = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/editor.js'), 'utf8');
  function section(start, end) {
    const from = source.indexOf(start), to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from, start);
    return source.slice(from, to);
  }
  class Element {
    dataset = {};
    children = [];
    attributes = {};
    listeners = {};
    classList = { add() {}, remove() {}, toggle() {} };
    hidden = false;
    value = '';
    addEventListener(name, callback) { (this.listeners[name] ??= []).push(callback); }
    emit(name, event = {}) {
      for (const listener of this.listeners[name] || []) {
        listener(event);
        if (event.stopped) break;
      }
    }
    querySelector(selector) { return selector === '.notes-capture__footer' ? footer : null; }
    showModal() { this.open = true; }
    close() { this.open = false; this.emit('close'); }
    remove() { document.body.children = document.body.children.filter(node => node !== this); }
    closest(selector) { return selector === '[data-note-id]' && this.dataset.noteId ? this : null; }
    setAttribute(key, value) { this.attributes[key] = value; if (key === 'hidden') this.hidden = true; }
    removeAttribute(key) { delete this.attributes[key]; if (key === 'hidden') this.hidden = false; }
    set innerHTML(value) { assert.equal(value, ''); this.onClear?.(); this.children = []; }
    appendChild(child) { this.children.push(child); }
    append(...children) { this.children.push(...children); }
    before() {}
    focus() { document.activeElement = this; }
  }
  const footer = new Element();
  const document = { body: new Element(), createElement: tag => Object.assign(new Element(), { tag }) };
  const window = new Element();
  const ui = Object.fromEntries([
    'notesWorkspace', 'notesListElement', 'notesLeftListElement', 'notesStatusElement', 'notesDetailEmpty',
    'notesDetailContent', 'notesDetailMeta', 'notesDetailBody', 'notesDetailTitle', 'notesSaveButton',
    'notesAttachSceneButton', 'notesConvertSceneButton', 'notesDeleteButton', 'notesRestoreButton',
    'notesCaptureForm', 'notesCaptureTitle', 'notesCaptureBody', 'editorPanel', 'mainContent', 'emptyState', 'metaPanel', 'projectSearchWorkspace',
  ].map(name => [name, new Element()]));
  ui.notesWorkspace.hidden = true;
  const queries = [], commands = [];
  const queryId = 'query.projectNotes';
  const actions = { NOTES_CREATE: 'cmd.project.notes.create', NOTES_DELETE: 'cmd.project.notes.delete', NOTES_UPDATE: 'cmd.project.notes.update',
    NOTES_ATTACH_SCENE: 'cmd.project.notes.attachToScene', NOTES_RESTORE: 'cmd.project.notes.restore' };
  let status, body, editable, change;
  window.electronAPI = {
    onStatusUpdate(listener) { status = listener; },
    invokeWorkspaceQueryBridge(request) {
      assert.equal(request.queryId, queryId);
      const pending = Promise.withResolvers();
      queries.push({ ...pending, payload: request.payload });
      return pending.promise;
    },
  };
  const context = vm.createContext({
    openDocumentStories() {}, projectLibraryState: { entries: [] },
    ...ui, window, document, Element, HTMLElement: Element, currentProjectId: 'book', currentDocumentId: 'scene',
    currentDocumentKind: 'scene', isTiptapMode: true, getTiptapSelectionOffsets: () => ({ end: 82 }),
    hideManualMapPlanWorkspace() {}, hideWriterHomeSurface() {}, hideAuthoringSurfacesSurface() {},
    requestAnimationFrame: callback => callback(), currentLeftTab: 'project', leftTabButtons: [],
    treeContainer: null, outlineListElement: null, searchResultsElement: null, leftSearchPanel: null,
    leftRailProjectControls: null, leftRailSummary: null, projectSearchFocusFrame: null,
    noteFullEnvironmentFormChanged() {}, syncVisibleAuthoringSurfacesSurface() {}, updateStatusText() {},
    createManuscriptBodyEditor(host, options) {
      change = options.onChange;
      return { getJSON: () => body, setDocument(value) { body = value; }, setEditable(value) { editable = value; } };
    },
    NOTES_WORKSPACE_QUERY_ID: queryId, WORKSPACE_QUERY_ID_SET: new Set([queryId]),
    EXTRA_COMMAND_IDS: actions, refreshManuscriptNoteReferences() {},
    dispatchUiCommand(id, payload, options) {
      const pending = Promise.withResolvers();
      commands.push({ ...pending, id, payload: structuredClone(payload), isCurrent: options?.isCurrentPresentation });
      return pending.promise;
    },
  });
  vm.runInContext([
    section('let notesWorkspaceState =', 'let currentRightTab ='),
    section('let atlasReaderDisclosureDraft =', 'let atlasAuthorDecisionDraft ='),
    section('async function invokeWorkspaceQueryBridge(', 'async function invokeSaveLifecycleSignalBridge('),
    section('function normalizeNotesWorkspaceReadModel(', 'function openDocumentStories('),
    section('function manuscriptMutationBinding(', 'function captureManuscriptSaveOwner('),
    section('async function saveManuscriptNote(', 'function showProjectSearchWorkspace('),
    section('function hideProjectSearchWorkspace()', 'function dismissProjectSearchOnEscape('),
    section('async function runNotesMutation(', 'async function convertSelectedNoteToScene('),
    section('function applyLeftTab(', 'function ensureCommandsOpenerInRightInspectorSurface('),
    section('if (notesCaptureForm) {', 'projectLibraryCloseButtons.forEach('),
    section('window.electronAPI.onStatusUpdate((status)', 'window.electronAPI.onSetDirty('),
  ].join('\n'), context);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  return {
    ...ui, commands, queries, tick, document,
    capture: () => [ui.notesCaptureTitle.value, ui.notesCaptureBody.value],
    typeCapture(title, body) {
      for (const [field, value] of [[ui.notesCaptureTitle, title], [ui.notesCaptureBody, body]]) {
        if (value === undefined) continue;
        field.value = value;
        field.emit('input', { target: field });
      }
    },
    submitCapture(key) {
      let prevented = 0;
      const event = { preventDefault() { prevented++; }, key: 'Enter', [key]: true };
      if (key) ui.notesCaptureBody.emit('keydown', event);
      else ui.notesCaptureForm.emit('submit', event);
      assert.equal(prevented, 1);
    },
    unload() {
      const event = { preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
      window.emit('beforeunload', event);
      if (event.prevented) { assert.equal(event.returnValue, false); assert.ok(event.stopped); }
      return Boolean(event.prevented);
    },
    evaluate: code => vm.runInContext(code, context),
    state: () => vm.runInContext('notesWorkspaceState', context),
    open(noteId) { window.emit('yalken:manuscript-note-open', { detail: { noteId, projectId: context.currentProjectId } }); },
    list() { context.applyLeftTab('notes'); },
    close() { context.hideNotesWorkspace(); },
    published() { status({ type: 'manuscript-notes-published', projectId: context.currentProjectId }); },
    project(id, fromEditor = false) {
      // Both tree and text publication can change the active book.
      const assignments = [...source.matchAll(/currentProjectId = nextProjectId;[\s\S]*?(?=\s+invalidateAtlasSemanticDiffForProjectChange\(\);)/g)];
      assert.equal(assignments.length, 2);
      context.nextProjectId = id;
      vm.runInContext(assignments[Number(fromEditor)][0], context);
    },
    async answer(index, result) { queries[index].resolve(result); await tick(); },
    pick(id) {
      const target = ui.notesListElement.children.find(item => item.dataset.noteId === id);
      assert.ok(target);
      ui.notesListElement.emit('click', { target });
    },
    selected: () => ui.notesListElement.children.filter(item => item.attributes['aria-pressed'] === 'true').map(item => item.dataset.noteId),
    manuscript: () => ({ body, editable }),
    draftHash: () => vm.runInContext('manuscriptDrafts.get(manuscriptBodyIdentity)?.baselineHash', context),
    writeManuscript(value) { body = value; change(value); },
    fields: () => [ui.notesDetailTitle.value, ui.notesDetailBody.value],
    edit(title, text) {
      ui.notesDetailTitle.value = title;
      ui.notesDetailTitle.emit('input');
      ui.notesDetailBody.value = text;
      ui.notesDetailBody.emit('input');
    },
    save() { ui.notesSaveButton.emit('click'); },
  };
}

const noteScene = 'x'.repeat(90);
const noteSceneHash = require('node:crypto').createHash('sha256').update(noteScene).digest('hex');

function noteCard(id, body, manuscript = true) {
  const note = { id, title: 'Title ' + id, body, scope: manuscript ? 'manuscript' : 'inbox', contentHash: 'hash-' + body };
  if (manuscript) {
    note.manuscript = require('../src/core/word-manuscript-notes-v1.cjs').bindManuscriptPayload({
      sceneId: 'scene', offsetUtf16: 82, sceneContent: noteScene, kind: 'footnote',
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] },
    });
  }
  return note;
}

function notesReply(revision, notes, projectId = 'book') {
  return { ok: true, projectId, state: 'ready', notes, documentHash: revision,
    notesSourceSha256: require('node:crypto').createHash('sha256').update('raw-' + revision).digest('hex'),
    manuscriptAuthoring: { projectId, available: true, subjectId: 'scene:session', sceneId: 'scene',
      sourceTextSha256: noteSceneHash, expectedSceneSha256: noteSceneHash } };
}

test('Notes opens only the addressed reference and leaves a missing target unselected', async () => {
  const a = noteCard('anchor', 'A'), b = noteCard('inbox', 'B', false);
  for (const notes of [[b, a], [a, b], [b, { ...a, deleted: true }]]) {
    const f = notesWorkspaceFixture();
    f.open(a.id);
    await f.answer(0, notesReply('revision', notes));
    assert.deepEqual(f.selected(), [a.id]);
    assert.deepEqual(f.manuscript(), { body: a.manuscript.body, editable: !notes.find(n => n.id === a.id).deleted });
    assert.equal(f.notesSaveButton.disabled, Boolean(notes.find(n => n.id === a.id).deleted));
  }
  const f = notesWorkspaceFixture();
  f.list();
  await f.answer(0, notesReply('initial', [b, a]));
  assert.deepEqual(f.selected(), [b.id]);
  f.open(a.id);
  assert.equal(f.notesDetailContent.hidden, true);
  f.notesDeleteButton.emit('click');
  assert.equal(f.commands.length, 0);
  f.published();
  await f.answer(2, notesReply('latest', [b]));
  assert.deepEqual(f.selected(), []);
  assert.equal(f.state().selectedId, '');
  assert.equal(f.notesDetailContent.hidden, true);
  assert.match(f.notesStatusElement.textContent, /недоступн/i);
  f.save();
  f.notesDeleteButton.emit('click');
  assert.equal(f.commands.length, 0);
  await f.answer(1, notesReply('previous', [a, b]));
  assert.deepEqual(f.selected(), []);
  f.pick(b.id);
  assert.deepEqual(f.fields(), [b.title, b.body]);
  f.edit('', 'chosen');
  f.save();
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0].id, 'cmd.project.notes.update');
  assert.deepEqual(f.commands[0].payload, { projectId: 'book', noteId: b.id, title: '', body: 'chosen',
    expectedNotesSourceSha256: notesReply('latest', []).notesSourceSha256 });
});

test('Notes rejects superseded openings, including failures, without reverting the active card', async () => {
  const a = noteCard('one', 'A'), b = noteCard('two', 'B2'), old = noteCard('two', 'B1');
  for (const early of [false, true]) {
    const f = notesWorkspaceFixture();
    f.open(a.id);
    f.close();
    f.open(b.id);
    if (early) {
      await f.answer(0, notesReply('old', [a, old]));
      assert.equal(f.notesDetailContent.hidden, true);
    }
    await f.answer(1, notesReply('new', [a, b]));
    assert.deepEqual(f.manuscript().body, b.manuscript.body);
    const draft = { text: 'unsaved' };
    f.writeManuscript(draft);
    if (!early) await f.answer(0, notesReply('old', [a, old]));
    assert.deepEqual(f.selected(), [b.id]);
    assert.equal(f.state().documentHash, 'new');
    assert.equal(f.state().notes[1].contentHash, b.contentHash);
    assert.deepEqual(f.manuscript().body, draft);
  }
  const n = noteCard('ordinary', 'B', false);
  const failed = { ok: false, code: 'E_NOTES_PROJECT_BINDING_INVALID' };
  const f = notesWorkspaceFixture();
  f.open(a.id); f.close(); f.open(a.id);
  await f.answer(1, notesReply('new', [a, n]));
  f.pick(n.id); f.edit('local', 'local body');
  await f.answer(0, failed);
  assert.equal(f.state().state, 'ready');
  assert.deepEqual(f.selected(), [n.id]);
  assert.deepEqual(f.fields(), ['local', 'local body']);
  f.published();
  await f.answer(2, failed);
  assert.equal(f.state().state, 'unavailable');
  assert.equal(f.notesDetailContent.hidden, true);
  f.save();
  assert.equal(f.commands.length, 0);
  f.list();
  await f.answer(3, notesReply('fresh', [n]));
  assert.deepEqual(f.fields(), ['local', 'local body']);
});

test('Notes keeps ordinary fields through publication, project changes and a conflicting revision', async () => {
  const a = noteCard('anchor', 'A'), n = noteCard('ordinary', 'saved', false);
  const f = notesWorkspaceFixture();
  f.open(a.id);
  f.published();
  await f.answer(1, notesReply('current', [a, n]));
  f.pick(n.id); f.edit('', 'working');
  f.published();
  assert.deepEqual(f.fields(), ['', 'working']);
  await f.answer(2, notesReply('next', [a, n]));
  await f.answer(0, notesReply('older', [a, n]));
  assert.deepEqual(f.fields(), ['', 'working']);
  assert.deepEqual(f.selected(), [n.id]);
  assert.equal(f.state().documentHash, 'next');
  f.published();
  f.project('other'); f.list();
  await f.answer(4, notesReply('other-doc', [noteCard(n.id, 'other book', false)], 'other'));
  await f.answer(3, notesReply('delayed', [a, n]));
  assert.deepEqual(f.fields(), [n.title, 'other book']);
  f.project('book', true); f.open(a.id);
  await f.answer(5, notesReply('returned', [a, { ...n, title: 'changed elsewhere' }]));
  f.pick(n.id);
  assert.deepEqual(f.fields(), ['', 'working']);
  f.save();
  assert.equal(f.commands.length, 0);
});

test('Notes invalidates the first opening across a round trip to a different project', async () => {
  const f = notesWorkspaceFixture();
  const a = noteCard('target', 'A');
  f.open(a.id);
  f.project('different');
  f.project('book', true);
  await f.answer(0, notesReply('superseded', [a]));
  assert.equal(f.notesDetailContent.hidden, true);
  assert.deepEqual(f.selected(), []);
  f.open(a.id);
  await f.answer(1, notesReply('foreign', [a], 'different'));
  assert.equal(f.notesDetailContent.hidden, true);
  f.notesDeleteButton.emit('click');
  assert.equal(f.commands.length, 0);
  f.close();
  f.list();
  await f.answer(2, notesReply('current', [noteCard('first', 'ordinary', false), a]));
  assert.deepEqual(f.selected(), ['first']);
});

test('Notes never falls through to another record on a missing target or a rejected refresh', async () => {
  const b = noteCard('neighbor', 'B', false);
  const f = notesWorkspaceFixture();
  f.open('missing');
  await f.answer(0, notesReply('initial', [b]));
  assert.deepEqual(f.selected(), []);
  f.published();
  await f.answer(1, notesReply('updated', [b]));
  assert.deepEqual(f.selected(), []);
  f.save();
  f.notesDeleteButton.emit('click');
  assert.equal(f.commands.length, 0);
  f.pick(b.id);
  f.edit('local', 'mine');
  f.published();
  f.published();
  await f.answer(3, notesReply('newest', [b]));
  f.queries[2].reject(new Error('superseded'));
  await f.tick();
  assert.equal(f.state().state, 'ready');
  assert.deepEqual(f.fields(), ['local', 'mine']);
  f.published();
  f.queries[4].reject(new Error('unavailable'));
  await f.tick();
  assert.equal(f.state().state, 'unavailable');
  assert.equal(f.notesDetailContent.hidden, true);
  f.save();
  assert.equal(f.commands.length, 0);
});

test('Ordinary Notes protects a manual return during Update after selecting a neighbor', async () => {
  const b = noteCard('B', 'B0', false), s = noteCard('S', 'S0', false);
  for (const outcome of ['accepted', 'refused', 'unknown']) {
    const f = notesWorkspaceFixture();
    f.list();
    await f.answer(0, notesReply('initial', [b, s]));
    f.edit(b.title, 'B1'); f.save();
    assert.equal(f.commands.length, 1);
    f.edit(b.title, b.body);
    f.pick(s.id);
    assert.ok(f.unload());
    const saved = { ...b, body: 'B1' };
    f.commands[0].resolve(outcome === 'accepted' ? { value: { ok: true, note: saved } }
      : outcome === 'refused' ? { ok: false, error: { code: 'E_NOTES_PROJECT_BINDING_INVALID',
        reason: 'NOTES_PROJECT_BINDING_INVALID', op: 'cmd.project.notes.update' } } : null);
    await f.tick();
    assert.equal(f.evaluate('notesMutationPending'), 0);
    assert.deepEqual(f.selected(), ['S']);
    assert.deepEqual(f.fields(), [s.title, s.body]);
    assert.equal(f.queries.length, 1);
    assert.equal(f.unload(), outcome !== 'refused', outcome);
    f.published();
    await f.answer(1, notesReply('checked', [outcome === 'accepted' ? saved : b, s]));
    assert.equal(f.unload(), outcome === 'accepted');
    f.pick(b.id);
    assert.deepEqual(f.fields(), [b.title, b.body]);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes leaves a clean card free to close without writing', async () => {
  const f = notesWorkspaceFixture(), b = noteCard('B', 'B0', false);
  f.list();
  await f.answer(0, notesReply('initial', [b]));
  f.edit(b.title, 'B1'); f.edit(b.title, b.body);
  assert.equal(f.unload(), false);
  assert.equal(f.commands.length, 0);
});


async function ordinaryList() {
  const b = noteCard('B', 'B0', false), s = noteCard('S', 'S0', false);
  const f = notesWorkspaceFixture();
  f.list();
  await f.answer(0, notesReply('initial', [b, s]));
  return { f, b, s };
}

function ordinaryDecision(f, id, owner = 'Текущая книга') {
  const button = f.notesCaptureForm.children.find(el => el.type === 'button');
  assert.ok(button && !button.hidden);
  button.emit('click');
  const [dialog] = f.document.body.children;
  const select = dialog.children.find(el => el.tag === 'select');
  const [cancel, discard, restore] = dialog.children.at(-1).children;
  assert.equal(f.document.activeElement, cancel);
  assert.ok(select.children[0].disabled && select.children[0].selected && discard.disabled);
  const options = select.children.slice(1);
  assert.ok(options.every(el => !/Title |B0|B1|B2|S1|Встреча|Набросок/.test(el.textContent)));
  select.selectedIndex = select.children.findIndex(el =>
    el.textContent.includes(owner) && el.textContent.includes('заметка ' + id));
  assert.ok(select.selectedIndex > 0);
  select.emit('change');
  assert.equal(restore.disabled, true);
  return { cancel, discard, dialog };
}

async function hiddenOrdinaryUpdate({ reread = false, changeTitle = false, unknown = false } = {}) {
  const { f, b, s } = await ordinaryList();
  const saved = { ...b, title: changeTitle ? 'T1' : b.title, body: 'B1' };
  const draft = [changeTitle ? '' : b.title, 'B2'];
  f.edit(saved.title, saved.body);
  f.save();
  f.edit(...draft);
  f.pick('S');
  f.commands[0].resolve(unknown ? null : { value: { ok: true, note: saved } });
  await f.tick();
  assert.deepEqual(f.fields(), [s.title, s.body]);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 1);
  const read = async (row = saved) => {
    f.published();
    await f.answer(1, notesReply('settled', [row, s]));
  };
  if (reread) await read();
  f.pick('B');
  assert.deepEqual(f.fields(), draft);
  return { f, b, s, saved, read };
}

test('Ordinary Notes retains a manual return after the hidden acknowledgement was read back', async () => {
  const { f, b } = await hiddenOrdinaryUpdate({ reread: true });
  f.edit(b.title, b.body);
  assert.ok(f.unload());
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
});

test('Ordinary Notes protects a manual return before the hidden acknowledgement was read back', async () => {
  const { f, b, saved, s } = await hiddenOrdinaryUpdate();
  f.edit(b.title, b.body);
  assert.ok(f.unload());
  assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
  f.close(); f.list();
  await f.answer(1, notesReply('settled', [saved, s]));
  assert.deepEqual(f.fields(), [b.title, b.body]);
  assert.ok(f.unload());
  assert.equal(f.notesSaveButton.disabled, false);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
});

test('Ordinary Notes shows the exact acknowledged pair on reselection and releases a clean draft', async () => {
  const { f, s, saved, read } = await hiddenOrdinaryUpdate({ changeTitle: true });
  f.edit(saved.title, saved.body);
  f.pick('S');
  assert.deepEqual(f.fields(), [s.title, s.body]);
  f.pick('B');
  assert.deepEqual(f.fields(), [saved.title, saved.body]);
  await read();
  assert.deepEqual(f.fields(), [saved.title, saved.body]);
  assert.equal(f.unload(), false);
  assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 0);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
});


test('Ordinary Notes retires an acknowledgement only on a later source-bound read of that row', async () => {
  for (const kind of ['older', 'unbound', 'missing', 'deleted', 'fresh']) {
    const { f, b, s } = await ordinaryList();
    const saved = { ...b, title: 'T1', body: 'B1' };
    const external = { ...b, title: 'T3', body: 'B3' };
    f.edit(saved.title, saved.body); f.save();
    f.edit('', 'B2'); f.pick('S');
    if (kind === 'older') f.published();
    f.commands[0].resolve({ value: { ok: true, note: saved } });
    await f.tick();
    if (kind !== 'older') f.published();
    const rows = kind === 'missing' ? [s] : [{ ...external, deleted: kind === 'deleted' }, s];
    const reply = notesReply('changed', rows);
    if (kind === 'unbound') delete reply.notesSourceSha256;
    await f.answer(1, reply);
    if (kind === 'deleted' || kind === 'missing') {
      assert.deepEqual(f.fields(), [s.title, s.body]);
      assert.ok(f.unload());
      f.published();
      await f.answer(2, notesReply('back', [external, s]));
    }
    f.pick('B');
    assert.deepEqual(f.fields(), ['', 'B2']);
    const stale = kind === 'older' || kind === 'unbound';
    f.edit(external.title, external.body);
    assert.equal(f.unload(), stale, kind);
    if (stale) {
      f.save();
      f.published();
      await f.answer(2, notesReply('checked', [external, s]));
    }
    f.edit('', 'B2');
    assert.ok(f.unload(), kind);
    f.edit(external.title, external.body);
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes keeps the competing title and body protected until both match the new source', async () => {
  for (const [title, body] of [['T1', 'B1'], ['T3', 'B1'], ['T1', 'B3'], ['T3', 'B3']]) {
    const { f, b, s, read } = await hiddenOrdinaryUpdate({ changeTitle: true });
    const external = { ...b, title: 'T3', body: 'B3' };
    await read(external);
    f.edit(title, body);
    const dirty = title !== external.title || body !== external.body;
    assert.equal(f.unload(), dirty);
    assert.equal(f.notesSaveButton.disabled, dirty);
    if (dirty) f.save();
    f.close(); f.list();
    await f.answer(2, notesReply('seen-again', [external, s]));
    assert.deepEqual(f.fields(), [title, body]);
    assert.equal(f.unload(), dirty);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes keeps the hidden baseline through retyping, a separate draft and a targeted discard', async () => {
  for (const unknown of [false, true]) {
    const { f, b, s, saved, read } = await hiddenOrdinaryUpdate({ changeTitle: true, unknown });
    f.edit(saved.title, saved.body);
    assert.equal(f.unload(), unknown);
    f.save();
    f.edit(b.title, b.body);
    assert.ok(f.unload());
    const stale = ordinaryDecision(f, 'B');
    f.edit('', 'B2');
    f.edit(b.title, b.body);
    stale.discard.emit('click');
    assert.ok(f.unload());
    f.pick('S'); f.edit(s.title, 'S1'); f.pick('B');
    assert.deepEqual(f.fields(), [b.title, b.body]);
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 2);
    ordinaryDecision(f, 'B').discard.emit('click');
    assert.deepEqual(f.fields(), unknown ? [b.title, b.body] : [saved.title, saved.body]);
    assert.ok(f.unload());
    await read();
    f.pick('S');
    assert.deepEqual(f.fields(), [s.title, 'S1']);
    f.edit(s.title, s.body);
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes keeps the confirmed fields out of another book with the same note ID', async () => {
  const { f, b, saved } = await hiddenOrdinaryUpdate({ changeTitle: true });
  f.edit(saved.title, saved.body);
  f.project('other'); f.list();
  const other = { ...b, title: 'Other', body: 'Other body' };
  await f.answer(1, notesReply('other', [other], 'other'));
  assert.deepEqual(f.fields(), [other.title, other.body]);
  f.edit('', 'Other draft');
  f.project('book', true); f.list();
  await f.answer(2, notesReply('home', [saved]));
  assert.deepEqual(f.fields(), [saved.title, saved.body]);
  assert.ok(f.unload());
  f.project('other'); f.list();
  await f.answer(3, notesReply('other', [other], 'other'));
  assert.deepEqual(f.fields(), ['', 'Other draft']);
  f.edit(other.title, other.body);
  assert.equal(f.unload(), false);
  assert.equal(f.commands.length, 1);
});

test('Ordinary Notes distinguishes the displayed edit from an earlier confirmed pair', async () => {
  const { f, b, s, saved, read } = await hiddenOrdinaryUpdate({ changeTitle: true });
  const checkDraft = () => {
    assert.match(f.notesStatusElement.textContent, /не сохранена/i);
    assert.doesNotMatch(f.notesStatusElement.textContent, /заметка сохранена/i);
    assert.ok(f.unload());
    assert.ok(f.notesSaveButton.disabled);
  };
  checkDraft();
  f.edit(b.title, b.body);
  checkDraft();
  f.pick('S');
  assert.deepEqual(f.fields(), [s.title, s.body]);
  assert.doesNotMatch(f.notesStatusElement.textContent, /сохранена/i);
  f.pick('B');
  checkDraft();
  f.edit(saved.title, saved.body);
  assert.match(f.notesStatusElement.textContent, /заметка сохранена/i);
  assert.equal(f.unload(), false);
  f.edit(saved.title, b.body);
  checkDraft();
  await read();
  assert.deepEqual(f.fields(), [saved.title, b.body]);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
});

test('Ordinary Notes compares a continuing hidden composition with each fresh row after acknowledgement', async () => {
  for (const sequence of [['B3'], ['B2', 'B3'], ['B2', 'B3', 'B2']]) {
    const { f, b, s } = await hiddenOrdinaryUpdate();
    const field = f.notesDetailBody;
    const type = value => {
      field.value = value;
      field.emit('input', { target: field, isComposing: true });
    };
    field.emit('compositionstart');
    type('B2x');
    for (const body of sequence) {
      f.published();
      await f.answer(f.queries.length - 1, notesReply('fresh-' + f.queries.length, [{ ...b, body }, s]));
    }
    f.pick('S');
    type('B2');
    const changed = sequence.at(-1) !== 'B2';
    assert.deepEqual(f.fields(), [s.title, s.body]);
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), Number(changed), sequence.join(' then '));
    field.emit('compositionend');
    assert.equal(f.unload(), changed);
    assert.deepEqual(f.fields(), [s.title, s.body]);
    f.pick('B');
    assert.deepEqual(f.fields(), [b.title, 'B2']);
    assert.equal(f.unload(), changed);
    if (changed) {
      assert.ok(f.notesSaveButton.disabled);
      f.save();
    }
    assert.equal(f.commands.length, 1);
    assert.equal(f.queries.length, sequence.length + 1);
  }
});

const sourceFieldsRefusal = { ok: false, error: {
  op: 'cmd.project.notes.update', code: 'E_NOTES_SOURCE_FIELDS_UNSAFE', reason: 'NOTES_SOURCE_FIELDS_UNSAFE',
} };

test('Ordinary Notes retains a source refusal with the same draft after rereading the same bytes', async () => {
  const f = notesWorkspaceFixture();
  const raw = 'а'.repeat(511) + '🦊';
  const b = { ...noteCard('B', 'B0', false), title: raw.slice(0, 512) };
  const s = noteCard('S', 'S0', false);
  const list = notesReply('same', [b, s]);
  f.list();
  await f.answer(0, list);
  f.notesDetailBody.value = 'B1';
  f.notesDetailBody.emit('input');
  f.save();
  assert.equal(f.commands[0].id, 'cmd.project.notes.update');
  assert.deepEqual(f.commands[0].payload, { projectId: 'book', noteId: b.id, title: b.title,
    body: 'B1', expectedNotesSourceSha256: list.notesSourceSha256 });
  f.commands[0].resolve(sourceFieldsRefusal);
  await f.tick();
  const warning = f.notesStatusElement.textContent;
  assert.match(warning, /не сохранено.*исходн/i);
  assert.ok(f.unload());
  assert.equal(f.queries.length, 1);
  f.published();
  await f.answer(1, list);
  assert.equal(f.notesStatusElement.textContent, warning);
  assert.deepEqual(f.fields(), [b.title, 'B1']);
  assert.ok(f.unload());
  f.pick('S');
  assert.deepEqual(f.fields(), [s.title, s.body]);
  assert.notEqual(f.notesStatusElement.textContent, warning);
  f.pick('B');
  assert.equal(f.notesStatusElement.textContent, warning);
  f.edit(b.title, 'B2');
  assert.notEqual(f.notesStatusElement.textContent, warning);
  assert.ok(f.unload());
  assert.equal(f.commands.length, 1);
});

test('Ordinary Notes binds a source warning to physical bytes even for identical public notes', async () => {
  for (const conflict of [false, true]) {
    const f = notesWorkspaceFixture();
    const b = noteCard('B', 'B0', false);
    const s = { ...noteCard('S', 'S0', false), title: 'а'.repeat(510) + '🦊' };
    const digest = rows => require('node:crypto').createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    const before = notesReply('same', [b, s]);
    before.notesSourceSha256 = digest([b, { ...s, title: s.title + 'X' }]);
    f.list();
    await f.answer(0, before);
    f.edit(b.title, 'B1');
    f.save();
    f.commands[0].resolve(sourceFieldsRefusal);
    await f.tick();
    const warning = f.notesStatusElement.textContent;
    assert.match(warning, /не сохранено.*исходн/i);
    assert.ok(f.notesSaveButton.disabled);
    const fresh = notesReply(conflict ? 'new' : 'same', [conflict ? { ...b, body: 'B3' } : b, s]);
    fresh.notesSourceSha256 = digest(fresh.notes);
    assert.notEqual(fresh.notesSourceSha256, before.notesSourceSha256);
    f.published();
    await f.answer(1, fresh);
    assert.notEqual(f.notesStatusElement.textContent, warning);
    assert.deepEqual(f.fields(), [b.title, 'B1']);
    assert.equal(f.commands.length, 1);
    assert.equal(f.notesSaveButton.disabled, conflict);
    if (conflict) assert.match(f.notesStatusElement.textContent, /изменилась/);
    assert.ok(f.unload());
    f.save();
    assert.equal(f.commands.length, conflict ? 1 : 2);
    if (!conflict) assert.equal(f.commands[1].payload.expectedNotesSourceSha256, fresh.notesSourceSha256);
  }
});

test('Ordinary Notes keeps a late source refusal off other owners, selections and edits', async () => {
  for (const change of ['book', 'card', 'reselect', 'edit', 'retype', 'replaced', 'loading', 'new-source']) {
    const { f, b, s } = await ordinaryList();
    f.edit(b.title, 'B1');
    f.save();
    if (change === 'book') {
      f.project('other'); f.list();
      await f.answer(1, notesReply('initial', [b, s], 'other'));
    }
    if (change === 'card' || change === 'reselect') f.pick('S');
    if (change === 'reselect') f.pick('B');
    if (change === 'edit' || change === 'retype') f.edit('', 'B2');
    if (change === 'retype') f.edit(b.title, 'B1');
    if (['replaced', 'loading', 'new-source'].includes(change)) f.published();
    if (change === 'replaced') await f.answer(1, notesReply('new', [b, s]));
    const fields = f.fields();
    f.commands[0].resolve(sourceFieldsRefusal);
    await f.tick();
    if (change === 'reselect') {
      assert.deepEqual(f.selected(), ['B']);
      assert.deepEqual(f.fields(), [b.title, 'B1']);
      assert.equal(f.evaluate('notesMutationPending'), 0);
      assert.equal(f.evaluate('ordinaryNoteDrafts.get(ordinaryNoteKey(displayedNote())).refusedSource'), f.state().notesSourceSha256);
      assert.equal(f.notesSaveButton.disabled, true);
      assert.match(f.notesStatusElement.textContent, /не сохранено.*исходн/i);
      f.save();
      assert.equal(f.commands.length, 1);
      assert.match(f.notesStatusElement.textContent, /не сохранено.*исходн/i);
      f.pick('S');
      assert.deepEqual(f.fields(), [s.title, s.body]);
      assert.doesNotMatch(f.notesStatusElement.textContent, /исходн/i);
      assert.equal(f.notesSaveButton.disabled, false);
      f.pick('B');
    } else if (change === 'loading') {
      await f.answer(1, notesReply('initial', [b, s]));
      assert.match(f.notesStatusElement.textContent, /не сохранено.*исходн/i);
      assert.ok(f.notesSaveButton.disabled);
    } else {
      if (change === 'new-source') {
        await f.answer(1, notesReply('new', [b, s]));
        assert.equal(f.notesSaveButton.disabled, false);
      }
      assert.doesNotMatch(f.notesStatusElement.textContent, /исходн|не подтверждено/i);
    }
    assert.deepEqual(f.fields(), fields);
    if (change === 'replaced' || change === 'new-source') {
      assert.equal(f.evaluate('ordinaryNoteDrafts.values().next().value.refusedSource'), undefined);
    }
    if (change === 'card') {
      assert.deepEqual(f.fields(), [s.title, s.body]);
      f.published();
      await f.answer(1, notesReply('initial', [b, s]));
      assert.deepEqual(f.fields(), [s.title, s.body]);
      assert.doesNotMatch(f.notesStatusElement.textContent, /исходн/i);
      f.pick('B');
      assert.deepEqual(f.fields(), [b.title, 'B1']);
      assert.match(f.notesStatusElement.textContent, /не сохранено.*исходн/i);
      assert.ok(f.notesSaveButton.disabled);
    }
    assert.equal(f.commands.length, 1);
    assert.ok(f.unload());
  }
});

test('Ordinary Notes edits one field without submitting the display normalization of the other', async () => {
  for (const newline of ['\r\n', '\r', '\n']) {
    for (const singleLine of [true, false]) {
      const f = notesWorkspaceFixture();
      // Model the value conversions of a text input and a textarea.
      for (const [field, title] of [[f.notesDetailTitle, true], [f.notesDetailBody, false]]) {
        let value = '';
        Object.defineProperty(field, 'value', {
          get: () => value,
          set(text) { value = title ? text.replace(/[\r\n]/g, '') : text.replace(/\r\n?/g, '\n'); },
        });
      }
      const original = 'A' + newline + 'B';
      const b = { ...noteCard('B', singleLine ? 'B0' : original, false), title: singleLine ? original : 'T' };
      const s = noteCard('S', 'S0', false);
      const list = notesReply('initial', [b, s]);
      f.list();
      await f.answer(0, list);
      assert.deepEqual(f.fields(), singleLine ? ['AB', 'B0'] : ['T', 'A\nB']);
      const input = singleLine ? f.notesDetailBody : f.notesDetailTitle;
      input.value = singleLine ? 'B1' : 'T1';
      input.emit('input');
      f.pick('S');
      assert.deepEqual(f.fields(), [s.title, s.body]);
      f.pick('B');
      const fields = singleLine ? { title: original, body: 'B1' } : { title: 'T1', body: original };
      const draft = f.evaluate('ordinaryNoteDrafts.get(ordinaryNoteKey(displayedNote()))');
      assert.deepEqual([draft.title, draft.body], [fields.title, fields.body]);
      f.save();
      assert.equal(f.commands.length, 1);
      assert.deepEqual(f.commands[0].payload, { projectId: 'book', noteId: b.id, ...fields,
        expectedNotesSourceSha256: list.notesSourceSha256 });
      const saved = { ...b, ...fields };
      f.commands[0].resolve({ value: { ok: true, note: saved } });
      await f.tick();
      await f.answer(1, notesReply('new', [saved, s]));
      assert.equal(f.unload(), false);
      assert.deepEqual(f.fields(), singleLine ? ['AB', 'B1'] : ['T1', 'A\nB']);
    }
  }
});

test('Ordinary Notes waits for a new read after an uncertain Update and preserves a manual return', async () => {
  for (const changed of [false, true]) {
    const { f, b, s } = await ordinaryList();
    f.edit(b.title, 'B1'); f.save(); f.edit(b.title, b.body);
    f.published();
    assert.equal(f.evaluate('notesMutationPending'), 1);
    f.commands[0].resolve({ ok: false, error: {
      code: 'E_COMMAND_FAILED', op: 'cmd.project.notes.update', reason: 'COMMAND_BRIDGE_FAILED',
    } });
    await f.tick();
    await f.answer(1, notesReply('older', [b, s]));
    f.save();
    assert.equal(f.commands.length, 1);
    assert.ok(f.unload() && f.notesSaveButton.disabled);
    f.published();
    await f.answer(2, notesReply('checked', [changed ? { ...b, body: 'B1' } : b, s]));
    assert.equal(f.unload(), changed);
    assert.equal(f.notesSaveButton.disabled, changed);
    assert.deepEqual(f.fields(), [b.title, b.body]);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes requires the actual list source after Create and after Update readback', async () => {
  const f = await readyCapture();
  f.submitCapture();
  const created = await acceptedCapture(f);
  await f.answer(1, created);
  f.edit('', 'B1'); f.save();
  assert.equal(f.commands[1].payload.expectedNotesSourceSha256, created.notesSourceSha256);
  const saved = { ...created.notes[0], title: '', body: 'B1' };
  f.commands[1].resolve({ value: { ok: true, note: saved, receipt: { documentHash: 'a'.repeat(64) } } });
  await f.tick();
  f.edit('', 'B2'); f.save();
  assert.equal(f.commands.length, 2);
  assert.equal(f.state().state, 'loading');
  assert.ok(f.unload());
  const current = notesReply('accepted-again', [saved]);
  await f.answer(2, current);
  assert.deepEqual(f.fields(), ['', 'B2']);
  f.save();
  assert.deepEqual(f.commands[2].payload, { projectId: 'book', noteId: saved.id, title: '', body: 'B2',
    expectedNotesSourceSha256: current.notesSourceSha256 });
});

test('Ordinary Notes keeps input but refuses Update without a valid source fingerprint', async () => {
  const { f, b } = await ordinaryList();
  f.edit('', 'unsaved');
  for (const source of [undefined, 'a'.repeat(63), 'x'.repeat(64), ['a'.repeat(64)]]) {
    f.published();
    const response = notesReply('old', [b]);
    if (source === undefined) delete response.notesSourceSha256;
    else response.notesSourceSha256 = source;
    await f.answer(f.queries.length - 1, response);
    f.save();
    assert.deepEqual(f.fields(), ['', 'unsaved']);
    assert.ok(f.notesSaveButton.disabled && f.unload());
    assert.equal(f.commands.length, 0);
  }
});

test('Ordinary Notes checks both acknowledged fields and preserves the exact body', async () => {
  const body = '  Строка 🦊\nследующая  ';
  for (const variant of ['empty', 'exact', 'title', 'body', 'over']) {
    const { f, b, s } = await ordinaryList();
    const title = variant === 'empty' ? '' : ' ' + 'а'.repeat(variant === 'over' ? 511 : 510) + '🦊 ';
    f.edit(title, body);
    f.save();
    if (variant === 'over') {
      assert.equal(f.commands.length, 0);
      assert.match(f.notesStatusElement.textContent, /512/);
      assert.deepEqual(f.fields(), [title, body]);
      assert.ok(f.unload());
      continue;
    }
    assert.equal(f.commands.length, 1);
    const saved = { ...b, title: variant === 'title' ? 'Other' : title.trim(), body: variant === 'body' ? body.trim() : body };
    f.commands[0].resolve({ value: { ok: true, note: saved } });
    await f.tick();
    if (variant === 'title' || variant === 'body') {
      assert.equal(f.queries.length, 1);
      assert.deepEqual(f.fields(), [title, body]);
      assert.ok(f.unload());
      f.save();
      assert.equal(f.commands.length, 1);
    } else {
      await f.answer(1, notesReply('saved', [saved, s]));
      assert.deepEqual(f.fields(), [title.trim(), body]);
      assert.equal(f.unload(), false);
    }
  }
});

test('Ordinary Notes distinguishes a clean manual return during Quick Capture from an unsaved edit', async () => {
  for (const dirty of [false, true]) {
    const { f, b, s } = await ordinaryList();
    f.typeCapture(...captured); f.submitCapture();
    f.edit(b.title, 'B1'); f.edit(b.title, dirty ? 'B2' : 'B0');
    const readback = await acceptedCapture(f);
    const newer = { ...b, body: 'B3' };
    await f.answer(1, { ...readback, notes: [newer, s, ...readback.notes] });
    f.pick(b.id);
    assert.deepEqual(f.fields(), [b.title, dirty ? 'B2' : 'B3']);
    assert.equal(f.notesSaveButton.disabled, dirty);
    assert.equal(f.unload(), dirty);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes keeps hidden and deleted rows addressable without changing another card', async () => {
  for (const mode of ['missing', 'deleted', 'return']) {
    const { f, b, s } = await ordinaryList();
    f.pick(b.id); f.edit(b.title, 'B1');
    f.published();
    await f.answer(1, notesReply('hidden', mode === 'deleted' ? [{ ...b, deleted: true }, s] : [s]));
    assert.ok(f.unload());
    if (mode === 'return') {
      f.published();
      await f.answer(2, notesReply('back', [b, s]));
      assert.deepEqual(f.fields(), [b.title, 'B1']);
    }
    f.pick(s.id); f.edit(s.title, 'S1');
    ordinaryDecision(f, 'B').cancel.emit('click');
    ordinaryDecision(f, 'B').dialog.emit('cancel', { preventDefault() {} });
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 2);
    ordinaryDecision(f, 'B').discard.emit('click');
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
    assert.deepEqual(f.selected(), ['S']);
    assert.deepEqual(f.fields(), [s.title, 'S1']);
    assert.ok(f.unload());
    ordinaryDecision(f, 'S').discard.emit('click');
    assert.equal(f.unload(), false);
    assert.deepEqual(f.fields(), [s.title, 'S0']);
    assert.equal(f.commands.length, 0);
  }
});

test('Ordinary Notes discards only one revision across books with identical note IDs', async () => {
  const { f, b } = await ordinaryList();
  f.edit(b.title, 'B1');
  const stale = ordinaryDecision(f, 'B');
  f.project('other'); f.list();
  await f.answer(1, notesReply('other', [b], 'other'));
  f.edit(b.title, 'B2');
  stale.discard.emit('click');
  assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 2);
  f.typeCapture(...captured);
  ordinaryDecision(f, 'B', 'Книга book').discard.emit('click');
  assert.deepEqual(f.fields(), [b.title, 'B2']);
  assert.deepEqual(f.capture(), captured);
  ordinaryDecision(f, 'B').discard.emit('click');
  assert.ok(f.unload());
  assert.deepEqual(f.capture(), captured);
  f.typeCapture('', '');
  assert.equal(f.unload(), false);
  f.project('book', true); f.list();
  await f.answer(2, notesReply('back', [b]));
  assert.deepEqual(f.fields(), [b.title, b.body]);
  assert.equal(f.commands.length, 0);
});

test('Ordinary Notes rejects a stale dialog after retyping, reselection or automatic card changes', async () => {
  for (const mode of ['retype', 'pick', 'automatic', 'same', 'reopen']) {
    const { f, b, s } = await ordinaryList();
    f.edit(b.title, 'B1');
    const action = ordinaryDecision(f, 'B');
    if (mode === 'retype') { f.edit(b.title, 'B2'); f.edit(b.title, 'B1'); }
    if (mode === 'pick') f.pick('B');
    if (mode === 'reopen') { f.close(); f.list(); await f.answer(1, notesReply('initial', [b, s])); }
    if (mode === 'automatic' || mode === 'same') {
      for (const rows of mode === 'automatic' ? [[s], [b], [b, s]] : [[b, s], [b, s], [b, s]]) {
        f.published();
        await f.answer(f.queries.length - 1, notesReply('initial', rows));
      }
    }
    assert.deepEqual(f.selected(), ['B']);
    action.discard.emit('click');
    assert.equal(f.unload(), mode !== 'same', mode);
    assert.deepEqual(f.fields(), [b.title, mode === 'same' ? 'B0' : 'B1']);
    assert.equal(f.commands.length, 0);
  }
});

test('Ordinary Notes binds a continuing composition to its original card and book', async () => {
  for (const move of ['same', 'automatic', 'book']) {
    const { f, b, s } = await ordinaryList();
    const field = f.notesDetailBody;
    const type = value => {
      field.value = value;
      field.emit('input', { target: field, isComposing: true });
    };
    field.emit('compositionstart');
    type('B1');
    const other = move === 'book';
    const row = other ? { ...b, title: 'Other', body: 'Other body' } : s;
    if (other) { f.project('other'); f.list(); }
    else f.published();
    await f.answer(1, notesReply('changed', move === 'same' ? [b, s] : [row], other ? 'other' : 'book'));
    type('B2');
    const expected = move === 'same' ? [b.title, 'B2'] : [row.title, row.body];
    assert.deepEqual(f.fields(), expected, move);
    field.emit('compositionend');
    assert.deepEqual(f.fields(), expected);
    assert.ok(f.unload());
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
    if (move !== 'same') {
      f.edit(row.title, 'Next');
      assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 2);
      if (other) { f.project('book', true); f.list(); }
      else f.published();
      await f.answer(2, notesReply('returned', [b]));
      assert.deepEqual(f.fields(), [b.title, 'B2']);
      ordinaryDecision(f, 'B').discard.emit('click');
      assert.ok(f.unload());
      if (other) { f.project('other'); f.list(); }
      else f.published();
      await f.answer(3, notesReply('next', [row], other ? 'other' : 'book'));
      assert.deepEqual(f.fields(), [row.title, 'Next']);
      f.edit(row.title, row.body);
    } else {
      f.edit(b.title, b.body);
    }
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 0);
  }
});

test('Ordinary Notes compares a hidden composition with its own acknowledged title in both orders', async () => {
  for (const early of [false, true]) {
    const f = notesWorkspaceFixture();
    const s = noteCard('S', 'S0', false), b = noteCard('B', 'B0', false);
    const saved = { ...b, title: 'T1' };
    f.list();
    await f.answer(0, notesReply('initial', [s, b]));
    f.edit(s.title, 'S1');
    f.published();
    await f.answer(1, notesReply('editing', [b]));
    f.edit(saved.title, b.body);
    f.save();
    assert.equal(f.commands.length, 1);
    const field = f.notesDetailTitle;
    const type = value => {
      field.value = value;
      field.emit('input', { target: field, isComposing: true });
    };
    const settle = async () => {
      f.commands[0].resolve({ value: { ok: true, note: saved } });
      await f.tick();
    };
    field.emit('compositionstart');
    type('T2');
    f.published();
    await f.answer(2, notesReply('switched', [s]));
    if (early) await settle();
    type(b.title);
    field.emit('compositionend');
    if (!early) await settle();
    assert.deepEqual(f.fields(), [s.title, 'S1']);
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 2, early ? 'ack first' : 'composition first');
    f.published();
    await f.answer(3, notesReply('settled', [saved, s]));
    f.pick('B');
    assert.deepEqual(f.fields(), [b.title, b.body]);
    assert.equal(f.notesSaveButton.disabled, false);
    f.edit(saved.title, saved.body);
    assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
    assert.ok(f.unload());
    f.pick('S');
    assert.deepEqual(f.fields(), [s.title, 'S1']);
    f.edit(s.title, s.body);
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 1);
  }
});

test('Ordinary Notes refuses a draft decision while its update or text composition is pending', async () => {
  const { f, b, s } = await ordinaryList();
  f.notesDetailBody.emit('compositionstart');
  assert.ok(f.unload());
  f.edit(b.title, 'B1'); f.save();
  assert.equal(f.commands.length, 0);
  f.notesDetailBody.emit('compositionend');
  const stale = ordinaryDecision(f, 'B');
  f.save();
  stale.discard.emit('click');
  f.edit('', 'B2');
  const busy = ordinaryDecision(f, 'B');
  assert.equal(busy.discard.disabled, true);
  f.commands[0].resolve({ value: { ok: true, note: { ...b, body: 'B1' } } });
  await f.tick();
  await f.answer(1, notesReply('accepted', [{ ...b, body: 'B1' }, s]));
  busy.discard.emit('click');
  assert.deepEqual(f.fields(), ['', 'B2']);
  assert.ok(f.unload());
  assert.equal(f.commands.length, 1);
});

test('Notes keeps edits made after an ordinary update was submitted', async () => {
  const n = noteCard('ordinary', 'saved', false), a = noteCard('anchor', 'A');
  for (const editAgain of [true, false]) {
    const f = notesWorkspaceFixture();
    f.open(a.id);
    await f.answer(0, notesReply('original', [a, n]));
    f.pick(n.id);
    f.edit('First', 'B1'); f.save();
    assert.equal(f.commands.length, 1);
    const sent = f.commands[0];
    assert.equal(sent.id, 'cmd.project.notes.update');
    assert.equal(sent.payload.noteId, n.id);
    if (editAgain) f.edit('', 'B2');
    const expected = editAgain ? ['', 'B2'] : ['First', 'B1'];
    const saved = { ...noteCard(n.id, 'B1', false), title: 'First' };
    sent.resolve({ value: { ok: true, note: saved } });
    await f.tick();
    assert.equal(f.state().state, 'loading');
    assert.deepEqual(f.fields(), expected);
    await f.answer(1, notesReply('saved', [a, saved]));
    assert.deepEqual(f.selected(), [n.id]);
    assert.deepEqual(f.fields(), expected);
    assert.equal(f.commands.length, 1);
    assert.equal(f.queries.length, 2);
    assert.equal(f.notesSaveButton.disabled, false);
  }
});

test('Notes compares edits during readback with the acknowledged update and rejects a different revision', async () => {
  for (const foreign of [false, true]) {
    const f = notesWorkspaceFixture();
    const a = noteCard('target', 'A'), n = noteCard('ordinary', 'B0', false);
    f.open(a.id);
    await f.answer(0, notesReply('initial', [a, n]));
    f.pick(n.id);
    f.edit('First', 'B1');
    f.save();
    const saved = { ...noteCard(n.id, 'B1', false), title: 'First' };
    f.commands[0].resolve({ value: { ok: true, note: saved } });
    await f.tick();
    assert.equal(f.state().state, 'loading');
    assert.equal(f.queries.length, 2);
    f.edit('', 'B2');
    assert.deepEqual(f.fields(), ['', 'B2']);
    const returned = foreign ? { ...saved, body: 'B3', contentHash: 'hash-B3' } : saved;
    await f.answer(1, notesReply('readback', [a, returned]));
    assert.deepEqual(f.fields(), ['', 'B2']);
    assert.deepEqual(f.selected(), [n.id]);
    assert.equal(f.commands.length, 1);
    f.save();
    assert.equal(f.commands.length, foreign ? 1 : 2);
    assert.equal(f.notesSaveButton.disabled, foreign);
    if (!foreign) {
      assert.equal(f.commands[1].id, 'cmd.project.notes.update');
      assert.deepEqual(f.commands[1].payload, { projectId: 'book', noteId: n.id, title: '', body: 'B2',
        expectedNotesSourceSha256: notesReply('readback', []).notesSourceSha256 });
    }
  }
  for (const switchOwner of [false, true]) {
    const f = notesWorkspaceFixture();
    const n = noteCard('ordinary', 'B0', false);
    f.list();
    await f.answer(0, notesReply('initial', [n]));
    f.edit('First', 'B1'); f.save();
    if (switchOwner) { f.close(); f.list(); }
    const saved = { ...noteCard(n.id, 'B1', false), title: 'First' };
    f.commands[0].resolve({ value: { ok: switchOwner, note: saved } });
    await f.tick();
    if (!switchOwner) f.published();
    assert.equal(f.queries.length, 2);
    await f.answer(1, notesReply('different', [saved]));
    f.edit('', 'B2'); f.save();
    assert.equal(f.commands.length, 1);
    assert.deepEqual(f.fields(), ['', 'B2']);
  }
});

test('Notes anchors the first manuscript edit during refresh to the displayed revision', async () => {
  const { buildNotesReadModel } = await import(require('node:url').pathToFileURL(
    path.join(__dirname, '../src/core/notesStorage.mjs')).href);
  const projection = text => ({
    ...notesReply('', []),
    ...buildNotesReadModel({ schemaVersion: 1, projectId: 'book', notes: [noteCard('source', text)] },
      { projectId: 'book', includeDeleted: true, now: () => '2025-01-01T00:00:00.000Z' }),
  });
  const initial = projection('A0'), edited = noteCard('source', 'A2').manuscript.body;
  for (const changed of [true, false]) {
    const f = notesWorkspaceFixture();
    f.open('source');
    await f.answer(0, initial);
    assert.deepEqual(f.manuscript(), { body: initial.notes[0].manuscript.body, editable: true });
    f.published();
    assert.equal(f.state().state, 'loading');
    f.writeManuscript(edited);
    f.save();
    assert.equal(f.commands.length, 0);
    assert.equal(f.queries.length, 2);
    const refreshed = changed ? projection('A1') : initial;
    await f.answer(1, refreshed);
    assert.deepEqual(f.manuscript().body, edited);
    assert.equal(f.state().documentHash, refreshed.documentHash);
    f.save();
    assert.equal(f.queries.length, 3);
    assert.deepEqual(structuredClone(f.queries[2].payload), { projectId: 'book' });
    await f.answer(2, refreshed);
    assert.equal(f.commands.length, changed ? 0 : 1);
    assert.equal(f.draftHash(), initial.notes[0].contentHash);
    assert.deepEqual(f.manuscript().body, edited);
    if (changed) {
      assert.notEqual(initial.notes[0].contentHash, refreshed.notes[0].contentHash);
      assert.match(f.notesStatusElement.textContent, /изменилась/);
    } else {
      assert.equal(f.commands[0].id, 'cmd.project.notes.update');
      assert.deepEqual(f.commands[0].payload, {
        projectId: 'book', subjectId: 'scene:session', expectedSceneSha256: noteSceneHash,
        expectedDocumentHash: initial.documentHash, noteId: 'source',
        manuscript: { kind: 'footnote', bodyJson: JSON.stringify(edited), offsetUtf16: 82 },
      });
    }
  }
});

const captured = ['  Встреча 🌱 ', '  До\n рассвета  '];
const nextCapture = ['', '\t Набросок 🪶\n '];

async function readyCapture() {
  const f = notesWorkspaceFixture();
  f.list();
  await f.answer(0, notesReply('initial', []));
  f.typeCapture(...captured);
  return f;
}

async function acceptedCapture(f) {
  const [send] = f.commands;
  assert.equal(f.commands.length, 1);
  assert.equal(send.id, 'cmd.project.notes.create');
  assert.deepEqual(send.payload, { projectId: 'book', scope: 'inbox', title: captured[0].trim(), body: captured[1].trim() });
  const note = { ...noteCard('created', send.payload.body, false), title: send.payload.title };
  send.resolve({ value: { ok: true, note } });
  await f.tick();
  assert.equal(f.state().state, 'loading');
  return notesReply('accepted', [note]);
}

async function twoCaptures(f, key) {
  f.submitCapture(key);
  f.typeCapture(...nextCapture);
  f.submitCapture(key ? undefined : 'ctrlKey');
  const notes = [captured, nextCapture].map(([title, body], i) => {
    const { id, payload } = f.commands[i];
    assert.equal(id, 'cmd.project.notes.create');
    assert.deepEqual(payload, { projectId: 'book', scope: 'inbox', title: title.trim(), body: body.trim() });
    return { ...noteCard('created-' + i, payload.body, false), title: payload.title };
  });
  const confirm = async i => {
    f.commands[i].resolve({ value: { result: { ok: true, note: notes[i] } } });
    await f.tick();
  };
  return { confirm, notes };
}

test('Quick capture settles the latest confirmed submission in either reply order', async () => {
  for (const first of [1, 0]) {
    const f = await readyCapture();
    const { confirm, notes } = await twoCaptures(f, first ? 'metaKey' : undefined);
    await confirm(first);
    assert.deepEqual(f.capture(), nextCapture);
    assert.equal(f.unload(), true);
    await confirm(1 - first);
    assert.deepEqual(f.capture(), nextCapture);
    assert.equal(f.unload(), true);
    assert.equal(f.queries.length, 2);
    await f.answer(1, notesReply('confirmed', notes));
    assert.equal(f.evaluate('notesMutationPending'), 0);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), false);
    assert.deepEqual(f.selected(), [notes[1].id]);
    f.project('other'); f.project('book', true);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.commands.length, 2);
  }
});

test('Quick capture keeps later edits and retyping across overlapping acknowledgements and readback', async () => {
  const third = [' Три ', ' запись 🌿 '];
  for (const first of [0, 1]) {
    for (const retype of [false, true]) {
      const f = await readyCapture();
      const { confirm, notes } = await twoCaptures(f);
      await confirm(first);
      f.typeCapture(...third);
      await confirm(1 - first);
      if (retype) f.typeCapture(...nextCapture);
      await f.answer(1, notesReply('both', notes));
      assert.deepEqual(f.capture(), retype ? nextCapture : third);
      assert.equal(f.commands.length, 2);
      assert.equal(f.evaluate('notesMutationPending'), 0);
      assert.equal(f.unload(), true);
    }
  }
});

test('Quick capture never treats a different or inconclusive result as confirmation', async () => {
  for (const rejected of [0, 1]) {
    for (const failure of [null, { value: { ok: false } }, { value: { ok: true } }]) {
      const f = await readyCapture();
      const { confirm } = await twoCaptures(f, 'ctrlKey');
      f.commands[rejected].resolve(failure);
      await f.tick();
      await confirm(1 - rejected);
      if (rejected === 0) await f.answer(1, { ok: false });
      assert.equal(f.evaluate('notesMutationPending'), 0);
      assert.deepEqual(f.capture(), rejected ? nextCapture : ['', '']);
      assert.equal(f.unload(), true); // The rejected revision still belongs to this book.
      assert.equal(f.queries.length, rejected ? 1 : 2);
      assert.equal(f.commands.length, 2);
    }
  }
});

test('Quick capture acknowledges its own fields without replacing a chosen ordinary card or another book', async () => {
  const f = await readyCapture();
  const ordinary = noteCard('neighbor', 'existing', false);
  f.published();
  await f.answer(1, notesReply('cards', [noteCard('first', 'other', false), ordinary]));
  const { confirm } = await twoCaptures(f);
  f.pick(ordinary.id);
  f.edit('', ' unsaved ');
  await confirm(0);
  await confirm(1);
  assert.deepEqual(f.capture(), ['', '']);
  assert.deepEqual(f.selected(), [ordinary.id]);
  assert.deepEqual(f.fields(), ['', ' unsaved ']);
  assert.equal(f.state().documentHash, 'cards');
  assert.equal(f.queries.length, 2);
  assert.equal(f.commands.length, 2);
  const g = await readyCapture();
  const pending = await twoCaptures(g);
  g.project('other');
  g.typeCapture('Q', ' text ');
  await pending.confirm(0);
  assert.deepEqual(g.capture(), ['Q', ' text ']);
  g.project('book', true);
  await pending.confirm(1);
  assert.deepEqual(g.capture(), nextCapture);
  g.project('other');
  assert.deepEqual(g.capture(), ['Q', ' text ']);
  assert.equal(g.unload(), true);
  assert.equal(g.queries.length, 1);
  assert.equal(g.commands.length, 2);
});

function captureChoice(f, count, match) {
  const button = f.notesCaptureForm.children.find(el => el.type === 'button');
  assert.equal(button.hidden, false);
  button.emit('click');
  const [dialog] = f.document.body.children;
  const select = dialog.children.find(el => el.tag === 'select');
  const [cancel, discard, restore] = dialog.children.at(-1).children;
  assert.equal(f.document.activeElement, cancel);
  assert.ok(restore.disabled && discard.disabled);
  const labels = select.children.slice(1).map(option => option.textContent);
  assert.equal(labels.length, count);
  assert.equal(new Set(labels).size, count);
  assert.ok(labels.every(label => !/Встреча|Набросок|рассвета|чужая/.test(label)));
  const index = labels.findIndex(label => match.test(label));
  assert.notEqual(index, -1, labels.join(', '));
  select.selectedIndex = index + 1;
  select.emit('change');
  assert.equal(discard.disabled, false);
  return { cancel, discard, restore };
}

async function runCaptureCommand(send, invokeUiCommandBridge) {
  const [{ createCommandRegistry }, { createCommandRunner }, { registerProjectCommands }] = await Promise.all(
    ['registry', 'runCommand', 'projectCommands'].map(name =>
      import(require('node:url').pathToFileURL(path.join(__dirname, '../src/renderer/commands', name + '.mjs')).href)),
  );
  const registry = createCommandRegistry();
  registerProjectCommands(registry, { electronAPI: { invokeUiCommandBridge } });
  const run = createCommandRunner(registry, {
    capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' },
  });
  return run(send.id, send.payload);
}

async function captureCommandOutcome(send, reason) {
  const calls = [];
  const result = await runCaptureCommand(send, async ({ commandId }) => {
    calls.push(commandId);
    if (reason === 'COMMAND_BRIDGE_FAILED') throw new Error('answer lost');
    if (reason === 'COMMAND_FAILED') return null;
    return { ok: false, value: { ok: false, code: 'E_' + reason, reason } };
  });
  assert.deepEqual(calls, ['cmd.project.notes.create']);
  assert.equal(result.ok, false);
  assert.equal(result.error.op, send.id);
  assert.equal(result.error.reason, reason);
  assert.equal(result.error.code, reason.startsWith('COMMAND_') ? 'E_COMMAND_FAILED' : 'E_' + reason);
  return result;
}

async function refusedCaptureAfterEdit(late, replacement, manual = false) {
  const f = await readyCapture();
  f.submitCapture(late ? 'ctrlKey' : undefined);
  const [send] = f.commands;
  assert.equal(send.id, 'cmd.project.notes.create');
  assert.deepEqual(send.payload, { projectId: 'book', scope: 'inbox', title: captured[0].trim(), body: captured[1].trim() });
  f.typeCapture(...nextCapture);
  if (replacement === captured) f.typeCapture(...captured);
  assert.deepEqual(f.capture(), replacement);
  async function refuse() {
    send.resolve(await captureCommandOutcome(send, 'NOTES_PROJECT_BINDING_INVALID'));
    await f.tick();
  }
  if (!late) await refuse();
  if (manual) f.typeCapture('', '');
  else captureChoice(f, 2, /Текущая книга · в форме/).discard.emit('click');
  assert.deepEqual(f.capture(), ['', '']);
  assert.equal(f.unload(), true);
  if (late) await refuse();
  assert.equal(f.evaluate('notesMutationPending'), 0);
  assert.equal(f.unload(), true, 'the refused original still needs a decision');
  const retained = captureChoice(f, 1, /не сохранено/i);
  assert.equal(retained.restore.disabled, false);
  retained.restore.emit('click');
  assert.deepEqual(f.capture(), captured);
  assert.equal(f.unload(), true);
  captureChoice(f, 1, /в форме/).discard.emit('click');
  assert.equal(f.unload(), false);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 1);
}

test('Quick capture keeps a refused original when a different draft was discarded first', async () => {
  await refusedCaptureAfterEdit(true, nextCapture);
});

test('Quick capture keeps a refused original when the replacement is discarded after refusal', async () => {
  await refusedCaptureAfterEdit(false, nextCapture);
});

test('Quick capture distinguishes erasure of the submitted pair from a retyped copy', async () => {
  for (const manual of [true, false]) await refusedCaptureAfterEdit(true, captured, manual);
  await refusedCaptureAfterEdit(true, nextCapture, true);
  for (const reverse of [true, false]) {
    const f = await readyCapture();
    f.submitCapture();
    if (reverse) {
      f.typeCapture(undefined, '');
      f.typeCapture('', undefined);
    } else f.typeCapture('', '');
    const [send] = f.commands;
    send.resolve(await captureCommandOutcome(send, 'NOTES_PROJECT_BINDING_INVALID'));
    await f.tick();
    assert.equal(f.unload(), false);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.commands.length, 1);
  }
});

test('Quick capture separates success and uncertain delivery from a discarded replacement', async () => {
  for (const accepted of [true, false]) {
    const f = await readyCapture();
    f.submitCapture('metaKey');
    f.typeCapture(...nextCapture);
    captureChoice(f, 2, /в форме/).discard.emit('click');
    if (accepted) await f.answer(1, await acceptedCapture(f));
    else {
      const [send] = f.commands;
      send.resolve(await captureCommandOutcome(send, 'COMMAND_BRIDGE_FAILED'));
      await f.tick();
    }
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), !accepted);
    if (!accepted) {
      captureChoice(f, 1, /сверьте/i).restore.emit('click');
      assert.deepEqual(f.capture(), captured);
      f.submitCapture();
      assert.equal(f.unload(), true);
    }
    assert.equal(f.commands.length, 1);
    assert.equal(f.queries.length, accepted ? 2 : 1);
  }
});

test('Quick capture ignores stale discard across book visits and preserves the chosen card', async () => {
  const f = await readyCapture();
  const ordinary = noteCard('neighbor', 'existing', false);
  f.published();
  await f.answer(1, notesReply('cards', [noteCard('first', 'other', false), ordinary]));
  f.submitCapture();
  f.pick(ordinary.id);
  f.edit('', ' unsaved ');
  f.typeCapture(...nextCapture);
  const stale = captureChoice(f, 3, /в форме/);
  f.typeCapture(...captured);
  stale.discard.emit('click');
  assert.deepEqual(f.capture(), captured);
  captureChoice(f, 3, /в форме/).discard.emit('click');
  assert.deepEqual(f.selected(), [ordinary.id]);
  assert.deepEqual(f.fields(), ['', ' unsaved ']);
  f.project('other');
  f.typeCapture('Q', ' чужая ');
  const [send] = f.commands;
  send.resolve(await captureCommandOutcome(send, 'NOTES_PROJECT_BINDING_INVALID'));
  await f.tick();
  const away = captureChoice(f, 3, /book/);
  assert.equal(away.restore.disabled, true);
  away.cancel.emit('click');
  assert.deepEqual(f.capture(), ['Q', ' чужая ']);
  f.project('book', true);
  assert.deepEqual(f.capture(), ['', '']);
  captureChoice(f, 3, /не сохранено/i).restore.emit('click');
  assert.deepEqual(f.capture(), captured);
  f.project('other');
  assert.deepEqual(f.capture(), ['Q', ' чужая ']);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
});

async function storedCapture(send) {
  const storage = await import(require('node:url').pathToFileURL(path.join(__dirname, '../src/core/notesStorage.mjs')).href);
  const options = { projectId: 'book', now: () => '2026-12-15T12:00:00.000Z' };
  const initial = storage.buildEmptyNotesDocument('book', options);
  const neighbor = storage.applyNotesMutation(initial, { op: 'create', scope: 'inbox', title: 'Neighbor', body: 'keep' }, options);
  assert.equal(neighbor.ok, true);
  let result;
  const response = await runCaptureCommand(send, async ({ commandId, payload }) => {
    assert.equal(commandId, 'cmd.project.notes.create');
    assert.equal(result, undefined);
    assert.deepEqual(payload, send.payload);
    const { scope, title, body } = payload;
    result = storage.applyNotesMutation(neighbor.document, { op: 'create', scope, title, body }, options);
    return { ok: result.ok, value: result.ok ? { ok: true, note: result.note } : result };
  });
  assert.equal(response.ok, result.ok);
  const document = result.ok ? result.document : neighbor.document;
  const read = storage.buildNotesReadModel(document, options);
  read.notesSourceSha256 = require('node:crypto').createHash('sha256').update(JSON.stringify(document)).digest('hex');
  assert.deepEqual(read.notes.find(note => note.id === neighbor.note.id), neighbor.note);
  assert.equal(read.notes.length, result.ok ? 2 : 1);
  const created = read.notes.find(note => note.id === result.noteId);
  assert.deepEqual(created, result.note);
  return { response, read, created };
}

test('Quick capture accepts the whole trimmed title at the UTF-16 boundary and rejects overflow before Create', async () => {
  for (const n of [510, 511]) {
    const f = await readyCapture();
    const title = 'а'.repeat(n) + '🦊';
    const raw = ['  ' + title + '  ', '  Тело 🦊  '];
    f.typeCapture(...raw);
    f.submitCapture(n === 510 ? undefined : 'metaKey');
    if (n === 511) {
      assert.equal(f.commands.length, 0, '513 UTF-16 units must not reach Create');
      assert.match(captureTitleHint(f)?.textContent || f.notesStatusElement.textContent, /заголов.*512/i);
      assert.deepEqual(f.capture(), raw);
      assert.equal(f.unload(), true);
      assert.equal(f.queries.length, 1);
      continue;
    }
    assert.equal(f.commands.length, 1);
    const [send] = f.commands;
    const { response, read, created } = await storedCapture(send);
    assert.equal(response.ok, true);
    assert.deepEqual([created.title, created.body], [title, raw[1].trim()]);
    send.resolve(response);
    await f.tick();
    await f.answer(1, read);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 1);
  }
});

function captureTitleHint(f) {
  const id = f.notesCaptureTitle.attributes['aria-describedby'];
  return id && f.notesCaptureForm.children.find(el => el.id === id && !el.hidden);
}

async function overlappingCaptureTitle(stage) {
  const f = await readyCapture();
  const first = ['а'.repeat(510) + '🦊', 'First'];
  const second = ['  ' + 'а'.repeat(511) + '🦊 ', ' Second '];
  f.typeCapture(...first);
  f.submitCapture();
  const [send] = f.commands;
  const { response, read, created } = await storedCapture(send);
  const warning = /заголов.*512/i;
  function rejectSecond() {
    f.typeCapture(...second);
    f.submitCapture('ctrlKey');
    assert.match(captureTitleHint(f)?.textContent || f.notesStatusElement.textContent, warning);
  }
  if (stage === 'command') rejectSecond();
  send.resolve(response);
  await f.tick();
  assert.equal(f.state().state, 'loading');
  if (stage === 'read') rejectSecond();
  if (stage !== 'settled') assert.match(captureTitleHint(f)?.textContent || f.notesStatusElement.textContent, warning);
  await f.answer(1, read);
  if (stage === 'settled') rejectSecond();
  assert.deepEqual(f.selected(), [created.id]);
  assert.deepEqual(f.capture(), second);
  assert.equal(f.evaluate('notesMutationPending'), 0);
  assert.equal(f.commands.length, 1);
  assert.equal(f.queries.length, 2);
  assert.match(captureTitleHint(f)?.textContent || f.notesStatusElement.textContent, warning);
  return f;
}

test('Quick capture keeps the rejected title notice through an earlier create and readback', async () => {
  for (const stage of ['command', 'read', 'settled']) {
    const f = await overlappingCaptureTitle(stage);
    assert.equal(f.notesCaptureTitle.attributes['aria-invalid'], 'true');
    assert.match(captureTitleHint(f).textContent, /заголов.*512/i);
    assert.match(f.notesStatusElement.textContent, /2 входящих/i);
    assert.equal(f.unload(), true);
    assert.ok(captureTitleHint(f));
    f.typeCapture(undefined, 'edited body');
    assert.ok(captureTitleHint(f));
    const [rejected] = f.capture();
    const before = f.evaluate('captureDrafts.get(currentProjectId)');
    for (const title of [rejected + ' ', 'x' + rejected.trim(), rejected]) {
      f.typeCapture(title, undefined);
      assert.deepEqual(f.capture(), [title, 'edited body']);
      assert.equal(f.notesCaptureTitle.attributes['aria-invalid'], 'true');
      assert.match(captureTitleHint(f).textContent, /заголов.*512/i);
    }
    assert.notEqual(f.evaluate('captureDrafts.get(currentProjectId)'), before);
    const corrected = stage === 'settled' ? '' : ' ' + 'а'.repeat(510) + '🦊 ';
    f.typeCapture(corrected, undefined);
    assert.deepEqual(f.capture(), [corrected, 'edited body']);
    assert.equal(captureTitleHint(f), undefined);
    f.typeCapture('valid', undefined);
    assert.equal(captureTitleHint(f), undefined);
    assert.equal(f.notesCaptureTitle.attributes['aria-invalid'], undefined);
    assert.equal(f.notesCaptureTitle.attributes['aria-describedby'], undefined);
    assert.equal(f.commands.length, 1);
    assert.equal(f.unload(), true);
  }
});

test('Quick capture rejects an overlong title after readback and clears its warning on discard', async () => {
  const f = await overlappingCaptureTitle('settled');
  assert.equal(f.unload(), true);
  captureChoice(f, 1, /в форме/).discard.emit('click');
  assert.equal(captureTitleHint(f), undefined);
  assert.doesNotMatch(f.notesStatusElement.textContent, /512/);
  assert.equal(f.unload(), false);
  assert.equal(f.commands.length, 1);
});

test('Quick capture title warning stays with its book independently of an uncertain send', async () => {
  const f = await readyCapture();
  f.submitCapture();
  const replacement = ['z'.repeat(513), ' B '];
  f.typeCapture(...replacement);
  f.submitCapture();
  const [send] = f.commands;
  send.resolve(await captureCommandOutcome(send, 'NOTES_STORAGE_WRITE_FAILED'));
  await f.tick();
  assert.match(f.notesStatusElement.textContent, /не подтверждено/i);
  assert.match(captureTitleHint(f)?.textContent || '', /заголов.*512/i);
  f.project('other');
  assert.equal(captureTitleHint(f), undefined);
  assert.deepEqual(f.capture(), ['', '']);
  f.project('book', true);
  assert.deepEqual(f.capture(), replacement);
  assert.match(captureTitleHint(f).textContent, /заголов.*512/i);
  captureChoice(f, 2, /в форме/).discard.emit('click');
  assert.equal(captureTitleHint(f), undefined);
  assert.equal(f.unload(), true);
  captureChoice(f, 1, /сверьте/i).restore.emit('click');
  assert.deepEqual(f.capture(), captured);
  assert.equal(captureTitleHint(f), undefined);
  assert.equal(f.commands.length, 1);
});

test('Quick capture respects the existing Notes body limit after trimming', async () => {
  for (const overflow of [false, true]) {
    const f = await readyCapture();
    const body = 'б'.repeat(overflow ? 199999 : 199998) + '🦊';
    const raw = ['', '  ' + body + '  '];
    f.typeCapture(...raw);
    f.submitCapture('ctrlKey');
    assert.equal(f.commands.length, 1);
    const [send] = f.commands;
    const { response, read, created } = await storedCapture(send);
    assert.equal(response.ok, !overflow);
    if (overflow) assert.equal(response.error.code, 'E_NOTE_BODY_TOO_LARGE');
    else assert.equal(created.body === body, true);
    send.resolve(response);
    await f.tick();
    if (!overflow) await f.answer(1, read);
    assert.deepEqual(f.capture(), overflow ? raw : ['', '']);
    assert.equal(f.unload(), overflow);
    assert.equal(f.commands.length, 1);
  }
});

test('Quick capture requires the returned title and body to match the submitted pair', async () => {
  for (const field of ['title', 'body']) {
    const f = await readyCapture();
    f.submitCapture();
    const [send] = f.commands;
    const note = { ...noteCard('created', send.payload.body, false), title: send.payload.title };
    note[field] += '!';
    send.resolve({ value: { result: { ok: true, note } } });
    await f.tick();
    assert.equal(f.queries.length, 1, field);
    assert.equal(f.evaluate('notesMutationPending'), 0);
    assert.deepEqual(f.capture(), captured);
    assert.equal(f.unload(), true);
    captureChoice(f, 1, /сверьте/i).cancel.emit('click');
    f.submitCapture();
    assert.equal(f.commands.length, 1);
  }
});

test('Quick capture sends a pending revision only once through both submit and shortcut', async () => {
  for (const key of [undefined, 'metaKey', 'ctrlKey']) {
    const f = await readyCapture();
    const again = key ? undefined : 'ctrlKey';
    f.submitCapture(key);
    f.submitCapture(again);
    assert.equal(f.commands.length, 1);
    f.typeCapture('', '');
    const [send] = f.commands;
    send.resolve(await captureCommandOutcome(send, 'COMMAND_BRIDGE_FAILED'));
    await f.tick();
    assert.equal(f.unload(), true);
    captureChoice(f, 1, /сверьте/i).restore.emit('click');
    assert.deepEqual(f.capture(), captured);
    f.submitCapture(again);
    assert.equal(f.commands.length, 1);
    const review = captureChoice(f, 1, /сверьте/i);
    assert.match(review.restore.textContent, /проверен/i);
    assert.equal(review.restore.disabled, false);
    review.restore.emit('click');
    assert.equal(f.commands.length, 1);
    assert.equal(f.unload(), true);
    f.submitCapture(key);
    assert.equal(f.commands.length, 2);
    assert.deepEqual(f.commands[1].payload, send.payload);
    f.commands[1].resolve(await captureCommandOutcome(send, 'NOTES_PROJECT_BINDING_INVALID'));
    await f.tick();
    assert.deepEqual(f.capture(), captured);
    assert.equal(f.commands.length, 2);
    f.submitCapture(again);
    assert.equal(f.commands.length, 3);
    const note = { ...noteCard('accepted', send.payload.body, false), title: send.payload.title };
    f.commands[2].resolve({ value: { ok: true, note } });
    await f.tick();
    f.submitCapture(key);
    assert.equal(f.commands.length, 3);
    await f.answer(1, notesReply('confirmed', [note]));
    assert.equal(f.unload(), false);
    assert.deepEqual(f.capture(), ['', '']);
  }
});

test('Quick capture keeps equal retyped sends distinct and binds retry consent to one visit', async () => {
  for (const first of [1, 0]) {
    const f = await readyCapture();
    f.submitCapture();
    f.typeCapture(...nextCapture);
    f.typeCapture(...captured);
    f.submitCapture('metaKey');
    assert.equal(f.commands.length, 2);
    assert.deepEqual(f.commands[0].payload, f.commands[1].payload);
    for (const i of [first, 1 - first]) {
      const send = f.commands[i];
      send.resolve(await captureCommandOutcome(send, i ? 'COMMAND_BRIDGE_FAILED' : 'NOTES_PROJECT_BINDING_INVALID'));
      await f.tick();
    }
    const stale = captureChoice(f, 2, /сверьте/i);
    f.close(); f.list();
    await f.answer(1, notesReply('reopened', []));
    stale.restore.emit('click');
    f.submitCapture('ctrlKey');
    assert.equal(f.commands.length, 2);
    captureChoice(f, 2, /сверьте/i).discard.emit('click');
    assert.equal(f.unload(), true);
    captureChoice(f, 1, /не сохранено/i).restore.emit('click');
    assert.deepEqual(f.capture(), captured);
    captureChoice(f, 1, /не сохранено/i).discard.emit('click');
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 2);
  }
});

test('Quick capture keeps unconfirmed bridge and storage outcomes even after emptying the form', async () => {
  for (const reason of ['COMMAND_BRIDGE_FAILED', 'COMMAND_FAILED', 'NOTES_STORAGE_WRITE_FAILED', 'unspecified']) {
    const f = await readyCapture();
    f.submitCapture();
    f.typeCapture('', '');
    const [send] = f.commands;
    send.resolve(reason === 'unspecified' ? { ok: false } : await captureCommandOutcome(send, reason));
    await f.tick();
    assert.equal(f.evaluate('notesMutationPending'), 0);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), true, reason);
    captureChoice(f, 1, /сверьте/i).restore.emit('click');
    assert.deepEqual(f.capture(), captured);
    captureChoice(f, 1, /сверьте/i).discard.emit('click');
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 1);
    assert.equal(f.queries.length, 1);
  }
});

test('Quick capture recovers a refused first pair before or after a confirmed second read', async () => {
  for (const late of [true, false]) {
    const f = await readyCapture();
    const { confirm, notes } = await twoCaptures(f);
    async function refuseFirst() {
      f.commands[0].resolve(await captureCommandOutcome(f.commands[0], 'NOTES_PROJECT_BINDING_INVALID'));
      await f.tick();
    }
    if (!late) await refuseFirst();
    await confirm(1);
    await f.answer(1, notesReply('only second', [notes[1]]));
    const card = f.state();
    if (late) await refuseFirst();
    assert.equal(f.evaluate('notesMutationPending'), 0);
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), true);
    const choice = captureChoice(f, 1, /не сохранено/i);
    assert.equal(choice.restore.disabled, false);
    choice.restore.emit('click');
    assert.deepEqual(f.capture(), captured);
    assert.equal(f.state(), card);
    assert.deepEqual(f.selected(), [notes[1].id]);
    const shown = captureChoice(f, 1, /не сохранено/i);
    assert.equal(shown.restore.disabled, true);
    shown.discard.emit('click');
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 2);
    assert.equal(f.queries.length, 2);
  }
});

test('Quick capture keeps an uncertain submission separate from new typing and a later book', async () => {
  for (const failed of ['unknown', 'rejected']) {
    const f = await readyCapture();
    const { confirm, notes } = await twoCaptures(f);
    await confirm(1);
    await f.answer(1, notesReply('only second', [notes[1]]));
    const third = [' C ', ' ещё '];
    f.typeCapture(...third);
    f.project('other');
    f.typeCapture('Q', ' чужая ');
    if (failed === 'unknown') f.commands[0].resolve(null);
    else f.commands[0].reject(new Error('delivery uncertain'));
    await f.tick();
    assert.deepEqual(f.capture(), ['Q', ' чужая ']);
    const away = captureChoice(f, 3, /book/);
    assert.equal(away.restore.disabled, true);
    away.restore.emit('click');
    assert.deepEqual(f.capture(), ['Q', ' чужая ']);
    if (f.document.body.children.length) away.cancel.emit('click');
    f.project('book', true);
    assert.deepEqual(f.capture(), third);
    const warning = /сверьте/i;
    const occupied = captureChoice(f, 3, warning);
    assert.equal(occupied.restore.disabled, true);
    occupied.cancel.emit('click');
    assert.deepEqual(f.capture(), third);
    f.typeCapture('', '');
    const stale = captureChoice(f, 2, warning);
    assert.equal(stale.restore.disabled, false);
    f.typeCapture(...third);
    stale.restore.emit('click');
    assert.deepEqual(f.capture(), third);
    f.typeCapture('', '');
    captureChoice(f, 2, warning).restore.emit('click');
    assert.deepEqual(f.capture(), captured);
    assert.equal(f.unload(), true);
    captureChoice(f, 2, warning).discard.emit('click');
    assert.equal(f.unload(), true);
    f.project('other');
    assert.deepEqual(f.capture(), ['Q', ' чужая ']);
    f.typeCapture('', '');
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 2);
  }
});

test('Quick capture discards only one failed revision and never duplicates the active pair', async () => {
  for (const first of [1, 0]) {
    const f = await readyCapture();
    await twoCaptures(f, 'metaKey');
    for (const i of [first, 1 - first]) {
      f.commands[i].resolve(i ? await captureCommandOutcome(f.commands[i], 'NOTES_PROJECT_BINDING_INVALID') : { value: { ok: true } });
      await f.tick();
    }
    assert.equal(f.unload(), true);
    assert.deepEqual(f.capture(), nextCapture);
    captureChoice(f, 2, /не сохранено/i).discard.emit('click');
    assert.deepEqual(f.capture(), ['', '']);
    assert.equal(f.unload(), true);
    const previousVisit = captureChoice(f, 1, /сверьте/i);
    f.close(); f.list();
    previousVisit.discard.emit('click');
    await f.answer(1, notesReply('reopened', []));
    assert.equal(f.unload(), true);
    captureChoice(f, 1, /сверьте/i).discard.emit('click');
    assert.equal(f.unload(), false);
    assert.equal(f.commands.length, 2);
  }
});

test('Quick capture clears only the submitted pair and leaves further sends explicit', async () => {
  for (const key of [undefined, 'metaKey', 'ctrlKey']) {
    const f = await readyCapture();
    f.submitCapture(key);
    const reply = await acceptedCapture(f);
    assert.deepEqual(f.capture(), captured);
    await f.answer(1, reply);
    assert.deepEqual(f.capture(), ['', '']);
    assert.deepEqual(f.selected(), ['created']);
    assert.equal(f.unload(), false);
    f.project('other'); f.project('book', true);
    assert.deepEqual(f.capture(), ['', '']);
    f.typeCapture(...nextCapture);
    f.commands[0].resolve({ value: { ok: true } });
    await f.tick();
    assert.deepEqual(f.capture(), nextCapture);
    assert.equal(f.commands.length, 1);
    f.submitCapture(key);
    assert.deepEqual(f.commands.map(item => item.payload.body), [captured[1].trim(), nextCapture[1].trim()]);
    f.commands[1].resolve({ ok: false });
    await f.tick();
    assert.deepEqual(f.capture(), nextCapture);
    assert.equal(f.queries.length, 2);
  }
});

test('Quick capture keeps both raw fields across the create acknowledgement and list read', async () => {
  for (const stage of ['command', 'read']) {
    for (const change of [['', undefined], [undefined, nextCapture[1]], nextCapture, ['   ', '\t ']]) {
      const f = await readyCapture();
      f.submitCapture();
      const edit = () => f.typeCapture(...change);
      if (stage === 'command') edit();
      const reply = await acceptedCapture(f);
      if (stage === 'read') edit();
      const expected = change.map((value, i) => value ?? captured[i]);
      assert.deepEqual(f.capture(), expected);
      await f.answer(1, reply);
      assert.deepEqual(f.capture(), expected);
      assert.equal(f.commands.length, 1);
      assert.equal(f.unload(), true);
    }
  }
});

test('Quick capture retains retyped identical text and later input on failure', async () => {
  for (const outcome of ['same text', 'read error', 'create error']) {
    const f = await readyCapture();
    f.submitCapture('metaKey');
    f.typeCapture(...nextCapture);
    if (outcome === 'create error') {
      f.commands[0].resolve({ ok: false });
      await f.tick();
      assert.equal(f.queries.length, 1);
    } else {
      const reply = await acceptedCapture(f);
      if (outcome === 'same text') f.typeCapture(...captured);
      await f.answer(1, outcome === 'read error' ? { ok: false } : reply);
    }
    assert.deepEqual(f.capture(), outcome === 'same text' ? captured : nextCapture);
    assert.equal(f.commands.length, 1);
  }
});

test('Quick capture restores a separate pair before the first render from either book publication', async () => {
  const f = await readyCapture();
  function move(id, viaEditor, expected) {
    const frames = [];
    f.notesLeftListElement.onClear = () => frames.push(f.capture());
    f.project(id, viaEditor);
    f.notesLeftListElement.onClear = null;
    assert.deepEqual(frames[0], expected);
    assert.deepEqual(f.capture(), expected);
  }
  move('other', false, ['', '']);
  f.submitCapture();
  assert.equal(f.commands.length, 0);
  f.typeCapture(' Q ', nextCapture[1]);
  move('book', true, captured);
  f.typeCapture(undefined, ' P2 ');
  move('other', false, [' Q ', nextCapture[1]]);
  move('', true, ['', '']);
  f.typeCapture(...nextCapture);
  f.submitCapture('ctrlKey');
  assert.equal(f.commands.length, 0);
  move('other', false, [' Q ', nextCapture[1]]);
  move('book', true, [captured[0], ' P2 ']);
  move('other', false, [' Q ', nextCapture[1]]);
  assert.equal(f.commands.length, 0);
  f.submitCapture();
  assert.deepEqual(f.commands.map(item => item.payload), [
    { projectId: 'other', scope: 'inbox', title: 'Q', body: nextCapture[1].trim() },
  ]);
  f.commands[0].resolve({ ok: false });
  await f.tick();
});

test('Quick capture ignores a create completion from a previous visit even with identical fields', async () => {
  for (const beforeAck of [false, true]) {
    for (const changeProject of [false, true]) {
      const f = await readyCapture();
      f.submitCapture();
      const reply = beforeAck ? null : await acceptedCapture(f);
      f.close();
      if (changeProject) {
        f.project('other');
        f.list();
        await f.answer(f.queries.length - 1, notesReply('other', [], 'other'));
        assert.deepEqual(f.capture(), ['', '']);
        f.typeCapture(...nextCapture);
        f.project('book', true);
      }
      f.list();
      await f.answer(f.queries.length - 1, notesReply('current', []));
      assert.deepEqual(f.capture(), captured);
      if (beforeAck) {
        f.commands[0].resolve({ value: { ok: true, note: { ...noteCard('first', captured[1].trim(), false), title: captured[0].trim() } } });
        await f.tick();
      } else await f.answer(1, reply);
      assert.deepEqual(f.capture(), captured);
      assert.equal(f.commands.length, 1);
      assert.equal(f.state().documentHash, 'current');
      if (changeProject) {
        f.project('other');
        assert.deepEqual(f.capture(), nextCapture);
      }
    }
  }
});

test('Quick capture vetoes unload for a hidden book and preserves other authoring guards', async () => {
  const f = await readyCapture();
  f.project('other');
  f.close();
  assert.equal(f.unload(), true);
  assert.match(f.notesStatusElement.textContent, /Быстрый захват/);
  assert.deepEqual(f.capture(), ['', '']);
  f.project('book', true); f.list();
  await f.answer(1, notesReply('again', []));
  assert.deepEqual(f.capture(), captured);
  f.typeCapture('', '');
  assert.equal(f.unload(), false);
  for (const guard of ['manuscriptDrafts', 'storyDrafts']) {
    f.evaluate(guard + '.set("item", {})');
    assert.equal(f.unload(), true);
    f.evaluate(guard + '.delete("item")');
  }
  f.evaluate('atlasReaderDisclosureDraft = { pending: false }');
  assert.equal(f.unload(), true);
  f.evaluate('atlasReaderDisclosureDraft = null');
  assert.equal(f.unload(), false);
  f.typeCapture(...captured);
  f.submitCapture();
  f.typeCapture('', '');
  assert.equal(f.unload(), true);
  f.commands[0].resolve(await captureCommandOutcome(f.commands[0], 'NOTES_PROJECT_BINDING_INVALID'));
  await f.tick();
  assert.equal(f.unload(), false);
  assert.equal(f.commands.length, 1);
});

test('Quick capture discards only the confirmed version of the chosen book and keeps an ordinary conflict', async () => {
  const f = await readyCapture();
  f.project('other');
  f.list();
  const ordinary = noteCard('inbox', 'old', false);
  await f.answer(1, notesReply('other', [ordinary], 'other'));
  f.edit('', 'local draft');
  f.published();
  await f.answer(2, notesReply('conflict', [{ ...ordinary, body: 'remote' }], 'other'));
  assert.equal(f.notesSaveButton.disabled, true);
  f.typeCapture(...nextCapture);
  function prompt(count = 2) {
    const trigger = f.notesCaptureForm.children.find(el => el.type === 'button');
    assert.ok(trigger && !trigger.hidden);
    trigger.emit('click');
    const [dialog] = f.document.body.children;
    assert.ok(dialog.open);
    const [select] = dialog.children.filter(child => child.tag === 'select');
    const [cancel, discard] = dialog.children.at(-1).children;
    assert.equal(f.document.activeElement, cancel);
    assert.equal(cancel.type, 'button');
    assert.ok(select.attributes['aria-label']);
    assert.equal(discard.disabled, true);
    assert.ok(select.children[0].disabled && select.children[0].selected);
    const labels = select.children.slice(1).map(option => option.textContent);
    assert.equal(labels.length, count + 1);
    assert.match(labels.at(-1), /заметка inbox/);
    assert.equal(new Set(labels).size, count + 1);
    assert.ok(labels.every(text => !text.includes('Встреча') && !text.includes('Набросок')));
    function choose(index) {
      select.selectedIndex = index + 1;
      select.emit('change');
      assert.equal(discard.disabled, false);
    }
    return { choose, cancel, discard, dialog };
  }
  const canceled = prompt();
  canceled.cancel.emit('click');
  assert.equal(f.document.body.children.length, 0);
  const escaped = prompt();
  escaped.dialog.emit('cancel', { preventDefault() {} });
  assert.equal(f.document.body.children.length, 0);
  const stale = prompt();
  stale.choose(1);
  f.typeCapture('new', undefined);
  stale.discard.emit('click');
  assert.deepEqual(f.capture(), ['new', nextCapture[1]]);
  const replaced = prompt();
  replaced.choose(0);
  f.close();
  f.list();
  await f.answer(3, notesReply('reopened', [{ ...ordinary, body: 'remote' }], 'other'));
  replaced.discard.emit('click');
  const hidden = prompt();
  hidden.choose(0);
  hidden.discard.emit('click');
  assert.deepEqual(f.capture(), ['new', nextCapture[1]]);
  assert.equal(f.unload(), true);
  f.save();
  assert.deepEqual(f.fields(), ['', 'local draft']);
  assert.equal(f.commands.length, 0);
  assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
  f.evaluate('atlasReaderDisclosureDraft = { pending: true }');
  const own = prompt(1);
  own.choose(0);
  own.discard.emit('click');
  assert.deepEqual(f.capture(), ['', '']);
  assert.equal(f.unload(), true);
  f.evaluate('atlasReaderDisclosureDraft = null');
  assert.equal(f.unload(), true);
  assert.deepEqual(f.fields(), ['', 'local draft']);
  assert.equal(f.evaluate('ordinaryNoteDrafts.size'), 1);
  f.project('book', true);
  assert.deepEqual(f.capture(), ['', '']);
  assert.equal(f.commands.length, 0);
});

test('Quick capture settles only one of two books with the same trimmed text', async () => {
  for (const save of [false, true]) {
    const f = await readyCapture();
    const other = captured.map(text => text.trim() + '\t');
    f.project('other');
    f.typeCapture(...other);
    f.project('book', true);
    assert.deepEqual(f.capture(), captured);
    if (save) {
      f.submitCapture();
      await f.answer(1, await acceptedCapture(f));
    } else f.typeCapture('', '');
    f.close();
    assert.equal(f.unload(), true);
    f.project('other');
    f.list();
    assert.deepEqual(f.capture(), other);
    f.typeCapture('', '');
    assert.equal(f.unload(), false);
    for (const id of ['book', 'other']) {
      f.project(id, true);
      assert.deepEqual(f.capture(), ['', '']);
    }
    assert.equal(f.commands.length, Number(save));
  }
});


test('Quick capture ignores held shortcuts and lets composition finish before an intentional send', async () => {
  for (const modifier of ['metaKey', 'ctrlKey']) {
    const f = await readyCapture();
    const press = flags => {
      let prevented = false;
      f.notesCaptureBody.emit('keydown', {
        key: 'Enter', [modifier]: true, ...flags, preventDefault() { prevented = true; },
      });
      return prevented;
    };
    f.submitCapture(modifier);
    f.typeCapture(...nextCapture);
    assert.ok(press({ repeat: true }));
    assert.equal(f.commands.length, 1);
    assert.equal(press({ isComposing: true }), false);
    assert.equal(press({ keyCode: 229 }), false);
    f.notesCaptureBody.emit('compositionstart');
    assert.equal(press({}), false);
    assert.deepEqual(f.capture(), nextCapture);
    f.notesCaptureBody.emit('compositionend');
    f.typeCapture(...captured);
    await f.answer(1, await acceptedCapture(f));
    assert.deepEqual(f.capture(), captured);
    assert.ok(press({}));
    assert.equal(f.commands.length, 2);
    assert.deepEqual(f.commands[1].payload, f.commands[0].payload);
    f.commands[1].resolve({ ok: false });
    await f.tick();
  }
});


test('MAC-16 reads the installed Notes DecorationSet only on the pre-Save owned view', async () => {
  const { runInNewContext } = require('node:vm');
  const [{ Schema }, { EditorState }, { Editor }, { ManuscriptNoteReferences, applyManuscriptNoteProjection },
    { positionForTextOffset }, { computeNotesHash, toPublicNote }, { sha256Hex }, { mac16ReadOwnedDecoration, mac16MatchOwnedDecoration }] = await Promise.all([
    import('@tiptap/pm/model'), import('@tiptap/pm/state'), import('@tiptap/core'),
    import('../src/renderer/tiptap/manuscriptNotes.mjs'), import('../src/renderer/tiptap/textCoordinates.mjs'),
    import('../src/core/notesStorage.mjs'), import('../src/core/browser-safe-hash.mjs'),
    import('./support/packaged-scene-review-docx.mjs'),
  ]);
  const schema = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} } });
  const doc = schema.node('doc', null, ['🧭 A.', 'B.'].map(value => schema.node('paragraph', null, schema.text(value))));
  const plugin = ManuscriptNoteReferences.config.addProseMirrorPlugins().at(0);
  let state = EditorState.create({ doc, plugins: [plugin] });
  const view = { get state() { return state; }, dispatch(transaction) { state = state.apply(transaction); } };
  const editor = { view, schema, get state() { return state; }, isDestroyed: false, getText: Editor.prototype.getText };
  let selected;
  const document = { querySelector() { return selected; } };
  const dom = { editor, ownerDocument: document, isConnected: true };
  view.dom = dom;
  selected = dom;
  const window = { __mac16FocusDocument: document, __mac16FocusOwner: { view: dom, editor } };
  const sample = runInNewContext('(' + mac16ReadOwnedDecoration + ')', { document, window });
  const result = expected => JSON.parse(JSON.stringify(sample({}, expected)));
  const body = 'Fixture', id = 'note-selected', offset = 3;
  const expected = { noteId: id, offset };
  assert.deepEqual(result(null), { state: 'OWNED' });
  assert.deepEqual(result(expected), { state: 'OBSERVED', count: 0, noteHash: null });
  const textHash = sha256Hex('🧭 A.\nB.');
  const source = { available: true, sceneId: 'published-scene', sourceTextSha256: textHash };
  const rawNote = { id, body, scope: 'manuscript', manuscript: { schemaVersion: 1, kind: 'footnote',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] },
    reference: { sceneId: source.sceneId, sourceTextSha256: textHash, offsetUtf16: offset, affinity: 'after' } } };
  const note = toPublicNote(rawNote);
  const sibling = toPublicNote({ ...rawNote, id: 'notes-peer', manuscript: {
    ...rawNote.manuscript, reference: { ...rawNote.manuscript.reference, sceneId: 'sibling-scene' },
  } });
  applyManuscriptNoteProjection(editor, { manuscriptAuthoring: source, notes: [note, sibling] },
    (instance, point) => positionForTextOffset(instance.state.doc, point));
  assert.notEqual(note.contentHash, computeNotesHash({ body }));
  const snapshot = result(expected);
  assert.deepEqual(snapshot, { state: 'OBSERVED', count: 1, noteHash: note.contentHash });
  const safe = { state: snapshot.state, count: snapshot.count };
  assert.deepEqual(mac16MatchOwnedDecoration(safe, snapshot.noteHash, note.contentHash),
    { state: 'OBSERVED', count: 1, matchesExpected: true });
  assert.deepEqual(mac16MatchOwnedDecoration(safe, snapshot.noteHash, null),
    { state: 'OBSERVED', count: 1, matchesExpected: null });
  assert.deepEqual(mac16MatchOwnedDecoration(safe, snapshot.noteHash, computeNotesHash({ body })),
    { state: 'OBSERVED', count: 1, matchesExpected: false });
  assert.deepEqual(result({ ...expected, offset: offset + 1 }), { state: 'OBSERVED', count: 1, noteHash: null });
  assert.deepEqual(result({ ...expected, noteId: sibling.id }), { state: 'OBSERVED', count: 1, noteHash: null });
  selected = { ...dom };
  assert.deepEqual(result(expected), { state: 'FOREIGN' });
  selected = dom;
  window.__mac16FocusDocument = {};
  assert.deepEqual(result(expected), { state: 'FOREIGN' });
  window.__mac16FocusDocument = document;
  window.__mac16FocusOwner = null;
  assert.deepEqual(result(expected), { state: 'UNAVAILABLE' });
  window.__mac16FocusOwner = { view: dom, editor };
  state = EditorState.create({ doc });
  assert.deepEqual(result(expected), { state: 'UNAVAILABLE' });
});

test('MAC-16 keeps the first bound DecorationSet sample when a later poll finds the button', async () => {
  const { runInNewContext } = require('node:vm');
  const source = fs.readFileSync(path.join(__dirname, 'support/packaged-scene-review-docx.mjs'), 'utf8');
  const before = '\n  const observedEditor = async timeout => {';
  const after = '\n  await mac16ObserveSaveWindow(observed, notesObserver, {';
  assert.equal(source.split(before).length, 2);
  assert.equal(source.split(after).length, 2);
  const handler = source.slice(source.indexOf(before), source.indexOf(after));
  const projectId = 'owned-project', first = 'owned-scene';
  const frame = { sessionId: 'session', frameId: 'frame', loaderId: 'loader' };
  const noteHash = 'b'.repeat(64);
  const wire = { serial: 3, ack: { saved: 7, latest: 7, dirty: false }, ackCount: 2,
    last: { projectId, documentId: first } };
  const markup = { sceneId: first, epoch: 5, wire, sameView: true, pending: false, save: 'Save: saved',
    doc: 'fixture', ownedDecoration: { state: 'OBSERVED', count: 1, noteHash } };
  const plain = value => JSON.parse(JSON.stringify(value));
  function scenario({ callbacks = 1, firstSample = markup } = {}) {
    const observed = { ack: 7, ackCount: callbacks, epoch: 5,
      ownedDecoration: { state: 'UNAVAILABLE', ackState: 'UNKNOWN' } };
    const scripts = [];
    const scope = {
      sampledDecoration: false, observedNoteHash: null, observed, frame, caretFrame: {}, focusFrame: { focusCurrent: () => true },
      stockWidgetRead: 'stock', withOwnedDecoration: read => 'owned:' + read, expectedDecoration: {},
      beforeOwned: { ...markup, wire: { ...wire, ackCount: wire.ackCount - callbacks }, ownedDecoration: { state: 'OWNED' } },
      diagnostic: { rendererSHA: 'a'.repeat(64) }, sha256: value => require('node:crypto').createHash('sha256').update(value).digest('hex'),
      first, projectId, current: 'fixture', noteText: 'Fixture',
      documentCodec: { deriveVisibleTextFromDocument: doc => doc },
      async evaluate(expression, timeout) {
        scripts.push([expression, timeout]);
        return expression === 'owned:stock' ? { ...firstSample, widgets: [], onScreen: null } :
          { ...markup, widgets: [{ label: 'Сноска 1: Fixture', ordinal: '1', offset: 82 }], onScreen: true };
      },
    };
    return { reader: runInNewContext(handler + '\nobservedEditor', scope), observed, scripts, scope };
  }
  const exact = scenario();
  assert.equal((await exact.reader(700)).widgets.length, 0);
  assert.equal(exact.observed.widget, 'MISSING');
  assert.deepEqual(plain(exact.observed.ownedDecoration), {
    state: 'OBSERVED', ackState: 'EXACT', count: 1, frame: require('node:crypto').createHash('sha256').update(JSON.stringify(frame)).digest('hex'),
    bundle: 'a'.repeat(64), buttons: 0, expectedButton: false, onScreen: false,
  });
  assert.equal(exact.scope.observedNoteHash, noteHash);
  assert.ok(!JSON.stringify(exact.observed).includes(noteHash));
  const held = exact.observed.ownedDecoration;
  assert.equal((await exact.reader(650)).widgets.length, 1);
  assert.equal(exact.observed.widget, 'EXPECTED');
  assert.strictEqual(exact.observed.ownedDecoration, held);
  assert.deepEqual(exact.scripts, [['owned:stock', 700], ['stock', 650]]);
  const twice = scenario({ callbacks: 2 });
  await twice.reader(700);
  assert.deepEqual(plain(twice.observed.ownedDecoration), { ...plain(held), ackState: 'AMBIGUOUS' });
  assert.equal(twice.observed.widget, 'MISSING');
  const foreign = scenario({ callbacks: 2, firstSample: { ...markup, ownedDecoration: { state: 'FOREIGN' } } });
  await foreign.reader(700);
  assert.deepEqual(plain(foreign.observed.ownedDecoration), { state: 'FOREIGN', ackState: 'UNKNOWN' });
  const stale = scenario({ callbacks: 2, firstSample: { ...markup, wire: { ...wire, ack: { ...wire.ack, latest: 8 } } } });
  await stale.reader(700);
  assert.deepEqual(plain(stale.observed.ownedDecoration), { state: 'UNAVAILABLE', ackState: 'UNKNOWN' });
});

test('Notes read hashes the complete normalized document once and keeps hidden revisions authoritative', async () => {
  const { createHash } = require('node:crypto');
  const { buildNotesReadModel, normalizeNotesDocument, computeNotesHash, applyNotesMutation } = await import('../src/core/notesStorage.mjs');
  const { sha256Hex } = await import('../src/core/browser-safe-hash.mjs');
  const now = '2026-12-15T00:00:00.000Z';
  const options = { projectId: 'p', scope: 'manuscript', now: () => now };
  const body = 'Сноска 🧭';
  const visible = { id: 'note-selected', body, scope: 'manuscript', attachment: {}, manuscript: {
    schemaVersion: 1, kind: 'footnote',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] },
    reference: { sceneId: 'published-scene', sourceTextSha256: sha256Hex('🧭 A.\nB.'), offsetUtf16: 3, affinity: 'after' },
  } };
  const hidden = { ...structuredClone(visible), id: 'a', deleted: true };
  const source = { schemaVersion: 1, projectId: 'p', notes: [visible, hidden] };
  const original = JSON.stringify(source);
  const normalized = normalizeNotesDocument(source, options);
  assert.equal(normalized.changed, true);
  assert.equal(normalizeNotesDocument(normalized.value, options).changed, false);
  const model = buildNotesReadModel(source, options);
  const json = JSON.stringify(model);
  assert.equal(Buffer.byteLength(json), 860);
  assert.equal(createHash('sha256').update(json).digest('hex'),
    'a0760ff40e669098c4488e16351427c6df76bffceb8c25de2b4ce1549b89f62f');
  assert.equal(Object.keys(model)[2], 'documentHash');
  assert.equal(model.documentHash, normalized.hash);
  assert.equal(model.notes[0].body, body);
  const all = buildNotesReadModel(source, { ...options, includeDeleted: true });
  const deleted = { ...model.notes[0], id: hidden.id, deleted: true, deletedAtUtc: now,
    contentHash: computeNotesHash({ deleted: true, manuscript: hidden.manuscript }) };
  assert.equal(JSON.stringify(all), JSON.stringify({ ...model, notes: [model.notes[0], deleted] }));
  assert.equal(JSON.stringify(buildNotesReadModel(source, { ...options, scope: 'inbox' })),
    JSON.stringify({ ...model, scope: 'inbox', notes: [] }));
  const invalid = structuredClone(source);
  invalid.notes[1].manuscript.reference.offsetUtf16 = -1;
  assert.throws(() => buildNotesReadModel(invalid, options), { code: 'NOTE_REFERENCE_INVALID' });

  const other = structuredClone(normalized.value);
  other.notes[1].manuscript.reference.offsetUtf16 = 4;
  const before = JSON.stringify(other);
  const current = buildNotesReadModel(other, options);
  assert.notEqual(current.documentHash, model.documentHash);
  assert.equal(JSON.stringify({ ...current, documentHash: model.documentHash }), json);
  const remove = expectedDocumentHash => applyNotesMutation(other, {
    op: 'delete', noteId: visible.id, expectedDocumentHash,
  }, options);
  assert.deepEqual(remove(model.documentHash), {
    ok: false, code: 'E_NOTES_REVISION_STALE', reason: 'NOTES_REVISION_STALE',
  });
  assert.equal(JSON.stringify(other), before);
  const result = remove(current.documentHash);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.noteId, visible.id);
  assert.equal(result.note.deleted, true);
  assert.equal(JSON.stringify(result.document.notes[1]), JSON.stringify(other.notes[1]));
  assert.equal(buildNotesReadModel(result.document, options).documentHash, result.hash);
  assert.equal(JSON.stringify(other), before);

  // Count inputs at the hash boundary in an isolated copy of the same module body.
  // Normalization's two canonical comparisons never call sha256Hex.
  const code = fs.readFileSync(require.resolve('../src/core/notesStorage.mjs'), 'utf8');
  const imports = "import { sha256Hex } from './browser-safe-hash.mjs';\n" +
    "import manuscriptNotes from './word-manuscript-notes-v1.cjs';\n";
  assert.ok(code.startsWith(imports));
  const read = new Function('sha256Hex', 'manuscriptNotes',
    '"use strict";\n' + code.slice(imports.length).replace(/^export /gm, '') + '\nreturn buildNotesReadModel;');
  const calls = { full: 0, body: 0, manuscript: 0 };
  const counted = read(input => {
    const value = JSON.parse(input);
    if (Array.isArray(value.notes)) {
      assert.deepEqual(value, normalized.value);
      calls.full++;
    } else if (Object.hasOwn(value, 'body')) {
      assert.deepEqual(value, { body });
      calls.body++;
    } else {
      assert.deepEqual(value, { deleted: false, manuscript: visible.manuscript });
      calls.manuscript++;
    }
    return sha256Hex(input);
  }, require('../src/core/word-manuscript-notes-v1.cjs'));
  assert.equal(JSON.stringify(counted(source, options)), json);
  assert.equal(JSON.stringify(source), original);
  assert.deepEqual(calls, { full: 1, body: 1, manuscript: 1 });
});

test('MAC-16 separates the pre-Save await site from the first owned key across both captures', async () => {
  const { mac16ObserveSaveWindow, mac16ReadOwnedDecoration, mac16SaveSample } =
    await import('./support/packaged-scene-review-docx.mjs');
  const { runProductConsumer } = await productEvidence();
  const sha = n => String(n).repeat(64);
  const old = sha(1), current = sha(2), frame = sha(3), bundle = sha(4);
  const modules = { collector: sha(5), observer: sha(6) };
  const seal = { ...sealed, run: '17', attempt: '1', roles: { 'src/renderer/editor.bundle.js': { sha256: bundle } } };
  const base = { head, tree, asar, driverPid: 123, appPid: 456, run: '17', attempt: '1', observer: modules.observer,
    project: 'p', scene: 's', peer: 't', note: 'n', peerNote: 'm', epoch: 5, ack: 2, ackCount: 2 };
  const physical = { revision: 2, transaction: sha(7), marker: sha(8), scene: sha(5), manifest: sha(6), notes: sha(7),
    afterDigest: sha(7), v5: true, authority: true, noteOffset: 82, peerOffset: 25, notesExact: true, peerExact: true };
  const first = { state: 'AMBIGUOUS_ACK', callbacks: 2, frame, bundle, request: 7, ackOrdinal: 1 };
  const candidate = (from, hash, id = base.note) => ({ from, to: from, spec: { key: id + ':' + hash + ':1' } });
  const held = [candidate(82, old)];
  async function captures(items = held, { previous = old, saved = current, exact = false } = {}) {
    const set = { find: () => items }, key = 'manuscriptNoteReferences$';
    const plugin = { key, spec: { key: { key } }, getState: () => set, props: { decorations: () => set } };
    const state = { plugins: [plugin], doc: { content: { size: 96 }, textBetween: (_, to) => 'x'.repeat(to) } };
    const dom = { isConnected: true }, document = { querySelector: () => dom };
    dom.ownerDocument = document;
    dom.editor = { view: { dom, state }, isDestroyed: false };
    const window = { __mac16FocusDocument: document, __mac16FocusOwner: { editor: dom.editor, view: dom } };
    const read = require('node:vm').runInNewContext('(' + mac16ReadOwnedDecoration + ')', { document, window });
    const sample = read({}, { noteId: base.note, offset: 82 });
    assert.equal(sample.state, 'OBSERVED');
    const observed = { ...base, physical: {}, widget: 'UNOBSERVED' };
    const snapshots = [];
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await mac16ObserveSaveWindow(observed, {
      snapshot: () => ({ frame, state: 'NO_REPLY' }), finish: () => ({ frame, state: 'FOREIGN' }),
    }, {
      firstRenderer: { awaitSiteShape: exact ? 'EXACT' : 'EXACT_TYPED', finish: () => ({ ...first,
        awaitSetup: exact ? 'BOUND' : 'NO_SITE', awaitCheck: exact ? 'CHECKED' : 'NOT_ARMED',
        notesAwait: exact ? { state: 'RESOLVED_FRESH', request: first.request, ackOrdinal: 1 } : { state: 'UNOBSERVED' },
      }) },
      async save() { assert.equal(observed.awaitSiteShape, exact ? 'EXACT' : 'EXACT_TYPED'); },
      async widget() {
        await pending;
        observed.widget = 'EXPECTED';
        observed.onScreen = true;
        observed.ownedDecoration = { state: 'OBSERVED', ackState: 'AMBIGUOUS', frame, bundle, count: sample.count,
          buttons: 1, expectedButton: true, onScreen: true };
      },
      async physical() { await pending; Object.assign(observed.physical, physical); },
      firstFailure: assert.fail,
      emit(phase, value) {
        const payload = mac16SaveSample(phase, value, sample.noteHash, previous, saved);
        snapshots.push(JSON.parse(JSON.stringify({ phase, ...payload })));
        release();
      },
    });
    assert.deepEqual(snapshots.map(v => v.phase), ['mac16-post-save-capture', 'mac16-post-save']);
    assert.deepEqual(snapshots[0].physical, {});
    for (const field of ['keyProof', 'firstRendererCall', 'notesAwait', 'awaitSetup']) assert.ok(!(field in snapshots[0]));
    assert.ok(!JSON.stringify(snapshots).includes(old) && !JSON.stringify(snapshots).includes(current));
    return snapshots;
  }
  async function collect(samples) {
    const rows = [{ phase: 'mac16-history-package', head, tree, asarSha256: asar },
      { phase: 'mac16-history-prepared', projectId: base.project, sceneId: base.scene, siblingId: base.peer,
        noteId: base.note, siblingNoteId: base.peerNote, transactionId: sha(8) },
      ...Array(47).fill({ phase: 'mac16-history-caret' }), ...samples,
      { phase: 'mac16-history-first-failure', phaseName: 'warm', checkpoint: 'current-setup', operand: 'eof-outcome' },
      { phase: 'mac16-history-eof', phaseName: 'warm', pid: base.appPid,
        ...(samples.some(r => r.phase === 'mac16-history-cancel') ? eof : { outcome: null, alreadyExited: false }) }];
    const result = await runProductConsumer('mac16', seal, async () => seal, async () => ({ ...processResult(rows, 1), modules }));
    assert.deepEqual([result.status, result.exit, result.receipts.length], ['FAIL', 1, 40]);
    assert.ok(result.receipts.some(r => r.operand === 'eof-outcome'));
    assert.doesNotMatch(JSON.stringify(result), /secret|keyProof|lateProof|scriptId|lineNumber|columnNumber/);
    return result.receipts.find(r => r.phase === 'mac16-post-save');
  }
  const [prefix, final] = await captures();
  async function check(pair, shape, key, count = 1, matches = false) {
    const r = await collect(pair);
    assert.deepEqual([r.awaitSiteShape, r.decorationKey, r.ownedDecoration.count, r.ownedDecoration.matchesExpected],
      [shape, key, count, matches]);
    assert.deepEqual([r.grade, r.ackCount, r.widget, r.onScreen, r.firstRendererCall, r.physical],
      ['PARTIAL', 2, 'EXPECTED', true, first, { ...physical, readFailed: false }]);
    return r;
  }
  const typed = 'EXACT_TYPED';
  await check([prefix, final], typed, 'OLD');
  // A later sample belongs to the same Save, independently of the first key.
  const link = (row, key) => require('node:crypto').createHash('sha256').update(JSON.stringify([row, key])).digest('hex');
  const cancel = (row, key) => ({ phase: 'mac16-history-cancel', sceneId: base.scene, snapshotId: 'snapshot',
    transactionId: physical.transaction, lateProof: { key, link: link(row, key) } });
  for (const key of ['NEW', 'OLD']) {
    const row = await check([prefix, final, cancel(final, key)], typed, 'OLD');
    assert.equal(row.lateDecorationKey, key);
  }
  // Exercise the real focus pin, expression, late producer and consumer. Retry
  // focus after swapping only the View: it must never rebind the original pin.
  const { mac16FocusEvaluation, mac16WithOwnedDecoration, mac16LateDecorationProof } =
    await import('./support/packaged-scene-review-docx.mjs');
  const source = fs.readFileSync(path.join(__dirname, 'support/packaged-scene-review-docx.mjs'), 'utf8');
  const start = source.indexOf('function markdownEditFocused(');
  const focus = source.slice(start, source.indexOf('\n}', start) + 2);
  function endpoints(items, change = () => {}, row = final, swap = null) {
    const key = 'manuscriptNoteReferences$';
    const set = { find: () => list };
    const plugin = { key, spec: { key: { key } }, getState: () => set, props: { decorations: () => set } };
    const state = { plugins: [plugin], doc: { content: { size: 96 }, textBetween: (_, to) => 'x'.repeat(to) } };
    const document = {
      querySelector: selector => selector === '#status' ? { ordinarySaveDocumentEpoch: row.epoch } : dom,
      querySelectorAll: () => [{ getClientRects: () => [{}], dataset: { documentId: row.scene } }],
    };
    const dom = { isConnected: true, ownerDocument: document, getClientRects: () => [{}] };
    const editor = { view: { dom, state }, isDestroyed: false };
    let calls = 0;
    editor.commands = { focus(where) {
      assert.equal(where, 'end');
      calls++;
      if (swap === 'inside') editor.view = { ...editor.view };
    } };
    dom.editor = editor;
    const owner = {};
    const wire = { serial: 3, last: { projectId: row.project, documentId: row.scene }, ackCount: 1 };
    const window = { __mac16FocusOwner: owner, __mac16FocusDocument: document, __mac16Authoring: wire };
    const snapshot = { sceneId: row.scene, sameView: true, epoch: row.epoch, pending: false, doc: { value: 1 }, wire };
    const context = require('node:vm').createContext({ document, window, snapshot });
    const run = script => require('node:vm').runInContext(script, context);
    const pin = () => run('(' + mac16FocusEvaluation + ')(' + focus +
      ', document, window.__mac16FocusOwner, { documentId: snapshot.sceneId, documentEpoch: snapshot.epoch }, true)');
    const sample = (expected, history = false) => JSON.parse(JSON.stringify(run(
      mac16WithOwnedDecoration('({ ...snapshot })', expected, history))));
    const expected = { noteId: row.note, offset: 82 };
    let list = held;
    assert.equal(pin(), false);
    if (swap === 'between') editor.view = { ...editor.view };
    document.activeElement = dom;
    assert.equal(pin(), true);
    assert.equal(calls, 1);
    const before = sample(null);
    wire.ackCount += row.ackCount;
    wire.ack = { saved: row.ack, latest: row.ack, dirty: false };
    snapshot.save = 'Save: saved';
    const early = sample(expected);
    assert.equal(early.ownedDecoration.noteHash, old);
    list = items;
    const baseline = { transactionId: physical.transaction, sceneDigest: physical.scene, manifestDigest: physical.manifest,
      revision: physical.revision, marker: physical.marker, notes: physical.notes };
    const inputs = { before, early, editor, window, snapshot, wire, baseline, previous: old, saved: current, frameCurrent: true };
    change(inputs);
    const late = sample(expected, true);
    assert.deepEqual(late.editor, snapshot);
    return mac16LateDecorationProof(row, before, early, late, baseline, inputs.previous, inputs.saved, inputs.frameCurrent);
  }
  const fresh = [candidate(82, current)];
  for (const [items, key] of [[held, 'OLD'], [fresh, 'NEW'], [[candidate(82, sha(9))], 'OTHER'], [[], 'NO_KEY']]) {
    const lateProof = endpoints(items);
    assert.deepEqual(lateProof, cancel(final, key).lateProof);
    assert.equal((await check([prefix, final, { ...cancel(final, key), lateProof }], typed, 'OLD')).lateDecorationKey, key);
  }
  for (const swap of ['between', 'inside']) {
    const lateProof = endpoints(fresh, undefined, final, swap);
    assert.equal((await check([prefix, final, { ...cancel(final, 'NEW'), lateProof }], typed, 'OLD')).lateDecorationKey, 'UNKNOWN');
  }
  const single = { ...final, ackCount: 1, firstRendererCall: { ...first, state: 'OBSERVED', callbacks: 1 },
    ownedDecoration: { ...final.ownedDecoration, ackState: 'EXACT' } };
  const once = [{ ...prefix, ackCount: 1 }, single];
  const received = await collect([...once, { ...cancel(single, 'NEW'), lateProof: endpoints(fresh, undefined, single) }]);
  assert.deepEqual([received.ackCount, received.decorationKey, received.lateDecorationKey], [1, 'OLD', 'NEW']);
  for (const [capture, row] of [[prefix, final], once]) {
    const empty = { ...row, awaitSiteShape: 'EMPTY' };
    const seen = await collect([{ ...capture, awaitSiteShape: 'EMPTY' }, empty,
      { ...cancel(empty, 'NEW'), lateProof: endpoints(fresh, undefined, empty) }]);
    assert.deepEqual([seen.query.state, seen.firstRendererCall.state, seen.grade, seen.awaitSiteShape, seen.awaitSetup,
      seen.decorationKey, seen.lateDecorationKey], ['FOREIGN', row.firstRendererCall.state, 'PARTIAL', 'EMPTY', 'NO_SITE', 'OLD', 'NEW']);
  }
  const extraAck = ({ wire }) => { wire.ackCount++; };
  assert.equal(endpoints(fresh, extraAck, single), undefined); // 1 → 2 → 3, same serial and generations
  assert.equal(endpoints([...fresh, ...held]), undefined);
  for (const change of [extraAck, o => { o.early.wire.ackCount--; }, o => { o.before.wire.ackCount++; },
    o => { o.editor.view = { ...o.editor.view }; }, o => { o.window.__mac16FocusOwner = { ...o.window.__mac16FocusOwner }; },
    o => { o.wire.last = { ...o.wire.last }; }, o => { o.snapshot.epoch++; }, o => { o.wire.serial++; },
    o => { o.wire.last.projectId = 'other'; }, o => { o.snapshot.sceneId = 'other'; }, o => { o.wire.ack.dirty = true; },
    o => { o.wire.ack.latest++; }, o => { o.snapshot.pending = true; }, o => { o.snapshot.doc.value++; },
    o => { o.baseline.transactionId = sha(8); }, o => { o.baseline.notes = sha(9); }, o => { o.frameCurrent = false; },
    o => { o.saved = o.previous; }, o => { o.previous = null; }]) assert.equal(endpoints(fresh, change), undefined);
  const event = cancel(final, 'NEW');
  const restored = { phase: 'mac16-history-restored', sceneId: event.sceneId, snapshotId: event.snapshotId,
    revision: 3, transactionId: sha(9), noteOffsetUtf16: 49 };
  assert.equal((await check([prefix, final, event, restored], typed, 'OLD')).lateDecorationKey, 'NEW');
  assert.equal((await check([prefix, final, restored, event], typed, 'OLD')).lateDecorationKey, 'UNKNOWN');
  const undone = { phase: 'mac16-history-undone', sceneId: event.sceneId, revision: 4, transactionId: sha(5), noteOffsetUtf16: 82 };
  assert.equal((await check([prefix, final, event, restored, undone], typed, 'OLD')).lateDecorationKey, 'NEW');
  for (const tail of [[undone], [undone, restored], [restored, restored], [restored, undone, undone],
    [{ ...restored, snapshotId: 'other' }], [restored, { ...undone, transactionId: physical.transaction }]]) {
    assert.equal((await check([prefix, final, event, ...tail], typed, 'OLD')).lateDecorationKey, 'UNKNOWN');
  }
  for (const rows of [[prefix, final], [prefix, event, final], [prefix, final, event, event],
    [{ ...prefix, lateProof: event.lateProof }, final, event],
    ...[{ transactionId: sha(8) }, { sceneId: 'other' }, { lateProof: cancel(single, 'NEW').lateProof },
      { lateProof: { ...event.lateProof, key: 'OLD' } }, { lateProof: { ...event.lateProof, extra: 'secret' } }]
      .map(change => [prefix, final, { ...event, ...change }])]) {
    assert.equal((await check(rows, typed, 'OLD')).lateDecorationKey, 'UNKNOWN');
  }
  const changedFrame = { ...final, firstRendererCall: { ...first, frame: sha(9) } };
  assert.equal((await collect([prefix, changedFrame, cancel(changedFrame, 'NEW')])).lateDecorationKey, 'UNKNOWN');
  const reordered = await collect([event, prefix, final]);
  assert.deepEqual([reordered.decorationKey, reordered.lateDecorationKey], ['OLD', 'UNKNOWN']);
  const noPrefixFrame = await collect([{ ...prefix, query: {} }, final, event]);
  assert.deepEqual([noPrefixFrame.decorationKey, noPrefixFrame.lateDecorationKey], ['UNKNOWN', 'UNKNOWN']);
  for (const items of [[candidate(49, old)], [candidate(82, current, 'other')]]) {
    await check(await captures(items), typed, 'NO_KEY');
  }
  await check(await captures([candidate(82, sha(9))]), typed, 'OTHER');
  await check(await captures([candidate(49, old), candidate(82, current)]), typed, 'NEW', 2, true);
  await check(await captures(held, { previous: null }), typed, 'UNKNOWN');
  await check(await captures(held, { previous: current }), typed, 'UNKNOWN');
  const without = (row, field) => { const copy = { ...row }; delete copy[field]; return copy; };
  for (const bad of [without(prefix, 'awaitSiteShape'), { ...prefix, awaitSiteShape: 'EMPTY' }]) {
    await check([bad, final], 'UNKNOWN', 'OLD');
  }
  await check([prefix, without(final, 'awaitSiteShape')], 'UNKNOWN', 'OLD');
  await check([without(prefix, 'awaitSiteShape'), without(without(final, 'awaitSiteShape'), 'keyProof')], 'UNKNOWN', 'UNKNOWN');
  await check([{ ...prefix, keyProof: final.keyProof }, final], typed, 'UNKNOWN');
  for (const keyProof of [without(final.keyProof, 'refs'), { ...final.keyProof, refs: 'EQUAL' },
    { ...final.keyProof, extra: 'secret' }, { ...final.keyProof, hasKey: false }]) {
    await check([prefix, { ...final, keyProof }], typed, 'UNKNOWN');
  }
  await check([prefix, { ...final, ownedDecoration: { ...final.ownedDecoration, matchesExpected: true } }],
    typed, 'UNKNOWN', 1, true);
  const bound = await captures(held, { exact: true });
  assert.equal((await check(bound, 'EXACT', 'OLD')).notesAwait.state, 'RESOLVED_FRESH');
  await check([prefix, { ...final, awaitSiteShape: 'EXACT' }], 'UNKNOWN', 'OLD');
  await check([prefix, { ...final, awaitSetup: 'BOUND', awaitCheck: 'NO_EVENT' }], 'UNKNOWN', 'OLD');
  for (const change of [{ saveSequence: {} }, { notesAwait: { state: 'UNOBSERVED', extra: 'secret' } }]) {
    await check([prefix, { ...final, ...change }], 'UNKNOWN', 'OLD');
  }
  const noFrame = await collect([{ ...prefix, query: without(prefix.query, 'frame') }, final]);
  assert.deepEqual([noFrame.awaitSiteShape, noFrame.decorationKey, noFrame.grade, noFrame.ackCount,
    noFrame.physical.authority, noFrame.widget, noFrame.onScreen, noFrame.query.state],
    ['UNKNOWN', 'UNKNOWN', 'PARTIAL', 2, true, 'EXPECTED', true, 'FOREIGN']);
  const foreign = await collect([prefix, { ...final, ownedDecoration: { ...final.ownedDecoration, frame: sha(9) } }]);
  assert.deepEqual([foreign.awaitSiteShape, foreign.decorationKey], [typed, 'UNKNOWN']);
  const noAuthority = await collect([prefix, { ...final, physical: { ...physical, authority: false } }]);
  assert.deepEqual([noAuthority.awaitSiteShape, noAuthority.decorationKey], [typed, 'UNKNOWN']);
  for (const pair of [[final, prefix], [prefix, prefix, final], [prefix, final, final], [prefix], [final]]) {
    const r = await collect(pair);
    assert.deepEqual([r.awaitSiteShape, r.decorationKey], ['UNKNOWN', 'UNKNOWN']);
  }
});

test('Quick capture distinguishes a proven source refusal from a lost Create acknowledgement', async () => {
  for (const reason of ['COMMAND_BRIDGE_FAILED', 'NOTES_SOURCE_FIELDS_UNSAFE']) {
    for (const edited of [false, true]) {
      const f = await readyCapture();
      f.submitCapture();
      if (edited) f.typeCapture(...nextCapture);
      const [send] = f.commands;
      send.resolve(await captureCommandOutcome(send, reason));
      await f.tick();
      const refused = reason === 'NOTES_SOURCE_FIELDS_UNSAFE';
      assert.equal(f.evaluate('notesMutationPending'), 0);
      assert.equal(f.evaluate('[...captureSubmissions.values()][0].unknown'), !refused);
      if (!edited) assert.match(f.notesStatusElement.textContent, refused ? /не сохранено/i : /не подтверждено/i);
      assert.deepEqual(f.capture(), edited ? nextCapture : captured);
      assert.equal(f.commands.length, 1);
      assert.equal(f.queries.length, 1);
      assert.equal(f.unload(), true);
      const choice = captureChoice(f, edited ? 2 : 1, refused ? /не сохранено/i : /сверьте/i);
      if (edited) assert.equal(choice.restore.disabled, true);
      choice.cancel.emit('click');
    }
  }
});

test('Ordinary Notes row actions require the displayed SHA and remain unavailable during a new read', async () => {
  for (const [action, control] of [['delete', 'notesDeleteButton'], ['restore', 'notesRestoreButton'], ['attachToScene', 'notesAttachSceneButton']]) {
    const f = notesWorkspaceFixture();
    const card = { ...noteCard('B', 'B0', false), deleted: action === 'restore' };
    const next = notesReply('R2', [card]);
    f.list();
    await f.answer(0, notesReply('R1', [card]));
    assert.equal(f[control].disabled, false);
    f.published();
    assert.equal(f.state().state, 'loading');
    assert.equal(f[control].disabled, true);
    f[control].emit('click');
    assert.equal(f.commands.length, 0);
    await f.answer(1, { ...next, notesSourceSha256: 'invalid' });
    assert.equal(f[control].disabled, true);
    f[control].emit('click');
    assert.equal(f.commands.length, 0);
    f.published();
    await f.answer(2, next);
    assert.equal(f[control].disabled, false);
    assert.equal(f.commands.length, 0);
    f[control].emit('click');
    assert.equal(f.commands.length, 1);
    const [send] = f.commands;
    assert.equal(send.id, 'cmd.project.notes.' + action);
    assert.deepEqual(send.payload, { projectId: 'book', noteId: card.id, expectedNotesSourceSha256: next.notesSourceSha256,
      ...(action === 'attachToScene' ? { nodeId: 'scene' } : {}) });
    const reason = action === 'restore' ? 'NOTES_RESTORE_NOT_APPLIED' : 'NOTES_REVISION_STALE';
    send.resolve({ ok: false, error: { code: 'E_' + reason, op: send.id, reason } });
    await f.tick();
    assert.match(f.notesStatusElement.textContent, action === 'restore' ? /не восстановлена/i : /изменились/i);
    assert.equal(f.queries.length, 3);
    assert.equal(f.commands.length, 1);
  }
});

test('Quick capture keeps proven rejection with its exact submission through selection and book changes', async () => {
  for (const branch of ['selection', 'book', 'visit', 'retype', 'wrong code', 'wrong op']) {
    const f = await readyCapture();
    const row = noteCard('S', 'S0', false);
    f.published();
    await f.answer(1, notesReply('other', [row]));
    f.submitCapture();
    const [send] = f.commands;
    const refusal = await captureCommandOutcome(send, 'NOTES_SOURCE_FIELDS_UNSAFE');
    if (branch === 'selection') f.pick('S');
    if (branch === 'book') {
      f.project('other');
      f.typeCapture(...nextCapture);
    }
    if (branch === 'visit') {
      f.close();
      f.list();
      await f.answer(2, notesReply('again', [row]));
    }
    if (branch === 'retype') {
      f.typeCapture(...nextCapture);
      f.typeCapture(...captured);
    }
    const wrong = branch.startsWith('wrong');
    const status = f.notesStatusElement.textContent;
    send.resolve(wrong ? { ...refusal, error: { ...refusal.error,
      ...(branch === 'wrong op' ? { op: 'cmd.project.notes.update' } : { code: 'E_COMMAND_FAILED' }) } } : refusal);
    await f.tick();
    assert.deepEqual(f.capture(), branch === 'book' ? nextCapture : captured);
    if (wrong) assert.match(f.notesStatusElement.textContent, /не подтверждено/i);
    else assert.equal(f.notesStatusElement.textContent, status);
    assert.equal(f.evaluate('[...captureSubmissions.values()][0].unknown'), wrong);
    assert.equal(f.commands.length, 1);
    assert.equal(f.unload(), true);
  }
});

function holdNotesRowAction(f, control) {
  const history = [];
  let text = f.notesStatusElement.textContent;
  Object.defineProperty(f.notesStatusElement, 'textContent', {
    get: () => text,
    set(value) { text = value; history.push(value); },
  });
  f[control].emit('click');
  assert.equal(f.commands.length, 1);
  const [send] = f.commands;
  assert.equal(send.payload.noteId, 'B');
  assert.equal(send.payload.expectedNotesSourceSha256, f.state().notesSourceSha256);
  return { send, history };
}

function refuseRowAction(send, reason) {
  send.resolve({ ok: false, error: { code: 'E_' + reason, op: send.id, reason } });
}

test('Ordinary Restore reports a refusal only for the same deleted card and source', async () => {
  for (const stage of ['unchanged', 'selection', 'active', 'different source', 'loading']) {
    const f = notesWorkspaceFixture();
    const b = noteCard('B', 'B0', false);
    const removed = { ...b, deleted: true, tombstone: true };
    const s = noteCard('S', 'S0', false);
    const first = notesReply('R1', [removed, s]);
    f.list();
    await f.answer(0, first);
    const { send, history } = holdNotesRowAction(f, 'notesRestoreButton');
    assert.equal(send.id, 'cmd.project.notes.restore');
    f.published();
    if (stage !== 'loading') {
      const current = stage === 'active' ? notesReply('R2', [b, s])
        : stage === 'different source' ? { ...first, notesSourceSha256: notesReply('R3', []).notesSourceSha256 } : first;
      await f.answer(1, current);
      if (stage === 'selection') f.pick('S');
    }
    const editing = stage === 'selection' || stage === 'active';
    if (editing) f.edit('', 'Local edit');
    const before = f.notesStatusElement.textContent;
    history.length = 0;
    assert.equal(send.isCurrent(), stage === 'unchanged');
    refuseRowAction(send, 'NOTES_RESTORE_NOT_APPLIED');
    await f.tick();
    if (stage === 'unchanged') {
      assert.match(f.notesStatusElement.textContent, /по-прежнему удалена/);
      assert.equal(f.notesRestoreButton.disabled, false);
    } else {
      assert.deepEqual(history, [], stage);
      assert.equal(f.notesStatusElement.textContent, before);
    }
    if (stage === 'loading') await f.answer(1, notesReply('R2', [b, s]));
    assert.deepEqual(f.selected(), [stage === 'selection' ? 'S' : 'B']);
    if (editing) {
      assert.deepEqual(f.fields(), ['', 'Local edit']);
      assert.equal(f.notesRestoreButton.hidden, true);
      assert.equal(f.notesSaveButton.disabled, false);
    }
    assert.equal(f.state().notes.find(row => row.id === 'S').body, 'S0');
    assert.equal(f.unload(), editing);
    assert.equal(f.commands.length, 1);
    assert.equal(f.queries.length, 2);
    assert.equal(f.evaluate('notesMutationPending'), 0);
  }
});

test('Ordinary Restore rechecks a successful write without announcing it over a newer deletion', async () => {
  for (const newer of [false, true]) {
    const f = notesWorkspaceFixture();
    const b = noteCard('B', 'B0', false), s = noteCard('S', 'S0', false);
    const removed = { ...b, deleted: true };
    f.list();
    await f.answer(0, notesReply('R1', [removed, s]));
    const { send, history } = holdNotesRowAction(f, 'notesRestoreButton');
    const latest = newer ? notesReply('R3', [removed, s]) : notesReply('R2', [b, s]);
    if (newer) {
      f.published();
      await f.answer(1, latest);
    }
    history.length = 0;
    assert.equal(send.isCurrent(), !newer);
    send.resolve({ ok: true, value: { ok: true, note: { ...b, deleted: false } } });
    await f.tick();
    assert.equal(f.queries.length, newer ? 3 : 2);
    assert.equal(f.state().state, 'loading');
    assert.equal(history.includes('Заметка возвращена'), !newer);
    await f.answer(f.queries.length - 1, latest);
    assert.deepEqual(f.selected(), ['B']);
    assert.equal(f.notesRestoreButton.hidden, !newer);
    assert.equal(f.state().notesSourceSha256, latest.notesSourceSha256);
    assert.equal(f.commands.length, 1);
    assert.equal(f.unload(), false);
  }
});

test('Ordinary row response cannot replace a newer card status or discard a new edit', async () => {
  for (const [action, control] of [['delete', 'notesDeleteButton'], ['attachToScene', 'notesAttachSceneButton']]) {
    for (const stage of ['edit', 'new source', 'selection', 'different book', 'success', 'lost reply']) {
      const f = notesWorkspaceFixture();
      const b = noteCard('B', 'B0', false), s = noteCard('S', 'S0', false);
      f.list();
      await f.answer(0, notesReply('R1', [b, s]));
      const { send, history } = holdNotesRowAction(f, control);
      assert.equal(send.id, 'cmd.project.notes.' + action);
      if (stage === 'selection') f.pick('S');
      if (stage === 'different book') {
        f.project('other');
        f.list();
        await f.answer(f.queries.length - 1, notesReply('R1', [b, s], 'other'));
      }
      const latest = notesReply('R3', [{ ...b, body: 'B3' }, s]);
      if (stage === 'new source' || stage === 'success') {
        f.published();
        await f.answer(1, latest);
      }
      if (stage !== 'lost reply') f.edit('', 'Local edit');
      const before = f.notesStatusElement.textContent;
      const reads = f.queries.length;
      history.length = 0;
      if (stage === 'success') {
        send.resolve({ ok: true, value: { ok: true, note: { ...b, deleted: action === 'delete' } } });
      } else if (stage === 'lost reply') {
        send.resolve({ ok: false, error: { code: 'E_COMMAND_FAILED', op: send.id, reason: 'COMMAND_BRIDGE_FAILED' } });
      } else {
        refuseRowAction(send, 'NOTES_SOURCE_FIELDS_UNSAFE');
      }
      await f.tick();
      if (stage === 'success') {
        assert.equal(f.queries.length, reads + 1);
        assert.equal(history[0], 'loading');
        await f.answer(reads, latest);
      } else if (stage === 'lost reply') {
        assert.match(f.notesStatusElement.textContent, /не подтверждено/i);
        assert.equal(f.queries.length, reads);
      } else {
        assert.deepEqual(history, [], stage);
        assert.equal(f.notesStatusElement.textContent, before);
        assert.equal(f.queries.length, reads);
      }
      assert.equal(f.commands.length, 1);
      assert.deepEqual(f.selected(), [stage === 'selection' ? 'S' : 'B']);
      if (stage !== 'lost reply') assert.deepEqual(f.fields(), ['', 'Local edit']);
      assert.equal(f.unload(), stage !== 'lost reply');
    }
  }
});

async function pendingOrdinaryAction(action = 'restore') {
  const f = notesWorkspaceFixture();
  const b = { ...noteCard('B', 'B0', false), deleted: action === 'restore' };
  const s = noteCard('S', 'S0', false);
  const updated = { ...b, deleted: action === 'delete' };
  if (action === 'attachToScene') Object.assign(updated, { scope: 'scene', sceneId: 'chapter/A.txt', nodeId: 'scene' });
  const first = notesReply('R1', [b, s]);
  const next = notesReply('R2', [updated, s]);
  f.list();
  await f.answer(0, first);
  const controls = { restore: 'notesRestoreButton', delete: 'notesDeleteButton', attachToScene: 'notesAttachSceneButton' };
  const { send, history } = holdNotesRowAction(f, controls[action]);
  assert.equal(send.id, 'cmd.project.notes.' + action);
  return { f, first, next, send, history, async accept() {
    history.length = 0;
    send.resolve({ ok: true, value: { ok: true, note: updated } });
    await f.tick();
  } };
}

test('Ordinary Restore reads back the list after selecting and editing another card', async () => {
  const { f, next, send, history, accept } = await pendingOrdinaryAction();
  f.pick('S');
  f.edit('', ' S1 🦊 ');
  assert.equal(send.isCurrent(), false);
  await accept();
  assert.equal(f.queries.length, 2);
  assert.deepEqual(history, ['loading']);
  assert.equal(f.queries[1].payload.projectId, 'book');
  await f.answer(1, next);
  assert.deepEqual(f.selected(), ['S']);
  assert.deepEqual(f.fields(), ['', ' S1 🦊 ']);
  assert.equal(f.unload(), true);
  f.pick('B');
  assert.equal(f.state().notes.find(row => row.id === 'B').deleted, false);
  assert.equal(f.notesRestoreButton.hidden, true);
  f.pick('S');
  assert.deepEqual(f.fields(), ['', ' S1 🦊 ']);
  assert.equal(f.commands.length, 1);
  assert.equal(f.evaluate('notesMutationPending'), 0);
});

test('Ordinary Restore reads back on reselection without publishing the old card status', async () => {
  for (const reselect of [false, true]) {
    const { f, next, history, accept } = await pendingOrdinaryAction();
    if (reselect) f.pick('B');
    await accept();
    assert.equal(f.queries.length, 2);
    assert.equal(history.includes('Заметка возвращена'), !reselect);
    await f.answer(1, next);
    assert.deepEqual(f.selected(), ['B']);
    assert.equal(f.notesRestoreButton.hidden, true);
    assert.equal(f.commands.length, 1);
    assert.equal(f.unload(), false);
  }
});

test('Ordinary row readback supersedes a query begun before the write was confirmed', async () => {
  for (const action of ['restore', 'delete', 'attachToScene']) {
    for (const stage of ['older first', 'older last', 'same tab']) {
      const { f, first, next, history, accept } = await pendingOrdinaryAction(action);
      f.pick('S');
      f.edit('Title S', 'S1');
      if (stage === 'same tab') {
        f.list();
        await f.answer(1, first);
      } else f.published();
      assert.equal(f.queries.length, 2);
      await accept();
      assert.equal(f.queries.length, 3);
      assert.deepEqual(history, ['loading']);
      if (stage === 'older first') {
        await f.answer(1, first);
        assert.equal(f.state().state, 'loading');
      }
      await f.answer(2, next);
      if (stage === 'older last') await f.answer(1, first);
      assert.equal(f.state().notesSourceSha256, next.notesSourceSha256);
      assert.equal(f.state().notes[0].deleted, action === 'delete');
      if (action === 'attachToScene') assert.equal(f.state().notes[0].scope, 'scene');
      assert.deepEqual(f.selected(), ['S']);
      assert.deepEqual(f.fields(), ['Title S', 'S1']);
      assert.equal(f.unload(), true);
      assert.equal(f.commands.length, 1);
      assert.equal(f.queries.length, 3);
      assert.equal(f.evaluate('notesMutationPending'), 0);
    }
  }
});

test('Ordinary row readback cannot cross a closed panel or a book change and return', async () => {
  for (const stage of ['closed', 'reopened', 'other book', 'returned']) {
    const { f, first, history, accept } = await pendingOrdinaryAction();
    f.pick('S');
    f.edit('Title S', 'S1');
    if (stage === 'closed' || stage === 'reopened') f.close();
    else {
      f.project('other');
      if (stage === 'returned') f.project('book', true);
    }
    if (stage !== 'closed') {
      f.list();
      await f.answer(f.queries.length - 1, { ...first, projectId: stage === 'other book' ? 'other' : 'book' });
      f.pick('S');
      if (stage === 'other book') f.edit('', 'Other');
    }
    const before = f.state(), reads = f.queries.length;
    await accept();
    assert.equal(f.queries.length, reads);
    assert.deepEqual(history, []);
    assert.equal(f.state(), before);
    if (stage !== 'closed') assert.deepEqual(f.fields(), stage === 'other book' ? ['', 'Other'] : ['Title S', 'S1']);
    assert.equal(f.unload(), true);
    assert.equal(f.commands.length, 1);
    assert.equal(f.evaluate('notesMutationPending'), 0);
  }
});

test('Ordinary row readback requires confirmation for the requested note', async () => {
  for (const outcome of ['refusal', 'unknown', 'wrong note', 'no note']) {
    const { f, send, history } = await pendingOrdinaryAction();
    f.pick('S');
    f.edit('', 'S1');
    history.length = 0;
    if (outcome === 'refusal') refuseRowAction(send, 'NOTES_RESTORE_NOT_APPLIED');
    if (outcome === 'unknown') send.resolve({ ok: false, error: {
      code: 'E_COMMAND_FAILED', op: send.id, reason: 'COMMAND_BRIDGE_FAILED',
    } });
    if (outcome === 'wrong note') send.resolve({ ok: true, value: { ok: true, note: noteCard('S', 'S0', false) } });
    if (outcome === 'no note') send.resolve({ ok: true, value: { ok: true } });
    await f.tick();
    assert.equal(f.queries.length, 1);
    assert.equal(f.commands.length, 1);
    assert.deepEqual(history, []);
    assert.deepEqual(f.selected(), ['S']);
    assert.deepEqual(f.fields(), ['', 'S1']);
    assert.equal(f.unload(), true);
  }
});
