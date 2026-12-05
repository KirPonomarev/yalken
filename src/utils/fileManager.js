const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const { joinPathSegmentsWithinRoot } = require('../core/io/path-boundary');
const { hasDirectoryContent, copyDirectoryContents, directoryContainsAllEntries } = require('./fsHelpers');

const DOCUMENTS_FOLDER_NAME = 'craftsman';
const LEGACY_DOCUMENTS_FOLDER_NAME = 'WriterEditor';
const MIGRATION_MARKER = '.migrated-from-writer-editor';
const isDevMode = process.argv.includes('--dev');

function logMigration(message) {
  if (isDevMode) {
    console.debug(`[craftsman:migration] ${message}`);
  }
}

// Путь к папке Documents/craftsman (fallback на WriterEditor, если уже существует)
function getDocumentsPath() {
  const documentsPath = app.getPath('documents');
  const preferredPath = joinPathSegmentsWithinRoot(documentsPath, [DOCUMENTS_FOLDER_NAME], { resolveSymlinks: false });
  const legacyPath = joinPathSegmentsWithinRoot(documentsPath, [LEGACY_DOCUMENTS_FOLDER_NAME], { resolveSymlinks: false });

  if (hasDirectoryContent(preferredPath)) {
    return preferredPath;
  }

  if (hasDirectoryContent(legacyPath)) {
    return legacyPath;
  }

  if (fsSync.existsSync(preferredPath)) {
    return preferredPath;
  }

  if (fsSync.existsSync(legacyPath)) {
    return legacyPath;
  }

  return preferredPath;
}

// Создание папки Documents/craftsman или работа с существующей WriterEditor
async function ensureDocumentsFolder() {
  const folderPath = getDocumentsPath();
  try {
    await fs.access(folderPath);
  } catch (error) {
    await fs.mkdir(folderPath, { recursive: true });
  }
  return folderPath;
}

async function migrateDocumentsFolder() {
  const documentsPath = app.getPath('documents');
  return migrateDocumentsFolderForPaths({ documentsPath });
}

function buildMigrationTempPath(targetPath) {
  const suffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return `${targetPath}.tmp-${suffix}`;
}

function buildMigrationBackupPath(targetPath) {
  const suffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  return `${targetPath}.stale-${suffix}`;
}

async function removePathSafe(targetPath) {
  try {
    await fs.rm(targetPath, { recursive: true, force: true });
  } catch {}
}

async function migrateDocumentsFolderForPaths({ documentsPath }) {
  const targetPath = joinPathSegmentsWithinRoot(documentsPath, [DOCUMENTS_FOLDER_NAME], { resolveSymlinks: false });
  const legacyPath = joinPathSegmentsWithinRoot(documentsPath, [LEGACY_DOCUMENTS_FOLDER_NAME], { resolveSymlinks: false });
  const markerPath = joinPathSegmentsWithinRoot(targetPath, [MIGRATION_MARKER], { resolveSymlinks: false });
  const targetHasCompleteData = directoryContainsAllEntries(legacyPath, targetPath);

  if (fsSync.existsSync(markerPath)) {
    if (!hasDirectoryContent(legacyPath) || targetHasCompleteData) {
      logMigration('documents migration marker present, skipping');
      return targetPath;
    }
    logMigration('documents migration marker present but target incomplete, retrying migration');
  }

  if (!hasDirectoryContent(legacyPath)) {
    logMigration('legacy documents folder is empty or missing');
    return targetPath;
  }

  const targetHasAnyContent = hasDirectoryContent(targetPath);
  const tempPath = buildMigrationTempPath(targetPath);
  const backupPath = targetHasAnyContent ? buildMigrationBackupPath(targetPath) : '';
  const tempMarkerPath = joinPathSegmentsWithinRoot(tempPath, [MIGRATION_MARKER], { resolveSymlinks: false });
  let targetMovedToBackup = false;

  try {
    await removePathSafe(tempPath);
    await fs.mkdir(tempPath, { recursive: true });

    if (targetHasAnyContent) {
      // Preserve potentially user-created files while repairing partial migration.
      await copyDirectoryContents(targetPath, tempPath, { overwriteExisting: true });
    }
    await copyDirectoryContents(legacyPath, tempPath, { overwriteExisting: false });
    await fs.writeFile(tempMarkerPath, 'migrated from WriterEditor', 'utf8');

    if (targetHasAnyContent && fsSync.existsSync(targetPath)) {
      await fs.rename(targetPath, backupPath);
      targetMovedToBackup = true;
    }
    await fs.rename(tempPath, targetPath);

    if (targetMovedToBackup) {
      await removePathSafe(backupPath);
    }
    logMigration('documents migration complete');
  } catch (error) {
    await removePathSafe(tempPath);
    if (targetMovedToBackup && !fsSync.existsSync(targetPath)) {
      try {
        await fs.rename(backupPath, targetPath);
      } catch {}
    }
    logMigration(`documents migration failed: ${error.message}`);
  }

  return targetPath;
}

