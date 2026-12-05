import wordLanguage from '../../core/word-language-v1.cjs';
import userBookmarkModel from '../../core/word-user-bookmarks-v1.cjs';
import documentMediaData from '../documentMedia.js';
import docxHyperlinks from '../docxHyperlinks.cjs';
import { assertExactTextCommentRebasePending } from './reviewTransportNonTextReturnRuntime.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { writeMarkdownWithTransactionRecovery } from '../markdown/index.mjs';
import {
  RTK_BLOCK_RANGE_WRITER_AUTHORITY_PROVENANCE,
  RTK_BLOCK_RANGE_WRITER_AUTHORITY_SCHEMA,
  buildReviewTransportBlockRangeDigestV2,
  buildReviewTransportBlockTextDigestV2,
} from './reviewTransportBlockRangeAuthorityV2.mjs';
import {
  prepareExactTextApplyJournal,
  reconcileExactTextApplyJournal,
  recordExactTextApplyJournalApplied,
  recordExactTextApplyJournalReceipt,
  recordExactTextApplyJournalSnapshot,
} from './exactTextApplyJournal.mjs';
import { buildExactTextApplyPlanNoDiskPreview } from './index.mjs';
import {
  composeObservablePayload,
  deriveVisibleTextFromDocument,
  parseObservablePayload,
} from '../../renderer/documentContentEnvelope.mjs';

export const REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_SCHEMA =
  'revision-bridge.exact-text-min-safe-write.v1';
export const REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_RECEIPT_SCHEMA =
  'revision-bridge.exact-text-min-safe-write.receipt.v1';
export const REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SCHEMA =
  'revision-bridge.exact-text-batch-min-safe-write.v1';
export const REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_RECEIPT_SCHEMA =
  'revision-bridge.exact-text-batch-min-safe-write.receipt.v1';

const READY_CODE = 'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_APPLIED';
const BATCH_READY_CODE = 'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_APPLIED';
const BATCH_REPLAY_CODE = 'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_REPLAY';
const BLOCKED_CODE = 'E_REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_BLOCKED';
const FAILED_CODE = 'E_REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_FAILED';
const RECEIPT_INVALID_CODE = 'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_RECEIPT_INVALID';
const RECOVERY_INVALID_CODE = 'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_RECOVERY_INVALID';
const AMBIGUOUS_CODE = 'E_REVISION_BRIDGE_EXACT_TEXT_APPLY_OUTCOME_AMBIGUOUS';
const APPLIED_RECEIPT_MISSING_CODE = 'REVISION_BRIDGE_EXACT_TEXT_APPLY_APPLIED_RECEIPT_MISSING';
const RECONCILIATION_CONFLICT_CODE = 'REVISION_BRIDGE_EXACT_TEXT_APPLY_RECONCILIATION_CONFLICT';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

function validateRichLinkReplacement(value) {
  if (!isPlainObject(value) || Object.keys(value).sort().join(',') !== 'expectedHref,replacementHref'
    || !value.expectedHref || !value.replacementHref || value.expectedHref === value.replacementHref) return false;
  try {
    return docxHyperlinks.normalizeDocxHttpHref(value.expectedHref) === value.expectedHref
      && docxHyperlinks.normalizeDocxHttpHref(value.replacementHref) === value.replacementHref;
  } catch { return false; } // Validation failure is returned as a typed no-write block below.
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

const localCryptoPort = Object.freeze({
  sha256Text,
  sha256Json(value) {
    return `sha256:${sha256Text(stableJson(value))}`;
  },
});

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${stableJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function rawString(value) {
  return typeof value === 'string' ? value : '';
}

function resolveNowMs(nowFn = Date.now) {
  const stamp = Number(typeof nowFn === 'function' ? nowFn() : Date.now());
  if (Number.isFinite(stamp) && stamp >= 0) return Math.trunc(stamp);
  return Date.now();
}

function toIsoStringFromNow(nowFn = Date.now) {
  return new Date(resolveNowMs(nowFn)).toISOString();
}

function resolvePath(value) {
  const raw = rawString(value);
  return raw ? path.resolve(raw) : '';
}

function isPathInside(rootPath, candidatePath) {
  const root = resolvePath(rootPath);
  const candidate = resolvePath(candidatePath);
  if (!root || !candidate) return false;
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function buildReason(code, field, message, details = {}) {
  return {
    code,
    field,
    message,
    ...details,
  };
}

function block(reason, details = {}) {
  const reasons = [reason];
  return {
    ok: false,
    type: 'revisionBridge.exactTextMinSafeWrite',
    status: 'blocked',
    code: BLOCKED_CODE,
    reason: reason.code,
    reasons,
    receipt: null,
    applied: false,
    ...details,
  };
}

function fail(reason, details = {}) {
  return {
    ok: false,
    type: 'revisionBridge.exactTextMinSafeWrite',
    status: 'failed',
    code: FAILED_CODE,
    reason: reason.code,
    reasons: [reason],
    receipt: null,
    applied: false,
    ...details,
  };
}

function ambiguous(reason, reconciliation, details = {}) {
  return {
    ok: false,
    type: 'revisionBridge.exactTextMinSafeWrite',
    status: 'ambiguous',
    code: AMBIGUOUS_CODE,
    reason: reconciliation?.outcome === 'applied_receipt_missing'
      ? APPLIED_RECEIPT_MISSING_CODE
      : RECONCILIATION_CONFLICT_CODE,
    reasons: [reason],
    receipt: null,
    applied: false,
    reconciliation: cloneJsonSafe(reconciliation),
    ...details,
  };
}

async function reconcileJournalAfterFailure(projectRoot, journalRef, options = {}) {
  const operationId = rawString(journalRef?.entry?.operationId);
  if (!operationId) return null;
  try {
    return await reconcileExactTextApplyJournal(projectRoot, operationId, { now: options.now });
  } catch {
    return null;
  }
}

function mapFailureWithReconciliation(reason, reconciliation, details = {}) {
  if (
    reconciliation?.outcome === 'applied_receipt_missing'
    || reconciliation?.outcome === 'conflict'
  ) {
    return ambiguous(reason, reconciliation, details);
  }
  return fail(reason, {
    ...(reconciliation ? { reconciliation: cloneJsonSafe(reconciliation) } : {}),
    ...details,
  });
}

function buildBatchAppliedResult(receipt, operations, details = {}) {
  return {
    ok: true,
    type: 'revisionBridge.exactTextBatchMinSafeWrite',
    status: 'applied',
    code: BATCH_READY_CODE,
    reason: BATCH_READY_CODE,
    reasons: [],
    applied: true,
    receipt: cloneJsonSafe(receipt),
    operations: cloneJsonSafe(operations),
    changes: operations.map((operation) => ({
      changeId: operation.changeId,
      status: 'applied',
      reason: BATCH_READY_CODE,
    })),
    ...details,
  };
}

function sameStringSet(left, right) {
  const leftItems = Array.isArray(left) ? left.map((value) => normalizeString(value)).filter(Boolean).sort() : [];
  const rightItems = Array.isArray(right) ? right.map((value) => normalizeString(value)).filter(Boolean).sort() : [];
  return stableJson(leftItems) === stableJson(rightItems);
}

function buildBatchReplayResult(receipt, reviewItems, details = {}) {
  const changeIds = Array.isArray(receipt?.changeIds) ? receipt.changeIds : [];
  return {
    ok: true,
    type: 'revisionBridge.exactTextBatchMinSafeWrite',
    status: 'replay',
    code: BATCH_REPLAY_CODE,
    reason: BATCH_REPLAY_CODE,
    reasons: [],
    applied: true,
    replay: true,
    receipt: cloneJsonSafe(receipt),
    operations: [],
    changes: changeIds.map((changeId) => ({
      changeId,
      status: 'replay',
      reason: BATCH_REPLAY_CODE,
    })),
    reviewItemCount: Array.isArray(reviewItems) ? reviewItems.length : 0,
    ...details,
  };
}

function buildSingleAppliedResult(receipt, details = {}) {
  return {
    ok: true,
    type: 'revisionBridge.exactTextMinSafeWrite',
    status: 'applied',
    code: READY_CODE,
    reason: READY_CODE,
    reasons: [],
    applied: true,
    receipt: cloneJsonSafe(receipt),
    ...details,
  };
}

function extractProvidedPlan(input) {
  const candidate = input.contour03Plan || input.planPreview || input.plan;
  if (!isPlainObject(candidate)) return null;
  if (isPlainObject(candidate.plan)) return candidate.plan;
  return candidate;
}

function extractSingleOp(plan) {
  return Array.isArray(plan?.applyOps) && plan.applyOps.length === 1 ? plan.applyOps[0] : null;
}

function comparablePlan(plan) {
  const op = extractSingleOp(plan);
  return {
    schemaVersion: rawString(plan?.schemaVersion),
    projectId: rawString(plan?.projectId),
    sessionId: rawString(plan?.sessionId),
    baselineHash: rawString(plan?.baselineHash),
    sceneId: rawString(plan?.sceneId),
    op: op ? {
      kind: rawString(op.kind),
      sceneId: rawString(op.sceneId),
      changeId: rawString(op.changeId),
      from: op.from,
      to: op.to,
      expectedText: rawString(op.expectedText),
      replacementText: rawString(op.replacementText),
    } : null,
  };
}

function plansMatchOnSafetyFields(providedPlan, rebuiltPlan) {
  return stableJson(comparablePlan(providedPlan)) === stableJson(comparablePlan(rebuiltPlan));
}

function findSceneText(projectSnapshot, sceneId) {
  if (!isPlainObject(projectSnapshot)) return '';
  if (Array.isArray(projectSnapshot.scenes)) {
    const scene = projectSnapshot.scenes.find((item, index) => {
      if (!isPlainObject(item)) return false;
      return normalizeString(item.sceneId || item.id) === sceneId || (!sceneId && index === 0);
    });
    return rawString(scene?.text);
  }
  if (isPlainObject(projectSnapshot.scenes)) {
    const scene = projectSnapshot.scenes[sceneId];
    if (typeof scene === 'string') return scene;
    return rawString(scene?.text);
  }
  if (isPlainObject(projectSnapshot.scene)) return rawString(projectSnapshot.scene.text);
  return rawString(projectSnapshot.text);
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let cursor = 0;
  while (cursor <= text.length) {
    const found = text.indexOf(needle, cursor);
    if (found === -1) break;
    count += 1;
    cursor = found + 1;
  }
  return count;
}

function numberOrNull(value) {
  return Number.isSafeInteger(value) ? value : null;
}

function trustedBlockRangeDigestsFrom(options = {}) {
  const digests = Array.isArray(options.trustedBlockRangeDigests)
    ? options.trustedBlockRangeDigests
    : [];
  return new Set(digests.map(normalizeString).filter(Boolean));
}

function resolveBlockRangeOperation({
  item,
  sceneId,
  currentText,
  expectedText,
  replacementText,
  trustedBlockRangeDigests,
}) {
  const changeId = normalizeString(item?.changeId);
  const range = isPlainObject(item?.match?.blockRange) ? item.match.blockRange : null;
  if (!range) return null;

  const blockId = normalizeString(range.blockId || item?.match?.blockId);
  const rangeSceneId = normalizeString(range.sceneId);
  const blockText = rawString(range.blockText);
  const sceneStart = numberOrNull(range.sceneStart);
  const blockLocalStart = numberOrNull(range.blockLocalStart);
  const blockLocalEnd = numberOrNull(range.blockLocalEnd);

  if (range.schemaVersion !== RTK_BLOCK_RANGE_WRITER_AUTHORITY_SCHEMA) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_INVALID',
        'reviewItems.match.blockRange.schemaVersion',
        'block range writer authority schema is invalid',
        { changeId },
      ),
    };
  }
  if (
    normalizeString(range.provenance) !== RTK_BLOCK_RANGE_WRITER_AUTHORITY_PROVENANCE
    || normalizeString(range.authorityKind) !== 'locallyBoundBlockRange'
    || !trustedBlockRangeDigests.has(normalizeString(range.rangeDigest))
  ) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_UNTRUSTED',
        'reviewItems.match.blockRange.provenance',
        'block range writer authority must be provided by the local C04 binding path, not caller input',
        { changeId },
      ),
    };
  }
  if (!blockId || rangeSceneId !== sceneId) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_BINDING_MISMATCH',
        'reviewItems.match.blockRange',
        'block range writer authority must bind the same scene and a non-empty block id',
        { changeId, sceneId, rangeSceneId, blockId },
      ),
    };
  }
  if (!blockText || sceneStart === null || blockLocalStart === null || blockLocalEnd === null) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_INVALID',
        'reviewItems.match.blockRange',
        'block range writer authority requires block text and safe integer offsets',
        { changeId },
      ),
    };
  }
  if (blockLocalStart < 0 || blockLocalEnd < blockLocalStart || blockLocalEnd > blockText.length) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_OFFSET_MISMATCH',
        'reviewItems.match.blockRange',
        'block-local range is outside the locally bound block text',
        { changeId, blockLocalStart, blockLocalEnd, blockLength: blockText.length },
      ),
    };
  }
  if (rawString(range.expectedText) !== expectedText) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_EXPECTED_TEXT_MISMATCH',
        'reviewItems.match.blockRange.expectedText',
        'block range expected text must match the bound exact quote',
        { changeId },
      ),
    };
  }
  const expectedRange = {
    sceneId,
    blockId,
    blockText,
    sceneStart,
    blockLocalStart,
    blockLocalEnd,
    expectedText,
  };
  const expectedRangeDigest = buildReviewTransportBlockRangeDigestV2(expectedRange, {
    cryptoPort: localCryptoPort,
  });
  const expectedBlockTextDigest = buildReviewTransportBlockTextDigestV2(expectedRange, {
    cryptoPort: localCryptoPort,
  });
  if (normalizeString(range.rangeDigest) !== expectedRangeDigest) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_DIGEST_MISMATCH',
        'reviewItems.match.blockRange.rangeDigest',
        'block range writer authority digest does not match current writer input',
        { changeId, expectedRangeDigest, observedRangeDigest: normalizeString(range.rangeDigest) },
      ),
    };
  }
  if (normalizeString(range.blockTextDigest) !== expectedBlockTextDigest) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_DIGEST_MISMATCH',
        'reviewItems.match.blockRange.blockTextDigest',
        'block text digest does not match current writer input',
        { changeId, expectedBlockTextDigest, observedBlockTextDigest: normalizeString(range.blockTextDigest) },
      ),
    };
  }
  if (currentText.slice(sceneStart, sceneStart + blockText.length) !== blockText) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_STALE',
        'reviewItems.match.blockRange.sceneStart',
        'current scene text no longer contains the locally bound block text at the authorized range',
        { changeId, sceneStart },
      ),
    };
  }
  const blockOccurrenceCount = countOccurrences(currentText, blockText);
  if (blockOccurrenceCount !== 1) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_DUPLICATE_BLOCK',
        'reviewItems.match.blockRange.blockText',
        'block-local apply requires the locally bound block text to be unique in the scene',
        { changeId, blockOccurrenceCount },
      ),
    };
  }
  if (blockText.slice(blockLocalStart, blockLocalEnd) !== expectedText) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_OFFSET_MISMATCH',
        'reviewItems.match.blockRange',
        'block-local range does not match expected exact quote',
        { changeId, blockLocalStart, blockLocalEnd },
      ),
    };
  }
  const blockQuoteOccurrenceCount = countOccurrences(blockText, expectedText);
  if (blockQuoteOccurrenceCount !== 1) {
    return {
      ok: false,
      reason: buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_BLOCK_RANGE_DUPLICATE_QUOTE',
        'reviewItems.match.quote',
        'block-local apply requires the quote to be unique inside the locally bound block',
        { changeId, blockQuoteOccurrenceCount },
      ),
    };
  }

  return {
    ok: true,
    from: sceneStart + blockLocalStart,
    to: sceneStart + blockLocalEnd,
    operationAuthority: 'locallyBoundBlockRange',
    replacementText,
  };
}

