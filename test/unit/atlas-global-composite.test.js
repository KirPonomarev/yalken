'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createHash } = crypto;
const { readFileSync } = require('node:fs');
const { Session } = require('node:inspector/promises');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { resolve } = require('node:path');
const { runInThisContext } = require('node:vm');
const { createAtlasAnalyticsScheduler } = require('../../src/derived/atlas/atlasAnalyticsScheduler.cjs');
const { normalizeProjectId } = require('../../src/product/projectIdDomain.cjs');
const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');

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

const pagedProjectId = 'composite-pages-project';
const manifestDependency = 'project:' + pagedProjectId + ':manifest';

function sourceRecord(sourceRevision) {
  return { projectId: pagedProjectId, sourceRevision, dependencyRevisions: { [manifestDependency]: sourceRevision } };
}

function extractMainFunction(source, name) {
  const start = source.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  const end = source.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, name);
  return source.slice(start, end + 2);
}

function bindGraphSchedule(scheduler, readSource) {
  const main = readFileSync(resolve(__dirname, '../../src/main.js'), 'utf8');
  const graph = extractMainFunction(main, 'handleWorkspaceAtlasGlobalCompositeGraphQuery');
  const schedule = graph.match(/^\s*schedule:\s*(\([^)]*\)\s*=>\s*runScheduledAtlasAnalyticsQuery\([^)]*\)),/m)?.[1];
  assert.ok(schedule, 'Main Graph schedule callback');
  const definitions = [
    ...['ATLAS_GLOBAL_COMPOSITE_GRAPH', 'ATLAS_CURRENT_SCENE', 'ATLAS_MATRICES',
      'ATLAS_CONTINUITY_LEDGER_SURFACE', 'ATLAS_DIAGNOSTICS_STAGE_ACCEPTANCE']
      .map(name => 'const ' + name + '_QUERY_ID = ' + JSON.stringify(WORKSPACE_QUERY_IDS[name]) + ';'),
    ...['isPlainObjectValue', 'normalizeStableProjectId', 'canonicalizeComparableValue', 'computeHash',
      'runScheduledAtlasAnalyticsQuery'].map(name => extractMainFunction(main, name)),
    'return ' + schedule + ';',
  ];
  const bind = runInThisContext(
    '(function (atlasAnalyticsScheduler, readAtlasAnalyticsSourceRecord, crypto, normalizeProjectId) {\n'
      + definitions.join('\n') + '\n})',
  );
  return bind(scheduler, readSource, crypto, normalizeProjectId);
}

async function pagedFixture({ readSource = async () => sourceRecord('revision-1'), beforeRead, onSchedule }) {
  const core = await import('../../src/core/runtime.mjs');
  const { createAtlasGlobalCompositeQuery } = await import('../../src/main/atlasGlobalCompositeQuery.mjs');
  const commands = [{ type: core.CORE_COMMAND_IDS.PROJECT_CREATE,
    payload: { projectId: pagedProjectId, sceneId: 'scene-a', title: 'Composite pages' } }];
  for (let index = 0; index < 26; index++) {
    const suffix = String(index).padStart(2, '0');
    commands.push({
      type: core.CORE_COMMAND_IDS.IDEA_CREATE,
      payload: { projectId: pagedProjectId, ideaId: 'idea-' + suffix, title: 'Idea ' + suffix },
    });
  }
  const created = core.applyCoreSequence(core.createInitialCoreState(), commands);
  assert.equal(created.ok, true, JSON.stringify(created.error));

  const scheduler = createAtlasAnalyticsScheduler({ maxRetainedResults: 1 });
  const synchronized = [];
  const requestKeys = [];
  let reads = 0;
  const query = createAtlasGlobalCompositeQuery({
    canRead: () => true,
    captureContext: () => pagedProjectId,
    isContextCurrent: context => context === pagedProjectId,
    readCoreState: async () => {
      await beforeRead(++reads);
      return { projectId: pagedProjectId, coreState: created.state };
    },
    schedule: bindGraphSchedule({
      ...scheduler,
      synchronizeSource(source) {
        synchronized.push(source.sourceRevision);
        return scheduler.synchronizeSource(source);
      },
      schedule(input) {
        const result = scheduler.schedule(input);
        requestKeys.push(input.requestKey);
        onSchedule?.(requestKeys.length);
        return result;
      },
    }, readSource),
  });
  return { scheduler, synchronized, requestKeys,
    query: offset => query({ projectId: pagedProjectId, projection: 'idea', explicitOpen: true, offset }) };
}

