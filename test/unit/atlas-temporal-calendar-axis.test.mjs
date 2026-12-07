import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import envelope from '../../src/core/ipc-envelope-v1.cjs';
import profiles from '../../src/core/writer-local-profile-v1.cjs';
import schedulerModule from '../../src/derived/atlas/atlasAnalyticsScheduler.cjs';
import { deriveAtlasOverview } from '../../src/derived/atlas/deriveAtlasOverview.mjs';
import { buildAtlasProductRevisionBridge } from '../../src/product/atlasProductRevisionBridge.mjs';
import projectIdDomain from '../../src/product/projectIdDomain.cjs';
import queryRegistry from '../../src/shared/workspaceQueryRegistry.cjs';

import { applyCoreSequence, CORE_COMMAND_IDS, createInitialCoreState, hashCoreState } from '../../src/core/runtime.mjs';
import { deriveAtlasTemporalLayout } from '../../src/derived/atlas/deriveAtlasTemporalLayout.mjs';
import { hashCanonicalValue } from '../../src/derived/deriveView.mjs';

const projectId = 'temporal-axis-project';
const sceneIds = ['scene-a', 'scene-b', 'scene-c', 'scene-d'];
const dates = ['2026-07-01', '2026-07-02', '2026-07-03', '2026-06-30'];
const chronologicalIds = ['scene-d', 'scene-a', 'scene-b', 'scene-c'];
const calendarId = 'calendar-local';
const identity = { ruleId: 'local-identity', ruleKind: 'identity', sourceScale: 'iso-date', targetScale: 'iso-date', precision: 'exact' };

function defineCalendar(id = calendarId, conversionRules = [identity]) {
  return {
    type: CORE_COMMAND_IDS.ATLAS_CALENDAR_DEFINE,
    payload: {
      projectId, calendarId: id, name: 'Local Gregorian', calendarKind: 'real',
      calendarSystem: 'gregorian-proleptic-local', conversionRules,
    },
  };
}

function exactRange(point) {
  return { rangeKind: 'exact', start: point, end: point };
}

function calendarDate(value, id = calendarId) {
  return exactRange({ pointKind: 'calendarDate', calendarId: id, value });
}

function ordinal(dayIndex) {
  return exactRange({ pointKind: 'ordinalDay', dayIndex });
}

function authoredState(storyRanges, calendars = [defineCalendar()], authoredSceneIds = sceneIds) {
  const created = applyCoreSequence(createInitialCoreState(), [{
    type: CORE_COMMAND_IDS.PROJECT_CREATE,
    payload: { projectId, sceneId: authoredSceneIds[0], title: 'Temporal axis' },
  }]);
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const state = structuredClone(created.state);
  const project = state.data.projects[projectId];
  project.sceneOrder = [...authoredSceneIds];
  for (const sceneId of authoredSceneIds.slice(1)) {
    project.scenes[sceneId] = { id: sceneId, title: sceneId, text: '' };
  }
  const authored = applyCoreSequence(state, [
    ...calendars,
    ...authoredSceneIds.map((sceneId, index) => ({
      type: CORE_COMMAND_IDS.ATLAS_SCENE_TEMPORAL_ANCHOR_SET,
      payload: { projectId, sceneId, storyRange: storyRanges[index], narrativeRange: ordinal(index) },
    })),
  ]);
  assert.equal(authored.ok, true, JSON.stringify(authored.error));
  return authored.state;
}