function buildInputHash(input, plan) {
  return sha256Text(stableJson({
    projectSnapshot: input.projectSnapshot || null,
    revisionSession: input.revisionSession || null,
    reviewItem: input.reviewItem || null,
    scenePath: input.scenePath || '',
    plan: comparablePlan(plan),
  }));
}

function buildSnapshotEvidence(writeResult, capturedRecoveryEvidence = null) {
  return {
    snapshotCreated: Boolean(writeResult?.snapshotCreated || capturedRecoveryEvidence?.snapshotCreated),
    snapshotPath: rawString(writeResult?.snapshotPath || capturedRecoveryEvidence?.snapshotPath),
    snapshotReadable: Boolean(capturedRecoveryEvidence?.snapshotReadable),
    snapshotHashMatchesInput: Boolean(capturedRecoveryEvidence?.snapshotHashMatchesInput),
    purgedSnapshots: Array.isArray(writeResult?.purgedSnapshots) ? writeResult.purgedSnapshots : [],
    recoveryAction: 'OPEN_SNAPSHOT_OR_ABORT',
  };
}

function buildBackupId(snapshotPath) {
  const match = path.basename(rawString(snapshotPath)).match(/\.bak\.(\d{13})$/u);
  return match ? match[1] : '';
}

function isIsoUtcTimestamp(value) {
  if (!normalizeString(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

async function buildTruthfulRecoveryEvidence(writeResult, capturedRecoveryEvidence, expectedText) {
  const evidence = buildSnapshotEvidence(writeResult, capturedRecoveryEvidence);
  if (!evidence.snapshotCreated || !evidence.snapshotPath) return evidence;

  try {
    const snapshotText = await fs.readFile(evidence.snapshotPath, 'utf8');
    evidence.snapshotReadable = true;
    evidence.snapshotHashMatchesInput = sha256Text(snapshotText) === sha256Text(expectedText);
  } catch {
    evidence.snapshotReadable = false;
    evidence.snapshotHashMatchesInput = false;
  }

  capturedRecoveryEvidence.snapshotReadable = evidence.snapshotReadable;
  capturedRecoveryEvidence.snapshotHashMatchesInput = evidence.snapshotHashMatchesInput;
  return evidence;
}

async function validateReceipt(receipt, expected = {}) {
  const failures = [];
  if (!isPlainObject(receipt)) failures.push('receipt must be an object');
  if (receipt?.schemaVersion !== REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_RECEIPT_SCHEMA) {
    failures.push('receipt schemaVersion is invalid');
  }
  if (receipt?.reason !== READY_CODE) failures.push('receipt reason is invalid');
  if (receipt?.operationId !== expected.operationId) failures.push('receipt operationId does not match journal');
  if (!normalizeString(receipt?.transactionId)) failures.push('receipt transactionId is required');
  if (receipt?.bytesWritten !== expected.bytesWritten) failures.push('receipt bytesWritten does not match output');
  if (receipt?.bytesWritten !== expected.actualBytesWritten) {
    failures.push('receipt bytesWritten does not match target bytes');
  }
  if (receipt?.inputHash !== expected.inputHash) failures.push('receipt inputHash does not match input');
  if (receipt?.outputHash !== expected.outputHash) failures.push('receipt outputHash does not match output');
  if (receipt?.outputHash !== expected.actualOutputHash) {
    failures.push('receipt outputHash does not match target text');
  }
  if (expected.actualText !== expected.nextText) failures.push('target text does not match receipt output');
  if (receipt?.projectId !== expected.projectId) failures.push('receipt projectId does not match plan');
  if (receipt?.sessionId !== expected.sessionId) failures.push('receipt sessionId does not match plan');
  if (receipt?.sceneId !== expected.sceneId) failures.push('receipt sceneId does not match op');
  if (receipt?.changeId !== expected.changeId) failures.push('receipt changeId does not match op');
  if (receipt?.baselineHashBefore !== expected.baselineHashBefore) {
    failures.push('receipt baselineHashBefore does not match plan');
  }
  if (receipt?.operationKind !== expected.operationKind) failures.push('receipt operationKind is invalid');
  if (receipt?.writeStatus !== expected.writeStatus) failures.push('receipt writeStatus is invalid');
  if (!isIsoUtcTimestamp(receipt?.writtenAt)) failures.push('receipt writtenAt is invalid');
  if (receipt?.writtenAt !== expected.writtenAt) {
    failures.push('receipt writtenAt does not match write timestamp');
  }
  if (receipt?.backupId !== expected.backupId) {
    failures.push('receipt backupId does not match recovery snapshot');
  }
  if (!isPlainObject(receipt?.recovery)) {
    failures.push('receipt recovery is required');
  } else {
    if (stableJson(receipt.recovery) !== stableJson(expected.recovery)) {
      failures.push('receipt recovery does not match verified recovery evidence');
    }
    if (receipt.recovery.snapshotCreated !== true) failures.push('receipt recovery snapshot is required');
    if (!normalizeString(receipt.recovery.snapshotPath)) failures.push('receipt recovery snapshotPath is required');
    if (receipt.backupId !== buildBackupId(receipt.recovery.snapshotPath)) {
      failures.push('receipt backupId does not match recovery snapshot path');
    }
    if (receipt.recovery.recoveryAction !== 'OPEN_SNAPSHOT_OR_ABORT') {
      failures.push('receipt recoveryAction is invalid');
    }
    if (receipt.recovery.snapshotReadable !== true) failures.push('receipt recovery snapshot is not readable');
    if (receipt.recovery.snapshotHashMatchesInput !== true) {
      failures.push('receipt recovery snapshot does not match input');
    }
    if (normalizeString(receipt.recovery.snapshotPath)) {
      try {
        const snapshotText = await fs.readFile(receipt.recovery.snapshotPath, 'utf8');
        if (sha256Text(snapshotText) !== expected.recoveryInputHash) {
          failures.push('receipt recovery snapshot does not match input');
        }
      } catch {
        failures.push('receipt recovery snapshot is not readable');
      }
    }
  }
  return failures;
}

function extractBatchReviewItems(input) {
  if (Array.isArray(input.reviewItems)) return input.reviewItems.filter((item) => isPlainObject(item));
  if (Array.isArray(input.textChanges)) return input.textChanges.filter((item) => isPlainObject(item));
  return [];
}

function buildBatchInputHash(input, operations) {
  return sha256Text(stableJson({
    projectSnapshot: input.projectSnapshot || null,
    revisionSession: input.revisionSession || null,
    reviewItems: extractBatchReviewItems(input),
    scenePath: input.scenePath || '',
    operations,
  }));
}

function normalizeBatchTextChange(item) {
  return isPlainObject(item?.textChange) ? item.textChange : item;
}

function hasOverlappingRange(left, right) {
  return left.from < right.to && right.from < left.to;
}

function isClosedRevisionSession(status) {
  return ['closed', 'archived', 'completed', 'resolved'].includes(normalizeString(status));
}

function graphemeBoundaries(text) {
  if (typeof Intl.Segmenter !== 'function') return null;
  const boundaries = new Set([0, text.length]);
  const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
  for (const segment of segmenter.segment(text)) boundaries.add(segment.index);
  return boundaries;
}

// This is a subordinate range, never an alternative quote or authority. Its
// substitution must reproduce the complete already-authorized replacement.
function validateRichReplacementRange(range, expectedText, replacementText) {
  if (!isPlainObject(range) || Object.keys(range).length !== 4
    || Object.keys(range).some(key => !['from', 'to', 'expectedText', 'replacementText'].includes(key))
    || !Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to)
    || range.from < 0 || range.to <= range.from || range.to > expectedText.length
    || typeof range.expectedText !== 'string' || typeof range.replacementText !== 'string'
    || expectedText.slice(range.from, range.to) !== range.expectedText
    || expectedText.slice(0, range.from) + range.replacementText + expectedText.slice(range.to) !== replacementText
    || /[\r\n]/u.test(range.expectedText + range.replacementText)) return false;
  const before = graphemeBoundaries(expectedText), after = graphemeBoundaries(replacementText);
  return Boolean(before?.has(range.from) && before.has(range.to)
    && after?.has(range.from) && after.has(range.from + range.replacementText.length));
}

function collectRichTextBlocks(doc) {
  const blocks = [];
  const visit = (node, nodePath) => {
    if (!isPlainObject(node)) return;
    if (['paragraph', 'heading', 'codeBlock'].includes(rawString(node.type))) {
      blocks.push({ node, nodePath });
      return;
    }
    for (const [index, child] of (Array.isArray(node.content) ? node.content : []).entries()) {
      visit(child, [...nodePath, 'content', index]);
    }
  };
  for (const [index, node] of (Array.isArray(doc?.content) ? doc.content : []).entries()) {
    visit(node, ['content', index]);
  }
  return blocks;
}

function replaceDocumentNodeAtPath(doc, nodePath, nextNode) {
  let owner = doc;
  for (let index = 0; index < nodePath.length - 1; index += 1) {
    owner = owner?.[nodePath[index]];
  }
  const key = nodePath.at(-1);
  if (!owner || key === undefined) return false;
  owner[key] = nextNode;
  return true;
}

function textNodeShape(node) {
  const shape = cloneJsonSafe(node);
  delete shape.text;
  return shape;
}

function appendRichInlineNode(nodes, node) {
  if (!isPlainObject(node)) return;
  if (node.type !== 'text' || !rawString(node.text)) {
    nodes.push(node);
    return;
  }
  const previous = nodes.at(-1);
  if (
    isPlainObject(previous)
    && previous.type === 'text'
    && stableJson(textNodeShape(previous)) === stableJson(textNodeShape(node))
  ) {
    previous.text = `${rawString(previous.text)}${rawString(node.text)}`;
    return;
  }
  nodes.push(node);
}

function richBlockVisibleText(block) {
  return deriveVisibleTextFromDocument({ type: 'doc', content: [block] });
}

function findAllTextOccurrences(text, needle) {
  const starts = [];
  if (!needle) return starts;
  let cursor = 0;
  while (cursor <= text.length) {
    const found = text.indexOf(needle, cursor);
    if (found < 0) break;
    starts.push(found);
    cursor = found + 1;
  }
  return starts;
}

function applyRichInlineReplacement(block, operation) {
  const blockText = operation.authenticatedBlock ? userBookmarkModel.textOf(block) : richBlockVisibleText(block);
  let from = Number(operation.from);
  let to = Number(operation.to);
  if (from < 0 || to < from || blockText.slice(from, to) !== operation.expectedText) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_RANGE_MISMATCH',
      details: { changeId: operation.changeId, from, to },
    };
  }
  const boundaries = graphemeBoundaries(blockText);
  if (!boundaries) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_GRAPHEME_SEGMENTER_REQUIRED',
      details: { changeId: operation.changeId },
    };
  }
  if (!boundaries.has(from) || !boundaries.has(to)) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_GRAPHEME_SPLIT_BLOCKED',
      details: { changeId: operation.changeId, from, to },
    };
  }

  // A private language-only delta has no inline text replacement footprint.
  // Keep the original leaves; the caller applies and validates its scoped tuple.
  if (operation.authenticatedBlock && operation.wordLanguageChange
    && operation.expectedText === operation.replacementText) return { ok: true, block };

  if (operation.richReplacementRange) {
    const range = operation.richReplacementRange;
    if (!validateRichReplacementRange(range, operation.expectedText, operation.replacementText)) {
      return { ok: false, code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_CONTEXT_RANGE_INVALID' };
    }
    to = from + range.to;
    from += range.from;
    operation = { ...operation, expectedText: range.expectedText, replacementText: range.replacementText };
  }

  if (!operation.richReplacementRange && (operation.authenticatedBlock
    || (block.content || []).some(node => node.type === 'image'))) {
    // The authenticated range may include unchanged context (notably a whole
    // text segment next to an image). Keep that context's original marks rather
    // than treating a surviving hyperlink as part of the replacement. Authority
    // and uniqueness were checked against the complete range above.
    const original = operation.expectedText;
    const replacement = operation.replacementText;
    const replacementBoundaries = graphemeBoundaries(replacement);
    let prefix = 0;
    while (prefix < Math.min(original.length, replacement.length)
      && original[prefix] === replacement[prefix]) prefix += 1;
    while (prefix > 0 && (!boundaries.has(from + prefix) || !replacementBoundaries?.has(prefix))) prefix -= 1;
    let suffix = 0;
    while (suffix < Math.min(original.length - prefix, replacement.length - prefix)
      && original[original.length - suffix - 1] === replacement[replacement.length - suffix - 1]) suffix += 1;
    while (suffix > 0 && (!boundaries.has(to - suffix)
      || !replacementBoundaries?.has(replacement.length - suffix))) suffix -= 1;
    // Retain one complete original grapheme for an insertion, so the existing
    // writer still derives its marks from a nonempty exact source range.
    if (prefix + suffix === original.length && original !== replacement) {
      // The preceding hardBreak stays untouched. Use adjacent source text on
      // the right when present; structural-only footprints still refuse below.
      const rightText = prefix > 0 && original[prefix - 1] === '\n'
        && suffix > 0 && original[prefix] !== '\n';
      if (prefix > 0 && !rightText) {
        prefix -= 1;
        while (prefix > 0 && !boundaries.has(from + prefix)) prefix -= 1;
      } else if (suffix > 0) {
        suffix -= 1;
        while (suffix > 0 && !boundaries.has(to - suffix)) suffix -= 1;
      }
    }
    from += prefix;
    to -= suffix;
    operation = { ...operation, replacementText: replacement.slice(prefix, replacement.length - suffix) };

  }

  // Unchanged authenticated context may contain breaks; the actual replacement may not.
  if (/[\r\n]/u.test(operation.replacementText)) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_STRUCTURAL_REPLACEMENT_UNSUPPORTED',
      details: { changeId: operation.changeId },
    };
  }

  const content = Array.isArray(block.content) ? block.content : [];
  let cursor = 0;
  let replacementShape = null;
  let replacementInserted = false;
  const nextContent = [];
  for (const sourceNode of content) {
    if (!isPlainObject(sourceNode)) {
      return {
        ok: false,
        code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_INLINE_NODE_UNSUPPORTED',
        details: { changeId: operation.changeId, nodeType: '' },
      };
    }
    if (sourceNode.type === 'hardBreak') {
      const overlaps = from < cursor + 1 && cursor < to;
      if (overlaps) {
        return {
          ok: false,
          code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_STRUCTURAL_RANGE_UNSUPPORTED',
          details: { changeId: operation.changeId },
        };
      }
      appendRichInlineNode(nextContent, cloneJsonSafe(sourceNode));
      cursor += 1;
      continue;
    }
    if (sourceNode.type === 'image') {
      try { documentMediaData.validateImageAttrs(sourceNode.attrs); }
      catch { return { ok: false, code: 'REVISION_BRIDGE_EXACT_TEXT_MEDIA_INVALID' }; }
      if (from < cursor && cursor < to) return { ok: false, code: 'REVISION_BRIDGE_EXACT_TEXT_MEDIA_RANGE_BLOCKED' };
      appendRichInlineNode(nextContent, cloneJsonSafe(sourceNode));
      continue;
    }
    if (sourceNode.type !== 'text') {
      return {
        ok: false,
        code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_INLINE_NODE_UNSUPPORTED',
        details: { changeId: operation.changeId, nodeType: rawString(sourceNode.type) },
      };
    }
    const value = rawString(sourceNode.text);
    const nodeStart = cursor;
    const nodeEnd = nodeStart + value.length;
    const overlapStart = Math.max(nodeStart, from);
    const overlapEnd = Math.min(nodeEnd, to);
    if (overlapStart >= overlapEnd) {
      appendRichInlineNode(nextContent, cloneJsonSafe(sourceNode));
      cursor = nodeEnd;
      continue;
    }

    if (operation.richReplacementLink) {
      const links = (sourceNode.marks || []).filter(mark => mark.type === 'link');
      if (links.length !== 1 || links[0].attrs?.href !== operation.richReplacementLink.expectedHref) {
        return { ok:false, code:'REVISION_BRIDGE_EXACT_TEXT_LINK_BASELINE_MISMATCH' };
      }
    }
    const shape = textNodeShape(sourceNode);
    if (replacementShape === null) replacementShape = shape;
    else if (stableJson(replacementShape) !== stableJson(shape)) {
      return {
        ok: false,
        code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_MARK_BOUNDARY_AMBIGUOUS',
        details: { changeId: operation.changeId },
      };
    }
    const before = value.slice(0, overlapStart - nodeStart);
    const after = value.slice(overlapEnd - nodeStart);
    if (before) appendRichInlineNode(nextContent, { ...cloneJsonSafe(sourceNode), text: before });
    if (!replacementInserted && operation.replacementText) {
      const replacement = { ...cloneJsonSafe(sourceNode), text: operation.replacementText };
      if (operation.richReplacementLink) {
        replacement.marks = replacement.marks.map(mark => mark.type === 'link'
          ? { ...mark, attrs:{ ...mark.attrs, href:operation.richReplacementLink.replacementHref } } : mark);
      }
      appendRichInlineNode(nextContent, replacement);
      replacementInserted = true;
    }
    if (after) appendRichInlineNode(nextContent, { ...cloneJsonSafe(sourceNode), text: after });
    cursor = nodeEnd;
  }
  if (replacementShape === null) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_RANGE_MISMATCH',
      details: { changeId: operation.changeId, from, to },
    };
  }
  const nextBlock = { ...cloneJsonSafe(block) };
  if (nextContent.length > 0) nextBlock.content = nextContent;
  else delete nextBlock.content;
  return { ok: true, block: nextBlock };
}

