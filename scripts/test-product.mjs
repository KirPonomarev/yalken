import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = ['test/public-build-boundaries.test.cjs'];
for (const dir of ['test/unit', 'test/electron']) {
  const entries = readdirSync(dir).filter(name => /\.test\.(?:js|cjs|mjs)$/.test(name)).sort();
  if (!entries.length) throw new Error('No product tests in ' + dir);
  files.push(...entries.map(name => dir + '/' + name));
}

// Allow I/O-bound runs to limit simultaneous files without changing the suite or its timeouts.
const options = ['--test'];
const concurrency = process.env.YALKEN_PRODUCT_TEST_CONCURRENCY;
if (concurrency !== undefined) {
  if (!/^[1-9]\d*$/.test(concurrency) || !Number.isSafeInteger(Number(concurrency))) {
    throw new Error('YALKEN_PRODUCT_TEST_CONCURRENCY must be a positive integer');
  }
  options.push('--test-concurrency=' + concurrency);
}

const run = spawnSync(process.execPath, [...options, ...files], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
