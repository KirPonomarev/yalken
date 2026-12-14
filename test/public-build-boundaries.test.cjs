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

const notesRefresh = 'async function Refresh(){if(!ready||!project||!scene)return;let request=++latest,book=project,doc=scene,answer=await Bridge(Notes,{projectId:book});request!==latest||book!==project||doc!==scene||Adopt(answer!=null&&answer.ok&&answer.projectId===book?answer:null)}';
const notesAdopter = 'function Adopt(value){Project(activeEditor,value,position)}function Audit(value){}';
const notesApplicator = 'function Project(editor,projection,position){if(!editor||editor.isDestroyed)return;let source=projection==null?void 0:projection.manuscriptAuthoring,widgets=projection.notes.map(note=>{let widget={};return widget.className="manuscript-note-reference",widget});editor.view.dispatch(editor.state.tr.setMeta(NoteKey,Decorations.create(editor.state.doc,widgets)).setMeta("addToHistory",!1))}';
function notesRenderer() {
  return [
    'var Module=CommonJS((entry,exports)=>{var Table=Object.freeze({PROJECT_NOTES:"query.projectNotes"});exports.exports=Object.freeze({WORKSPACE_QUERY_IDS:Table})});',
    'var Import=Wrap(Module());var{WORKSPACE_QUERY_IDS:Catalog,OTHER:extra}=Import.default,Notes=Catalog.PROJECT_NOTES,other=extra;',
    'async function Bridge(key,args={}){return window.electronAPI.invokeWorkspaceQueryBridge({queryId:key,payload:args})}',
    'const unicode="🧭";View.prototype.dispatch=function(tx){let run=this._props.dispatchTransaction;run?run.call(this,tx):this.updateState(this.state.apply(tx))};' +
      'var NoteKey=new Key("manuscriptNoteReferences"),Ext=Extension.create({name:"manuscriptNoteReferences",addProseMirrorPlugins(){return[new Plugin({key:NoteKey,state:{init:()=>Decorations.empty,apply:(tr,prev)=>{var next;return(next=tr.getMeta(NoteKey))!=null?next:prev}},props:{decorations:state=>NoteKey.getState(state)}})]}});' +
      notesApplicator + notesAdopter + notesRefresh,
    'window.electronAPI.onSetDirty(message=>{if(message&&typeof message=="object"){let ack=message.ack;if(ack&&ack.kind==="SAVED"){if(ack.savedGeneration===generation){old=ack.savedGeneration,dirty=!1,update()}}else dirty=!!message.state}else dirty=!!message;dirty||Refresh(),done()});',
  ].join('\n');
}