function resolveAuthenticatedBlockOperation(item, parsed, raw, sceneId, trustedDigests) {
  const owner = item.match.authenticatedBlock;
  const keys = 'baselineRawSha256,blockId,blockLocalEnd,blockLocalStart,blockTextSha256,documentParagraphIndex,sceneId,sceneParagraphIndex,schemaVersion';
  if (!parsed.doc || !isPlainObject(owner) || Object.keys(owner).sort().join(',') !== keys
    || !trustedDigests.has(sha256Text(JSON.stringify(item)))
    || owner.schemaVersion !== 'yalken.rtk.authenticated-scene-block.v1'
    || owner.sceneId !== sceneId || typeof owner.blockId !== 'string' || !owner.blockId || owner.blockId.length > 256
    || owner.baselineRawSha256 !== 'sha256:' + sha256Text(raw)
    || !Number.isSafeInteger(owner.documentParagraphIndex) || owner.documentParagraphIndex < 0
    || !Number.isSafeInteger(owner.sceneParagraphIndex) || owner.sceneParagraphIndex < 0) return null;
  const selected = collectRichTextBlocks(parsed.doc)[owner.sceneParagraphIndex];
  if (!selected) return null;
  const text = userBookmarkModel.textOf(selected.node);
  if (owner.blockTextSha256 !== 'sha256:' + sha256Text(text)
    || owner.blockLocalStart !== 0 || owner.blockLocalEnd !== text.length || item.match.quote !== text) return null;
  // A marker in a private clone derives the exact rendered offset without
  // choosing the first duplicate quote or changing paragraph normalization.
  const projected = cloneJsonSafe(parsed.doc);
  let marker = 'YALKEN_AUTHENTICATED_BLOCK_POSITION';
  while (parsed.text.includes(marker)) marker += '_';
  replaceDocumentNodeAtPath(projected, selected.nodePath, { ...selected.node, content: [{ type: 'text', text: marker }] });
  const visible = deriveVisibleTextFromDocument(projected), from = visible.indexOf(marker);
  if (from < 0 || visible.lastIndexOf(marker) !== from
    || visible.slice(0, from) + text + visible.slice(from + marker.length) !== parsed.text) return null;
  return { ok: true, from, to: from + text.length, operationAuthority: 'authenticatedSceneBlock',
    authenticatedBlock: { nodePath: selected.nodePath, from: 0, to: text.length } };
}

