'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Session } = require('node:inspector/promises');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');

const parentResponseSha256 = '90c59093839503b907e1e09babc43cff9e86f2cdf5b462349c66f3c31d61b2a9';

async function fixture({ withEntity = false, beforeRead } = {}) {
  const core = await import('../../src/core/runtime.mjs');
  const { createAtlasGlobalCompositeQuery } = await import('../../src/main/atlasGlobalCompositeQuery.mjs');
  const ids = core.CORE_COMMAND_IDS;
  const projectId = 'composite-product-project';
  const commands = [
    { type: ids.PROJECT_CREATE, payload: { projectId, sceneId: 'scene-a', title: 'Composite' } },
    { type: ids.PROJECT_APPLY_TEXT_EDIT, payload: { projectId, sceneId: 'scene-a', text: 'Свет. Свет. é 🧭' } },
    { type: ids.IDEA_CREATE, payload: { projectId, ideaId: 'idea-light', title: 'Авторская идея' } },
    { type: ids.MEANING_PROMOTE, payload: { projectId, meaningId: 'meaning-light', title: 'Авторский смысл',
      interpretation: 'Авторское решение', source: { kind: 'idea', ideaId: 'idea-light' } } },
    { type: ids.MANUAL_MAP_CREATE, payload: { projectId, mapId: 'map-a', title: 'Моя карта' } },
    { type: ids.MANUAL_MAP_NODE_ADD, payload: { projectId, mapId: 'map-a', nodeId: 'node-a', label: 'Мой узел' } },
  ];
  if (withEntity) commands.push({ type: ids.ATLAS_ENTITY_CREATE, payload: { projectId, entityId: 'light', name: 'Свет' } });
  const result = core.applyCoreSequence(core.createInitialCoreState(), commands);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  let reads = 0, scheduled = 0, epoch = 1, allowed = true;
  const request = createAtlasGlobalCompositeQuery({
    canRead: () => allowed,
    captureContext: () => epoch,
    isContextCurrent: token => token === epoch,
    readCoreState: async () => {
      reads++;
      await beforeRead?.();
      return { projectId, coreState: result.state };
    },
    schedule: async (safe, run) => {
      scheduled++;
      return run(safe);
    },
  });
  return { state: result.state, projectId, query: (params = {}) => request({ projectId, explicitOpen: true, ...params }),
    calls: () => ({ reads, scheduled }), revoke: () => { allowed = false; }, change: () => { epoch++; } };
}

async function measureMentionBuilds(run) {
  const coverage = new Session();
  const url = pathToFileURL(resolve(__dirname, '../../src/derived/atlas/deriveAtlasMentionIndex.mjs')).href;
  coverage.connect();
  try {
    await coverage.post('Profiler.enable');
    await coverage.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const output = await run();
    const { result } = await coverage.post('Profiler.takePreciseCoverage');
    const functions = result.filter(script => script.url === url).flatMap(script => script.functions)
      .filter(fn => fn.functionName === 'buildAtlasMentionIndex');
    assert.ok(functions.length <= 1, 'coverage must match the single stock implementation');
    return { output, calls: functions[0]?.ranges[0]?.count || 0 };
  } finally {
    coverage.disconnect();
  }
}

test('composite query computes the stock mention index once and preserves the exact protected response', async t => {
  const { canonicalSerialize } = await import('../../src/core/browser-safe-hash.mjs');
  const f = await fixture({ withEntity: true });
  const before = structuredClone(f.state);
  const { output, calls } = await measureMentionBuilds(() => f.query());
  assert.equal(output.ok, true, JSON.stringify(output));
  const digest = createHash('sha256').update(canonicalSerialize(output)).digest('hex');
  t.diagnostic('stock mention index calls=' + calls + ' response sha256=' + digest);
  assert.equal(digest, parentResponseSha256);
  assert.deepEqual(f.state, before);
  assert.deepEqual(f.calls(), { reads: 1, scheduled: 1 });
  assert.equal(calls, 1);
});