test('MAC-16 computes the Notes path from the verified emitted source', async () => {
  const { mac16NotesBinding } = await import('./support/packaged-scene-review-docx.mjs');
  const fixture = notesRenderer();
  const bind = source => mac16NotesBinding(Buffer.from(source));
  const result = bind(fixture);
  const lines = fixture.split('\n');
  assert.equal(result.hash, require('node:crypto').createHash('sha256').update(fixture).digest('hex'));
  for (const [site, expected] of [['ack', 'Refresh()'], ['send', 'Bridge(Notes'], ['reply', 'request!==latest'],
    ['dispatch', '_props.dispatchTransaction'], ['plugin', '}},props:'],
    ['applied', '}function Adopt'], ['accept', '}']]) {
    const { lineNumber, columnNumber } = result.sites[site];
    assert.ok(lines[lineNumber].startsWith(expected, columnNumber), site);
  }
  assert.equal(result.sites.send.lineNumber, 3);
  assert.equal(result.sites.send.columnNumber, lines[3].indexOf('Bridge(Notes'));
  const renamed = fixture.replaceAll('Refresh', 'NotesForView').replaceAll(/\bBridge\b/gu, 'Query')
    .replaceAll('generation', '$generation').replaceAll(/\bAdopt\b/gu, 'Consume').replaceAll(/\bProject\b/gu, 'ApplyProjection');
  const moved = bind('\n' + renamed);
  assert.ok(moved.hash);
  assert.notEqual(moved.hash, result.hash);
  assert.equal(moved.generation, '$generation');
  assert.equal(moved.sites.ack.lineNumber, result.sites.ack.lineNumber + 1);
  assert.ok(renamed.split('\n').at(-1).startsWith('NotesForView()', moved.sites.ack.columnNumber));

  const wrongAck = fixture.replace('dirty||Refresh()', 'dirty||Foreign()');
  assert.equal(wrongAck.indexOf('Foreign()'), fixture.lastIndexOf('Refresh()'));
  assert.equal(bind(wrongAck).failure, 'notes-binding-missing-ack-call');
  assert.equal(bind(fixture.replace('query.projectNotes', 'query.projectTree')).failure, 'notes-binding-missing-project-notes');
  assert.equal(bind(fixture.replace('request!==latest', 'request===latest')).failure, 'notes-binding-missing-chain');
  assert.equal(bind(fixture.replace('dirty=!1', 'dirty=!0')).failure, 'notes-binding-missing-clean-ack');
  assert.equal(bind(fixture.replace('tr.setMeta(NoteKey', 'tr.setMeta(ForeignKey')).failure, 'notes-binding-missing-adoption-plugin');
  assert.equal(bind(fixture.replace('tr.getMeta(NoteKey)', 'tr.getMeta(ForeignKey)')).failure, 'notes-binding-missing-adoption-plugin-state');
  assert.equal(bind(fixture.replace('editor.view.dispatch(', 'editor.view.inspect(')).failure, 'notes-binding-missing-adoption-dispatch');
  assert.equal(bind(fixture.replace('View.prototype.dispatch=', 'View.prototype.inspect=')).failure, 'notes-binding-missing-view-dispatch');
  assert.equal(bind(fixture + '\n' + notesRefresh.replace('Refresh()', 'Foreign()')).failure, 'notes-binding-ambiguous-chain');
});

test('MAC-16 refuses a same-position Notes consumer that never applies the projection', async () => {
  const vm = require('node:vm');
  const switched = notesRefresh.replace('||Adopt(answer', '||Audit(answer');
  assert.equal(switched.length, notesRefresh.length);
  assert.equal(switched.indexOf('Audit(answer'), notesRefresh.indexOf('Adopt(answer'));
  async function measure(refresh) {
    let queries = 0, applied = 0;
    await vm.runInNewContext(notesAdopter + refresh + ';Refresh()', {
      ready: true, project: 'book', scene: 'scene', latest: 0, Notes: 'query.projectNotes', activeEditor: {}, position: () => 0,
      Bridge: (id, payload) => { assert.equal(id, 'query.projectNotes'); queries += 1; return { ok: true, projectId: payload.projectId }; },
      Project: () => { applied += 1; },
    });
    return { queries, applied };
  }
  assert.deepEqual(await measure(notesRefresh), { queries: 1, applied: 1 });
  assert.deepEqual(await measure(switched), { queries: 1, applied: 0 });
  assert.equal((await observeMac16Query()).state, 'ACCEPTED');
  const other = await observeMac16Query({ renderer: notesRenderer().replace(notesRefresh, switched) });
  assert.equal(other.state, 'UNAVAILABLE');
});

test('MAC-16 requires a new Notes transition in the editor and view captured at Save ACK', async () => {
  const observed = await observeMac16Query();
  assert.deepEqual([observed.state, observed.request, observed.reply, observed.accept], ['ACCEPTED', 4, 4, 4]);
  const preexisting = await observeMac16Query({ preexisting: true });
  const replaced = await observeMac16Query({ replaced: true });
  assert.deepEqual([preexisting.state, replaced.state], ['NO_ACCEPT', 'FOREIGN']);
});

