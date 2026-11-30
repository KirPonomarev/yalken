import { sha256Hex } from './browser-safe-hash.mjs';
import { upsertProjectTreeIdentityNode } from './projectTreeIdentity.mjs';

const encoder = new TextEncoder();
const bytes = text => encoder.encode(text).length;
const need = (ok, code) => { if (!ok) throw Object.assign(Error(code), { code }); };

export function* prepareTxtNewProjectSteps({ source, projectId, projectName, operationId, createdAtUtc }) {
  need(typeof projectId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(projectId), 'TXT_NEW_PROJECT_ID');
  need(typeof projectName === 'string' && projectName.trim() === projectName && projectName.length > 0
    && projectName.isWellFormed() && bytes(projectName) <= 512 && !/[\u0000-\u001f\u007f]/u.test(projectName), 'TXT_NEW_PROJECT_NAME');
  need(typeof operationId === 'string' && /^[a-zA-Z0-9:._-]{1,192}$/u.test(operationId), 'TXT_NEW_PROJECT_OPERATION');
  need(typeof createdAtUtc === 'string' && Number.isFinite(Date.parse(createdAtUtc))
    && new Date(createdAtUtc).toISOString() === createdAtUtc, 'TXT_NEW_PROJECT_CLOCK');
  const content = source?.canonicalContent;
  need(typeof source?.sourceSha256 === 'string' && /^[a-f0-9]{64}$/u.test(source.sourceSha256)
    && typeof content === 'string' && content.isWellFormed() && !/[\r\u0000]/u.test(content), 'TXT_NEW_PROJECT_SOURCE');
  const byteLength = bytes(content);
  const relativePath = 'roman/Imported/0001 Imported TXT.txt';
  const identity = upsertProjectTreeIdentityNode({ projectId, registry: { schemaVersion: 1, nodes: {} },
    bindingKey: 'file:' + relativePath, kind: 'scene' });
  need(identity.ok, 'TXT_NEW_PROJECT_TREE_IDENTITY');
  const manifestText = JSON.stringify({ schemaVersion: 1, projectId, projectName, createdAtUtc,
    treeIdentity: identity.value, lastCommandId: 1 }, null, 2) + '\n';
  need(byteLength + bytes(manifestText) <= 32 * 1024 * 1024, 'TXT_NEW_PROJECT_BYTES');
  yield;
  return {
    schemaVersion: 'TXT_NEW_PROJECT_PREPARATION_V1', projectId, projectName, operationId,
    sourceSha256: source.sourceSha256, directoryName: 'TXT-' + projectId,
    files: [{ relativePath, role: 'scene', content, byteLength, sha256: sha256Hex(content) }],
    directories: ['roman', 'roman/Imported'], scenes: [{ sceneId: relativePath, nodeId: identity.nodeId }],
    manifestText, manifestSha256: sha256Hex(manifestText),
    summary: { target: 'new-project', sceneCount: 1, currentUtf16CodeUnits: content.length },
  };
}
