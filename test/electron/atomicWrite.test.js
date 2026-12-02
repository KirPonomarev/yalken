const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const fileManager = require('../../src/utils/fileManager');
const { durableSaveTransaction } = require('../../src/core/save-coordinator-v1.cjs');

async function createTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'craftsman-'));
}

test('writeFileAtomic writes and overwrites files', async (t) => {
  const tempDir = await createTempDir();
  t.after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const filePath = path.join(tempDir, 'nested', 'dir', 'file.txt');
  const first = await fileManager.writeFileAtomic(filePath, 'first');
  assert.equal(first.success, true);
  assert.equal(await fs.readFile(filePath, 'utf8'), 'first');

  const second = await fileManager.writeFileAtomic(filePath, 'second');
  assert.equal(second.success, true);
  assert.equal(await fs.readFile(filePath, 'utf8'), 'second');
});

test('writeFileAtomic fails on directory targets without altering them', async (t) => {
  const tempDir = await createTempDir();
  t.after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const dirPath = path.join(tempDir, 'targetDir');
  await fs.mkdir(dirPath, { recursive: true });

  const result = await fileManager.writeFileAtomic(dirPath, 'nope');
  assert.equal(result.success, false);

  const stat = await fs.lstat(dirPath);
  assert.equal(stat.isDirectory(), true);
});

test('writeFileAtomic keeps original content on write failures', async (t) => {
  const tempDir = await createTempDir();
  t.after(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const filePath = path.join(tempDir, 'locked.txt');
  await fs.writeFile(filePath, 'keep', 'utf8');
  if (process.platform !== 'win32') await fs.chmod(filePath, 0o600);
  const original = await fs.lstat(filePath);

  const originalRename = fs.rename;
  let forcedFailures = 0;
  fs.rename = async (sourcePath, destinationPath, ...args) => {
    if (
      path.resolve(destinationPath) === path.resolve(filePath)
      && String(sourcePath).endsWith('.tmp')
    ) {
      forcedFailures += 1;
      const error = new Error('deterministic atomic replacement failure');
      error.code = 'EACCES';
      throw error;
    }
    return originalRename.call(fs, sourcePath, destinationPath, ...args);
  };

  try {
    const result = await fileManager.writeFileAtomic(filePath, 'replace');
    assert.equal(result.success, false);
    assert.equal(forcedFailures, 2);
    assert.equal(await fs.readFile(filePath, 'utf8'), 'keep');
    const restored = await fs.lstat(filePath);
    assert.deepEqual([restored.dev, restored.ino, restored.mode], [original.dev, original.ino, original.mode]);
    assert.deepEqual(await fs.readdir(tempDir), ['locked.txt']);
  } finally {
    fs.rename = originalRename;
  }
});

const posixOnly = { skip: process.platform === 'win32' };
const writers = [
  ['fileManager', (file, content) => fileManager.writeFileAtomic(file, content)],
  ['durable coordinator', (file, content) => durableSaveTransaction({ filePath: file, content, revision: 1 })],
];
const modeOf = stat => stat.mode & 0o777;

test('atomic writers preserve existing POSIX modes under a restrictive umask', posixOnly, async t => {
  const directory = await createTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sibling = path.join(directory, 'sibling');
  await fs.writeFile(sibling, 'untouched', { mode: 0o600 });
  const originalSibling = await fs.lstat(sibling);
  const previousMask = process.umask(0o077);
  try {
    for (const [name, write] of writers) {
      for (const mode of [0o600, 0o640, 0o644]) {
        const target = path.join(directory, `${name}-${mode.toString(8)}`);
        await fs.writeFile(target, 'previous');
        await fs.chmod(target, mode);
        const original = await fs.lstat(target);
        assert.equal((await write(target, 'replacement')).success, true, name);
        const published = await fs.lstat(target);
        assert.notEqual(published.ino, original.ino, name);
        assert.equal(modeOf(published), mode, name);
        assert.equal(await fs.readFile(target, 'utf8'), 'replacement', name);
      }
      const fresh = path.join(directory, `${name}-absent`);
      assert.equal((await write(fresh, 'new')).success, true, name);
      assert.equal(modeOf(await fs.lstat(fresh)), 0o600, name);
      assert.equal(await fs.readFile(fresh, 'utf8'), 'new', name);
    }
  } finally {
    process.umask(previousMask);
  }
  const finalSibling = await fs.lstat(sibling);
  assert.deepEqual([finalSibling.ino, finalSibling.mode], [originalSibling.ino, originalSibling.mode]);
  assert.equal(await fs.readFile(sibling, 'utf8'), 'untouched');
  assert.ok((await fs.readdir(directory)).every(file => !/\.(?:tmp|old)$/u.test(file)));
});

test('failure to set the owned temporary mode leaves the incumbent intact', posixOnly, async t => {
  const directory = await createTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'restricted');
  await fs.writeFile(target, 'incumbent');
  await fs.chmod(target, 0o640);
  const incumbent = await fs.lstat(target);
  const originalOpen = fs.open;
  let failures = 0;
  fs.open = async function (file, flags, ...args) {
    const handle = await originalOpen.call(this, file, flags, ...args);
    if (path.dirname(file) === directory && file.endsWith('.tmp') && flags === 'wx') {
      handle.chmod = async mode => {
        assert.equal(mode, 0o640);
        assert.equal((await handle.stat()).mode & 0o077, 0);
        failures += 1;
        throw Object.assign(new Error('synthetic chmod failure'), { code: 'EIO' });
      };
    }
    return handle;
  };
  try {
    assert.deepEqual(await fileManager.writeFileAtomic(target, 'uncertain'), {
      success: false, error: 'synthetic chmod failure',
    });
    await assert.rejects(durableSaveTransaction({ filePath: target, content: 'uncertain' }), {
      code: 'E_SAVE_TEMP_WRITE', phase: 'TEMP_WRITE',
    });
  } finally {
    fs.open = originalOpen;
  }
  const held = await fs.lstat(target);
  assert.equal(failures, 2);
  assert.deepEqual([held.dev, held.ino, held.mode], [incumbent.dev, incumbent.ino, incumbent.mode]);
  assert.equal(await fs.readFile(target, 'utf8'), 'incumbent');
  assert.deepEqual(await fs.readdir(directory), ['restricted']);
});