test('composite query: canonical author nodes retain author trust and derived plot remains an observation', async () => {
  const f = await fixture();
  const before = structuredClone(f.state);
  const r = await f.query({ trust: 'AUTHOR_CONFIRMED' });
  assert.equal(r.ok, true); assert.equal(r.atlasGlobalCompositeGraph.list.total, 3);
  assert.deepEqual(r.atlasGlobalCompositeGraph.list.rows.map(n => n.sourceProjection).sort(),
    ['idea.projection', 'manualMap.graph', 'meaning.projection']);
  const observation = await f.query({ trust: 'ALGORITHMIC_OBSERVATION' });
  assert.equal(observation.ok, true); assert.ok(observation.atlasGlobalCompositeGraph.list.rows.length > 0);
  assert.ok(observation.atlasGlobalCompositeGraph.list.rows.every(n => !['idea.projection', 'meaning.projection', 'manualMap.graph'].includes(n.sourceProjection)));
  assert.equal(observation.atlasGlobalCompositeGraph.sourceRefs.length, 7);
  assert.equal(observation.atlasGlobalCompositeGraph.authority.projectTruthMutation, false);
  assert.equal(observation.atlasGlobalCompositeGraph.authority.sourceProjectionWriteBack, false);
  assert.deepEqual(f.state, before);
});

test('composite query refuses stopped, denied and stale requests before building an index', async () => {
  const stopped = await fixture();
  const blocked = await measureMentionBuilds(async () => {
    assert.deepEqual(await stopped.query({ explicitOpen: false }),
      { ok: false, error: { code: 'E_ATLAS_COMPOSITE_PAYLOAD_INVALID' } });
    stopped.revoke();
    assert.deepEqual(await stopped.query(), { ok: false, error: { code: 'E_ATLAS_COMPOSITE_CAPABILITY_DISABLED' } });
    assert.deepEqual(stopped.calls(), { reads: 0, scheduled: 0 });
    for (const invalidate of ['change', 'revoke']) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const f = await fixture({ beforeRead: () => { entered.resolve(); return release.promise; } });
      const pending = f.query();
      await entered.promise;
      f[invalidate]();
      release.resolve();
      assert.deepEqual(await pending, { ok: false, error: { code: 'E_ATLAS_COMPOSITE_CONTEXT_STALE' } });
    }
  });
  assert.equal(blocked.calls, 0);
});

test('standalone observation, plot and cross-projection derive their own mention index', async () => {
  const { deriveAtlasObservationAggregate } = await import('../../src/derived/atlas/deriveAtlasObservationAggregate.mjs');
  const { derivePlotProjection } = await import('../../src/derived/plot/derivePlotProjection.mjs');
  const { deriveCrossProjectionImpactPreview } = await import('../../src/derived/projections/deriveCrossProjectionImpactPreview.mjs');
  const { hashCoreState } = await import('../../src/core/runtime.mjs');
  const f = await fixture({ withEntity: true });
  const input = { coreState: f.state, params: { projectId: f.projectId } };
  const observations = await measureMentionBuilds(() => deriveAtlasObservationAggregate(input));
  const plot = await measureMentionBuilds(() => derivePlotProjection(input));
  const cross = await measureMentionBuilds(() => deriveCrossProjectionImpactPreview({
    ...input, params: { ...input.params, expectedCoreStateHash: hashCoreState(f.state) },
  }));
  assert.deepEqual([observations.calls, plot.calls, cross.calls], [1, 1, 1]);
  assert.ok(observations.output.ok);
  assert.ok(cross.output.ok);
  assert.equal(plot.output.value.occurrenceEvidence.length, 2);

  const disabled = await measureMentionBuilds(() => derivePlotProjection({
    ...input, capabilitySnapshot: { capabilities: { atlasMentionIndex: false } },
  }));
  assert.equal(disabled.calls, 0);
  assert.equal(disabled.output.value.occurrenceEvidenceState, 'unavailable');
  assert.equal(disabled.output.value.unavailableReason, 'E_CAPABILITY_DISABLED_FOR_COMMAND');
});
