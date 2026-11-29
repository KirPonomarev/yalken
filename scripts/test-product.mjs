import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const files = ['test/public-build-boundaries.test.cjs'];
for (const dir of ['test/unit', 'test/electron']) {
  const entries = readdirSync(dir).filter(name => /\.test\.(?:js|cjs|mjs)$/.test(name)).sort();
  if (!entries.length) throw new Error('No product tests in ' + dir);
  files.push(...entries.map(name => dir + '/' + name));
}
const run = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