function readProjection(state, sliderValue = 1_000_000) {
  const before = JSON.stringify(state);
  const coreHash = hashCoreState(state);
  const result = deriveAtlasTemporalLayout({
    coreState: state,
    params: { projectId, sceneLimit: 4, sliderValue },
    capabilitySnapshot: { platformId: 'node' },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(JSON.stringify(state), before);
  assert.equal(hashCoreState(state), coreHash);
  return result.value;
}

function assertSelection(value, orderedIds, selectedIds) {
  assert.deepEqual(value.layoutPacket.events.map(row => row.sceneId), orderedIds);
  assert.deepEqual(value.listParity.rows.map(row => row.sceneId), orderedIds);
  assert.deepEqual(value.timeSliderState.selectedSceneIds, selectedIds);
  assert.equal(value.listParity.equivalentToTimeline, true);
  assert.equal(value.summary.selectedSceneCount, selectedIds.length);
  for (const [index, row] of value.layoutPacket.events.entries()) {
    assert.equal(row.selected, selectedIds.includes(row.sceneId));
    assert.equal(value.listParity.rows[index].selected, row.selected);
  }
}

function assertSceneOrderFallback(state) {
  const value = readProjection(state);
  assert.deepEqual(value.layoutPacket.axis, { min: 0, max: 3, step: 1, label: 'scene order' });
  assert.equal(value.timeSliderState.value, 3);
  assertSelection(value, sceneIds, sceneIds.slice(1));
  assert.equal(value.evidence.calendar, undefined);
  return value;
}

test('exact dates in one authored Gregorian calendar clamp and select the last three by story time', () => {
  const state = authoredState(dates.map(date => calendarDate(date)));
  const project = state.data.projects[projectId];
  const value = readProjection(state);
  assert.deepEqual(value.layoutPacket.axis, { min: 739796, max: 739799, step: 1, label: 'story time' });
  assert.equal(value.timeSliderState.value, 739799);
  assert.equal(value.state, 'ready');
  assert.equal(value.summary.unknownTemporalSceneCount, 0);
  assertSelection(value, chronologicalIds, sceneIds.slice(0, 3));
  assert.deepEqual(value.layoutPacket.events.map(row => row.sceneOrdinal), [3, 0, 1, 2]);
  assert.deepEqual(project.sceneOrder, sceneIds);
  assert.deepEqual(sceneIds.map(id => project.atlas.sceneTemporalAnchors[id].storyRange.start.value), dates);
  const definition = project.atlas.calendarDefinitions[calendarId];
  assert.deepEqual(value.evidence.calendar, {
    calendarId,
    definitionHash: hashCanonicalValue(definition),
    ruleId: 'local-identity',
    ruleHash: hashCanonicalValue(definition.conversionRules[0]),
  });
});

test('ordinal story coordinates and the unknown-date fallback remain unchanged', () => {
  const value = readProjection(authoredState([11, 12, 13, 10].map(ordinal)));
  assert.deepEqual(value.layoutPacket.axis, { min: 10, max: 13, step: 1, label: 'story time' });
  assert.equal(value.timeSliderState.value, 13);
  assertSelection(value, chronologicalIds, sceneIds.slice(0, 3));
  assert.equal(value.evidence.calendar, undefined);

  const unknown = { rangeKind: 'unknown', precisionNote: 'Author has not placed the scene.' };
  const fallback = assertSceneOrderFallback(authoredState([...dates.slice(0, 3).map(date => calendarDate(date)), unknown]));
  assert.equal(fallback.state, 'degraded');
  assert.equal(fallback.summary.unknownTemporalSceneCount, 1);
});

test('calendar ordering requires one shared calendar and one unambiguous exact ISO identity rule', () => {
  const firstThree = dates.slice(0, 3).map(date => calendarDate(date));
  assertSceneOrderFallback(authoredState([...firstThree, calendarDate(dates[3], 'other-calendar')],
    [defineCalendar(), defineCalendar('other-calendar')]));
  assertSceneOrderFallback(authoredState([...firstThree, ordinal(10)]));
  const approximate = { ...identity, precision: 'approximate' };
  const competing = { ...identity, ruleId: 'other-iso-rule', ruleKind: 'unsupported', precision: 'unsupported', reason: 'Unresolved.' };
  assertSceneOrderFallback(authoredState(dates.map(date => calendarDate(date)), [defineCalendar(calendarId, [approximate])]));
  assertSceneOrderFallback(authoredState(dates.map(date => calendarDate(date)), [defineCalendar(calendarId, [identity, competing])]));
});

test('Gregorian coordinates reject a non-leap February 29 without rewriting the authored date', () => {
  assertSceneOrderFallback(authoredState([...dates.slice(0, 3).map(date => calendarDate(date)), calendarDate('2026-02-29')]));
  const leapDay = readProjection(authoredState([...dates.slice(0, 3).map(date => calendarDate(date)), calendarDate('2024-02-29')]));
  assert.equal(leapDay.layoutPacket.axis.label, 'story time');
  assertSelection(leapDay, chronologicalIds, sceneIds.slice(0, 3));
});

function timelineWireFixture(core, wireIds) {
  const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
  function between(start, end) {
    const from = main.indexOf(start);
    const to = main.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, start);
    return main.slice(from, to);
  }
  function stockFunction(name) {
    const start = main.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
    const end = main.indexOf('\n}\n', start);
    assert.ok(start >= 0 && end > start, name);
    return main.slice(start, end + 2);
  }

  const root = '/timeline-fixture';
  const manifestPath = path.join(root, 'manifest.json');
  const bytes = new Map(wireIds.map((id, index) => [id, Buffer.from([65 + index, 0x80])]));
  const project = core.data.projects[projectId];
  const manifestText = JSON.stringify({ projectId, atlas: project.atlas });
  const sha = value => crypto.createHash('sha256').update(value).digest('hex');
  const manifestRevision = 'sha256:' + sha(manifestText);
  const sceneRevision = id => 'sha256:' + sha(bytes.get(id));
  const scheduler = schedulerModule.createAtlasAnalyticsScheduler();
  const rawReads = [];
  const manifestReads = [];
  const forwarded = [];
  const projectedBasis = [];
  let pause;
  let nextSnapshot;

  function snapshot(sceneFiles = bytes, capturedManifestRevision = manifestRevision) {
    const coreState = structuredClone(core);
    const current = coreState.data.projects[projectId];
    const sceneOrder = wireIds.filter(id => sceneFiles.has(id));
    const scenesById = Object.fromEntries(sceneOrder.map(id => {
      const source = sceneFiles.get(id);
      return [id, { sceneId: id, title: id, text: source.toString('utf8'), sceneRevision: 'sha256:' + sha(source) }];
    }));
    const bridge = buildAtlasProductRevisionBridge({ projectId, revisionScope: 'WHOLE_PROJECT',
      manifestRevision: capturedManifestRevision, sceneOrder, scenesById });
    assert.equal(bridge.ok, true, JSON.stringify(bridge.error));
    Object.assign(current, { revisionBridgeSchemaVersion: bridge.value.schemaVersion, revisionScope: bridge.value.revisionScope,
      projectRevisionId: bridge.value.projectRevisionId, manifestRevision: capturedManifestRevision, sceneOrder,
      scenes: Object.fromEntries(sceneOrder.map(id => [id, { ...scenesById[id], id }])) });
    return { projectId, coreState };
  }

  const { WORKSPACE_QUERY_IDS, WORKSPACE_QUERY_ID_LIST } = queryRegistry;
  const ids = ['ATLAS_TEMPORAL_LAYOUT', 'ATLAS_OVERVIEW', 'ATLAS_CURRENT_SCENE', 'ATLAS_MATRICES',
    'ATLAS_CONTINUITY_LEDGER_SURFACE', 'ATLAS_DIAGNOSTICS_STAGE_ACCEPTANCE', 'MANUAL_MAP_WORKBENCH'];
  const registrations = ids.slice(0, 2).map(key => {
    const match = main.match(new RegExp('^  (\\[' + key + '_QUERY_ID, handleWorkspace\\w+Query\\]),$', 'm'));
    assert.ok(match, key);
    return match[1];
  });
  const channel = 'ui:workspace-query-bridge';
  let dispatch;
  const ports = {
    WORKSPACE_QUERY_IDS, WORKSPACE_QUERY_BRIDGE_ALLOWED_QUERY_IDS: new Set(WORKSPACE_QUERY_ID_LIST),
    atlasAnalyticsScheduler: scheduler, crypto, path, normalizeProjectId: projectIdDomain.normalizeProjectId,
    validateIpcEnvelope: envelope.validateIpcEnvelope, evaluateWriterLocalQueryAccess: profiles.evaluateWriterLocalQueryAccess,
    getWriterLocalRuntimeProfile: () => profiles.createWriterAuthoredAlternativeProfileProjection({ isPackaged: true, platform: 'darwin' }),
    guardedProtocolHandle(name, callback) {
      assert.equal(name, channel);
      dispatch = callback;
    },
    buildProjectTreeRootsWithIdentitiesReadOnly: async () => ({ projectId, roots: wireIds.map(nodeId => ({
      nodeId, nodePath: path.join(root, nodeId), kind: 'scene',
    })), manifestPath, manifest: { projectId } }),
    collectAtlasOverviewSceneNodes: roots => roots,
    sanitizePayloadWithinProjectRoot(payload, fields, projectRoot) {
      assert.deepEqual(fields, ['path']);
      assert.equal(projectRoot, root);
      assert.equal(path.dirname(payload.path), projectRoot);
      return { ok: true, payload };
    },
    fs: { async readFile(filePath, encoding) {
      if (filePath === manifestPath) {
        assert.equal(encoding, 'utf8');
        manifestReads.push(manifestRevision);
        return manifestText;
      }
      const id = path.basename(filePath);
      assert.equal(filePath, path.join(root, id));
      assert.ok(wireIds.includes(id));
      assert.ok(encoding === 'utf8' || encoding === undefined);
      const data = bytes.get(id);
      if (!data) throw Object.assign(new Error('Missing fixture scene'), { code: 'ENOENT' });
      if (encoding === undefined) rawReads.push([id, 'sha256:' + sha(data)]);
      return encoding === undefined ? Buffer.from(data) : data.toString('utf8');
    } },
    async buildProductCoreStateForCurrentProject() {
      const current = nextSnapshot ?? snapshot();
      nextSnapshot = undefined;
      if (pause) {
        const { entered, release } = pause;
        pause = undefined;
        entered.resolve();
        await release.promise;
      }
      return current;
    },
    loadAtlasTemporalLayoutModule: async () => ({ deriveAtlasTemporalLayout(input) {
      forwarded.push(input.params);
      const sceneId = input.params.sceneTimeSelection?.sceneId;
      const project = input.coreState.data.projects[projectId];
      if (sceneId) projectedBasis.push({ sceneId, manifestRevision: project.manifestRevision,
        sceneRevision: project.scenes[sceneId]?.sceneRevision });
      return deriveAtlasTemporalLayout(input);
    } }),
    loadAtlasOverviewModule: async () => ({ deriveAtlasOverview }),
    logDevError: (name, error) => assert.fail(name + ': ' + error.stack),
  };
  const slices = [
    ...ids.map(id => 'const ' + id + '_QUERY_ID = WORKSPACE_QUERY_IDS.' + id + ';'),
    'const ATLAS_ANALYTICS_QUERY_IDS = new Set([' + ids.slice(0, 2).map(id => id + '_QUERY_ID').join(',') + ']);',
    'const WORKSPACE_QUERY_BRIDGE_HANDLERS = new Map([' + registrations.join(',') + ']);',
    ...['isPlainObjectValue', 'normalizeStableProjectId', 'canonicalizeComparableValue', 'computeHash',
      'getResolvedTreeDocumentTarget', 'buildAtlasOverviewCoreState', 'readAtlasAnalyticsSourceRecord', 'runScheduledAtlasAnalyticsQuery',
      'makeAtlasTemporalLayoutFallback', 'handleWorkspaceAtlasTemporalLayoutQuery', 'normalizeAtlasOverviewPayload',
      'makeAtlasOverviewFallback', 'handleWorkspaceAtlasOverviewQuery'].map(stockFunction),
    between('function normalizeAtlasTemporalLayoutPayload(', 'function normalizeAtlasContinuityLedgerSurfacePayload('),
    between("guardedProtocolHandle('ui:workspace-query-bridge'", "guardedProtocolHandle('ui:save-lifecycle-signal-bridge'"),
  ];
  compileFunction(slices.join('\n'), Object.keys(ports))(...Object.values(ports));
  assert.equal(typeof dispatch, 'function');
  const bookRequest = { projectId, explicitOpen: true, sceneLimit: 1, segmentLimit: 32, sliderValue: 1_000_000 };
  const invoke = (queryId, payload) => dispatch(null, envelope.createEnvelope(channel, queryId, payload));
  return {
    bytes, scheduler, rawReads, manifestReads, forwarded, projectedBasis, snapshot,
    captureNextSnapshot(id, source, manifestSuffix = '') {
      const snapshotFiles = new Map(bytes).set(id, source);
      const capturedManifestRevision = 'sha256:' + sha(manifestText + manifestSuffix);
      nextSnapshot = snapshot(snapshotFiles, capturedManifestRevision);
      return { sceneId: id, manifestRevision: capturedManifestRevision, sceneRevision: 'sha256:' + sha(source) };
    },
    read: payload => invoke(WORKSPACE_QUERY_IDS.ATLAS_TEMPORAL_LAYOUT, { ...bookRequest, ...payload }),
    overview: () => invoke(WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId }),
    selector: id => ({ sceneId: id, manifestRevision, sceneRevision: bytes.has(id) ? sceneRevision(id) : sceneRevision(wireIds[0]) }),
    pauseNextSnapshot() {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      pause = { entered, release };
      return { entered: entered.promise, release: release.resolve };
    },
  };
}

