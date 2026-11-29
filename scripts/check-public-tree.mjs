import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

// Run after staging and before the first push. CI repeats the same check.
// Hashes apply only to the binary assets approved for public distribution.
const binaryAssets = new Map([
  ['build/icon.icns', '7760f07f392af5d8611564778231c36a357b1efd9cbf204a103b9b5013aa030a'],
  ['build/icon.png', '49a07604f7400f410093a69f03f7ca637b1db3edded60c448a8bfc58598f5ae7'],
  ['src/renderer/assets/logo.png', '49a07604f7400f410093a69f03f7ca637b1db3edded60c448a8bfc58598f5ae7'],
  ['src/renderer/assets/fonts/RobotoMono-Variable.ttf', '66a80e79d17e4c7cabd162e2916578a4cc08fd19eef6e2a643305eae9c567b2b'],
  ['src/renderer/assets/fonts/RobotoMono-Italic-Variable.ttf', '49ac343bb7b070071e53f0a8a501d68d140ed98ebd0a43b6b8fb96cf22f09ff7'],
  ['test/fixtures/docx-pending-deleted-comment-import.docx', '796093baf899f924a0e9f401cbc9c241144931a96beecab71e20655a2641fabf'],
]);
const rootFiles = new Set([
  'AGENTS.md', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.txt',
  'package.json', 'package-lock.json', '.gitattributes', '.gitignore', '.node-version', '.githooks/pre-push',
]);
const contentChecks = [
  ['private home or volume', /(?:\/Volumes\/(?:T7[^/ \n]*|Work)\/|\/Users\/[a-z0-9_.-]+\/(?:Documents|Library|Desktop|\.codex)\/)/i],
  ['private key material', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ['credential', /(?:github_pat_[a-zA-Z0-9_]{30,}|gh[pousr]_[a-zA-Z0-9]{30,}|AKIA[A-Z0-9]{16})/],
];
const textFile = /\.(?:c|css|cjs|html|js|json|md|mjs|py|svg|ts|txt|ya?ml)$/i;
const sourceTree = /^(?:src|scripts|test)\//;
const workflow = /^\.github\/workflows\/[a-z0-9-]+\.yml$/;
const problems = [];

const revision = process.argv[2];
if (revision && !/^[a-f0-9]{40}$/.test(revision)) throw new Error('Expected a full commit ID');
const tree = revision
  ? ['ls-tree', '-r', '-z', revision]
  : ['ls-files', '--stage', '-z'];
const files = execFileSync('git', tree, { encoding: 'utf8' }).split('\0').filter(Boolean);
const blobLimit = 32 * 1024 * 1024;
const batchLimit = 16 * 1024 * 1024;

function* readBlobs(entries) {
  if (!entries.length) return;
  const input = entries.map(entry => entry.oid).join('\n') + '\n';
  const metadata = execFileSync('git', ['cat-file', '--batch-check'], {
    input, encoding: 'ascii', maxBuffer: Math.max(1024, entries.length * 100),
  }).trimEnd().split('\n');
  if (metadata.length !== entries.length) throw new Error('Incomplete Git object list');

  let first = 0;
  let batchBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const [oid, type, length] = metadata[i].split(' ');
    const size = Number(length);
    if (oid !== entries[i].oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > blobLimit) {
      throw new Error(`Invalid or oversized Git blob for ${entries[i].file}`);
    }
    const frameBytes = metadata[i].length + 1 + size + 1;
    if (i > first && batchBytes + frameBytes > batchLimit) {
      yield* readBatch(entries, metadata, first, i, batchBytes);
      first = i;
      batchBytes = 0;
    }
    batchBytes += frameBytes;
  }
  yield* readBatch(entries, metadata, first, entries.length, batchBytes);
}

function* readBatch(entries, metadata, start, end, batchBytes) {
  const input = entries.slice(start, end).map(entry => entry.oid).join('\n') + '\n';
  const output = execFileSync('git', ['cat-file', '--batch', '--buffer'], { input, maxBuffer: batchBytes });
  if (output.length !== batchBytes) throw new Error('Incomplete Git batch');
  let offset = 0;
  for (let i = start; i < end; i++) {
    const header = metadata[i];
    const size = Number(header.slice(header.lastIndexOf(' ') + 1));
    const body = offset + header.length + 1;
    if (output.toString('ascii', offset, body) !== header + '\n' || output[body + size] !== 10) {
      throw new Error(`Unexpected Git batch response for ${entries[i].file}`);
    }
    yield { file: entries[i].file, bytes: output.subarray(body, body + size) };
    offset = body + size + 1;
  }
}

const entries = [];
for (const entry of files) {
  const tab = entry.indexOf('\t');
  const [mode, second, third] = entry.slice(0, tab).split(' ');
  const file = entry.slice(tab + 1);
  if (!/^100(?:644|755)$/.test(mode) || (revision ? second !== 'blob' : third !== '0')) {
    problems.push(`${file}: unsupported Git entry`);
    continue;
  }
  entries.push({ file, oid: revision ? third : second });
}
for (const { file, bytes } of readBlobs(entries)) {
  if (binaryAssets.has(file)) {
    if (createHash('sha256').update(bytes).digest('hex') !== binaryAssets.get(file)) {
      problems.push(`${file}: binary asset needs review`);
    }
    continue;
  }
  const permitted = rootFiles.has(file) || workflow.test(file) ||
    (sourceTree.test(file) && (textFile.test(file) || basename(file) === 'LICENSE'));
  if (!permitted || bytes.includes(0) || /(?:^|\/)(?:\.env(?:\.|$)|node_modules\/|\.git\/|\.\.\/)/.test(file)) {
    problems.push(`${file}: outside the reviewed source tree`);
    continue;
  }
  const body = bytes.toString('utf8');
  for (const [label, expression] of contentChecks) {
    if (expression.test(body)) problems.push(`${file}: ${label}`);
  }
}
if (problems.length) throw new Error(problems.join('\n'));
console.log(`Checked ${files.length} tracked public files.`);