test('MAC-16 identifies the first missing observation after the owned Notes reply', async t => {
  const stages = ['ack', 'send', 'reply', 'dispatch', 'plugin', 'applied', 'accept'];
  const cases = [
    [{ skipStage: 'dispatch' }, 'dispatch', 4],
    [{ skipStage: 'plugin' }, 'plugin', 5],
    [{ skipStage: 'applied' }, 'applied', 6],
    [{ wrongWidget: true }, 'installed', 6],
    [{ skipStage: 'accept' }, 'accept', 7],
  ];
  const observations = [];
  for (const [control] of cases) {
    const query = await observeMac16Query(control);
    assert.deepEqual([query.state, query.generation, query.request, query.reply], ['NO_ACCEPT', 2, 4, 4]);
    observations.push(query);
  }
  assert.deepEqual(observations.map(query => query.progress), cases.map(([{ skipStage }, firstMissing, ordinal]) => ({
    stages: stages.filter(stage => stage !== skipStage), firstMissing, ordinal, issue: null,
  })));
  const healthy = await observeMac16Query();
  assert.equal(healthy.state, 'ACCEPTED');
  assert.deepEqual(healthy.progress, { stages, firstMissing: null, ordinal: null, issue: null });
  const noTransition = await observeMac16Query({ preexisting: true });
  assert.equal(noTransition.state, 'NO_ACCEPT');
  assert.deepEqual(noTransition.progress, { stages, firstMissing: null, ordinal: null, issue: 'transition-unqualified' });
  for (const control of [{ duplicateDispatch: true }, { skipStage: 'plugin', staleAfterGap: true }]) {
    const uncertain = await observeMac16Query(control);
    assert.equal(uncertain.state, 'NO_ACCEPT');
    assert.equal(uncertain.progress.issue, 'ambiguous');
    assert.equal(uncertain.progress.firstMissing, null);
    assert.equal(uncertain.progress.ordinal, null);
  }

  const { mac16NotesEofFields } = await import('./support/packaged-scene-review-docx.mjs');
  const { runProductConsumer } = await productEvidence();
  for (const query of [...observations, healthy]) {
    const fields = mac16NotesEofFields(query);
    const stockRows = historyReceipts.map(row => row.phaseName === 'warm' ? { ...row, ...fields } : row);
    const stock = await runProductConsumer('mac16', sealed, async () => sealed,
      async () => processResult([...Array(45).fill({ phase: 'mac16-history-caret' }), ...stockRows]));
    assert.equal(stock.status, 'PASS');
    const warmEof = stock.receipts.find(row => row.phase === 'mac16-history-eof' && row.phaseName === 'warm');
    assert.deepEqual(warmEof, stockRows.find(row => row.phaseName === 'warm'));
    assert.deepEqual([warmEof.revision, warmEof.name, warmEof.check], [2, 'notes-request-4', query.progress.stages.join('-')]);
    assert.equal(warmEof.operand, query.progress.firstMissing ?? undefined);
    assert.equal(warmEof.step, query.progress.ordinal ?? undefined);
    t.diagnostic(JSON.stringify(fields));
  }
  const firstFailure = { phase: 'mac16-history-first-failure', operand: 'widget-missing' };
  const failureRows = [...historyReceipts.slice(0, 1), firstFailure,
    { ...historyReceipts.find(row => row.phaseName === 'warm'), ...mac16NotesEofFields(observations[0]), outcome: null }];
  const failure = await runProductConsumer('mac16', sealed, async () => sealed, async () => processResult(failureRows, 1));
  assert.equal(failure.status, 'FAIL');
  assert.deepEqual(failure.receipts.find(row => row.phase === firstFailure.phase), firstFailure);
});