test('the registered Timeline query binds selected scene time to raw revisions', async () => {
  const wireIds = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const [a, b, c, d] = wireIds;
  const state = authoredState(dates.map(date => calendarDate(date)), undefined, wireIds);
  const before = hashCoreState(state);
  const fixture = timelineWireFixture(state, wireIds);
  const { read, selector, rawReads, forwarded } = fixture;

  const book = await read();
  assert.equal(book.ok, true, JSON.stringify(book.error));
  assert.equal(book.atlasTemporalLayout.state, 'ready');
  assert.deepEqual(book.atlasTemporalLayout.layoutPacket.axis, { min: 739796, max: 739796, step: 1, label: 'story time' });
  assert.equal(book.atlasTemporalLayout.timeSliderState.value, 739796);
  assertSelection(book.atlasTemporalLayout, [d], [d]);
  assert.equal(Object.hasOwn(book.atlasTemporalLayout, 'selectedSceneTime'), false);
  assert.deepEqual(rawReads, []);
  const overview = await fixture.overview();
  assert.equal(overview.ok, true, JSON.stringify(overview.error));

  const request = { sceneTimeSelection: selector(a) };
  const selected = await read(request);
  assert.equal(selected.ok, true, JSON.stringify(selected.error));
  assert.deepEqual(forwarded.at(-1).sceneTimeSelection, request.sceneTimeSelection,
    'registered Timeline must forward the explicit selected scene revision basis');
  assert.deepEqual(rawReads, [[a, selector(a).sceneRevision], [a, selector(a).sceneRevision]],
    'one selected Buffer read per scheduling phase');
  const { atlas } = state.data.projects[projectId];
  const calendar = atlas.calendarDefinitions[calendarId];
  function checkDate(reply, sceneId, date, day) {
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const result = reply.atlasTemporalLayout;
    const time = result.selectedSceneTime;
    const basis = selector(sceneId);
    const anchor = atlas.sceneTemporalAnchors[sceneId];
    const current = fixture.snapshot().coreState.data.projects[projectId];
    assert.deepEqual(time, {
      state: 'ready', reason: '', projectId, sceneId, projectRevisionId: current.projectRevisionId,
      manifestRevision: basis.manifestRevision, sceneRevision: basis.sceneRevision,
      date, dayIndex: day, storyRange: anchor.storyRange,
      evidence: { anchorId: anchor.id, anchorHash: anchor.sourceHash, calendarId,
        definitionHash: hashCanonicalValue(calendar), ruleId: identity.ruleId,
        ruleHash: hashCanonicalValue(calendar.conversionRules[0]) },
    });
    for (const key of ['layoutPacket', 'listParity', 'timeSliderState']) assert.deepEqual(result[key], book.atlasTemporalLayout[key]);
  }
  checkDate(selected, a, dates[0], 739797);
  checkDate(await read({ sceneTimeSelection: selector(b) }), b, dates[1], 739798);

  function checkUnknown(reply) {
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    const time = reply.atlasTemporalLayout.selectedSceneTime;
    assert.equal(time.state, 'unknown');
    assert.ok(time.reason);
    assert.equal(time.date, null);
    assert.equal(time.dayIndex, null);
    assert.equal(time.storyRange, null);
    assert.equal(time.evidence, null);
  }
  for (const sceneTimeSelection of [undefined, null, {}, { ...selector(a), unexpected: undefined },
    { ...selector(a), sceneRevision: 'not-a-revision' }, selector('tree-node-' + 'e'.repeat(32)),
    { ...selector(a), sceneRevision: selector(b).sceneRevision },
    { ...selector(a), manifestRevision: selector(b).sceneRevision }]) {
    checkUnknown(await read({ sceneTimeSelection }));
  }
  const cachedBook = await read();
  assert.equal(cachedBook.analyticsScheduler.mode, 'retained');
  assert.deepEqual(cachedBook.atlasTemporalLayout, book.atlasTemporalLayout);

  const original = fixture.bytes.get(a);
  const alternate = Buffer.from([original[0], 0x81]);
  assert.notDeepEqual(original, alternate);
  assert.equal(original.toString('utf8'), alternate.toString('utf8'));
  const ready = await read(request);
  assert.equal(ready.analyticsScheduler.mode, 'retained');
  assert.equal(ready.analyticsScheduler.jobId, selected.analyticsScheduler.jobId);
  fixture.bytes.set(a, alternate);
  const afterRawEdit = await read(request);
  checkUnknown(afterRawEdit);
  assert.equal(afterRawEdit.analyticsScheduler.mode, 'completed');
  assert.notEqual(afterRawEdit.analyticsScheduler.sourceRevision, selected.analyticsScheduler.sourceRevision);
  assert.deepEqual(afterRawEdit.analyticsScheduler.dependencyKeys, book.analyticsScheduler.dependencyKeys);
  const bookAfterRaw = await read();
  const overviewAfterRaw = await fixture.overview();
  assert.equal(bookAfterRaw.analyticsScheduler.mode, 'retained');
  assert.equal(overviewAfterRaw.analyticsScheduler.mode, 'retained');
  assert.deepEqual(bookAfterRaw.atlasTemporalLayout, book.atlasTemporalLayout);
  assert.deepEqual(overviewAfterRaw.atlasOverview, overview.atlasOverview);

  const gate = fixture.pauseNextSnapshot();
  const pending = read({ sceneTimeSelection: selector(a) });
  await Promise.race([gate.entered, pending.then(result => assert.fail(JSON.stringify(result)))]);
  fixture.bytes.set(a, original);
  gate.release();
  const stale = await pending;
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
  assert.equal(stale.analyticsScheduler.staleResultDiscarded, true);
  assert.equal(Object.hasOwn(stale, 'atlasTemporalLayout'), false);

  for (const [source, manifestSuffix] of [[alternate, ''], [original, '\n']]) {
    const divergent = timelineWireFixture(state, wireIds);
    const admitted = divergent.selector(a);
    const requested = divergent.captureNextSnapshot(a, source, manifestSuffix);
    assert.notDeepEqual(requested, admitted);
    const reply = await divergent.read({ sceneTimeSelection: requested });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    assert.equal(reply.analyticsScheduler.mode, 'completed');
    assert.deepEqual(divergent.rawReads, [[a, admitted.sceneRevision], [a, admitted.sceneRevision]]);
    assert.deepEqual(divergent.manifestReads, [admitted.manifestRevision, admitted.manifestRevision]);
    assert.deepEqual(divergent.projectedBasis, [requested]);
    assert.equal(reply.atlasTemporalLayout.selectedSceneTime.state, 'unknown',
      'selected Timeline must not publish a READY observed only by the handler');
    checkUnknown(reply);

    const retained = await divergent.read({ sceneTimeSelection: requested });
    assert.equal(retained.analyticsScheduler.mode, 'retained');
    assert.equal(retained.analyticsScheduler.jobId, reply.analyticsScheduler.jobId);
    checkUnknown(retained);
    assert.deepEqual((await divergent.read()).atlasTemporalLayout, book.atlasTemporalLayout);
  }

  const closed = await read({ ...request, explicitOpen: false });
  assert.equal(closed.atlasTemporalLayout.unavailableReason, 'ATLAS_TEMPORAL_LAYOUT_EXPLICIT_OPEN_REQUIRED');
  assert.equal(Object.hasOwn(closed.atlasTemporalLayout, 'selectedSceneTime'), false);
  const denied = deriveAtlasTemporalLayout({ ...fixture.snapshot(), params: { projectId, ...request },
    capabilitySnapshot: { capabilities: { atlasTemporalLayout: false } } });
  assert.equal(denied.error.code, 'E_CAPABILITY_DISABLED_FOR_COMMAND');

  const altered = timelineWireFixture(authoredState([ordinal(1),
    { rangeKind: 'unknown', precisionNote: 'Author has not placed the scene.' }, calendarDate(dates[2]), calendarDate(dates[3])], undefined, wireIds), wireIds);
  checkUnknown(await altered.read({ sceneTimeSelection: altered.selector(a) }));
  checkUnknown(await altered.read({ sceneTimeSelection: altered.selector(b) }));
  const missing = altered.selector(c);
  altered.bytes.delete(c);
  checkUnknown(await altered.read({ sceneTimeSelection: missing }));
  assert.equal(hashCoreState(state), before);
});