function assertSecondPage(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const { state, list } = reply.atlasGlobalCompositeGraph;
  assert.equal(state, 'ready');
  assert.equal(list.offset, 24);
  assert.equal(list.total, 26);
  assert.deepEqual(list.rows.map(row => row.nodeId), ['global:idea:idea-24', 'global:idea:idea-25']);
}

test('reopening Composite page two uses the new request and preserves the ordinary cache', async () => {
  const oldAtCore = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  const newScheduled = Promise.withResolvers();
  const f = await pagedFixture({
    async beforeRead(count) {
      if (count === 2) {
        oldAtCore.resolve();
        await releaseOld.promise;
      }
    },
    onSchedule(count) {
      if (count === 3) newScheduled.resolve();
    },
  });
  const ordinary = {
    projectId: pagedProjectId,
    queryId: WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW,
    requestKey: 'overview',
    sourceRevision: 'revision-1',
    dependencyKeys: [manifestDependency],
    run: async () => ({ value: 'overview' }),
    getCurrentRevision: async () => 'revision-1',
  };
  const seed = await f.scheduler.schedule(ordinary);
  const first = await f.query(0);
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.atlasGlobalCompositeGraph.list.offset, 0);
  assert.equal(first.atlasGlobalCompositeGraph.list.rows.length, 24);

  const old = f.query(24);
  await oldAtCore.promise;
  const [oldJob] = f.scheduler.inspect().activeJobs;
  const reopened = f.query(24);
  await newScheduled.promise;
  releaseOld.resolve();
  const [stale, current] = await Promise.all([old, reopened]);

  assertSecondPage(current);
  assert.deepEqual(stale, { ok: false, error: { code: 'E_ATLAS_COMPOSITE_CONTEXT_STALE' } });
  assert.equal(current.analyticsScheduler.mode, 'completed');
  assert.notEqual(current.analyticsScheduler.jobId, oldJob.jobId);
  assert.notEqual(f.requestKeys[1], f.requestKeys[2]);
  const { retainedJobs, counters } = f.scheduler.inspect();
  assert.equal(counters.coalesced, 0);
  assert.equal(counters.cancelled, 1);
  assert.equal(counters.scheduled, 4);
  assert.equal(counters.completed, 3);
  assert.deepEqual(retainedJobs.map(job => job.jobId), [seed.scheduler.jobId]);
  const hit = await f.scheduler.schedule(ordinary);
  assert.equal(hit.scheduler.mode, 'retained');
  assert.equal(hit.scheduler.jobId, seed.scheduler.jobId);
});

test('a late Composite source record cannot replace the admitted revision', async () => {
  const oldAtSource = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  const newAtCore = Promise.withResolvers();
  const releaseNew = Promise.withResolvers();
  let sourceReads = 0;
  const f = await pagedFixture({
    async readSource() {
      if (++sourceReads === 1) {
        oldAtSource.resolve();
        await releaseOld.promise;
        return sourceRecord('revision-1');
      }
      return sourceRecord('revision-2');
    },
    async beforeRead(count) {
      if (count === 1) {
        newAtCore.resolve();
        await releaseNew.promise;
      }
    },
  });
  const old = f.query(24);
  await oldAtSource.promise;
  const reopened = f.query(24);
  await newAtCore.promise;
  releaseOld.resolve();
  const stale = await old;
  releaseNew.resolve();
  const current = await reopened;

  assert.deepEqual(f.synchronized, ['revision-2']);
  assert.equal(f.requestKeys.length, 1);
  assert.deepEqual(stale, { ok: false, error: { code: 'E_ATLAS_COMPOSITE_CONTEXT_STALE' } });
  assertSecondPage(current);
});

