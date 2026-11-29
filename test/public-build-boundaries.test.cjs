const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const afterPack = require('../scripts/after-pack.cjs');
const resources = require('../scripts/build-atlas-language-resources.cjs');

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
