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
  status: 'APP_TRANSFER_READBACK_PASS', members: 535, metadataCompanions: 1, archiveBytes: 1234,
  nativeChanges: { inode: 535 }, archiveSha256: 'd'.repeat(64), manifestSha256: 'e'.repeat(64), asarSha256: asar,
};
const markdownReceipts = [
  { phase: 'mac05-markdown-exit', name: 'warm', ...eof },
  { phase: 'mac05-markdown-exit', name: 'cold', ...eof },
  { phase: 'mac05-markdown-complete', head, tree, asarSha256: 'sha256:' + asar, warmPid: 7, coldPid: 8 },
];
const docxReceipts = [
  { phase: 'mac07-owned-docx-preview-visible', positive: true, over: true, noWrite: true },
  { phase: 'mac07-owned-docx-eof', ...eof },
  { phase: 'mac07-owned-docx-draft-at-eof', saved: true, revision: 1 },
];
const historyReceipts = [
  { phase: 'mac16-history-package', head, tree, asarSha256: asar },
  { phase: 'mac16-history-eof', phaseName: 'prep', ...eof },
  { phase: 'mac16-history-eof', phaseName: 'warm', ...eof },
  { phase: 'mac16-history-closed-readback', stage: 'raw-warm-eof', transactionId: 'd'.repeat(64) },
  { phase: 'mac16-history-eof', phaseName: 'cold', ...eof },
  { phase: 'mac16-history-closed-readback', stage: 'qualified-cold-eof', transactionId: 'd'.repeat(64) },
];

test('Product accepts completed stock evidence and allows a later compatible consumer after isolated failure', async () => {
  const { runProductConsumer } = await productEvidence();
  const queue = [
    ['mac16', historyReceipts, 0, 'PASS'],
    ['mac16', [{ phase: 'mac16-history-first-failure', operand: 'profile-create', detail: 'private' }], 1, 'FAIL'],
    ['archive', [archiveReceipt], 0, 'PASS'],
    ['archive', [{ status: 'APP_TRANSFER_STOP', code: 'ARCHIVE_GZIP' }], 1, 'FAIL'],
    ['mac05', markdownReceipts, 0, 'PASS'],
    ['mac07', docxReceipts, 0, 'PASS'],
  ];
  for (const [name, rows, exit, expected] of queue) {
    const calls = [];
    const result = await runProductConsumer(name, sealed, async () => { calls.push('guard'); return sealed; },
      async () => { calls.push('stock'); return processResult(rows, exit); });
    assert.deepEqual(calls, ['guard', 'stock', 'guard']);
    assert.deepEqual([result.status, result.original, result.started, result.completed], [expected, true, true, exit === 0]);
    assert.ok(!JSON.stringify(result).includes('private'));
    if (expected === 'PASS' && name === 'archive') assert.equal(result.receipts[0].physicalRoles, 535);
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
  for (const row of [{ ...archiveReceipt, members: 534 }, { ...archiveReceipt, nativeChanges: { inode: 0 } }]) {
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