test('a non-retained analytics job bypasses a matching retained key without reordering the cache', async () => {
  const scheduler = createAtlasAnalyticsScheduler({ maxRetainedResults: 2 });
  const input = {
    projectId: pagedProjectId,
    queryId: WORKSPACE_QUERY_IDS.ATLAS_GLOBAL_COMPOSITE_GRAPH,
    requestKey: 'same-page',
    sourceRevision: 'revision-1',
    dependencyKeys: [manifestDependency],
    run: async () => ({ value: 'old' }),
    getCurrentRevision: async () => 'revision-1',
  };
  const seed = await scheduler.schedule(input);
  const control = await scheduler.schedule({ ...input, queryId: WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW });
  const fresh = await scheduler.schedule({ ...input, retain: false, run: async () => ({ value: 'fresh' }) });

  assert.equal(fresh.scheduler.mode, 'completed');
  assert.deepEqual(fresh.value, { value: 'fresh' });
  assert.notEqual(fresh.scheduler.jobId, seed.scheduler.jobId);
  assert.equal(scheduler.inspect().counters.retainedHits, 0);
  assert.deepEqual(scheduler.inspect().retainedJobs.map(job => job.jobId),
    [seed.scheduler.jobId, control.scheduler.jobId]);
  const ordinary = await scheduler.schedule(input);
  assert.equal(ordinary.scheduler.mode, 'retained');
  assert.equal(ordinary.scheduler.jobId, seed.scheduler.jobId);
  assert.deepEqual(ordinary.value, { value: 'old' });
  assert.deepEqual(scheduler.inspect().retainedJobs.map(job => job.jobId),
    [control.scheduler.jobId, seed.scheduler.jobId]);
});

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

test('a live registered scene missing from the snapshot makes Graph unavailable without exposing its identity', async () => {
  const main = readFileSync(resolve(__dirname, '../../src/main.js'), 'utf8');
  const definitions = ['isPlainObjectValue', 'findUnreadRegisteredAtlasSceneId', 'makeAtlasProductSceneProjectionError']
    .map(name => extractMainFunction(main, name));
  const { findUnreadRegisteredAtlasSceneId, makeAtlasProductSceneProjectionError } = runInThisContext(
    `(function () {\n${definitions.join('\n')}\nreturn { findUnreadRegisteredAtlasSceneId, makeAtlasProductSceneProjectionError };\n})()`,
  );
  const identity = await import('../../src/core/projectTreeIdentity.mjs');
  const projectId = 'coverage-project';
  const keptPath = 'roman/Imported/01 Начало.txt';
  const missingPath = 'roman/Imported/02 Продолжение.TXT';
  const keptId = identity.createDeterministicTreeNodeId(projectId, `file:${keptPath}`);
  const missingId = identity.createDeterministicTreeNodeId(projectId, `file:${missingPath}`);
  const registry = {
    schemaVersion: identity.PROJECT_TREE_IDENTITY_SCHEMA_VERSION,
    nodes: {
      [keptId]: { kind: 'scene', present: true, bindingKey: `file:${keptPath}` },
      [missingId]: { kind: 'scene', present: true, bindingKey: `file:${missingPath}` },
    },
  };
  const partialScenes = { [keptId]: { id: keptId } };
  const healthyScenes = { ...partialScenes, [missingId]: { id: missingId } };
  assert.equal(findUnreadRegisteredAtlasSceneId(registry, healthyScenes, identity), '');
  const reconciled = identity.reconcileProjectTreeIdentity({
    projectId, registry, descriptors: [{ kind: 'scene', bindingKey: `file:${keptPath}` }],
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.value.nodes[missingId].present, false);
  assert.equal(registry.nodes[missingId].present, true);
  assert.equal(findUnreadRegisteredAtlasSceneId(registry, partialScenes, identity), missingId);

  const merged = identity.planProjectTreeIdentityCohort({
    projectId, registry, operationId: 'coverage-merge', operation: 'merge', bindings: [],
    topology: { leftNodeId: keptId, rightNodeId: missingId, leftRelativePath: keptPath, rightRelativePath: missingPath },
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.value.nodes[missingId].bindingKey, `virtual:retired:${missingId}`);
  assert.equal(findUnreadRegisteredAtlasSceneId(merged.value, partialScenes, identity), '');
  assert.equal(findUnreadRegisteredAtlasSceneId(undefined, partialScenes, identity), '');
  assert.equal(findUnreadRegisteredAtlasSceneId({ nodes: registry.nodes }, partialScenes, identity), '');
  const legacyImplicit = {
    ...registry,
    nodes: { ...registry.nodes, [missingId]: { kind: 'scene', bindingKey: `file:${missingPath}` } },
  };
  assert.equal(findUnreadRegisteredAtlasSceneId(legacyImplicit, partialScenes, identity), '');

  let readScenes = partialScenes;
  const code = 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED';
  const graph = await fixture({
    beforeRead() {
      const unreadId = findUnreadRegisteredAtlasSceneId(registry, readScenes, identity);
      if (unreadId) throw makeAtlasProductSceneProjectionError(code, 'ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED', unreadId);
    },
  });
  assert.deepEqual(await graph.query(), { ok: false, error: { code } });
  readScenes = healthyScenes;
  const refreshed = await graph.query();
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.atlasGlobalCompositeGraph.state, 'ready');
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
