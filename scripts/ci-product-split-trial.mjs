import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';

const manifest = JSON.parse(readFileSync(new URL('./ci-product-split-trial-groups.json', import.meta.url), 'utf8'));
const controlFile = 'test/unit/ci-product-split-negative-control.test.mjs';
const controlName = 'CI split trial rejects the injected failing test';
const [mode, group, phase] = process.argv.slice(2);

function stockFiles() {
  const files = ['test/public-build-boundaries.test.cjs'];
  for (const dir of ['test/unit', 'test/electron']) {
    const entries = readdirSync(dir).filter(name => /\.test\.(?:js|cjs|mjs)$/.test(name)).sort();
    assert(entries.length > 0, 'No product tests in ' + dir);
    files.push(...entries.map(name => dir + '/' + name));
  }
  return files;
}

const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' });
assert.equal(head, manifest.productHead);
assert.equal(process.version, 'v' + readFileSync('.node-version', 'utf8').trim());
const injected = mode === 'run' && phase === 'negative';
assert.equal(status, injected ? '?? ' + controlFile + '\n' : '');
const discovered = stockFiles();
assert.equal(discovered.includes(controlFile), injected);
assert.deepEqual(discovered.filter(file => file !== controlFile), manifest.stockFiles);
const assigned = [...manifest.groups.a, ...manifest.groups.b];
assert.equal(new Set(assigned).size, assigned.length);
assert.deepEqual([...assigned].sort(), [...discovered.filter(file => file !== controlFile)].sort());

if (mode === 'validate') {
  console.log('TRIAL SOURCE ' + JSON.stringify({
    head, node: process.version, arch: process.arch, parallelism: availableParallelism(), files: discovered,
  }));
} else if (mode === 'inject') {
  assert(!existsSync(controlFile));
  const source = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n" +
    'test(' + JSON.stringify(controlName) + ', () => assert.fail("intentional trial failure"));\n';
  writeFileSync(controlFile, source, { flag: 'wx' });
  console.log('TRIAL INJECTION ' + JSON.stringify({ file: controlFile, name: controlName }));
} else {
  assert.equal(mode, 'run');
  assert(group === 'a' || group === 'b');
  assert(phase === undefined || (phase === 'negative' && group === 'a'));
  const selected = injected ? [...manifest.groups[group], controlFile] : manifest.groups[group];
  const chosen = new Set(selected);
  const files = discovered.filter(file => chosen.has(file));
  assert.equal(files.length, selected.length);
  console.log('TRIAL SHARD ' + JSON.stringify({ group, phase: phase ?? 'positive', files }));
  const run = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