test('MAC-16 attributes an incomplete Notes sequence only to the editor and view at ACK', async t => {
  const { mac16NotesEofFields } = await import('./support/packaged-scene-review-docx.mjs');
  const incomplete = { wrongWidget: true, skipStage: 'accept' };
  const owned = await observeMac16Query(incomplete);
  const replaced = await observeMac16Query({ ...incomplete, replaced: true });
  const replacedView = await observeMac16Query({ ...incomplete, replacedView: true });
  const missingHandle = await observeMac16Query({ ...incomplete, missingReplyView: true });
  const fullForeign = await observeMac16Query({ replaced: true });
  assert.equal(fullForeign.state, 'FOREIGN');
  for (const query of [owned, replaced, replacedView, missingHandle]) {
    assert.deepEqual([query.state, query.frame, query.epoch, query.generation, query.request, query.reply],
      ['NO_ACCEPT', owned.frame, 5, 2, 4, 4]);
    assert.deepEqual(query.progress.stages, ['ack', 'send', 'reply', 'dispatch', 'plugin', 'applied']);
    t.diagnostic(JSON.stringify(mac16NotesEofFields(query)));
  }
  assert.deepEqual([owned.progress.firstMissing, owned.progress.ordinal, owned.progress.issue], ['installed', 6, null]);
  assert.deepEqual([replaced, replacedView, missingHandle].map(({ progress }) => [progress.firstMissing, progress.ordinal, progress.issue]),
    [[null, null, 'owner-mismatch'], [null, null, 'owner-mismatch'], [null, null, 'owner-unverified']]);
  const { runProductConsumer } = await productEvidence();
  for (const query of [replaced, replacedView, missingHandle]) {
    const warmReport = mac16NotesEofFields(query);
    const rows = historyReceipts.map(row => row.phaseName === 'warm' ? { ...row, ...warmReport } : row);
    const stock = await runProductConsumer('mac16', sealed, async () => sealed, async () => processResult(rows));
    const receipt = stock.receipts.find(row => row.phase === 'mac16-history-eof' && row.phaseName === 'warm');
    assert.equal(stock.status, 'PASS');
    assert.deepEqual([receipt.code, receipt.operand, receipt.step, receipt.name], ['NO_ACCEPT', query.progress.issue, undefined, undefined]);
  }
});

