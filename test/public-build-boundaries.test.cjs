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
