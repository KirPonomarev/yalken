const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { joinPathSegmentsWithinRoot, resolveValidatedPath } = require('../core/io/path-boundary');
const {
  ATOMIC_RECEIPT_BACKUP_TARGET_ROLES,
  OBSERVER_IDS,
  SAVE_AUTHORITY_ROUTES,
  createAuthorityObservation,
  executeAtomicReceiptBackupGatewayCutover,
} = require('../core/legacy-strangler-v1.cjs');
const fileManager = require('./fileManager');
const { getProjectLocation } = require('../core/project-location-v1.cjs').createProjectLocationAdapter({
  fsAdapter: fs, path, sha256: value => crypto.createHash('sha256').update(value).digest('hex'),
});

async function writeReceiptOrBackupThroughAtomicGateway({
  targetPath,
  content,
  targetRole,
  subjectDigest,
  beforePublish,
}) {
  const request = { targetRole, subjectDigest, content };
  const observeLegacy = async (identity) => createAuthorityObservation({
    observerId: OBSERVER_IDS.LEGACY,
    requestDigest: identity.identityDigest,
    route: SAVE_AUTHORITY_ROUTES.ATOMIC_RECEIPT_BACKUP_V1,
  });
  const observeGateway = async (identity) => createAuthorityObservation({
    observerId: OBSERVER_IDS.GATEWAY,
    requestDigest: identity.identityDigest,
    route: SAVE_AUTHORITY_ROUTES.ATOMIC_RECEIPT_BACKUP_V1,
  });
  return executeAtomicReceiptBackupGatewayCutover({
    request,
    observeLegacy,
    observeGateway,
    executeGateway: async ({ authorityIdentity }) => {
      const writeResult = beforePublish
        ? await fileManager.writeFileAtomic(targetPath, content, beforePublish, {
          guardStaging: true,
          createOnly: authorityIdentity.targetRole === ATOMIC_RECEIPT_BACKUP_TARGET_ROLES.GENERIC_BACKUP_CONTENT,
        })
        : await fileManager.writeFileAtomic(targetPath, content);
      return {
        ...writeResult,
        targetRole: authorityIdentity.targetRole,
        subjectDigest: authorityIdentity.subjectDigest,
        contentDigest: authorityIdentity.contentDigest,
        byteCount: authorityIdentity.byteCount,
      };
    },
  });
}

function getBackupsRoot(basePath) {
  if (basePath) {
    return joinPathSegmentsWithinRoot(resolveValidatedPath(basePath, { mode: 'any' }), ['backups'], { resolveSymlinks: false });
  }
  const documentsPath = fileManager.getDocumentsPath();
  return joinPathSegmentsWithinRoot(documentsPath, ['.backups'], { resolveSymlinks: false });
}

async function ensureBackupsFolder(fileId, basePath, beforePublish) {
  const root = getBackupsRoot(basePath);
  const backupsPath = joinPathSegmentsWithinRoot(root, [fileId], { resolveSymlinks: false });
  if (beforePublish) (await beforePublish())();
  await fs.mkdir(backupsPath, { recursive: true });
  return backupsPath;
}

async function createBackup(filePath, content, options = {}) {
  try {
    const basePath = options && options.basePath ? options.basePath : null;
    const safeFilePath = resolveValidatedPath(filePath, { mode: 'any' });
    const location = basePath ? await getProjectLocation({ manifestPath: path.join(path.resolve(basePath), 'project.craftsman.json') }) : null;
    const beforePublish = options?.beforePublish && (async () => {
      if (location) await location.assertCurrent();
      return options.beforePublish();
    });
    const identityPath = location?.bound ? location.toLogical(safeFilePath) : safeFilePath;
    const fileId = crypto.createHash('sha256').update(identityPath).digest('hex');
    const backupsPath = await ensureBackupsFolder(fileId, basePath, beforePublish);
    if (location) await location.assertCurrent();
    const metadata = await writeMetaFile(backupsPath, identityPath, fileId, beforePublish);
    if (beforePublish && !metadata.success) return metadata;

    const fileName = path.basename(safeFilePath);
    const timestamp = Date.now();
    const backupFileName = `${timestamp}_${fileName}`;
    const backupPath = joinPathSegmentsWithinRoot(backupsPath, [backupFileName], { resolveSymlinks: false });
    const writeResult = await writeReceiptOrBackupThroughAtomicGateway({
      targetPath: backupPath,
      content,
      targetRole: ATOMIC_RECEIPT_BACKUP_TARGET_ROLES.GENERIC_BACKUP_CONTENT,
      subjectDigest: fileId,
      beforePublish,
    });
    if (!writeResult.success) {
      return writeResult;
    }

    if (location) await location.assertCurrent();
    await cleanupOldBackups(backupsPath, beforePublish);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function cleanupOldBackups(backupsPath, beforePublish) {
  try {
    const files = await fs.readdir(backupsPath);
    const backupFiles = beforePublish ? files.filter(file => /^\d{13}_/u.test(file) && !/\.[a-f0-9]{10}\.(?:tmp|old)$/u.test(file))
      : files.filter(file => file !== 'meta.json');

    if (backupFiles.length > 50) {
      backupFiles.sort();
      const toDelete = backupFiles.slice(0, backupFiles.length - 50);
      for (const file of toDelete) {
        if (beforePublish) (await beforePublish())();
        await fs.unlink(joinPathSegmentsWithinRoot(backupsPath, [file], { resolveSymlinks: false }));
      }
    }
  } catch (error) {
    // Тихая обработка ошибок
  }
}

async function writeMetaFile(backupsPath, filePath, subjectDigest, beforePublish) {
  try {
    const metaPath = joinPathSegmentsWithinRoot(backupsPath, ['meta.json'], { resolveSymlinks: false });
    const meta = {
      originalPath: filePath,
      baseName: path.basename(filePath)
    };
    return await writeReceiptOrBackupThroughAtomicGateway({
      targetPath: metaPath,
      content: JSON.stringify(meta, null, 2),
      targetRole: ATOMIC_RECEIPT_BACKUP_TARGET_ROLES.GENERIC_BACKUP_METADATA,
      subjectDigest,
      beforePublish,
    });
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = {
  ATOMIC_RECEIPT_BACKUP_TARGET_ROLES,
  getBackupsRoot,
  ensureBackupsFolder,
  createBackup,
  writeReceiptOrBackupThroughAtomicGateway,
};