// Чтение файла
async function readFile(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return { success: true, content };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function writeFileAtomic(filePath, content, beforePublish) {
  const directory = path.dirname(filePath);
  const baseName = path.basename(filePath);
  const randomSuffix = crypto.randomBytes(5).toString('hex');
  const tempPath = joinPathSegmentsWithinRoot(directory, [`${baseName}.${randomSuffix}.tmp`], { resolveSymlinks: false });
  const oldPath = joinPathSegmentsWithinRoot(directory, [`${baseName}.${randomSuffix}.old`], { resolveSymlinks: false });

  let replacementTarget = null;
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isDirectory()) {
      return { success: false, error: 'Target path is a directory' };
    }
    if (process.platform !== 'win32' && stat.isFile()) replacementTarget = stat;
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      return { success: false, error: error.message };
    }
  }

  const replacementMode = replacementTarget === null ? null : replacementTarget.mode & 0o777;
  async function assertCurrentReplacement() {
    if (!replacementTarget) return;
    const current = await fs.lstat(filePath);
    if (!current.isFile() || current.dev !== replacementTarget.dev || current.ino !== replacementTarget.ino
      || (current.mode & 0o777) !== replacementMode) {
      throw new Error('Target file changed before replacement');
    }
  }

  let tempOwned = false;
  try {
    await fs.mkdir(directory, { recursive: true });
    if (replacementMode === null) {
      tempOwned = true;
      await fs.writeFile(tempPath, content, 'utf-8');
    } else {
      const handle = await fs.open(tempPath, 'wx', replacementMode & 0o600);
      tempOwned = true;
      try {
        await handle.writeFile(content, 'utf-8');
        await handle.chmod(replacementMode);
      } finally {
        await handle.close();
      }
    }
    const assertPublication = beforePublish && await beforePublish();
    await assertCurrentReplacement();
    assertPublication?.();
  } catch (error) {
    if (tempOwned) {
      try {
        await fs.unlink(tempPath);
      } catch {}
    }
    if (error?.code?.startsWith('E_NOTES_PUBLICATION_')) throw error;
    return { success: false, error: error.message };
  }

  try {
    await fs.rename(tempPath, filePath);
    return { success: true };
  } catch (renameError) {
    // Иногда rename падает (особенно на Windows) — пробуем безопасно заменить через перенос старого файла.
    try {
      const assertPublication = beforePublish && await beforePublish();
      await assertCurrentReplacement();
      assertPublication?.();
    } catch (error) {
      try {
        await fs.unlink(tempPath);
      } catch {}
      if (error?.code?.startsWith('E_NOTES_PUBLICATION_')) throw error;
      return { success: false, error: error.message };
    }
    let oldMoved = false;
    try {
      await fs.rename(filePath, oldPath);
      oldMoved = true;
    } catch (moveOldError) {
      if (moveOldError && moveOldError.code !== 'ENOENT') {
        try {
          await fs.unlink(tempPath);
        } catch {}
        return { success: false, error: moveOldError.message || renameError.message };
      }
    }

    try {
      if (beforePublish) (await beforePublish())();
      await fs.rename(tempPath, filePath);
      if (oldMoved) {
        try {
          await fs.unlink(oldPath);
        } catch {}
      }
      return { success: true };
    } catch (secondError) {
      let restored = false;
      try {
        if (oldMoved) {
          await fs.rename(oldPath, filePath);
          restored = true;
        }
      } catch {}
      if (restored) {
        try {
          await fs.unlink(tempPath);
        } catch {}
      }
      // Если восстановить не удалось — лучше оставить temp/old на диске, чем потерять данные.
      if (secondError?.code?.startsWith('E_NOTES_PUBLICATION_')) throw secondError;
      return { success: false, error: secondError.message || renameError.message };
    }
  }
}

// Запись файла через атомарную операцию для совместимости
async function writeFile(filePath, content) {
  return writeFileAtomic(filePath, content);
}

module.exports = {
  getDocumentsPath,
  ensureDocumentsFolder,
  migrateDocumentsFolder,
  migrateDocumentsFolderForPaths,
  readFile,
  writeFile,
  writeFileAtomic
};
