import { ATLAS_STORY_EVENT_ERROR } from '../core/atlas-story-events-v1.mjs';
import { hashCanonicalValue } from '../core/browser-safe-hash.mjs';
import { AUTHORED_ALTERNATIVE_ERROR } from '../core/atlas-authored-alternative-v1.mjs';
import { REVISION_PASS_ERROR } from '../core/writer-revision-pass-v1.mjs';
import { readAtlasAuthoredTimeKnowledgeIntent, readAtlasAuthoredTimeKnowledgeOwnData } from '../core/atlas-authored-time-knowledge-v1.mjs';
import { atlasBookCommandPolicy, READER_DISCLOSURE_ERROR } from '../core/atlas-reader-disclosure-v1.mjs';
import {
  STAGE10_ACTIVATION_MODES,
  STAGE10_PRODUCT_COMMAND_IDS,
} from './stage10ProductWiring.mjs';
import { CORE_COMMAND_IDS } from '../core/runtime.mjs';

export const STAGE10_APPLICATION_COMMAND_ROUTE_SCHEMA = 'yalken.stage10.applicationCommandRoute.v1';

const CANONICAL_AUTHOR_COMMAND_IDS = new Set(
  Object.values(CORE_COMMAND_IDS).filter((commandId) => ![
    CORE_COMMAND_IDS.PROJECT_CREATE,
    CORE_COMMAND_IDS.PROJECT_APPLY_TEXT_EDIT,
  ].includes(commandId)),
);
const ALLOWED_COMMAND_IDS = new Set([
  ...Object.values(STAGE10_PRODUCT_COMMAND_IDS),
  ...CANONICAL_AUTHOR_COMMAND_IDS,
]);

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function typedError(code, commandId, reason, details) {
  const error = { code, op: commandId || 'stage10.applicationCommandRoute', reason };
  if (details && typeof details === 'object' && !Array.isArray(details)) error.details = { ...details };
  return { ok: false, error };
}