function transformRichExactTextOperations(parsed, operations, nextVisibleText) {
  let doc = cloneJsonSafe(parsed.doc);
  const blocks = collectRichTextBlocks(doc);
  const boundOperations = [];
  for (const operation of operations) {
    if (operation.authenticatedBlock) {
      boundOperations.push({ ...operation, ...operation.authenticatedBlock });
      continue;
    }
    const candidates = [];
    for (const block of blocks) {
      const blockText = richBlockVisibleText(block.node);
      for (const start of findAllTextOccurrences(blockText, operation.expectedText)) {
        candidates.push({
          nodePath: block.nodePath,
          from: start,
          to: start + operation.expectedText.length,
        });
      }
    }
    if (candidates.length !== 1) {
      return {
        ok: false,
        code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_BLOCK_RANGE_AMBIGUOUS',
        details: { changeId: operation.changeId, candidateCount: candidates.length },
      };
    }
    boundOperations.push({ ...operation, ...candidates[0] });
  }

  const byPath = new Map();
  for (const operation of boundOperations) {
    const key = stableJson(operation.nodePath);
    if (!byPath.has(key)) byPath.set(key, { nodePath: operation.nodePath, operations: [] });
    byPath.get(key).operations.push(operation);
  }
  for (const group of byPath.values()) {
    let block = group.nodePath.reduce((value, key) => value?.[key], doc);
    const ordered = group.operations.slice().sort((left, right) => (
      right.from - left.from || String(right.changeId).localeCompare(String(left.changeId))
    ));
    for (const operation of ordered) {
      const applied = applyRichInlineReplacement(block, operation);
      if (!applied.ok) return applied;
      block = applied.block;
      if (operation.wordLanguageChange) {
        try { block = wordLanguage.applyParagraphLanguage(block, operation.wordLanguageChange); }
        catch { return { ok: false, code: 'REVISION_BRIDGE_EXACT_TEXT_WORD_LANGUAGE_INVALID' }; }
      }
    }
    if (!replaceDocumentNodeAtPath(doc, group.nodePath, block)) {
      return {
        ok: false,
        code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_BLOCK_PATH_INVALID',
        details: { nodePath: group.nodePath },
      };
    }
  }
  if (operations.some(operation => operation.authenticatedBlock)) {
    try { doc = userBookmarkModel.planSave({ beforeDoc: parsed.doc, workingDoc: doc }).doc; }
    catch (error) { return { ok: false, code: error.code || 'REVISION_BRIDGE_EXACT_TEXT_BOOKMARK_REBASE_FAILED' }; }
  }
  const observedVisibleText = deriveVisibleTextFromDocument(doc);
  if (observedVisibleText !== nextVisibleText) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_VISIBLE_READBACK_MISMATCH',
      details: {
        expectedHash: sha256Text(nextVisibleText),
        observedHash: sha256Text(observedVisibleText),
      },
    };
  }
  const content = composeObservablePayload({
    doc,
    metaEnabled: parsed.hasMetaBlock,
    meta: parsed.meta,
    cards: parsed.cards,
  });
  const reopened = parseObservablePayload(content);
  if (reopened.issue || reopened.text !== nextVisibleText) {
    return {
      ok: false,
      code: 'REVISION_BRIDGE_EXACT_TEXT_RICH_ENVELOPE_REOPEN_FAILED',
      details: { issue: reopened.issue || null },
    };
  }
  return { ok: true, content, doc, observedVisibleText };
}

