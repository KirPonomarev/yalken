const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { runInNewContext } = require('node:vm');

async function loadModule(relativePath) {
  const fileUrl = pathToFileURL(path.join(process.cwd(), relativePath)).href;
  return import(fileUrl);
}

async function loadRuntime() {
  return loadModule(path.join('src', 'core', 'runtime.mjs'));
}

test('browser-safe hash keeps SHA-256 vectors without node crypto imports', async () => {
  const hash = await loadModule(path.join('src', 'core', 'browser-safe-hash.mjs'));

  assert.equal(
    hash.sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    hash.sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  assert.equal(
    hash.sha256Hex('emoji \u{1f600}'),
    'c07e2aa9faa2a31318dc2cbb7c3cd38386e3a9667b9355c5f285f561f4ca1bcd',
  );
});

test('browser-safe SHA uses typed padding and keeps UTF-8 bytes in both encoder branches', async t => {
  const relativePath = path.join('src', 'core', 'browser-safe-hash.mjs');
  const native = await loadModule(relativePath);
  const source = fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');
  const paddingEnd = '  const hash = SHA256_INITIAL.slice();';
  assert.equal(source.split(paddingEnd).length, 2);
  const observedSource = source.replaceAll('export function ', 'function ')
    .replace(paddingEnd, '  observePadding(bytes, bitLength);\n' + paddingEnd);
  const cases = [
    ...[0, 55, 56, 63, 64, 65].map(size => ['ASCII ' + size, 'x'.repeat(size)]),
    ['multibyte', 'Лена café e\u0301'],
    ['surrogate pair', '\ud83d\udd39'],
    ['lone high surrogate', 'a\ud800b'],
    ['lone low surrogate', 'a\udc00b'],
  ];

  for (const [mode, encoder] of [['TextEncoder', TextEncoder], ['fallback', undefined]]) {
    let observed;
    const hash = runInNewContext(observedSource + '\nsha256Hex;', {
      TextEncoder: encoder,
      observePadding(bytes, bitLength) {
        observed = {
          bytes: Buffer.from(bytes),
          bitLength,
          storage: Object.prototype.toString.call(bytes),
        };
      },
    }, { filename: 'observed-browser-safe-hash.mjs' });
    for (const [label, text] of cases) {
      const expectedBytes = Buffer.from(text, 'utf8');
      const expectedHash = createHash('sha256').update(expectedBytes).digest('hex');
      const padded = Buffer.alloc(Math.ceil((expectedBytes.length + 9) / 64) * 64);
      expectedBytes.copy(padded);
      padded[expectedBytes.length] = 0x80;
      padded.writeBigUInt64BE(BigInt(expectedBytes.length) * 8n, padded.length - 8);

      observed = null;
      assert.equal(native.sha256Hex(text), expectedHash, label);
      assert.equal(hash(text), expectedHash, mode + ' ' + label);
      assert.ok(observed, mode + ' ' + label);
      assert.deepEqual(observed.bytes, padded, mode + ' ' + label);
      assert.equal(observed.bitLength, expectedBytes.length * 8, mode + ' ' + label);
      assert.equal(observed.storage, '[object Uint8Array]', mode + ' ' + label);
    }
  }
  t.diagnostic('BROWSER_SHA_TYPED_PADDING ' + JSON.stringify({ cases: cases.length, encoderModes: 2 }));
});

test('core state hash keeps canonical SHA-256 semantics', async () => {
  const runtime = await loadRuntime();

  assert.equal(
    runtime.hashCoreState(runtime.createInitialCoreState()),
    '17bbb03ed8575017073ce668d34f138c1a05b649bf201f561e7799419c0cdb59',
  );
});

test('renderer bundle stays free of node crypto runtime requirements', () => {
  const bundle = fs.readFileSync(
    path.join(process.cwd(), 'src', 'renderer', 'editor.bundle.js'),
    'utf8',
  );
  const runtimeSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'core', 'runtime.mjs'),
    'utf8',
  );
  const derivedSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'derived', 'deriveView.mjs'),
    'utf8',
  );
  const hashSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'core', 'browser-safe-hash.mjs'),
    'utf8',
  );

  assert.equal(bundle.includes('node:crypto'), false);
  assert.equal(bundle.includes('__require("node:'), false);
  assert.equal(bundle.includes("__require('node:"), false);
  assert.equal(runtimeSource.includes('node:crypto'), false);
  assert.equal(derivedSource.includes('node:crypto'), false);
  assert.equal(hashSource.includes('node:crypto'), false);
});

test('core runtime executes create + text edit mutations through canonical commands', async () => {
  const runtime = await loadRuntime();
  const initial = runtime.createInitialCoreState();

  const createResult = runtime.reduceCoreState(initial, {
    type: runtime.CORE_COMMAND_IDS.PROJECT_CREATE,
    payload: { projectId: 'project-1', title: 'Draft', sceneId: 'scene-a' },
  });
  assert.equal(createResult.ok, true);

  const editResult = runtime.reduceCoreState(createResult.state, {
    type: runtime.CORE_COMMAND_IDS.PROJECT_APPLY_TEXT_EDIT,
    payload: { projectId: 'project-1', sceneId: 'scene-a', text: 'Core SoT executable' },
  });

  assert.equal(editResult.ok, true);
  assert.equal(
    editResult.state.data.projects['project-1'].scenes['scene-a'].text,
    'Core SoT executable',
  );
  assert.ok(editResult.state.data.lastCommandId >= 2);
});
