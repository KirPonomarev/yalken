'use strict';

const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const { joinPathSegmentsWithinRoot } = require('../../core/io/path-boundary');

async function writeOwnedStage(directory, tempPath, filePath, buffer, options) {
  const physicalParent = await fs.realpath(directory);
  const parent = await fs.lstat(physicalParent, { bigint: true });
  if (!parent.isDirectory()) throw Error('ATOMIC_WRITE_PARENT_INVALID');
  const stage = path.join(physicalParent, path.basename(tempPath));
  const destination = path.join(physicalParent, path.basename(filePath));
  const sameObject = (left, right) => left.dev === right.dev && left.ino === right.ino;
  const parentIsCurrent = async () => await fs.realpath(directory) === physicalParent
    && sameObject(parent, await fs.lstat(physicalParent, { bigint: true }));
  const handle = await fs.open(stage, 'wx');
  let owner, sealed, closed = false, published = false;
  const matchesStage = entry => entry?.isFile() && entry.nlink === 1n && sameObject(owner, entry)
    && entry.size === sealed.size && entry.mtimeNs === sealed.mtimeNs && entry.ctimeNs === sealed.ctimeNs;
  const ownsStage = async () => owner && sealed && await parentIsCurrent()
    && matchesStage(await fs.lstat(stage, { bigint: true }));
  const ownsStageNow = () => fsSync.realpathSync.native(directory) === physicalParent
    && sameObject(parent, fsSync.lstatSync(physicalParent, { bigint: true }))
    && matchesStage(fsSync.lstatSync(stage, { bigint: true, throwIfNoEntry: false }));
  try {
    owner = await handle.stat({ bigint: true });
    try {
      await handle.writeFile(buffer);
    } finally {
      sealed = await handle.stat({ bigint: true }).catch(() => null);
    }
    if (!sealed || sealed.size !== BigInt(buffer.byteLength)) throw Error('ATOMIC_WRITE_STAGE_CHANGED');
    await handle.close();
    closed = true;
    await options.beforePublish?.();
    if (!await ownsStage() || !ownsStageNow()) throw Error('ATOMIC_WRITE_STAGE_CHANGED');
    options.assertCurrent?.({ destination, parent });
    await fs.rename(stage, destination);
    published = true;
  } finally {
    if (!closed) await handle.close().catch(() => {});
    if (!published) {
      try {
        if (await ownsStage() && ownsStageNow()) await fs.unlink(stage);
      } catch {
        // An uncertain path is left alone and the original refusal is preserved.
      }
    }
  }
}

async function writeBufferAtomic(filePath, buffer, options = {}) {
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const randomSuffix = crypto.randomBytes(5).toString('hex');
  const tempPath = joinPathSegmentsWithinRoot(directory, [`${baseName}.${randomSuffix}.tmp`], {
    resolveSymlinks: false,
  });

  await fs.mkdir(directory, { recursive: true });
  if (options.ownedStaging === true) return writeOwnedStage(directory, tempPath, filePath, buffer, options);
  await fs.writeFile(tempPath, buffer);
  if (typeof options.beforePublish === 'function') await options.beforePublish();
  await fs.rename(tempPath, filePath);
}

module.exports = {
  writeBufferAtomic,
};