export function createStage10ApplicationCommandRoute(input = {}) {
  const getBootstrap = typeof input.getBootstrap === 'function' ? input.getBootstrap : () => null;
  const canonicalProjectTruthPort = input.canonicalProjectTruthPort;
  return {
    schemaVersion: STAGE10_APPLICATION_COMMAND_ROUTE_SCHEMA,
    async dispatch(commandIdInput, payloadInput = {}, hostEffectPorts = {}) {
      const commandId = normalizeString(commandIdInput);
      const sourcePolicy = atlasBookCommandPolicy(commandId, payloadInput);
      if (sourcePolicy) {
        try { sourcePolicy.validate(payloadInput); }
        catch (error) { return typedError(error.code, commandId, error.message); }
      }
      if (!ALLOWED_COMMAND_IDS.has(commandId)) {
        return typedError('E_STAGE10_APPLICATION_COMMAND_NOT_ALLOWED', commandId, 'STAGE10_APPLICATION_COMMAND_NOT_ALLOWED');
      }
      const bootstrap = getBootstrap();
      if (!bootstrap || typeof bootstrap.dispatchProjectCommand !== 'function') {
        return typedError('E_STAGE10_APPLICATION_BOOTSTRAP_MISSING', commandId, 'STAGE10_APPLICATION_BOOTSTRAP_MISSING');
      }
      const activeProjectId = normalizeString(bootstrap.getProjectId?.());
      if (commandId === CORE_COMMAND_IDS.ATLAS_CONTINUITY_FACT_RECORD) {
        try { readAtlasAuthoredTimeKnowledgeIntent(payloadInput); }
        catch (error) { return typedError(error.code, commandId, error.message); }
      }
      const payload = payloadInput && typeof payloadInput === 'object' && !Array.isArray(payloadInput)
        ? JSON.parse(JSON.stringify(payloadInput))
        : {};
      const requestedProjectId = normalizeString(payload.projectId);
      if (!activeProjectId || (requestedProjectId && requestedProjectId !== activeProjectId)) {
        return typedError('E_STAGE10_APPLICATION_PROJECT_MISMATCH', commandId, 'STAGE10_APPLICATION_PROJECT_MISMATCH', {
          requestedProjectId,
          activeProjectId,
        });
      }
      payload.projectId = activeProjectId;
      if (CANONICAL_AUTHOR_COMMAND_IDS.has(commandId)) {
        if (
          !canonicalProjectTruthPort
          || typeof canonicalProjectTruthPort.prepare !== 'function'
          || typeof bootstrap.dispatchCanonicalProjectCommand !== 'function'
        ) {
          return typedError(
            'E_STAGE10_CANONICAL_PROJECT_TRUTH_PORT_MISSING',
            commandId,
            'CANONICAL_PROJECT_TRUTH_PORT_MISSING',
          );
        }
        const canonicalProjectTruth = hostEffectPorts?.nativeDialogWaitPort
          ? await canonicalProjectTruthPort.prepare(commandId, payload, hostEffectPorts)
          : await canonicalProjectTruthPort.prepare(commandId, payload);
        if (commandId === CORE_COMMAND_IDS.ATLAS_CONTINUITY_FACT_RECORD || sourcePolicy) {
          try {
            if (readAtlasAuthoredTimeKnowledgeOwnData(canonicalProjectTruth, 'ok') === false) return canonicalProjectTruth;
          } catch (error) {
            if (error?.code !== 'E_ATLAS_AUTHORED_TIME_KNOWLEDGE_INVALID') throw error;
            return typedError(error.code, commandId, error.message);
          }
        } else if (canonicalProjectTruth?.ok === false) return canonicalProjectTruth;
        let preparedInput;
        if (commandId === CORE_COMMAND_IDS.ATLAS_CONTINUITY_FACT_RECORD || sourcePolicy) {
          try {
            preparedInput = readAtlasAuthoredTimeKnowledgeOwnData(canonicalProjectTruth, 'payload');
            if (sourcePolicy) {
              sourcePolicy.validate(preparedInput);
              if ((sourcePolicy.causalAssociation || sourcePolicy.storyEvent) && (hashCanonicalValue(preparedInput) !== hashCanonicalValue(payload)
                || typeof readAtlasAuthoredTimeKnowledgeOwnData(canonicalProjectTruth, 'assertSourceCurrent') !== 'function')) {
                return typedError(sourcePolicy.errorCode, commandId, 'TRUSTED_SOURCE_CURRENT_CHECK_REQUIRED', { storageWritten: false });
              }
            } else readAtlasAuthoredTimeKnowledgeIntent(preparedInput);
          } catch (error) {
            const causal = sourcePolicy?.causalAssociation;
            const authoringInputError = ['E_ATLAS_AUTHORED_TIME_KNOWLEDGE_INVALID', 'E_ATLAS_AUTHORED_DECISION_MEMORY_INVALID',
              READER_DISCLOSURE_ERROR, REVISION_PASS_ERROR, AUTHORED_ALTERNATIVE_ERROR, ATLAS_STORY_EVENT_ERROR].includes(error?.code);
            if (!authoringInputError && !(causal && error?.code?.startsWith('E_ATLAS_ASSOCIATION_'))) throw error;
            return typedError(error.code, commandId, error.message, causal || sourcePolicy?.storyEvent ? { storageWritten: false } : undefined);
          }
        } else preparedInput = canonicalProjectTruth?.payload;
        const preparedPayload = preparedInput && typeof preparedInput === 'object' && !Array.isArray(preparedInput)
          ? JSON.parse(JSON.stringify(preparedInput))
          : payload;
        const result = await bootstrap.dispatchCanonicalProjectCommand(commandId, preparedPayload, canonicalProjectTruth);
        if (result?.ok === true && canonicalProjectTruth?.publicResult) {
          return { ...result, ...JSON.parse(JSON.stringify(canonicalProjectTruth.publicResult)) };
        }
        return result;
      }
      return bootstrap.dispatchProjectCommand(commandId, payload, {
        mode: STAGE10_ACTIVATION_MODES.DOM_VISIBLE_CONTROL_LISTENER_FALLBACK,
        controlId: `stage10-product-command-${commandId}`,
      });
    },
  };
}