test('mode drift before the old-name fallback cannot publish the stale replacement', posixOnly, async t => {
  const directory = await createTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'restricted');
  await fs.writeFile(target, 'incumbent');
  await fs.chmod(target, 0o640);
  const original = await fs.lstat(target);
  const rename = fs.rename;
  let attempts = 0;
  fs.rename = async function (from, to, ...args) {
    if (to === target && from.endsWith('.tmp')) {
      attempts += 1;
      if (attempts === 1) {
        await fs.chmod(target, 0o600);
        throw Object.assign(new Error('synthetic first rename failure'), { code: 'EACCES' });
      }
    }
    return rename.call(this, from, to, ...args);
  };
  try {
    assert.deepEqual(await fileManager.writeFileAtomic(target, 'uncertain'), {
      success: false, error: 'Target file changed before replacement',
    });
  } finally {
    fs.rename = rename;
  }
  const held = await fs.lstat(target);
  assert.equal(attempts, 1);
  assert.deepEqual([held.dev, held.ino, modeOf(held)], [original.dev, original.ino, 0o600]);
  assert.equal(await fs.readFile(target, 'utf8'), 'incumbent');
  assert.deepEqual(await fs.readdir(directory), ['restricted']);
});

test('atomic writers refuse detectable mode drift before the first publication', posixOnly, async t => {
  const directory = await createTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const originalLstat = fs.lstat;
  for (const [name, write] of writers) {
    const target = path.join(directory, name);
    await fs.writeFile(target, 'incumbent');
    await fs.chmod(target, 0o640);
    const original = await fs.lstat(target);
    let targetReads = 0;
    fs.lstat = async function (file, ...args) {
      if (file === target && ++targetReads === 2) await fs.chmod(target, 0o600);
      return originalLstat.call(this, file, ...args);
    };
    try {
      if (name === 'fileManager') {
        assert.deepEqual(await write(target, 'stale'), { success: false, error: 'Target file changed before replacement' });
      } else {
        await assert.rejects(write(target, 'stale'), { code: 'E_SAVE_ATOMIC_PUBLISH', phase: 'ATOMIC_PUBLISH' });
      }
    } finally {
      fs.lstat = originalLstat;
    }
    const held = await fs.lstat(target);
    assert.equal(targetReads, 2);
    assert.deepEqual([held.dev, held.ino, modeOf(held)], [original.dev, original.ino, 0o600]);
    assert.equal(await fs.readFile(target, 'utf8'), 'incumbent');
  }
  assert.ok((await fs.readdir(directory)).every(file => !/\.(?:tmp|old)$/u.test(file)));
});

test('a deliberately narrowed save adapter accepts the original temporary open signature', async t => {
  const directory = await createTempDir();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'owned');
  await fs.writeFile(target, 'incumbent');
  let creates = 0;
  const adapter = {
    open(file, flags, ...args) {
      assert.equal(path.dirname(file), directory);
      assert.equal(flags, 'wx');
      assert.deepEqual(args, []);
      creates += 1;
      return fs.open(file, flags);
    },
    rename: fs.rename,
    readFile: fs.readFile,
  };
  const receipt = await durableSaveTransaction({ filePath: target, content: 'replacement', fsAdapter: adapter });
  assert.equal(receipt.success, true);
  assert.equal(creates, 1);
  assert.equal(await fs.readFile(target, 'utf8'), 'replacement');
  assert.deepEqual(await fs.readdir(directory), ['owned']);
});