export async function applyExactTextBatchMinSafeWrite(input = {}, options = {}) {
  if (!isPlainObject(input)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_INPUT_INVALID',
      'input',
      'input must be an object',
    ));
  }

  const scenePath = rawString(input.scenePath);
  if (!scenePath) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SCENE_PATH_REQUIRED',
      'scenePath',
      'scenePath is required',
    ));
  }

  const projectRoot = rawString(input.projectRoot);
  if (!projectRoot) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_PROJECT_ROOT_REQUIRED',
      'projectRoot',
      'projectRoot is required for scene path binding',
    ));
  }

  if (!isPathInside(projectRoot, scenePath)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SCENE_PATH_OUTSIDE_PROJECT',
      'scenePath',
      'scenePath must be inside projectRoot',
    ));
  }

  const reviewItems = extractBatchReviewItems(input).map((item) => normalizeBatchTextChange(item));
  if (reviewItems.length === 0) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_REVIEW_ITEMS_REQUIRED',
      'reviewItems',
      'batch reviewItems are required',
    ));
  }

  const projectId = rawString(input.projectSnapshot?.projectId || input.revisionSession?.projectId);
  const sessionProjectId = rawString(input.revisionSession?.projectId);
  const snapshotProjectId = rawString(input.projectSnapshot?.projectId);
  const operationId = rawString(options.operationId);
  if (operationId) {
    try {
      const reconciliation = await reconcileExactTextApplyJournal(projectRoot, operationId, { now: options.now });
      if (reconciliation?.outcome === 'applied_receipt_present' && isPlainObject(reconciliation.receipt)) {
        const requestedChangeIds = reviewItems.map((item) => normalizeString(item?.changeId)).filter(Boolean);
        const receipt = reconciliation.receipt;
        if (
          (!projectId || rawString(receipt.projectId) === projectId)
          && sameStringSet(receipt.changeIds, requestedChangeIds)
        ) {
          return buildBatchReplayResult(receipt, reviewItems, { reconciliation });
        }
        return block(buildReason(
          'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_REPLAY_INPUT_MISMATCH',
          'operationId',
          'operationId has an applied receipt for a different batch input',
          {
            operationId,
          },
        ));
      }
    } catch {}
  }
  if (snapshotProjectId && sessionProjectId && snapshotProjectId !== sessionProjectId) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_PROJECT_MISMATCH',
      'projectId',
      'projectSnapshot.projectId differs from revisionSession.projectId',
      {
        expectedProjectId: sessionProjectId,
        observedProjectId: snapshotProjectId,
      },
    ));
  }

  const baselineHash = rawString(input.projectSnapshot?.baselineHash || input.revisionSession?.baselineHash);
  const sessionBaselineHash = rawString(input.revisionSession?.baselineHash);
  const snapshotBaselineHash = rawString(input.projectSnapshot?.baselineHash);
  if (snapshotBaselineHash && sessionBaselineHash && snapshotBaselineHash !== sessionBaselineHash) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_STALE_BASELINE',
      'baselineHash',
      'projectSnapshot.baselineHash differs from revisionSession.baselineHash',
      {
        expectedBaselineHash: sessionBaselineHash,
        observedBaselineHash: snapshotBaselineHash,
      },
    ));
  }

  if (isClosedRevisionSession(input.revisionSession?.status)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SESSION_CLOSED',
      'revisionSession.status',
      'closed revision session cannot produce batch apply ops',
      {
        sessionStatus: normalizeString(input.revisionSession?.status),
      },
    ));
  }

  if (Array.isArray(input.revisionSession?.reviewGraph?.structuralChanges)
    && input.revisionSession.reviewGraph.structuralChanges.length > 0) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_STRUCTURAL_CHANGE',
      'reviewGraph.structuralChanges',
      'structural changes are manual-only for exact text batch apply',
    ));
  }

  const sceneIds = [...new Set(reviewItems
    .map((item) => normalizeString(item?.targetScope?.id))
    .filter(Boolean))];
  const targetScopeTypes = [...new Set(reviewItems
    .map((item) => normalizeString(item?.targetScope?.type))
    .filter(Boolean))];
  if (sceneIds.length !== 1 || targetScopeTypes.length !== 1 || targetScopeTypes[0] !== 'scene') {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SINGLE_SCENE_REQUIRED',
      'reviewItems.targetScope',
      'batch exact apply is limited to one scene file',
      {
        sceneIds,
        targetScopeTypes,
      },
    ));
  }

  const changeIds = reviewItems.map((item) => normalizeString(item?.changeId));
  const duplicateChangeId = changeIds.find((changeId, index) => (
    changeId && changeIds.indexOf(changeId) !== index
  ));
  if (duplicateChangeId) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_DUPLICATE_CHANGE_ID',
      'reviewItems.changeId',
      'batch text changes must have unique changeIds',
      {
        changeId: duplicateChangeId,
      },
    ));
  }

  const sceneId = sceneIds[0];
  const scenePathBySceneId = isPlainObject(input.scenePathBySceneId) ? input.scenePathBySceneId : {};
  const boundScenePath = resolvePath(scenePathBySceneId[sceneId]);
  if (!boundScenePath || boundScenePath !== resolvePath(scenePath)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SCENE_PATH_BINDING_MISMATCH',
      'scenePathBySceneId',
      'scenePath must match the canonical scene path binding for the target scene',
    ));
  }

  const sceneText = findSceneText(input.projectSnapshot, sceneId);
  let currentText = '';
  try {
    currentText = await fs.readFile(scenePath, 'utf8');
  } catch (error) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_READ_FAILED',
      'scenePath',
      'current scene file could not be read',
      {
        errorCode: rawString(error?.code),
      },
    ));
  }

  const currentObservable = parseObservablePayload(currentText);
  if (currentObservable.issue) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_SCENE_ENVELOPE_INVALID',
      'scenePath',
      'current rich scene envelope is invalid',
      {
        issueCode: rawString(currentObservable.issue.code),
        issueReason: rawString(currentObservable.issue.reason),
      },
    ));
  }
  const currentExactText = currentObservable.doc ? currentObservable.text : currentText;
  const snapshotMatchesRaw = sceneText === currentText;
  const snapshotMatchesVisible = Boolean(currentObservable.doc) && sceneText === currentExactText;
  if (!snapshotMatchesRaw && !snapshotMatchesVisible) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_CURRENT_DRIFT',
      'scenePath',
      'current scene file differs from both the raw and visible projectSnapshot authorities',
      {
        currentHash: sha256Text(currentText),
        currentVisibleHash: sha256Text(currentExactText),
        snapshotHash: sha256Text(sceneText),
      },
    ));
  }

  const operations = [];
  const trustedBlockRangeDigests = trustedBlockRangeDigestsFrom(options);
  const trustedAuthenticatedBlockDigests = new Set(Array.isArray(options.trustedAuthenticatedBlockDigests)
    ? options.trustedAuthenticatedBlockDigests : []);
  for (const item of reviewItems) {
    const changeId = normalizeString(item?.changeId);
    const matchKind = normalizeString(item?.match?.kind);
    const expectedText = rawString(item?.match?.quote);
    const replacementTextProvided = Object.prototype.hasOwnProperty.call(item || {}, 'replacementText')
      && typeof item.replacementText === 'string';
    const replacementText = rawString(item?.replacementText);

    if (!changeId) {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_CHANGE_ID_REQUIRED',
        'reviewItems.changeId',
        'each batch text change requires a changeId',
      ));
    }
    if (matchKind !== 'exact') {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_EXACT_MATCH_REQUIRED',
        'reviewItems.match.kind',
        'each batch text change must use exact match',
        { changeId },
      ));
    }
    if (!expectedText) {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_EXPECTED_TEXT_REQUIRED',
        'reviewItems.match.quote',
        'each batch text change requires exact quote text',
        { changeId },
      ));
    }
    if (!replacementTextProvided) {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_REPLACEMENT_REQUIRED',
        'reviewItems.replacementText',
        'each batch text change requires replacementText',
        { changeId },
      ));
    }

    const hasLinkReplacement = Object.hasOwn(item || {}, 'richReplacementLink');
    const linkReplacement = hasLinkReplacement ? item.richReplacementLink : null;
    if (hasLinkReplacement && (!currentObservable.doc || reviewItems.length !== 1
      || options.trustedLinkReplacementDigest !== sha256Text(JSON.stringify(item))
      || !validateRichLinkReplacement(linkReplacement))) {
      return block(buildReason('REVISION_BRIDGE_EXACT_TEXT_LINK_REPLACEMENT_AUTHORITY_REQUIRED',
        'reviewItems.richReplacementLink', 'compound link edits require an exact main-private item digest and two inert HTTP(S) targets', { changeId }));
    }

    const hasRichRange = Object.hasOwn(item?.match || {}, 'richReplacementRange');
    const richReplacementRange = hasRichRange ? item.match.richReplacementRange : null;
    if (hasRichRange && (!currentObservable.doc
      || !validateRichReplacementRange(richReplacementRange, expectedText, replacementText))) {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_RICH_CONTEXT_RANGE_INVALID',
        'reviewItems.match.richReplacementRange',
        'inner rich range must exactly reconstruct the entire authorized replacement at grapheme boundaries',
        { changeId },
      ));
    }

    const hasAuthenticatedBlock = Object.hasOwn(item?.match || {}, 'authenticatedBlock');
    if (Object.hasOwn(item, 'wordLanguageChange') && !hasAuthenticatedBlock) return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_WORD_LANGUAGE_UNTRUSTED', 'reviewItems.wordLanguageChange', 'language requires private authenticated block ownership', { changeId }));
    const authenticatedBlockOperation = hasAuthenticatedBlock
      ? resolveAuthenticatedBlockOperation(item, currentObservable, currentText, sceneId, trustedAuthenticatedBlockDigests) : null;
    if (hasAuthenticatedBlock && (!authenticatedBlockOperation || item.match.blockRange || hasLinkReplacement)) {
      return block(buildReason('REVISION_BRIDGE_EXACT_TEXT_AUTHENTICATED_BLOCK_INVALID',
        'reviewItems.match.authenticatedBlock', 'exact block ownership requires private intake trust and unchanged raw source', { changeId }));
    }
    const blockRangeOperation = authenticatedBlockOperation || resolveBlockRangeOperation({
      item,
      sceneId,
      currentText: currentExactText,
      expectedText,
      replacementText,
      trustedBlockRangeDigests,
    });
    if (blockRangeOperation && !blockRangeOperation.ok) {
      return block(blockRangeOperation.reason);
    }

    let from = Number.isSafeInteger(blockRangeOperation?.from) ? blockRangeOperation.from : -1;
    let to = Number.isSafeInteger(blockRangeOperation?.to) ? blockRangeOperation.to : -1;
    let operationAuthority = normalizeString(blockRangeOperation?.operationAuthority);
    if (!blockRangeOperation) {
      const occurrenceCount = countOccurrences(currentExactText, expectedText);
      if (occurrenceCount === 0) {
        return block(buildReason(
          'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_CURRENT_NO_MATCH',
          'reviewItems.match.quote',
          'expectedText is not present in current batch text',
          { changeId },
        ));
      }
      if (occurrenceCount > 1) {
        return block(buildReason(
          'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_CURRENT_DUPLICATE_MATCH',
          'reviewItems.match.quote',
          'expectedText occurs multiple times in current batch text',
          {
            changeId,
            matchCount: occurrenceCount,
          },
        ));
      }

      from = currentExactText.indexOf(expectedText);
      to = from + expectedText.length;
      operationAuthority = 'sceneUniqueQuote';
    }
    const operation = {
      kind: 'replaceExactText',
      sceneId,
      changeId,
      from,
      to,
      expectedText,
      replacementText,
      authority: operationAuthority,
      ...(authenticatedBlockOperation ? { authenticatedBlock: authenticatedBlockOperation.authenticatedBlock,
        ...(item.wordLanguageChange ? { wordLanguageChange: cloneJsonSafe(item.wordLanguageChange) } : {}) } : {}),
      ...(hasRichRange ? { richReplacementRange: cloneJsonSafe(richReplacementRange) } : {}),
      ...(hasLinkReplacement ? { richReplacementLink: cloneJsonSafe(linkReplacement) } : {}),
    };
    const overlappingOperation = operations.find((existing) => hasOverlappingRange(existing, operation));
    if (overlappingOperation) {
      return block(buildReason(
        'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_OVERLAPPING_RANGE',
        'reviewItems.match.quote',
        'batch exact apply ranges must be disjoint on the immutable baseline',
        {
          changeId,
          overlappingChangeId: overlappingOperation.changeId,
          range: { from, to },
          overlappingRange: { from: overlappingOperation.from, to: overlappingOperation.to },
        },
      ));
    }
    operations.push(operation);
  }

  let nextExactText = currentExactText;
  const operationsRightToLeft = operations.slice().sort((left, right) => (
    right.from - left.from
    || String(right.changeId).localeCompare(String(left.changeId))
  ));
  for (const operation of operationsRightToLeft) {
    nextExactText = `${nextExactText.slice(0, operation.from)}${operation.replacementText}${nextExactText.slice(operation.to)}`;
  }

  if (nextExactText === currentExactText && !operations.some(operation => operation.wordLanguageChange)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_NO_OP',
      'reviewItems.replacementText',
      'batch replacement must change the scene text',
    ));
  }

  let nextText = nextExactText;
  if (currentObservable.doc) {
    const transformed = transformRichExactTextOperations(currentObservable, operations, nextExactText);
    if (!transformed.ok) {
      return block(buildReason(
        transformed.code,
        'reviewItems.match.quote',
        'rich scene exact text replacement could not be applied without losing document semantics',
        transformed.details,
      ));
    }
    nextText = transformed.content;
  }

  if (nextText === currentText) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_NO_OP',
      'reviewItems.wordLanguageChange',
      'batch replacement must change the canonical scene',
    ));
  }

  // Main may prepare a private, fully verified canonical metadata transition.
  // Final bytes must be fixed before the recovery journal hashes them.
  if (typeof options.prepareCanonicalContent === 'function') {
    try {
      const prepared = await options.prepareCanonicalContent({ beforeContent: currentText, afterContent: nextText });
      if (typeof prepared !== 'string') throw Error('REVISION_BRIDGE_CANONICAL_PREPARATION_INVALID');
      const projected = parseObservablePayload(prepared);
      if (projected.issue || projected.text !== nextExactText) throw Error('REVISION_BRIDGE_CANONICAL_PREPARATION_INVALID');
      nextText = prepared;
    } catch (error) {
      return block(buildReason('REVISION_BRIDGE_CANONICAL_PREPARATION_INVALID', 'canonicalContent',
        'private canonical preparation failed before journal publication', {preparationCode:error.code || error.message}));
    }
  }

  const ordinaryInputHash = buildBatchInputHash(input, operations);
  const inputHash = typeof options.prepareCanonicalContent === 'function'
    ? sha256Text(JSON.stringify({ordinaryInputHash,canonicalContentHash:sha256Text(nextText)})) : ordinaryInputHash;
  const outputHash = sha256Text(nextText);
  const writtenAt = toIsoStringFromNow(options.now);
  const capturedRecoveryEvidence = {};
  const userAfterStage = typeof options.afterStage === 'function' ? options.afterStage : null;
  const userBeforeWrite = typeof options.beforeWrite === 'function' ? options.beforeWrite : null;
  const userAfterRenameBeforeReceipt = typeof options.afterRenameBeforeReceipt === 'function'
    ? options.afterRenameBeforeReceipt
    : null;
  let journalRef = null;
  let transactionId = '';

  try {
    if (options.beforeJournal) await options.beforeJournal();
    journalRef = await prepareExactTextApplyJournal({
      projectRoot,
      scenePath,
      beforeHash: sha256Text(currentText),
      afterHash: outputHash,
      beforeContent: currentText,
      afterContent: nextText,
      inputHash,
      operationKind: 'replaceExactTextBatch',
      ...(options.commentTextReturnPlan ? {commentTextReturnPlan:options.commentTextReturnPlan}:{}),
      projectId,
      sessionId: rawString(input.revisionSession?.sessionId),
      sceneId,
      changeIds: operations.map((operation) => operation.changeId),
      operations: operations.map((operation) => ({
        changeId: operation.changeId,
        expectedText: operation.expectedText,
        replacementText: operation.replacementText,
      })),
    }, {
      now: options.now,
      operationId: options.operationId,
    });

    const writeResult = await writeMarkdownWithTransactionRecovery(scenePath, nextText, {
      publishScene: options.publishScene,
      expectedText: currentText,
      safetyMode: options.safetyMode,
      maxSnapshots: options.maxSnapshots,
      now: options.now,
      beforeRename: options.beforeRename,
      afterTempWrite: options.afterTempWrite,
      afterRename: async () => {
        await recordExactTextApplyJournalApplied(projectRoot, journalRef.entry.operationId, {
          transactionId,
        }, { now: options.now });
        if (userAfterRenameBeforeReceipt) {
          await userAfterRenameBeforeReceipt({
            scenePath,
            nextText,
            recovery: buildSnapshotEvidence(null, capturedRecoveryEvidence),
          });
        }
      },
      afterStage: async (event) => {
        if (event?.stage === 'INTENT_CREATED') {
          transactionId = rawString(event.transactionId);
        }
        if (event?.stage === 'SNAPSHOT_CREATED') {
          capturedRecoveryEvidence.snapshotCreated = Boolean(event.snapshotCreated);
          capturedRecoveryEvidence.snapshotPath = rawString(event.snapshotPath);
          transactionId = rawString(event.transactionId) || transactionId;
          await recordExactTextApplyJournalSnapshot(projectRoot, journalRef.entry.operationId, {
            snapshotPath: event.snapshotPath,
            transactionId,
          }, { now: options.now });
        }
        if (event?.stage === 'SNAPSHOT_CREATED' && userBeforeWrite) {
          await userBeforeWrite(event);
        }
        if (userAfterStage) await userAfterStage(event);
        if (event?.stage === 'SNAPSHOT_CREATED') await assertExactTextCommentRebasePending(projectRoot, journalRef.entry.commentTextReturn || journalRef.entry.commentRebase);
      },
    });

    if (typeof options.beforeReceipt === 'function') {
      await options.beforeReceipt({
        scenePath,
        nextText,
        recovery: buildSnapshotEvidence(writeResult, capturedRecoveryEvidence),
      });
    }

    const recovery = await buildTruthfulRecoveryEvidence(writeResult, capturedRecoveryEvidence, currentText);
    const backupId = buildBackupId(recovery.snapshotPath);
    const actualText = await fs.readFile(scenePath, 'utf8');
    // Semantic after-parse readback compare. After the raw byte-equality check
    // the apply must also compare the semantic projection of the post-write
    // bytes against the projected target. A raw-pass-semantic-fail (bytes match
    // but the envelope structure / atoms diverge) is caught here and surfaced as
    // a typed RTK_TX01_SEMANTIC_READBACK_MISMATCH so the apply never claims
    // success on a semantically drifted scene. The bounded oracle re-parses the
    // post-write bytes through the envelope and re-composes them: a plain-text
    // (non-envelope) scene re-composes to an empty envelope, which diverges from
    // the target raw bytes — exactly the raw-pass-semantic-fail drift this guard
    // catches. The afterWriteReadback hook receives the re-composed actualText
    // so callers can run their own envelope projection compare.
    if (typeof options.afterWriteReadback === 'function') {
      let semanticActualText = actualText;
      try {
        const reparsedActual = parseObservablePayload(actualText);
        semanticActualText = composeObservablePayload({
          doc: reparsedActual.doc,
          metaEnabled: reparsedActual.hasMetaBlock,
          meta: reparsedActual.meta,
          cards: reparsedActual.cards,
        });
      } catch {}
      try {
        await options.afterWriteReadback({ nextText, actualText: semanticActualText });
      } catch (readbackError) {
        const semanticReason = buildReason(
          'RTK_TX01_SEMANTIC_READBACK_MISMATCH',
          'readback',
          'semantic envelope projection diverged after write',
          {
            errorCode: rawString(readbackError?.code),
            errorReason: rawString(readbackError?.reason),
            message: readbackError?.message,
          },
        );
        const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
        return mapFailureWithReconciliation(semanticReason, reconciliation);
      }
    }
    if (actualText !== nextText || recovery.snapshotReadable !== true || recovery.snapshotHashMatchesInput !== true) {
      const failureReason = buildReason(
        actualText !== nextText ? RECEIPT_INVALID_CODE : RECOVERY_INVALID_CODE,
        'receipt',
        'batch receipt validation failed after write',
        {
          recovery,
        },
      );
      const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
      return mapFailureWithReconciliation(failureReason, reconciliation);
    }

    const receipt = {
      schemaVersion: REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_RECEIPT_SCHEMA,
      operationId: journalRef.entry.operationId,
      projectId,
      sessionId: rawString(input.revisionSession?.sessionId),
      sceneId,
      changeIds: operations.map((operation) => operation.changeId),
      baselineHashBefore: baselineHash,
      operationKind: 'replaceExactTextBatch',
      writeStatus: 'applied',
      backupId,
      writtenAt,
      inputHash,
      outputHash,
      bytesWritten: writeResult.bytesWritten,
      transactionId: rawString(writeResult.transactionId),
      recovery,
      reason: BATCH_READY_CODE,
    };
    await recordExactTextApplyJournalReceipt(projectRoot, journalRef.entry.operationId, receipt, {
      now: options.now,
    });
    if (typeof options.afterReceiptWritten === 'function') {
      await options.afterReceiptWritten(cloneJsonSafe(receipt));
    }
    const reconciliation = await reconcileExactTextApplyJournal(
      projectRoot,
      journalRef.entry.operationId,
      { now: options.now },
    );
    if (reconciliation.outcome !== 'applied_receipt_present') {
      throw new Error('exact text batch receipt reconciliation did not confirm apply');
    }
    return buildBatchAppliedResult(receipt, operations, { reconciliation });
  } catch (error) {
    const failureReason = buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_BATCH_MIN_SAFE_WRITE_WRITE_FAILED',
      'scenePath',
      'transactional markdown batch write failed',
      {
        errorCode: rawString(error?.code),
        errorReason: rawString(error?.reason),
        recovery: await buildTruthfulRecoveryEvidence(null, capturedRecoveryEvidence, currentText),
      },
    );
    const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
    if (reconciliation?.outcome === 'applied_receipt_present' && isPlainObject(reconciliation.receipt)) {
      return buildBatchAppliedResult(reconciliation.receipt, operations, {
        reconciledAfterReceiptWrite: true,
        reconciliation,
      });
    }
    return mapFailureWithReconciliation(failureReason, reconciliation);
  }
}