test('MAC-16 keeps stock Save behind package integrity and independent of Notes observation availability', async () => {
  const { mac16NotesObserver, mac16ObserveSaveWindow, mac16VerifyPackage } =
    await import('./support/packaged-scene-review-docx.mjs');
  const { runProductConsumer } = await productEvidence();
  const rendererRole = 'src/renderer/editor.bundle.js';
  const renderer = notesRenderer();
  const spaced = renderer.replace('return;let request', 'return; let request');
  assert.notEqual(spaced, renderer);
  const phases = [], rows = [];
  const emit = (phase, fields) => { phases.push(phase); rows.push({ phase, ...structuredClone(fields) }); };
  const trace = { at: phase => phases.push(phase) };
  const fixture = (bytes, packaged = bytes) => ({
    head, tree, readSource: path => Buffer.from(path === rendererRole ? bytes : path),
    readPackaged: path => Buffer.from(path === rendererRole ? packaged : path),
    readSeals: () => [{ sha256: asar }, { sha256: '6'.repeat(64) }],
  });
  const foreign = fixture(spaced, renderer);
  assert.throws(() => mac16VerifyPackage(foreign, trace, emit), /packaged source role mismatch/);
  assert.equal(phases.at(-1), 'package-role-equivalence');
  assert.deepEqual(rows, []);
  const unsealed = { ...fixture(spaced), readSeals() { throw Error('unowned package'); } };
  assert.throws(() => mac16VerifyPackage(unsealed, trace, emit), /unowned package/);
  assert.equal(phases.at(-1), 'package-seal');
  assert.deepEqual(rows, []);

  const qualified = mac16VerifyPackage(fixture(spaced), trace, emit);
  const [packageRow] = rows;
  assert.deepEqual(packageRow, { ...historyReceipts[0], code: 'UNAVAILABLE', operand: 'notes-binding-missing-chain' });
  assert.equal(qualified.notesBinding.failure, packageRow.operand);
  assert.equal(rows.length, 1);
  const observer = mac16NotesObserver();
  const protocol = [];
  await observer.arm({ send(method) { protocol.push(method); } }, { frameId: 'fixture' }, {}, qualified.notesBinding);
  const fixtureSave = { epoch: 5, ack: 2, physical: {} };
  await mac16ObserveSaveWindow(fixtureSave, observer, {
    async save() { phases.push('stock-save'); return 'fixture-transaction'; },
    async widget() { phases.push('stock-widget'); },
    async physical(durable) { phases.push('physical-readback'); assert.equal(durable, 'fixture-transaction'); },
    firstFailure: assert.fail,
    emit,
  });
  assert.deepEqual(protocol, []);
  assert.deepEqual(phases.slice(-6), ['mac16-history-package', 'stock-save', 'stock-widget', 'physical-readback',
    'mac16-post-save-capture', 'mac16-post-save']);
  assert.equal(rows[1].query.state, 'UNAVAILABLE');
  assert.equal(rows[2].query.state, 'UNAVAILABLE');

  const stock = await runProductConsumer('mac16', sealed, async () => sealed,
    async () => processResult([...rows, ...historyReceipts.slice(1)]));
  assert.equal(stock.status, 'PASS');
  assert.deepEqual(stock.receipts.find(row => row.phase === packageRow.phase), packageRow);
  assert.notEqual(stock.receipts.find(row => row.phase === 'mac16-post-save').grade, 'OBSERVED');
  const healthy = mac16VerifyPackage(fixture(renderer), trace, emit);
  assert.deepEqual(rows.at(-1), historyReceipts[0]);
  assert.deepEqual(Object.keys(healthy.notesBinding.sites), ['ack', 'send', 'reply', 'dispatch', 'plugin', 'applied', 'accept']);
});