export async function applyExactTextMinSafeWrite(input = {}, options = {}) {
  if (!isPlainObject(input)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_INPUT_INVALID',
      'input',
      'input must be an object',
    ));
  }

  const scenePath = rawString(input.scenePath);
  if (!scenePath) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_SCENE_PATH_REQUIRED',
      'scenePath',
      'scenePath is required',
    ));
  }

  const projectRoot = rawString(input.projectRoot);
  if (!projectRoot) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PROJECT_ROOT_REQUIRED',
      'projectRoot',
      'projectRoot is required for scene path binding',
    ));
  }

  if (!isPathInside(projectRoot, scenePath)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_SCENE_PATH_OUTSIDE_PROJECT',
      'scenePath',
      'scenePath must be inside projectRoot',
    ));
  }

  const providedPlan = extractProvidedPlan(input);
  if (!providedPlan) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PLAN_REQUIRED',
      'contour03Plan|planPreview',
      'provided C03 plan is required',
    ));
  }

  const rebuiltPreview = buildExactTextApplyPlanNoDiskPreview({
    projectSnapshot: input.projectSnapshot,
    revisionSession: input.revisionSession,
    reviewItem: input.reviewItem,
  });

  if (rebuiltPreview.status !== 'ready' || !rebuiltPreview.plan) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PLAN_NOT_READY',
      'rebuiltPlan',
      'rebuilt C03 plan is not ready',
      {
        rebuiltCode: rawString(rebuiltPreview.code),
        rebuiltReason: rawString(rebuiltPreview.reason),
        rebuiltReasons: Array.isArray(rebuiltPreview.reasons) ? cloneJsonSafe(rebuiltPreview.reasons) : [],
      },
    ));
  }

  if (providedPlan.canApply !== false || providedPlan.noDisk !== true || providedPlan.safeWriteCandidate !== false) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PLAN_NOT_READY',
      'providedPlan',
      'provided plan is not a C03 no-disk preview plan',
    ));
  }

  if (!plansMatchOnSafetyFields(providedPlan, rebuiltPreview.plan)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PLAN_MISMATCH',
      'providedPlan',
      'provided C03 plan does not match rebuilt C03 plan safety fields',
    ));
  }

  const op = extractSingleOp(providedPlan);
  if (!op || op.kind !== 'replaceExactText') {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_PLAN_NOT_READY',
      'providedPlan.applyOps',
      'provided plan must contain one replaceExactText op',
    ));
  }

  const scenePathBySceneId = isPlainObject(input.scenePathBySceneId) ? input.scenePathBySceneId : {};
  const boundScenePath = resolvePath(scenePathBySceneId[rawString(op.sceneId)]);
  if (!boundScenePath || boundScenePath !== resolvePath(scenePath)) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_SCENE_PATH_BINDING_MISMATCH',
      'scenePathBySceneId',
      'scenePath must match the canonical scene path binding for the target scene',
    ));
  }

  const expectedText = rawString(op.expectedText);
  const replacementText = rawString(op.replacementText);
  const sceneText = findSceneText(input.projectSnapshot, rawString(op.sceneId));
  let currentText = '';

  try {
    currentText = await fs.readFile(scenePath, 'utf8');
  } catch (error) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_READ_FAILED',
      'scenePath',
      'current scene file could not be read',
      {
        errorCode: rawString(error?.code),
      },
    ));
  }

  const currentObservable = parseObservablePayload(currentText);
  if (currentObservable.issue) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_SCENE_ENVELOPE_INVALID',
      'scenePath',
      'current rich scene envelope is invalid',
      {
        issueCode: rawString(currentObservable.issue.code),
        issueReason: rawString(currentObservable.issue.reason),
      },
    ));
  }
  const currentExactText = currentObservable.doc ? currentObservable.text : currentText;
  const snapshotMatchesRaw = sceneText === currentText;
  const snapshotMatchesVisible = Boolean(currentObservable.doc) && sceneText === currentExactText;
  if (!snapshotMatchesRaw && !snapshotMatchesVisible) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_CURRENT_DRIFT',
      'scenePath',
      'current scene file differs from both the raw and visible projectSnapshot authorities',
      {
        currentHash: sha256Text(currentText),
        currentVisibleHash: sha256Text(currentExactText),
        snapshotHash: sha256Text(sceneText),
      },
    ));
  }

  const occurrenceCount = countOccurrences(currentExactText, expectedText);
  if (occurrenceCount === 0) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_CURRENT_NO_MATCH',
      'expectedText',
      'expectedText is not present in current scene file',
    ));
  }
  if (occurrenceCount > 1) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_CURRENT_DUPLICATE_MATCH',
      'expectedText',
      'expectedText occurs multiple times in current scene file',
      {
        matchCount: occurrenceCount,
      },
    ));
  }

  const from = Number.isSafeInteger(op.from) ? op.from : -1;
  const to = Number.isSafeInteger(op.to) ? op.to : -1;
  if (from < 0 || to < from || sceneText.slice(from, to) !== expectedText) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_CURRENT_OFFSET_MISMATCH',
      'providedPlan.applyOps.0',
      'projectSnapshot scene authority does not match the exact C03 op offset',
      {
        from,
        to,
      },
    ));
  }
  const exactFrom = currentExactText.indexOf(expectedText);
  const exactTo = exactFrom + expectedText.length;
  const nextExactText = `${currentExactText.slice(0, exactFrom)}${replacementText}${currentExactText.slice(exactTo)}`;
  if (nextExactText === currentExactText) {
    return block(buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_NO_OP',
      'replacementText',
      'replacement must change the scene text',
    ));
  }
  let nextText = nextExactText;
  if (currentObservable.doc) {
    const transformed = transformRichExactTextOperations(currentObservable, [{
      kind: 'replaceExactText',
      sceneId: rawString(op.sceneId),
      changeId: rawString(op.changeId),
      from: exactFrom,
      to: exactTo,
      expectedText,
      replacementText,
      authority: snapshotMatchesVisible ? 'visibleSnapshotExactOffset' : 'rawSnapshotPlanVisibleUniqueQuote',
    }], nextExactText);
    if (!transformed.ok) {
      return block(buildReason(
        transformed.code,
        'providedPlan.applyOps.0',
        'rich scene exact text replacement could not be applied without losing document semantics',
        transformed.details,
      ));
    }
    nextText = transformed.content;
  }
  const inputHash = buildInputHash(input, providedPlan);
  const outputHash = sha256Text(nextText);
  const writtenAt = toIsoStringFromNow(options.now);
  const capturedRecoveryEvidence = {};
  const userAfterStage = typeof options.afterStage === 'function' ? options.afterStage : null;
  const userBeforeWrite = typeof options.beforeWrite === 'function' ? options.beforeWrite : null;
  const userAfterRenameBeforeReceipt = typeof options.afterRenameBeforeReceipt === 'function'
    ? options.afterRenameBeforeReceipt
    : null;
  let journalRef = null;
  let transactionId = '';

  try {
    if (options.beforeJournal) await options.beforeJournal();
    journalRef = await prepareExactTextApplyJournal({
      projectRoot,
      scenePath,
      beforeHash: sha256Text(currentText),
      afterHash: outputHash,
      beforeContent: currentText,
      afterContent: nextText,
      inputHash,
      operationKind: 'replaceExactText',
      projectId: rawString(providedPlan.projectId),
      sessionId: rawString(providedPlan.sessionId),
      sceneId: rawString(op.sceneId),
      changeIds: [rawString(op.changeId)],
      operations: [{
        changeId: rawString(op.changeId),
        expectedText,
        replacementText,
      }],
    }, {
      now: options.now,
      operationId: options.operationId,
    });

    const writeResult = await writeMarkdownWithTransactionRecovery(scenePath, nextText, {
      publishScene: options.publishScene,
      expectedText: currentText,
      safetyMode: options.safetyMode,
      maxSnapshots: options.maxSnapshots,
      now: options.now,
      beforeRename: options.beforeRename,
      afterTempWrite: options.afterTempWrite,
      afterRename: async () => {
        await recordExactTextApplyJournalApplied(projectRoot, journalRef.entry.operationId, {
          transactionId,
        }, { now: options.now });
        if (userAfterRenameBeforeReceipt) {
          await userAfterRenameBeforeReceipt({
            scenePath,
            nextText,
            recovery: buildSnapshotEvidence(null, capturedRecoveryEvidence),
          });
        }
      },
      afterStage: async (event) => {
        if (event?.stage === 'INTENT_CREATED') {
          transactionId = rawString(event.transactionId);
        }
        if (event?.stage === 'SNAPSHOT_CREATED') {
          capturedRecoveryEvidence.snapshotCreated = Boolean(event.snapshotCreated);
          capturedRecoveryEvidence.snapshotPath = rawString(event.snapshotPath);
          transactionId = rawString(event.transactionId) || transactionId;
          await recordExactTextApplyJournalSnapshot(projectRoot, journalRef.entry.operationId, {
            snapshotPath: event.snapshotPath,
            transactionId,
          }, { now: options.now });
        }
        if (event?.stage === 'SNAPSHOT_CREATED' && userBeforeWrite) {
          await userBeforeWrite(event);
        }
        if (userAfterStage) await userAfterStage(event);
        if (event?.stage === 'SNAPSHOT_CREATED') await assertExactTextCommentRebasePending(projectRoot, journalRef.entry.commentTextReturn || journalRef.entry.commentRebase);
      },
    });

    if (typeof options.beforeReceipt === 'function') {
      await options.beforeReceipt({
        scenePath,
        nextText,
        recovery: buildSnapshotEvidence(writeResult, capturedRecoveryEvidence),
      });
    }

    const recovery = await buildTruthfulRecoveryEvidence(writeResult, capturedRecoveryEvidence, currentText);
    const backupId = buildBackupId(recovery.snapshotPath);
    const receipt = {
      schemaVersion: REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_RECEIPT_SCHEMA,
      operationId: journalRef.entry.operationId,
      projectId: rawString(providedPlan.projectId),
      sessionId: rawString(providedPlan.sessionId),
      sceneId: rawString(op.sceneId),
      changeId: rawString(op.changeId),
      baselineHashBefore: rawString(providedPlan.baselineHash),
      operationKind: 'replaceExactText',
      writeStatus: 'applied',
      backupId,
      writtenAt,
      inputHash,
      outputHash,
      bytesWritten: writeResult.bytesWritten,
      transactionId: rawString(writeResult.transactionId),
      recovery,
      reason: READY_CODE,
    };
    const finalReceipt = typeof options.afterReceipt === 'function'
      ? await options.afterReceipt(cloneJsonSafe(receipt))
      : receipt;
    const actualText = await fs.readFile(scenePath, 'utf8');
    // Semantic after-parse readback compare (single-op path). See the batch path
    // above for the rationale: raw byte equality is not enough, the semantic
    // envelope projection must also match.
    if (typeof options.afterWriteReadback === 'function') {
      try {
        await options.afterWriteReadback({ nextText, actualText });
      } catch (readbackError) {
        const semanticReason = buildReason(
          'RTK_TX01_SEMANTIC_READBACK_MISMATCH',
          'readback',
          'semantic envelope projection diverged after write',
          {
            errorCode: rawString(readbackError?.code),
            errorReason: rawString(readbackError?.reason),
            message: readbackError?.message,
          },
        );
        const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
        return mapFailureWithReconciliation(semanticReason, reconciliation);
      }
    }
    const receiptFailures = await validateReceipt(finalReceipt, {
      bytesWritten: Buffer.byteLength(nextText, 'utf8'),
      actualBytesWritten: Buffer.byteLength(actualText, 'utf8'),
      inputHash,
      recoveryInputHash: sha256Text(currentText),
      outputHash,
      actualOutputHash: sha256Text(actualText),
      actualText,
      nextText,
      recovery,
      projectId: rawString(providedPlan.projectId),
      sessionId: rawString(providedPlan.sessionId),
      sceneId: rawString(op.sceneId),
      changeId: rawString(op.changeId),
      baselineHashBefore: rawString(providedPlan.baselineHash),
      operationKind: 'replaceExactText',
      writeStatus: 'applied',
      operationId: journalRef.entry.operationId,
      backupId,
      writtenAt,
    });
    if (receiptFailures.length > 0) {
      const failureReason = buildReason(
        receiptFailures.some((failure) => failure.includes('recovery'))
          ? RECOVERY_INVALID_CODE
          : RECEIPT_INVALID_CODE,
        'receipt',
        'receipt validation failed after write',
        {
          receiptFailures,
          recovery,
        },
      );
      const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
      return mapFailureWithReconciliation(failureReason, reconciliation);
    }

    await recordExactTextApplyJournalReceipt(projectRoot, journalRef.entry.operationId, finalReceipt, {
      now: options.now,
    });
    if (typeof options.afterReceiptWritten === 'function') {
      await options.afterReceiptWritten(cloneJsonSafe(finalReceipt));
    }
    const reconciliation = await reconcileExactTextApplyJournal(
      projectRoot,
      journalRef.entry.operationId,
      { now: options.now },
    );
    if (reconciliation.outcome !== 'applied_receipt_present') {
      throw new Error('exact text receipt reconciliation did not confirm apply');
    }
    return buildSingleAppliedResult(finalReceipt, { reconciliation });
  } catch (error) {
    const failureReason = buildReason(
      'REVISION_BRIDGE_EXACT_TEXT_MIN_SAFE_WRITE_WRITE_FAILED',
      'scenePath',
      'transactional markdown write failed',
      {
        errorCode: rawString(error?.code),
        errorReason: rawString(error?.reason),
        recovery: await buildTruthfulRecoveryEvidence(null, capturedRecoveryEvidence, currentText),
      },
    );
    const reconciliation = await reconcileJournalAfterFailure(projectRoot, journalRef, options);
    if (reconciliation?.outcome === 'applied_receipt_present' && isPlainObject(reconciliation.receipt)) {
      return buildSingleAppliedResult(reconciliation.receipt, {
        reconciledAfterReceiptWrite: true,
        reconciliation,
      });
    }
    return mapFailureWithReconciliation(failureReason, reconciliation);
  }
}