// Feed the observer's installed conditions the distinct V8 operands.
// No renderer, project command or native process is started by this control.
async function observeMac16Query(change = {}) {
  const { mac16NotesObserver, mac16NotesBinding } = await import('./support/packaged-scene-review-docx.mjs');
  const vm = require('node:vm');
  const observer = mac16NotesObserver();
  const binding = mac16NotesBinding(Buffer.from(change.renderer ?? notesRenderer()));
  const bundle = binding.hash;
  const frame = { sessionId: 'session', frameId: 'frame', loaderId: 'loader', targetId: 'page' };
  const url = 'file:///synthetic/editor.bundle.js';
  const note = { id: 'note-selected', leaf: 'selected', offset: 82, textHash: 'A', body: 'selected body' };
  const peer = { id: 'note-peer', leaf: 'peer', offset: 25, textHash: 'B', body: 'peer body' };
  const pin = { project: 'project-fixture', scene: 'scene-fixture', leaf: note.leaf, textHash: note.textHash,
    selectedNote: note, peerNote: peer, url };
  const points = [];
  const event = (method, params) => observer.event({ sessionId: frame.sessionId, method, params });
  const commands = [];
  const handles = new Map();
  let mounted;
  const row = { isConnected: true, getClientRects: () => [{}], dataset: { documentId: pin.scene } };
  const document = { querySelector: () => ({ ordinarySaveDocumentEpoch: 5 }),
    querySelectorAll: selector => selector.startsWith('#editor') ? [mounted.view.dom] : [row] };
  const driver = { targetId: frame.targetId, sessionId: frame.sessionId, async send(method, params) {
    commands.push(method);
    if (method === 'Runtime.enable') event('Runtime.executionContextCreated', {
      context: { id: 7, auxData: { isDefault: true, frameId: frame.frameId } },
    });
    if (method === 'Debugger.enable') event('Debugger.scriptParsed', {
      url, executionContextId: 7, scriptId: '8', hash: change.wrongBundle ? '0'.repeat(64) : bundle,
    });
    if (method === 'Debugger.getPossibleBreakpoints') {
      return { locations: [{ ...params.start, type: change.noReturn ? 'call' : 'return' }] };
    }
    if (method === 'Debugger.setBreakpoint') {
      points.push(params);
      return { actualLocation: change.movedBreakpoint ? { ...params.location, columnNumber: params.location.columnNumber + 1 } : params.location };
    }
    if (method === 'Runtime.callFunctionOn') {
      if (change.driftDuringProof) event('Page.frameNavigated', { frame: { id: frame.frameId, loaderId: 'later' } });
      const compare = vm.runInNewContext('(' + params.functionDeclaration + ')', { document });
      const refs = params.arguments.map(arg => Object.hasOwn(arg, 'objectId') ? handles.get(arg.objectId) : arg.value);
      return { result: { value: Reflect.apply(compare, handles.get(params.objectId), refs) } };
    }
  } };
  await observer.arm(driver, frame, pin, binding);
  if (binding.failure || change.wrongBundle || change.noReturn || change.movedBreakpoint) return observer.finish(5, 2);
  assert.equal(points.length, 7);
  const stack = point => ({ ...point.location, url });
  const entries = [note, peer].map(n => ({ id: n.id, body: n.body, contentHash: '7'.repeat(64), manuscript: { kind: 'footnote',
    reference: { sceneId: n.leaf, offsetUtf16: n.offset, sourceTextSha256: n.textHash } } }));
  const r = { ok: true, projectId: pin.project, notes: entries, manuscriptAuthoring: { available: true, projectId: pin.project, sceneId: note.leaf,
    expectedSceneSha256: '5'.repeat(64), sourceTextSha256: note.textHash } };
  const installed = change.wrongWidget ? peer.id : note.id;
  const matchingWidgets = [{ spec: { key: installed + ':' + entries[0].contentHash + ':1' } }];
  const metadata = { find: () => matchingWidgets };
  const beforeNotes = { find: () => change.preexisting ? matchingWidgets : [] };
  const before = { notes: beforeNotes };
  const after = change.preexisting ? before : { notes: change.wrongMetadata ? { ...metadata } : metadata };
  const makeEditor = () => {
    const editor = { state: before, view: { state: before } };
    editor.view.dom = { editor, isConnected: true };
    return editor;
  };
  const active = makeEditor(), replacement = makeEditor(), anotherView = makeEditor().view;
  anotherView.dom.editor = active;
  const tx = { getMeta: () => metadata }, unrelatedTx = { getMeta: () => metadata };
  const NoteKey = { getState: current => current.notes };
  const stages = Object.keys(binding.sites);
  let deliverLate;
  for (const [i, point] of points.entries()) {
    if (i === change.stopAt) break;
    const stage = stages[i];
    if (stage === change.skipStage || (stage === 'applied' && change.skipApplication) || (stage === 'plugin' && change.skipPlugin)) continue;
    const editor = change.replaced && i >= 2 ? replacement : active;
    if (change.replacedView && i >= 2) editor.view = anotherView;
    if (stage === 'applied' || stage === 'accept') editor.state = editor.view.state = after;
    mounted = editor;
    const operand = { project: pin.project, scene: pin.scene, book: pin.project, doc: pin.scene,
      generation: i === 2 && change.generation ? 3 : 2, document,
      dirty: false, message: { ack: { kind: 'SAVED', savedGeneration: 2, latestEditGeneration: 2 } },
      request: i === 2 && change.stale ? 3 : 4, latest: stage === 'applied' && change.staleAfterGap ? 5 : 4,
      answer: i === 2 && change.foreign ? { ...r, projectId: 'other' } : r,
      editor, activeEditor: change.otherEditor ? { ...editor } : editor, projection: r,
      NoteKey, dispatchView: editor.view, tx, tr: change.wrongTransaction ? unrelatedTx : tx, prev: beforeNotes,
      next: change.wrongPluginResult ? { ...metadata } : metadata };
    operand.console = { debug(token, kind, value, ...refs) {
      const callFrames = [stack(point)];
      if (stage === 'send' && !change.otherCaller) callFrames.push(stack(points[0]));
      if (stage === 'dispatch') callFrames.push(stack({ location: { scriptId: '8', ...binding.dispatchCall } }));
      if (stage === 'dispatch' || stage === 'applied') {
        callFrames.push(stack({ location: { scriptId: '8', ...binding.applyCall } }));
        const source = change.otherAdopter && stage === 'applied' ? binding.sites.ack : binding.adoptCall;
        callFrames.push(stack({ location: { scriptId: '8', ...source } }));
      }
      const objects = refs.map((ref, index) => {
        if (change.missingReplyView && stage === 'reply' && index === 1) return { type: 'object' };
        const objectId = 'object:' + handles.size;
        handles.set(objectId, ref);
        return { type: 'object', objectId };
      });
      const sample = { type: 'debug', executionContextId: i === 2 && change.context ? 9 : 7, stackTrace: { callFrames },
        args: [...[token, kind, value].map(v => ({ value: v })), ...objects] };
      if (i === 2 && change.late) {
        deliverLate = () => event('Runtime.consoleAPICalled', sample);
        return;
      }
      event('Runtime.consoleAPICalled', sample);
      if (i === 0 && change.duplicateAck) event('Runtime.consoleAPICalled', sample);
      if (stage === 'dispatch' && change.duplicateDispatch) event('Runtime.consoleAPICalled', sample);
    } };
    assert.equal(vm.runInNewContext('(function () { return ' + point.condition + '; }).call(dispatchView)', operand), false);
    if (deliverLate) break;
  }
  if (change.navigate) event('Page.frameNavigated', { frame: { id: frame.frameId, loaderId: 'later' } });
  const observation = await observer.finish(5, 2);
  assert.equal(commands.at(-1), 'Debugger.disable');
  if (deliverLate) {
    deliverLate();
    assert.deepEqual(observer.snapshot(5, 2), observation);
  }
  return observation;
}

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
    [{ otherCaller: true }, 'FOREIGN'], [{ foreign: true }, 'FOREIGN'], [{ navigate: true }, 'FOREIGN'], [{ stale: true }, 'STALE'],
    [{ duplicateAck: true }, 'FOREIGN'], [{ generation: true }, 'FOREIGN'], [{ context: true }, 'FOREIGN'], [{ late: true }, 'NO_REPLY'],
    [{ skipApplication: true }, 'NO_ACCEPT'], [{ otherEditor: true }, 'NO_ACCEPT'], [{ wrongWidget: true }, 'NO_ACCEPT'],
    [{ otherAdopter: true }, 'FOREIGN'], [{ stopAt: 4 }, 'NO_ACCEPT'],
    [{ skipStage: 'dispatch' }, 'NO_ACCEPT'], [{ skipStage: 'accept' }, 'NO_ACCEPT'], [{ skipPlugin: true }, 'NO_ACCEPT'],
    [{ wrongTransaction: true }, 'NO_ACCEPT'], [{ wrongPluginResult: true }, 'NO_ACCEPT'],
    [{ wrongMetadata: true }, 'NO_ACCEPT'], [{ replacedView: true }, 'FOREIGN'], [{ driftDuringProof: true }, 'FOREIGN'],
    [{ renderer: notesRenderer().replace('return;let request', 'return; let request') }, 'UNAVAILABLE'],
    [{ wrongBundle: true }, 'FOREIGN'], [{ movedBreakpoint: true }, 'UNAVAILABLE'], [{ noReturn: true }, 'UNAVAILABLE']]) {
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
