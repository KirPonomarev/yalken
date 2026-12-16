import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import fsSync, { promises as fs, readFileSync, renameSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Session } from 'node:inspector/promises';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileFunction, constants, createContext, runInContext } from 'node:vm';
import envelope from '../../src/core/ipc-envelope-v1.cjs';
import documentEnvelope from '../../src/core/document-content-envelope-v1.cjs';
import projectTransaction from '../../src/core/project-transaction-v1.cjs';
import profiles from '../../src/core/writer-local-profile-v1.cjs';
import schedulerModule from '../../src/derived/atlas/atlasAnalyticsScheduler.cjs';
import { deriveAtlasMentionIndex } from '../../src/derived/atlas/deriveAtlasMentionIndex.mjs';
import { createOverviewIndexSession, deriveAtlasOverview } from '../../src/derived/atlas/deriveAtlasOverview.mjs';
import { deriveAtlasObservationAggregate } from '../../src/derived/atlas/deriveAtlasObservationAggregate.mjs';
import { deriveAtlasEntityDossier } from '../../src/derived/atlas/deriveAtlasEntityDossier.mjs';
import { deriveAtlasRelationDossier } from '../../src/derived/atlas/deriveAtlasRelationDossier.mjs';
import { deriveAtlasLocalGraph } from '../../src/derived/atlas/deriveAtlasLocalGraph.mjs';
import { buildAtlasTemporalContinuityParityProof, deriveAtlasTemporalContinuity } from '../../src/derived/atlas/deriveAtlasTemporalContinuity.mjs';
import { buildAtlasProductRevisionBridge } from '../../src/product/atlasProductRevisionBridge.mjs';
import projectIdDomain from '../../src/product/projectIdDomain.cjs';
import queryRegistry from '../../src/shared/workspaceQueryRegistry.cjs';

import { applyCoreSequence, CORE_COMMAND_IDS, createInitialCoreState, hashCoreState } from '../../src/core/runtime.mjs';
import { deriveAtlasTemporalLayout } from '../../src/derived/atlas/deriveAtlasTemporalLayout.mjs';
import { hashCanonicalValue } from '../../src/derived/deriveView.mjs';
import { composeFlowDocument, composeFlowReadProjection } from '../../src/renderer/commands/flowMode.mjs';
import openMain from '../support/atlas-reader-main.cjs';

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

function timelineWireFixture(core, wireIds, scheduler = schedulerModule.createAtlasAnalyticsScheduler(), optionalId) {
  const mainFile = fileURLToPath(new URL('../../src/main.js', import.meta.url));
  const main = readFileSync(mainFile, 'utf8');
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
    return { projectId, coreState, manifestByteDigest: manifestRevision.slice(7) };
  }

  const { WORKSPACE_QUERY_IDS, WORKSPACE_QUERY_ID_LIST } = queryRegistry;
  const ids = ['ATLAS_TEMPORAL_LAYOUT', 'ATLAS_OVERVIEW', 'ATLAS_RELATION_DOSSIER', 'ATLAS_CURRENT_SCENE', 'ATLAS_MATRICES',
    'ATLAS_CONTINUITY_LEDGER_SURFACE', 'ATLAS_DIAGNOSTICS_STAGE_ACCEPTANCE', 'MANUAL_MAP_WORKBENCH'];
  const analyticsIds = ids.slice(0, 3);
  const registrations = analyticsIds.map(key => {
    const match = main.match(new RegExp('^  (\\[' + key + '_QUERY_ID, handleWorkspace\\w+Query\\]),$', 'm'));
    assert.ok(match, key);
    return match[1];
  });
  const channel = 'ui:workspace-query-bridge';
  let dispatch;
  const frame = { detached: false };
  const sender = { isDestroyed: () => false, mainFrame: frame };
  const manifestStamp = () => ({ isFile: () => true, dev: 1n, ino: 1n, mode: 0o100600n, nlink: 1n,
    size: BigInt(Buffer.byteLength(manifestText)), mtimeNs: 0n, ctimeNs: 0n });
  const ports = {
    mainWindow: { webContents: sender, isDestroyed: () => false },
    activeStage10ApplicationBootstrap: {}, app: { getPath: () => '/test-user' }, getProjectRootPath: () => root,
    commentAuthoringSessionId: 'session', lastSignaledEditGeneration: 0, lastAcknowledgedEditGeneration: 0,
    WORKSPACE_QUERY_IDS, WORKSPACE_QUERY_BRIDGE_ALLOWED_QUERY_IDS: new Set(WORKSPACE_QUERY_ID_LIST),
    __dirname: path.dirname(mainFile), pathToFileURL,
    atlasAnalyticsScheduler: scheduler, crypto, path, normalizeProjectId: projectIdDomain.normalizeProjectId,
    ROMAN_META_KINDS: new Set(['scene', 'chapter-file']),
    loadDocumentContentEnvelopeModule: async () => documentEnvelope,
    validateIpcEnvelope: envelope.validateIpcEnvelope, evaluateWriterLocalQueryAccess: profiles.evaluateWriterLocalQueryAccess,
    getWriterLocalRuntimeProfile: () => profiles.createWriterAuthoredAlternativeProfileProjection({ isPackaged: true, platform: 'darwin' }),
    guardedProtocolHandle(name, callback) {
      assert.equal(name, channel);
      dispatch = callback;
    },
    buildProjectTreeRootsWithIdentitiesReadOnly: async () => ({ projectId, roots: wireIds.map(nodeId => ({
      nodeId, nodePath: path.join(root, nodeId), kind: nodeId === optionalId ? 'roman-section' : 'scene',
    })), manifestPath, manifest: { projectId }, manifestByteDigest: manifestRevision.slice(7) }),
    collectAtlasOverviewSceneNodes: roots => roots,
    sanitizePayloadWithinProjectRoot(payload, fields, projectRoot) {
      assert.deepEqual(fields, ['path']);
      assert.equal(projectRoot, root);
      assert.equal(path.dirname(payload.path), projectRoot);
      return { ok: true, payload };
    },
    fsSync: {
      constants: fsSync.constants,
      lstatSync(filePath) {
        assert.equal(filePath, manifestPath);
        return manifestStamp();
      },
      openSync(filePath, flags) {
        assert.equal(filePath, manifestPath);
        const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsSync.constants;
        assert.equal(flags, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        return 1;
      },
      fstatSync(fd) {
        assert.equal(fd, 1);
        return manifestStamp();
      },
      readSync(fd, target, offset, length, position) {
        assert.equal(fd, 1);
        return Buffer.from(manifestText).copy(target, offset, position, position + length);
      },
      closeSync(fd) {
        assert.equal(fd, 1);
      },
    },
    fs: { async readFile(filePath, encoding) {
      if (filePath === manifestPath) {
        assert.ok(encoding === 'utf8' || encoding === undefined);
        manifestReads.push(manifestRevision);
        return encoding === undefined ? Buffer.from(manifestText) : manifestText;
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
    loadAtlasOverviewModule: async () => ({ deriveAtlasOverview, createOverviewIndexSession }),
    loadAtlasRelationDossierModule: async () => ({ deriveAtlasRelationDossier }),
    logDevError: (name, error) => assert.fail(name + ': ' + error.stack),
  };
  const slices = [
    'let activeOverviewBook = null;',
    stockFunction('captureAtlasAnalyticsOwner'),
    stockFunction('captureOverviewRequest'),
    ...ids.map(id => 'const ' + id + '_QUERY_ID = WORKSPACE_QUERY_IDS.' + id + ';'),
    'const ATLAS_ANALYTICS_QUERY_IDS = new Set([' + analyticsIds.map(id => id + '_QUERY_ID').join(',') + ']);',
    'const WORKSPACE_QUERY_BRIDGE_HANDLERS = new Map([' + registrations.join(',') + ']);',
    ...['isPlainObjectValue', 'normalizeStableProjectId', 'canonicalizeComparableValue', 'computeHash',
      'getResolvedTreeDocumentTarget', 'buildAtlasOverviewCoreState', 'overviewStale', 'findUnreadOverviewFile',
      'overviewSourceBasis', 'isOverviewManifestCurrent', 'readAtlasAnalyticsSourceRecord', 'runScheduledAtlasAnalyticsQuery',
      'makeAtlasTemporalLayoutFallback', 'handleWorkspaceAtlasTemporalLayoutQuery', 'normalizeAtlasOverviewPayload',
      'handleWorkspaceAtlasOverviewQuery', 'normalizeAtlasRelationDossierPayload',
      'makeAtlasRelationDossierFallback', 'handleWorkspaceAtlasRelationDossierQuery'].map(stockFunction),
    between('function normalizeAtlasTemporalLayoutPayload(', 'function normalizeAtlasContinuityLedgerSurfacePayload('),
    between("guardedProtocolHandle('ui:workspace-query-bridge'", "guardedProtocolHandle('ui:save-lifecycle-signal-bridge'"),
  ];
  compileFunction(slices.join('\n'), Object.keys(ports), {
    filename: mainFile, importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })(...Object.values(ports));
  assert.equal(typeof dispatch, 'function');
  const bookRequest = { projectId, explicitOpen: true, sceneLimit: 1, segmentLimit: 32, sliderValue: 1_000_000 };
  const invoke = (queryId, payload, senderFrame = sender.mainFrame) =>
    dispatch({ sender, senderFrame }, envelope.createEnvelope(channel, queryId, payload));
  return {
    bytes, scheduler, rawReads, manifestReads, forwarded, projectedBasis, snapshot, sender,
    invoke,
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

function workspaceQuery(host, id, payload) {
  const channel = 'ui:workspace-query-bridge';
  const sender = host.window.webContents;
  sender.mainFrame ??= host.event().senderFrame;
  return host.handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, envelope.createEnvelope(channel, id, payload));
}

function overviewBook(ids) {
  const state = structuredClone(authoredState(dates.map(date => calendarDate(date)), undefined, ids));
  const project = state.data.projects[projectId];
  project.languageCode = 'ru';
  project.atlas.entities = { lena: { entityId: 'lena', name: 'Лена', aliases: {} } };
  return state;
}

for (const part of ['document', 'manifest']) {
  test('Overview rejects a different intermediate Core ' + part + ' before retention', async () => {
    const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
    const fixture = timelineWireFixture(overviewBook(ids), ids);
    const original = Buffer.from('Лена.');
    fixture.bytes.set(ids[0], original);
    fixture.captureNextSnapshot(ids[0], part === 'document' ? Buffer.from('Лена. Лена.') : original,
      part === 'manifest' ? '\n' : '');
    const refused = await fixture.overview();
    assert.equal(refused.ok, false, JSON.stringify({
      part, count: refused.atlasOverview?.summary.observationCount, scheduler: refused.analyticsScheduler,
    }));
    assert.equal(refused.error.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
    assert.equal(Object.hasOwn(refused, 'atlasOverview'), false);
    assert.deepEqual(fixture.scheduler.inspect().retainedJobs, []);
    assert.deepEqual(fixture.scheduler.inspect().activeJobs, []);
    const fresh = await fixture.overview();
    assert.equal(fresh.analyticsScheduler.mode, 'completed');
    assert.equal(fresh.atlasOverview.state, 'ready');
    assert.equal(fresh.atlasOverview.summary.observationCount, 1);
    const retained = await fixture.overview();
    assert.equal(retained.analyticsScheduler.mode, 'retained');
    assert.equal(retained.analyticsScheduler.jobId, fresh.analyticsScheduler.jobId);
    assert.deepEqual(retained.atlasOverview, fresh.atlasOverview);
  });
}

test('Overview never caches a fallback for a corrupt intermediate Core document', async t => {
  const host = await openMain(t);
  t.after(() => fs.rm(host.root, { recursive: true, force: true }));
  const book = await host.main.handleProjectLifecycleCreateCommand({ projectName: 'Overview recovery' });
  assert.equal(book.ok, true);
  const scene = await host.main.resolveProjectTreeNodeIdentity(book.documentId, book.projectId);
  const overview = () => workspaceQuery(host, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW,
    { projectId: book.projectId });
  const entity = await host.invoke('ui:command-bridge', 'atlas.entity.create', {
    projectId: book.projectId, editorMode: 'tiptap', entityId: 'lena', name: 'Лена', entityKind: 'character',
  });
  assert.equal(entity.ok, true, JSON.stringify(entity.error));
  assert.equal(entity.value.receipt.status, 'APPLIED');
  const clean = documentEnvelope.composeObservablePayload({ doc: documentEnvelope.buildParagraphDocumentFromText('Лена.') });
  const corrupt = clean + '\nlegacy';
  assert.equal(documentEnvelope.parseObservablePayload(corrupt).issue.reason, 'DOC_BLOCK_LEGACY_TEXT_CONFLICT');
  await fs.writeFile(scene.nodePath, clean);
  const readFile = fs.readFile;
  let reads = 0;
  const reader = t.mock.method(fs, 'readFile', (file, encoding) => {
    if (file === scene.nodePath && ++reads === 2) return Promise.resolve(encoding ? corrupt : Buffer.from(corrupt));
    return readFile(file, encoding);
  });
  let refused;
  try { refused = await overview(); } finally { reader.mock.restore(); }
  assert.ok(reads >= 2);
  assert.equal(refused.ok, false, JSON.stringify(refused.analyticsScheduler));
  assert.equal(refused.error.code, 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_PAYLOAD_INVALID');
  assert.equal(Object.hasOwn(refused, 'atlasOverview'), false);
  assert.equal(await fs.readFile(scene.nodePath, 'utf8'), clean);
  const fresh = await overview();
  assert.equal(fresh.analyticsScheduler.mode, 'completed');
  assert.equal(fresh.atlasOverview.state, 'ready');
  assert.equal(fresh.atlasOverview.summary.observationCount, 1);
  assert.equal((await overview()).analyticsScheduler.mode, 'retained');
});

test('Overview accepts a missing optional section and binds the remaining ordered scene IDs', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const fixture = timelineWireFixture(overviewBook(ids), ids, undefined, ids[3]);
  fixture.bytes.delete(ids[3]);
  const first = await fixture.overview();
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.deepEqual(first.atlasOverview.sceneCoverage.map(x => x.sceneId), ids.slice(0, 3));
  [ids[0], ids[1]] = [ids[1], ids[0]];
  const reordered = await fixture.overview();
  assert.equal(reordered.analyticsScheduler.mode, 'completed');
  assert.deepEqual(reordered.atlasOverview.sceneCoverage.map(x => x.sceneId), ids.slice(0, 3));
});

async function openSavedOverviewBook(t, name, scheduleOverview, {
  sceneTexts = ['Anna remains.', 'Boris arrives.'],
  entities = [['coverage-anna', 'Anna'], ['coverage-boris', 'Boris']],
  observeOverview,
} = {}) {
  const load = Module._load;
  const compile = Module.prototype._compile;
  const mainFile = fileURLToPath(new URL('../../src/main.js', import.meta.url));
  let host;
  try {
    if (scheduleOverview) Module._load = function (request, parent, ...args) {
      const loaded = load.call(this, request, parent, ...args);
      if (parent?.filename !== mainFile || loaded !== schedulerModule) return loaded;
      return { ...loaded, createAtlasAnalyticsScheduler(options) {
        const scheduler = loaded.createAtlasAnalyticsScheduler(options);
        return { ...scheduler, schedule: input => scheduleOverview(input, scheduler) };
      } };
    };
    if (observeOverview) Module.prototype._compile = function (source, filename) {
      if (filename === mainFile) source += `
module.exports.observeOverviewInput = observe => {
  const load = loadAtlasOverviewModule;
  loadAtlasOverviewModule = async () => {
    const module = await load();
    return { ...module, deriveAtlasOverview: (input, readIndex) => observe(module.deriveAtlasOverview, input, readIndex) };
  };
};`;
      return compile.call(this, source, filename);
    };
    host = await openMain(t, { completeStartup: true });
  } finally {
    Module._load = load;
    Module.prototype._compile = compile;
  }
  if (observeOverview) host.main.observeOverviewInput(observeOverview);
  t.after(() => fs.rm(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const savedGenerations = [];
  const send = host.window.webContents.send.bind(host.window.webContents);
  host.window.webContents.send = (channel, payload) => {
    if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') savedGenerations.push(payload.ack.savedGeneration);
    return send(channel, payload);
  };
  const command = async (id, payload = {}) => {
    const reply = await host.invoke('ui:command-bridge', id, payload);
    assert.equal(reply.ok, true, JSON.stringify({ id, reply }));
    return reply.value;
  };
  const { projectId, documentId: first } = await command('cmd.project.lifecycle.create', { projectName: name });
  const root = path.join(host.documents, 'craftsman', name);
  const manifestPath = path.join(root, 'project.craftsman.json');
  const manifest = () => JSON.parse(readFileSync(manifestPath));
  const scenePath = id => path.join(root, manifest().treeIdentity.nodes[id].bindingKey.slice('file:'.length));
  const walk = node => [node, ...(node.children || []).flatMap(walk)];
  const tree = async () => {
    const reply = await workspaceQuery(host, queryRegistry.WORKSPACE_QUERY_IDS.PROJECT_TREE, { tab: 'roman' });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.projectId, projectId);
    return reply;
  };
  const parent = walk((await tree()).root).find(node => node.children?.some(child => child.nodeId === first));
  assert.ok(parent);
  const { nodeId: second } = await command('cmd.project.tree.createNode',
    { projectId, parentNodeId: parent.nodeId, kind: 'scene', name: 'Adjacent scene' });
  assert.notEqual(first, second);
  const open = async id => {
    assert.equal((await command('cmd.project.document.open', { projectId, nodeId: id })).ok, true);
    assert.equal(host.editor.documentId, id);
  };
  async function save(id, text) {
    await open(id);
    const generation = host.editor.generation + 1;
    const content = documentEnvelope.composeObservablePayload({ doc: documentEnvelope.buildParagraphDocumentFromText(text) });
    host.editor = { ...host.editor, generation, plainText: text, content };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    assert.equal((await command('cmd.project.save')).ok, true);
    assert.equal(savedGenerations.at(-1), generation);
    const actual = await projectTransaction.readVerifiedProjectTransaction({ scenePath: scenePath(id), manifestPath });
    assert.equal(actual.sceneDigest, crypto.createHash('sha256').update(readFileSync(scenePath(id))).digest('hex'));
    return actual;
  }
  await save(first, sceneTexts[0]);
  await save(second, sceneTexts[1]);
  assert.equal(savedGenerations.length, 2);
  for (const [entityId, name] of entities) {
    await command('atlas.entity.create', { entityId, entityKind: 'character', name });
  }
  const overview = (limit = 5) => workspaceQuery(host, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId, limit });
  return { host, projectId, first, second, manifest, manifestPath, scenePath, tree, walk, open, save, command, overview };
}

test('registered Atlas refuses an oversized next session before entering its commit lease', async t => {
  const book = await openSavedOverviewBook(t, 'Atlas session budget', undefined, { entities: [['budget-seed', 'Anna']] });
  const { host, projectId, first, second, manifestPath, scenePath } = book;
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const anchorRoot = path.join(host.root, 'userData', 'stage10-integrity-anchors');
  const projectAnchor = path.join(anchorRoot, stage10ProjectPathIdentity(projectId).canonicalKey);
  const local = path.join(path.dirname(manifestPath), '.stage10-local');
  const sessionFile = path.join(local, 'product-session.v2.json');
  const authorityFile = path.join(local, 'command-receipt-authority-store.v2.json');
  const pendingWrite = path.join(projectAnchor, 'pending-transaction.v1.json');
  const protectedFiles = [
    manifestPath, sessionFile, authorityFile, path.join(local, 'recovery', 'project-truth.latest.v1.json'),
    ...['integrity-anchor.v1.json', 'integrity-anchor.recovery.v1.json', 'fencing-generation.v1.json']
      .map(name => path.join(projectAnchor, name)),
    ...[first, second].flatMap(id => [scenePath(id), projectTransaction.commitPathFor(scenePath(id))]),
  ];
  const snapshot = () => protectedFiles.map(file => readFileSync(file));
  const observer = new AsyncLocalStorage();
  const byteLength = Buffer.byteLength;
  const mkdir = fs.mkdir;
  const maxBytes = 32 * 1024 * 1024;
  const checked = [];
  const commitAttempts = [];
  const byteMeter = t.mock.method(Buffer, 'byteLength', (text, encoding) => {
    const bytes = byteLength(text, encoding);
    const attempt = observer.getStore();
    if (!attempt || typeof text !== 'string' || !text.startsWith('{\n') || !text.endsWith('\n')
      || !text.includes('"schemaVersion": "yalken.stage10.localProductSession.v2"')
      || !text.includes(attempt.entityId)) return bytes;
    const session = JSON.parse(text);
    if (session.projectId !== projectId || session.eventLog?.events.at(-1)?.operationEnvelope?.payload?.entityId !== attempt.entityId) {
      return bytes;
    }
    checked.push({ entityId: attempt.entityId, text, bytes, encoding });
    // The registered candidate stays small. The separate boundary test uses real UTF-8 bytes.
    return attempt.overBudget ? maxBytes + 1 : bytes;
  });
  const commitGuard = t.mock.method(fs, 'mkdir', (target, options) => {
    if (observer.getStore()?.overBudget && typeof target === 'string'
      && (target === projectAnchor || target.startsWith(projectAnchor + path.sep))) {
      commitAttempts.push(path.relative(projectAnchor, target));
      throw Object.assign(new Error('Test stopped the refused candidate before commit I/O'), { code: 'E_TEST_COMMIT_ATTEMPT' });
    }
    return mkdir(target, options);
  });
  const register = entityId => host.invoke('ui:command-bridge', 'atlas.entity.create', {
    projectId, editorMode: 'tiptap', entityId, entityKind: 'object', name: entityId,
  });
  const before = snapshot();
  const beforeSession = JSON.parse(before[1]);
  const beforeAuthority = JSON.parse(before[2]);
  const authority = createMainProjectManifestAuthority({ anchorRoot });
  const readWP201 = id => projectTransaction.readVerifiedProjectTransaction({ scenePath: scenePath(id), manifestPath,
    verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId }) });
  let refused, admitted;
  try {
    refused = await observer.run({ entityId: 'budget-refused-candidate', overBudget: true }, () => register('budget-refused-candidate'));
    t.diagnostic(JSON.stringify({ refusal: refused, commitAttempts, checks: checked.map(({ bytes, encoding }) => ({ bytes, encoding })) }));
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.deepEqual([refused.value?.error?.code, refused.value?.storageWritten, refused.value?.error?.details?.bytes],
      ['E_STAGE10_ATLAS_SESSION_SIZE_LIMIT', false, maxBytes + 1]);
    assert.equal(Object.hasOwn(refused.value, 'receipt'), false);
    assert.deepEqual(commitAttempts, []);
    assert.deepEqual(snapshot(), before);
    assert.equal(fsSync.existsSync(pendingWrite), false);
    for (const id of [first, second]) assert.ok((await readWP201(id)).transactionId);
    admitted = await observer.run({ entityId: 'budget-admitted-candidate' }, () => register('budget-admitted-candidate'));
  } finally {
    byteMeter.mock.restore();
    commitGuard.mock.restore();
  }

  assert.equal(admitted.ok, true, JSON.stringify(admitted.error));
  assert.equal(admitted.value.receipt.status, 'APPLIED');
  assert.deepEqual(checked.map(({ entityId, encoding }) => [entityId, encoding]),
    [['budget-refused-candidate', 'utf8'], ['budget-admitted-candidate', 'utf8']]);
  assert.equal(readFileSync(sessionFile, 'utf8'), checked[1].text);
  const acceptedSession = JSON.parse(checked[1].text);
  const acceptedAuthority = JSON.parse(readFileSync(authorityFile));
  assert.deepEqual(acceptedSession.eventLog.events.slice(0, -1), beforeSession.eventLog.events);
  assert.deepEqual(acceptedAuthority.receipts, [...beforeAuthority.receipts, admitted.value.receipt]);
  assert.equal(acceptedSession.eventLog.events.at(-1).operationEnvelope.payload.entityId, 'budget-admitted-candidate');

  const saved = await book.save(second, 'Boris arrives after the Atlas size refusal.');
  assert.ok(saved.transactionId);
  assert.equal((await readWP201(first)).sceneDigest, crypto.createHash('sha256').update(readFileSync(scenePath(first))).digest('hex'));
  assert.equal((await book.overview()).atlasOverview.state, 'ready');
});

test('Atlas session size uses the complete persisted UTF-8 wire at the inclusive limit', async () => {
  const { prepareStage10AtlasSessionText } = await import('../../src/product/stage10MainPersistenceAdapter.mjs');
  const maxBytes = 32 * 1024 * 1024;
  const empty = { scene: '' };
  const withoutText = Buffer.byteLength(prepareStage10AtlasSessionText(empty).text, 'utf8');
  const room = maxBytes - withoutText;
  const scene = 'я'.repeat(Math.floor(room / 2)) + (room % 2 ? 'a' : '');
  const exact = prepareStage10AtlasSessionText({ scene });
  assert.equal(exact.ok, true);
  assert.equal(Buffer.byteLength(exact.text, 'utf8'), maxBytes);
  assert.equal(exact.text, JSON.stringify({ scene }, null, 2) + '\n');
  const excess = prepareStage10AtlasSessionText({ scene: scene + 'a' });
  assert.deepEqual([excess.ok, excess.storageWritten, excess.error.code, excess.error.details.bytes, excess.error.details.maxBytes],
    [false, false, 'E_STAGE10_ATLAS_SESSION_SIZE_LIMIT', maxBytes + 1, maxBytes]);
  assert.equal(Object.hasOwn(excess, 'text'), false);
});

function assertOverviewCoverage(reply, expectedIds, expectedObservations) {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(reply.atlasOverview.state, 'ready');
  assert.deepEqual(reply.atlasOverview.sceneCoverage.map(row => row.sceneId), expectedIds);
  assert.equal(reply.atlasOverview.summary.observationCount, expectedObservations);
}

function assertUnreadableOverview(reply) {
  const actual = { ok: reply.ok, code: reply.error?.code, hasOverview: Object.hasOwn(reply, 'atlasOverview') };
  assert.deepEqual(actual, { ok: false, code: 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED', hasOverview: false });
}

test('registered Overview requires every saved live scene at input and final readback', async t => {
  const book = await openSavedOverviewBook(t, 'Overview registered scene coverage');
  const { first, second, scenePath, manifest, manifestPath, host, overview } = book;
  const manifestBefore = readFileSync(manifestPath);
  const requiredPath = scenePath(second);
  const [firstMarker, secondMarker] = [first, second].map(id => projectTransaction.commitPathFor(scenePath(id)));
  const paths = [scenePath(first), firstMarker, secondMarker];
  const protectedBytes = paths.map(file => readFileSync(file));
  const original = readFileSync(requiredPath);
  const parked = path.join(host.root, 'held-overview-scene.txt');

  await t.test('refuses the first and repeated query when a registered file is absent before discovery', async () => {
    const warm = await overview();
    assertOverviewCoverage(warm, [first, second], 2);
    assert.equal((await overview()).analyticsScheduler.mode, 'retained');
    let firstMissing, repeatMissing;
    await fs.rename(requiredPath, parked);
    try {
      assert.equal(manifest().treeIdentity.nodes[second].present, true);
      await assert.rejects(fs.access(requiredPath), { code: 'ENOENT' });
      firstMissing = await overview();
      repeatMissing = await overview();
      assert.deepEqual(readFileSync(manifestPath), manifestBefore);
      assert.deepEqual(paths.map(file => readFileSync(file)), protectedBytes);
      assert.deepEqual(readFileSync(parked), original);
    } finally { await fs.rename(parked, requiredPath); }
    assertOverviewCoverage(await overview(), [first, second], 2);
    assertUnreadableOverview(firstMissing);
    assertUnreadableOverview(repeatMissing);
  });

  await t.test('refuses loss at the final physical read and never retains that job', async st => {
    const directory = path.dirname(requiredPath);
    const readdir = fs.readdir;
    let visits = 0;
    let parkedForReadback = false;
    let reply;
    const directoryReader = st.mock.method(fs, 'readdir', async (file, options) => {
      if (file === directory && ++visits === 3) {
        await fs.rename(requiredPath, parked);
        parkedForReadback = true;
      }
      return readdir(file, options);
    });
    try { reply = await overview(4); }
    finally {
      directoryReader.mock.restore();
      if (parkedForReadback) await fs.rename(parked, requiredPath);
    }
    assert.equal(visits, 3);
    assert.equal(parkedForReadback, true);
    assert.deepEqual(readFileSync(manifestPath), manifestBefore);
    assert.deepEqual(paths.map(file => readFileSync(file)), protectedBytes);
    assert.deepEqual(readFileSync(requiredPath), original);
    const restored = await overview(4);
    assertOverviewCoverage(restored, [first, second], 2);
    assert.equal(restored.analyticsScheduler.mode, 'completed');
    assert.equal((await overview(4)).analyticsScheduler.mode, 'retained');
    assert.deepEqual({ ok: reply.ok, code: reply.error?.code, hasOverview: Object.hasOwn(reply, 'atlasOverview') },
      { ok: false, code: 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', hasOverview: false });
  });
});

test('registered Overview preserves optional and legacy reads and ordinary Merge retirement', async t => {
  const book = await openSavedOverviewBook(t, 'Overview compatible scene coverage');
  const { first, second, projectId, scenePath, overview } = book;
  const tree = await book.tree();
  const optional = book.walk(tree.root).find(node => node.kind === 'roman-section');
  assert.ok(optional);
  await assert.rejects(fs.access(scenePath(optional.nodeId)), { code: 'ENOENT' });
  assertOverviewCoverage(await overview(), [first, second], 2);

  const before = readFileSync(book.manifestPath);
  const legacy = path.join(path.dirname(scenePath(second)), '99_Unregistered fixture.txt');
  await fs.writeFile(legacy, 'Anna walks.', { flag: 'wx' });
  try {
    const withLegacy = await overview();
    assert.equal(withLegacy.ok, true, JSON.stringify(withLegacy.error));
    assert.equal(withLegacy.atlasOverview.sceneCoverage.length, 3);
    assert.equal(withLegacy.atlasOverview.summary.observationCount, 3);
    assert.deepEqual(readFileSync(book.manifestPath), before);
  } finally { await fs.unlink(legacy); }
  assertOverviewCoverage(await overview(), [first, second], 2);
  assert.deepEqual(readFileSync(book.manifestPath), before);

  await book.open(first);
  const beforeMerge = await book.tree();
  const changed = await book.command('cmd.project.tree.mergeNextScene', { projectId, nodeId: first, expectedDocumentId: first,
    expectedGeneration: book.host.editor.generation, expectedTreeRevision: beforeMerge.treeRevision,
    expectedTreeContentPublicationId: book.host.editor.treeContentPublicationId || '' });
  assert.equal(changed.changed, true);
  assert.equal(book.manifest().treeIdentity.nodes[second].present, false);
  const merge = await projectTransaction.readVerifiedProjectTreeMutation({ manifestPath: book.manifestPath, projectId });
  assert.equal(merge.lastMutation.kind, 'merge');
  assertOverviewCoverage(await overview(), [first], 2);
  const repeat = await overview();
  assertOverviewCoverage(repeat, [first], 2);
  assert.equal(repeat.analyticsScheduler.mode, 'retained');
});

test('registered Overview checks that required files still exist before delivering a retained result', async t => {
  let beforeSchedule;
  const book = await openSavedOverviewBook(t, 'Overview retained scene coverage', (input, scheduler) => {
    beforeSchedule?.(input);
    return scheduler.schedule(input);
  });
  const { first, second, scenePath, manifest, manifestPath, host, overview } = book;
  const warm = await overview();
  assertOverviewCoverage(warm, [first, second], 2);
  const revision = warm.analyticsScheduler.sourceRevision;
  const original = readFileSync(scenePath(second));
  const manifestBefore = readFileSync(manifestPath);
  const parked = path.join(host.root, 'held-retained-overview-scene.txt');
  let calls = 0;
  const admit = input => {
    assert.equal(input.queryId, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW);
    assert.equal(input.sourceRevision, revision);
    calls++;
  };
  beforeSchedule = admit;
  const same = await overview();
  assert.equal(calls, 1);
  assertOverviewCoverage(same, [first, second], 2);
  assert.equal(same.analyticsScheduler.mode, 'retained');
  assert.equal(same.analyticsScheduler.jobId, warm.analyticsScheduler.jobId);

  beforeSchedule = input => {
    admit(input);
    assert.equal(manifest().treeIdentity.nodes[second].present, true);
    renameSync(scenePath(second), parked);
  };
  let missing;
  try {
    missing = await overview();
    assert.equal(calls, 2);
    assert.deepEqual(readFileSync(manifestPath), manifestBefore);
    assert.deepEqual(readFileSync(parked), original);
  } finally {
    beforeSchedule = undefined;
    if (calls === 2) await fs.rename(parked, scenePath(second));
  }
  assertOverviewCoverage(await overview(), [first, second], 2);
  assertUnreadableOverview(missing);
});

test('registered Overview verifies required scenes at completed publication and before its reply', async t => {
  let intercept;
  let scheduler;
  const book = await openSavedOverviewBook(t, 'Overview completed scene coverage', (input, stock) => {
    scheduler = stock;
    return intercept ? intercept(input, stock) : stock.schedule(input);
  });
  const { first, second, scenePath, manifest, manifestPath, host, overview } = book;
  const requiredPath = scenePath(second);
  const parked = path.join(host.root, 'held-completed-overview-scene.txt');
  const original = readFileSync(requiredPath);
  const protectedPaths = [manifestPath, scenePath(first),
    projectTransaction.commitPathFor(scenePath(first)), projectTransaction.commitPathFor(requiredPath)];
  const protectedBytes = protectedPaths.map(file => readFileSync(file));

  const warm = await overview(3);
  assertOverviewCoverage(warm, [first, second], 2);
  assert.equal(warm.analyticsScheduler.mode, 'completed');
  const retained = await overview(3);
  assert.equal(retained.analyticsScheduler.mode, 'retained');
  assert.equal(retained.analyticsScheduler.jobId, warm.analyticsScheduler.jobId);
  const sourceRevision = warm.analyticsScheduler.sourceRevision;

  for (const [boundary, limit] of [['after final read', 4], ['before Main reply', 5]]) {
    await t.test(boundary, async st => {
      const before = scheduler.inspect();
      const retired = () => scheduler.inspect().retainedJobs;
      let moved = false;
      let attemptedId;
      let cachedBeforeReply;
      let schedulerResult;
      const removeRequired = () => {
        assert.equal(manifest().treeIdentity.nodes[second].present, true);
        assert.deepEqual(readFileSync(requiredPath), original);
        renameSync(requiredPath, parked);
        moved = true;
      };
      intercept = async (input, stock) => {
        assert.equal(input.queryId, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW);
        assert.equal(input.sourceRevision, sourceRevision);
        const pending = stock.schedule({
          ...input,
          async getCurrentRevision() {
            const current = await input.getCurrentRevision();
            assert.equal(current, sourceRevision);
            if (boundary === 'after final read') removeRequired();
            return current;
          },
        });
        const active = stock.inspect().activeJobs;
        assert.equal(active.length, 1);
        attemptedId = active[0].jobId;
        schedulerResult = await pending;
        cachedBeforeReply = retired().map(job => job.jobId).includes(attemptedId);
        if (boundary === 'before Main reply') {
          assert.equal(schedulerResult.scheduler.mode, 'completed');
          removeRequired();
        }
        return schedulerResult;
      };
      let missing, after;
      try {
        missing = await overview(limit);
        assert.equal(moved, true);
        await assert.rejects(fs.access(requiredPath), { code: 'ENOENT' });
        assert.deepEqual(protectedPaths.map(file => readFileSync(file)), protectedBytes);
        assert.deepEqual(readFileSync(parked), original);
        after = scheduler.inspect();
      } finally {
        intercept = undefined;
        if (moved) await fs.rename(parked, requiredPath);
      }

      const fresh = await overview(limit);
      assertOverviewCoverage(fresh, [first, second], 2);
      st.diagnostic(JSON.stringify({ boundary, attemptedId, schedulerMode: schedulerResult.scheduler?.mode ?? null,
        cachedBeforeReply, missingOk: missing.ok, hasOverview: Object.hasOwn(missing, 'atlasOverview'),
        retainedAfterRefusal: after.retainedJobs.map(job => job.jobId), restoredMode: fresh.analyticsScheduler.mode }));
      assert.equal(cachedBeforeReply, false);
      assert.equal(missing.ok, false);
      assert.ok(['E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED'].includes(missing.error.code));
      assert.equal(Object.hasOwn(missing, 'atlasOverview'), false);
      assert.deepEqual(after.activeJobs, []);
      assert.deepEqual(after.retainedJobs, before.retainedJobs);
      assert.equal(fresh.analyticsScheduler.mode, 'completed');
      assert.notEqual(fresh.analyticsScheduler.jobId, attemptedId);
      const repeat = await overview(limit);
      assertOverviewCoverage(repeat, [first, second], 2);
      assert.equal(repeat.analyticsScheduler.mode, 'retained');
      assert.equal(repeat.analyticsScheduler.jobId, fresh.analyticsScheduler.jobId);
    });
  }
});

test('registered Overview preserves a full retained cache until Main confirms publication', async t => {
  for (const [boundary, mode, limit] of [
    ['required file on a retained hit', 'retained', 1],
    ['required file on a new result', 'completed', 32],
    ['owner on a new result', 'completed', 32],
  ]) {
    await t.test(boundary, async st => {
      let intercept;
      let scheduler;
      const keys = new Map();
      const book = await openSavedOverviewBook(st, 'Overview full retained cache', async (input, stock) => {
        scheduler = stock;
        const result = await stock.schedule(input);
        if (result.ok) keys.set(result.scheduler.jobId, input.requestKey);
        intercept?.(result);
        return result;
      });
      const { first, second, scenePath, manifest, manifestPath, host, overview } = book;
      const cached = () => scheduler.inspect().retainedJobs.map(job => {
        assert.ok(keys.has(job.jobId));
        return [job.projectId, job.queryId, keys.get(job.jobId), job.jobId];
      });
      const requiredPath = scenePath(second);
      const parked = path.join(host.root, 'held-full-cache-overview-scene.txt');
      const original = readFileSync(requiredPath);
      const protectedPaths = [manifestPath, scenePath(first),
        projectTransaction.commitPathFor(scenePath(first)), projectTransaction.commitPathFor(requiredPath)];
      const protectedBytes = protectedPaths.map(file => readFileSync(file));

      assertOverviewCoverage(await overview(1), [first], 2);
      const foreignKey = 'retained-overview-neighbor';
      const neighbor = await scheduler.schedule({
        projectId: 'independent-cache-neighbor',
        queryId: queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE,
        requestKey: foreignKey,
        sourceRevision: 'neighbor-revision',
        dependencyKeys: ['neighbor-source'],
        run: async () => ({ healthy: true }),
        getCurrentRevision: async () => 'neighbor-revision',
      });
      assert.equal(neighbor.scheduler.mode, 'completed');
      keys.set(neighbor.scheduler.jobId, foreignKey);
      const hit = await overview(1);
      assert.equal(hit.analyticsScheduler.mode, 'retained');
      for (let fillLimit = 2; fillLimit <= 31; fillLimit++) {
        const complete = await overview(fillLimit);
        assertOverviewCoverage(complete, [first, second], 2);
        assert.equal(complete.analyticsScheduler.mode, 'completed');
      }

      const before = cached();
      const beforeCounters = scheduler.inspect().counters;
      assert.equal(scheduler.inspect().maxRetainedResults, 32);
      assert.equal(before.length, 32);
      assert.equal(before[0][3], neighbor.scheduler.jobId);
      assert.equal(before[1][3], hit.analyticsScheduler.jobId);
      const sender = host.window.webContents;
      const frame = sender.mainFrame;
      const ownerChange = boundary === 'owner on a new result';
      let beforeReply, attemptedId;
      let moved = false;
      let refused, after, afterCounters;
      intercept = result => {
        assert.equal(result.scheduler.mode, mode);
        attemptedId = result.scheduler.jobId;
        beforeReply = cached();
        assert.equal(manifest().treeIdentity.nodes[second].present, true);
        if (ownerChange) {
          sender.mainFrame = { ...frame };
        } else {
          renameSync(requiredPath, parked);
          moved = true;
        }
      };
      try {
        refused = await overview(limit);
        after = cached();
        afterCounters = scheduler.inspect().counters;
        if (ownerChange) {
          assert.notEqual(sender.mainFrame, frame);
          assert.deepEqual(readFileSync(requiredPath), original);
        } else {
          assert.equal(moved, true);
          await assert.rejects(fs.access(requiredPath), { code: 'ENOENT' });
          assert.deepEqual(readFileSync(parked), original);
        }
        assert.deepEqual(protectedPaths.map(file => readFileSync(file)), protectedBytes);
      } finally {
        intercept = undefined;
        sender.mainFrame = frame;
        if (moved) await fs.rename(parked, requiredPath);
      }
      if (ownerChange) {
        assert.equal(refused.ok, false);
        assert.equal(refused.error.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
        assert.equal(Object.hasOwn(refused, 'atlasOverview'), false);
      } else {
        assertUnreadableOverview(refused);
      }
      st.diagnostic(JSON.stringify({ boundary, mode, attemptedId, before: before.length, beforeReply: beforeReply.length,
        after: after.length, sameOrder: JSON.stringify(after) === JSON.stringify(before),
        firstBefore: before[0][3], firstAfter: after[0][3] }));
      assert.deepEqual(beforeReply, before);
      assert.deepEqual(after, before);
      assert.equal(afterCounters.completed, beforeCounters.completed);
      assert.equal(afterCounters.retainedHits, beforeCounters.retainedHits);
      assert.deepEqual(scheduler.inspect().activeJobs, []);

      const fresh = await overview(limit);
      assertOverviewCoverage(fresh, mode === 'retained' ? [first] : [first, second], 2);
      if (mode === 'retained') {
        assert.equal(fresh.analyticsScheduler.mode, 'retained');
        assert.equal(fresh.analyticsScheduler.jobId, attemptedId);
        assert.deepEqual(cached(), [...before.filter(row => row[3] !== attemptedId), before[1]]);
      } else {
        assert.equal(fresh.analyticsScheduler.mode, 'completed');
        assert.notEqual(fresh.analyticsScheduler.jobId, attemptedId);
        const afterOverflow = cached();
        assert.deepEqual(afterOverflow.slice(0, -1), before.slice(1));
        assert.equal(afterOverflow.at(-1)[3], fresh.analyticsScheduler.jobId);
        const retained = await overview(limit);
        assertOverviewCoverage(retained, [first, second], 2);
        assert.equal(retained.analyticsScheduler.mode, 'retained');
        assert.equal(retained.analyticsScheduler.jobId, fresh.analyticsScheduler.jobId);
      }
    });
  }
});

test('Overview reads both source revisions and one Core snapshot with one mention index', async t => {
  const host = await openMain(t);
  t.after(() => fs.rm(host.root, { recursive: true, force: true }));
  const book = await host.main.handleProjectLifecycleCreateCommand({ projectName: 'Overview reads' });
  assert.equal(book.ok, true, JSON.stringify(book));
  const { projectId, documentId } = book;
  const scene = await host.main.resolveProjectTreeNodeIdentity(documentId, projectId);
  const query = (id, payload) => workspaceQuery(host, id, { projectId, ...payload });
  const overview = () => query(queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { limit: 5 });
  const initial = await overview();
  assert.equal(initial.ok, true, JSON.stringify(initial.error));
  const reopened = await host.main.handleProjectLifecycleOpenCommand({ projectId });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  const again = await countDerivedCalls(overview,
    ['deriveAtlasMentionIndex.mjs', 'deriveSceneShard'], ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']);
  assert.equal(again.output.analyticsScheduler.mode, 'completed');
  assert.deepEqual(again.output.atlasOverview, initial.atlasOverview);
  t.diagnostic('REGISTERED_OVERVIEW_AGGREGATE_CALLS ' + JSON.stringify({
    mode: again.output.analyticsScheduler.mode, counts: again.counts, sourceHashes: again.output.atlasOverview.evidence.sourceHashes,
  }));
  assert.deepEqual(again.counts, { deriveSceneShard: 1, deriveAtlasObservationAggregate: 1 });
  await fs.writeFile(scene.nodePath, 'Anna arrives.');

  const reads = [];
  const readFile = fs.readFile;
  const reader = t.mock.method(fs, 'readFile', (file, options) => {
    if (file === scene.nodePath) reads.push(options ?? 'buffer');
    return readFile(file, options);
  });
  let edited, changes;
  try {
    ({ output: edited, counts: changes } = await countDerivedCalls(overview,
      ['deriveAtlasMentionIndex.mjs', 'buildAtlasMentionIndex'],
      ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']));
  } finally {
    reader.mock.restore();
  }
  assert.equal(edited.ok, true, JSON.stringify(edited.error));
  assert.equal(edited.analyticsScheduler.mode, 'completed');
  assert.notEqual(edited.analyticsScheduler.sourceRevision, initial.analyticsScheduler.sourceRevision);
  assert.deepEqual(reads, ['buffer', 'buffer', 'buffer']);
  assert.deepEqual(changes, { buildAtlasMentionIndex: 1, deriveAtlasObservationAggregate: 1 });

  const tree = await query(queryRegistry.WORKSPACE_QUERY_IDS.PROJECT_TREE, { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree.error));
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  assert.equal(flatten(tree.root).find(node => node.nodeId === documentId).derivedCounters.wordCount, 2);
  await fs.writeFile(scene.nodePath, '[doc-v2 length=1]\n{');
  const invalid = await overview();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'E_DOC_PAYLOAD_INVALID');
  await fs.writeFile(scene.nodePath, 'Anna arrives.');

  const other = await host.main.handleProjectLifecycleCreateCommand({ projectName: 'Another book' });
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.notEqual(other.projectId, projectId);
  const previous = await overview();
  assert.equal(previous.ok, false);
  assert.equal(previous.error.code, 'E_ATLAS_ANALYTICS_PROJECT_MISMATCH');
  const current = await query(queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId: other.projectId });
  assert.equal(current.atlasOverview.projectId, other.projectId);
  assert.equal(current.analyticsScheduler.mode, 'completed');
});

async function countDerivedCalls(call, ...targets) {
  const session = new Session();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const output = await call();
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const counts = Object.fromEntries(targets.flatMap(([filename, ...names]) => {
      const url = (filename instanceof URL ? filename : new URL('../../src/derived/atlas/' + filename, import.meta.url)).href;
      const functions = result.filter(script => script.url === url).flatMap(script => script.functions);
      return names.map(name => [name, functions
        .filter(fn => fn.functionName === name).reduce((sum, fn) => sum + fn.ranges[0].count, 0)]);
    }));
    return { output, counts };
  } finally {
    session.disconnect();
  }
}

async function countShardBuilds(call) {
  const { output, counts } = await countDerivedCalls(call, ['deriveAtlasMentionIndex.mjs', 'deriveSceneShard']);
  return { output, count: counts.deriveSceneShard };
}

test('registered BOOK Timeline rejects a saved revision superseded while a source read waits', async t => {
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const sceneTexts = ['Anna met Mira.', 'Boris met Mira.'];
  const editedText = 'Anxa met Mira.';
  const entities = [['timeline-anna', 'Anna'], ['timeline-boris', 'Boris'], ['timeline-mira', 'Mira']];
  const id = queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_TEMPORAL_LAYOUT;
  const stamp = file => {
    const stat = fsSync.lstatSync(file, { bigint: true });
    assert.ok(stat.isFile());
    return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(stat[key]));
  };

  for (const mode of ['changed manifest', 'unchanged manifest', 'new result first']) {
    await t.test(mode, { timeout: 30000 }, async st => {
      const byRequest = new AsyncLocalStorage();
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const seen = { inputs: [], finalEntries: 0, hits: 0 };
      let scheduler;
      const { host, projectId, first: a, second: b, open, scenePath, manifestPath, command } =
        await openSavedOverviewBook(st, 'BOOK Timeline Save ' + mode, async (input, stock) => {
          scheduler = stock;
          if (!byRequest.getStore()?.old || input.queryId !== id) return stock.schedule(input);
          seen.scheduled = { requestKey: input.requestKey, sourceRevision: input.sourceRevision };
          const result = await stock.schedule({ ...input, getCurrentRevision: async () => {
            seen.finalEntries++;
            const current = await byRequest.run({ finalRevision: true }, input.getCurrentRevision);
            seen.finalRevision = current;
            return current;
          } });
          seen.proposal = result.scheduler;
          return result;
        }, { sceneTexts, entities });
      assert.equal(new URL(host.url).searchParams.get('PRODUCT_PROFILE'), 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21');
      await open(a);
      assert.equal(host.editor.documentId, a);
      const query = () => workspaceQuery(host, id, { projectId, explicitOpen: true, sceneLimit: 48, segmentLimit: 32, sliderValue: null });
      const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
      const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
      const nodes = [a, b], paths = nodes.map(scenePath);
      const physical = async file => {
        const bytes = readFileSync(file);
        const wp201 = await projectTransaction.readVerifiedProjectTransaction({
          scenePath: file, manifestPath, verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }),
        });
        assert.equal(wp201.sceneDigest, sha(bytes));
        const parsed = documentEnvelope.parseObservablePayload(bytes.toString('utf8'));
        assert.equal(parsed.issue, null);
        return { digest: wp201.sceneDigest, marker: sha(readFileSync(projectTransaction.commitPathFor(file))), wp201, text: parsed.text };
      };
      const prior = await Promise.all(paths.map(physical));
      assert.deepEqual(prior.map(row => row.text), sceneTexts);
      const manifestBefore = readFileSync(manifestPath), stampBefore = stamp(manifestPath);

      // Flat records use canonical key order and fixture-owned UTF-16 coordinates.
      const expectedAnchor = (sceneId, text, [entityId, quote], startOffset, endOffset) => {
        assert.equal(text.slice(startOffset, endOffset), quote);
        return 'atlas-anchor:' + sha(JSON.stringify({ endOffset, entityId, projectId,
          quoteHash: sha(JSON.stringify(quote)), sceneId, sceneTextHash: sha(JSON.stringify(text)),
          startOffset, termId: 'entity-name:' + entityId }));
      };
      const anchors = [
        [expectedAnchor(a, prior[0].text, entities[0], 0, 4), expectedAnchor(a, prior[0].text, entities[2], 9, 13)].sort(),
        [expectedAnchor(b, prior[1].text, entities[1], 0, 5), expectedAnchor(b, prior[1].text, entities[2], 10, 14)].sort(),
      ];
      const sceneRows = rows => rows.map(row => [row.sceneId, row.relationSegmentCount]);
      const segmentEvidence = segment => ({
        segmentId: segment.segmentId, pairId: segment.pairId, sceneIds: segment.sceneIds, evidenceAnchorIds: segment.evidenceAnchorIds,
      });
      const projection = (reply, counts) => {
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        const result = reply.atlasTemporalLayout;
        assert.equal(Object.hasOwn(result, 'selectedSceneTime'), false);
        assert.equal(result.projectId, projectId);
        assert.deepEqual([result.listParity.equivalentToTimeline, result.listParity.omittedRowCount], [true, 0]);
        for (const rows of [result.layoutPacket.events, result.listParity.rows]) {
          assert.deepEqual(sceneRows(rows), nodes.map((nodeId, i) => [nodeId, counts[i]]));
        }
        assert.equal(result.summary.relationSegmentCount, counts[0] + counts[1]);
        assert.equal(result.layoutPacket.segments.length, result.summary.relationSegmentCount);
        return result.layoutPacket.segments;
      };
      const warm = await query();
      const initial = projection(warm, [1, 1]);
      assert.equal(warm.analyticsScheduler.mode, 'completed');
      const [anna, boris] = nodes.map(sceneId => initial.find(segment => segment.sceneIds.includes(sceneId)));
      for (const [i, segment] of [anna, boris].entries()) {
        assert.deepEqual(segment.sceneIds, [nodes[i]]);
        assert.deepEqual([segment.leftEntityId, segment.rightEntityId].sort(), [entities[i][0], entities[2][0]].sort());
        assert.deepEqual([...segment.evidenceAnchorIds].sort(), anchors[i]);
        assert.ok(segment.segmentId && segment.pairId);
      }
      const assertRetained = (reply, origin) => {
        assert.deepEqual([reply.ok, reply.analyticsScheduler.mode, reply.analyticsScheduler.jobId,
          reply.analyticsScheduler.sourceRevision, reply.atlasTemporalLayout],
        [true, 'retained', origin.analyticsScheduler.jobId, origin.analyticsScheduler.sourceRevision, origin.atlasTemporalLayout]);
      };
      assertRetained(await query(), warm);
      const generation = host.editor.generation + 1;
      const content = documentEnvelope.composeObservablePayload({ doc: documentEnvelope.buildParagraphDocumentFromText(editedText) });
      host.editor = { ...host.editor, generation, plainText: editedText, content };
      assert.equal((await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
      assertRetained(await query(), warm);

      const acks = [];
      const send = host.window.webContents.send.bind(host.window.webContents);
      host.window.webContents.send = (channel, payload) => {
        if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') acks.push(payload.ack.savedGeneration);
        return send(channel, payload);
      };
      const readFile = fs.readFile;
      const roles = new Map([[manifestPath, 'manifest'], [paths[0], a], [paths[1], b]]);
      st.mock.method(fs, 'readFile', async (file, options) => {
        const role = roles.get(file);
        const observe = byRequest.getStore()?.old && role && /readAtlasAnalyticsSourceRecord/u.test(new Error().stack);
        const bytes = await readFile(file, options);
        if (observe) {
          seen.inputs.push({ role, sha: sha(bytes) });
          if (file === paths[1] && !seen.scheduled) {
            seen.hits++;
            entered.resolve();
            await release.promise;
          }
        }
        return bytes;
      });

      let freshBeforeRelease, retainedBeforeRelease, after, afterManifest, afterStamp, clockHits = 0;
      const pending = byRequest.run({ old: true }, query);
      try {
        await Promise.race([entered.promise,
          pending.then(reply => assert.fail('BOOK Timeline returned before source input: ' + JSON.stringify(reply.error)))]);
        assert.equal(seen.hits, 1);
        assert.equal(seen.scheduled, undefined);
        const manifestReads = seen.inputs.filter(read => read.role === 'manifest');
        assert.ok(manifestReads.length > 0);
        assert.ok(manifestReads.every(read => read.sha === sha(manifestBefore)));
        assert.deepEqual(seen.inputs.slice(manifestReads.length), nodes.map((role, i) => ({ role, sha: prior[i].digest })));

        if (mode === 'unchanged manifest') {
          const invalidation = JSON.parse(manifestBefore).proDataInvalidation;
          assert.ok(invalidation.changedSceneIds.includes(path.relative(path.dirname(manifestPath), paths[0])));
          const toISOString = Date.prototype.toISOString;
          const clock = st.mock.method(Date.prototype, 'toISOString', function () {
            if (byRequest.getStore()?.save && /applyFreeEditProDataInvalidation.+proRoundtripPreservation\.mjs:/u.test(new Error().stack)) {
              clockHits++;
              return invalidation.updatedAtUtc;
            }
            return toISOString.call(this);
          });
          try {
            assert.equal((await byRequest.run({ save: true }, () => command('cmd.project.save'))).ok, true);
          } finally { clock.mock.restore(); }
          assert.equal(clockHits, 1);
        } else {
          assert.equal((await command('cmd.project.save')).ok, true);
        }
        assert.deepEqual(acks, [generation]);
        assert.deepEqual([host.editor.documentId, host.editor.generation], [a, generation]);
        assert.deepEqual(nodes.map(scenePath), paths);
        after = await Promise.all(paths.map(physical));
        assert.deepEqual(after[1], prior[1]);
        assert.equal(after[0].text, editedText);
        assert.equal(after[0].wp201.revision, generation);
        for (const key of ['digest', 'marker']) assert.notEqual(after[0][key], prior[0][key]);
        assert.notEqual(after[0].wp201.transactionId, prior[0].wp201.transactionId);
        afterManifest = readFileSync(manifestPath);
        afterStamp = stamp(manifestPath);
        if (mode === 'unchanged manifest') {
          assert.deepEqual([afterManifest, afterStamp], [manifestBefore, stampBefore]);
        } else {
          assert.notDeepEqual(afterManifest, manifestBefore);
        }
        if (mode === 'new result first') {
          freshBeforeRelease = await query();
          assert.deepEqual(projection(freshBeforeRelease, [0, 1]).map(segmentEvidence), [segmentEvidence(boris)]);
        }
        retainedBeforeRelease = scheduler.inspect();
      } finally { release.resolve(); }
      const obsolete = await pending;
      const afterOld = scheduler.inspect();
      const fresh = freshBeforeRelease || await query();
      const repeat = await query();
      const oldLayout = obsolete.atlasTemporalLayout;
      st.diagnostic('REGISTERED_TIMELINE_BOOK_SAVE ' + JSON.stringify({
        mode, seen, acks, clockHits, before: prior, after,
        manifest: { before: sha(manifestBefore), after: sha(afterManifest), stampBefore, stampAfter: afterStamp },
        warm: warm.analyticsScheduler, expectedAnchors: anchors, initial: initial.map(segmentEvidence),
        old: { ok: obsolete.ok, error: obsolete.error, scheduler: obsolete.analyticsScheduler,
          rows: oldLayout && sceneRows(oldLayout.listParity.rows) },
        fresh: fresh.analyticsScheduler, freshRows: sceneRows(fresh.atlasTemporalLayout.listParity.rows),
        freshSegments: fresh.atlasTemporalLayout.layoutPacket.segments.map(segmentEvidence), repeat: repeat.analyticsScheduler,
        cacheBeforeRelease: retainedBeforeRelease.retainedJobs, cacheAfterOld: afterOld.retainedJobs,
        invalidationsBeforeRelease: retainedBeforeRelease.counters.invalidations, invalidationsAfterOld: afterOld.counters.invalidations,
      }));
      assert.equal(obsolete.ok, false, 'The previous saved Timeline cannot be delivered after SAVED');
      assert.equal(obsolete.error?.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
      assert.equal(oldLayout, undefined);
      assert.deepEqual(afterOld.retainedJobs, retainedBeforeRelease.retainedJobs);
      assert.equal(afterOld.counters.invalidations, retainedBeforeRelease.counters.invalidations);
      assert.equal(seen.scheduled, undefined);
      assert.equal(fresh.analyticsScheduler.mode, 'completed');
      assert.notEqual(fresh.analyticsScheduler.jobId, warm.analyticsScheduler.jobId);
      assert.notEqual(fresh.analyticsScheduler.sourceRevision, warm.analyticsScheduler.sourceRevision);
      assert.deepEqual(projection(fresh, [0, 1]).map(segmentEvidence), [segmentEvidence(boris)]);
      assertRetained(repeat, fresh);
      assert.deepEqual(await Promise.all(paths.map(physical)), after);
    });
  }
});

test('registered BOOK Matrices rejects an old saved revision after Save', async t => {
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const stamp = file => {
    const stat = fsSync.lstatSync(file, { bigint: true });
    assert.ok(stat.isFile());
    return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(stat[key]));
  };
  const cells = reply => reply.atlasMatrices?.entitySceneMatrix.rows.flatMap(row => row.cells)
    .filter(cell => cell.appearanceCount).map(cell => ({
      entityId: cell.entityId, sceneId: cell.sceneId, count: cell.appearanceCount,
      observations: cell.observationIds, evidence: cell.evidenceAnchorIds,
    }));
  const sceneTexts = ['🧭 Anna crossed the bridge. Later.', 'By 🧭 Boris.'];
  const editedText = '🧭 Anxa crossed the bridge. Later.';
  const entities = [['matrix-anna', 'Anna'], ['matrix-boris', 'Boris']];
  const id = queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_MATRICES;

  for (const mode of ['changed manifest', 'unchanged manifest', 'new result first', 'late retained proposal', 'late coalesced proposal']) {
    await t.test(mode, { timeout: 30000 }, async st => {
      const byRequest = new AsyncLocalStorage();
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const joined = Promise.withResolvers();
      const pauseProposal = mode === 'late retained proposal' || mode === 'late coalesced proposal';
      const old = { reads: [], finalEntries: 0, hits: 0 };
      const reach = async () => {
        old.hits++;
        entered.resolve();
        await release.promise;
      };
      let scheduler;
      const { host, projectId, first: a, second: b, open, scenePath, manifestPath, command } =
        await openSavedOverviewBook(st, 'BOOK Matrices Save ' + mode, async (input, stock) => {
          scheduler = stock;
          const scope = byRequest.getStore();
          if (scope?.join && input.queryId === id) {
            const result = stock.schedule(input);
            joined.resolve();
            return result;
          }
          if (!scope?.old || input.queryId !== id) return stock.schedule(input);
          old.input = { key: input.requestKey, revision: input.sourceRevision };
          const reply = await stock.schedule({ ...input, getCurrentRevision: async () => {
            old.finalEntries++;
            return byRequest.run({ finalRevision: true }, input.getCurrentRevision);
          } });
          old.proposal = reply.scheduler;
          if (pauseProposal) await reach();
          return reply;
        }, { sceneTexts, entities });
      assert.equal(new URL(host.url).searchParams.get('PRODUCT_PROFILE'), 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21');
      await open(a);
      assert.equal(host.editor.documentId, a);
      const query = extra => workspaceQuery(host, id, { projectId, sourceScope: { kind: 'BOOK' }, ...extra });
      const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
      const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
      const paths = [a, b].map(scenePath);
      const physical = async file => {
        const bytes = readFileSync(file);
        const wp201 = await projectTransaction.readVerifiedProjectTransaction({
          scenePath: file, manifestPath, verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }),
        });
        assert.equal(wp201.sceneDigest, sha(bytes));
        const parsed = documentEnvelope.parseObservablePayload(bytes.toString('utf8'));
        assert.equal(parsed.issue, null);
        return { digest: wp201.sceneDigest, marker: sha(readFileSync(projectTransaction.commitPathFor(file))), wp201, text: parsed.text };
      };
      const manifestBefore = readFileSync(manifestPath), stampBefore = stamp(manifestPath);
      const prior = await Promise.all(paths.map(physical));
      assert.deepEqual(prior.map(row => row.text), sceneTexts);

      const warm = await query();
      const initial = cells(warm);
      const boris = initial.find(cell => cell.entityId === entities[1][0]);
      assert.deepEqual([warm.ok, warm.analyticsScheduler.mode, warm.atlasMatrices.state], [true, 'completed', 'ready']);
      assert.deepEqual(initial.map(cell => [cell.entityId, cell.sceneId, cell.count]),
        [[entities[0][0], a, 1], [entities[1][0], b, 1]]);
      assert.ok(initial.every(cell => cell.observations.length === 1 && cell.evidence.length === 1));
      const assertRetained = (reply, origin) => {
        assert.deepEqual([reply.ok, reply.analyticsScheduler.mode, reply.analyticsScheduler.jobId,
          reply.analyticsScheduler.sourceRevision, reply.atlasMatrices],
        [true, 'retained', origin.analyticsScheduler.jobId, origin.analyticsScheduler.sourceRevision, origin.atlasMatrices]);
      };
      assertRetained(await query(), warm);
      const generation = host.editor.generation + 1;
      const content = documentEnvelope.composeObservablePayload({ doc: documentEnvelope.buildParagraphDocumentFromText(editedText) });
      host.editor = { ...host.editor, generation, plainText: editedText, content };
      const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
      assert.equal(dirty.ok, true, JSON.stringify(dirty));
      assertRetained(await query(), warm);

      const acks = [];
      const send = host.window.webContents.send.bind(host.window.webContents);
      host.window.webContents.send = (channel, payload) => {
        if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') acks.push(payload.ack.savedGeneration);
        return send(channel, payload);
      };
      const readFile = fs.readFile;
      const roles = new Map([[manifestPath, 'manifest'], [paths[0], a], [paths[1], b]]);
      st.mock.method(fs, 'readFile', async (file, options) => {
        const role = roles.get(file);
        const trace = byRequest.getStore()?.old && role && /readAtlasAnalyticsSourceRecord/u.test(new Error().stack);
        const bytes = await readFile(file, options);
        if (trace) {
          old.reads.push({ role, sha: sha(bytes) });
          if (!pauseProposal && file === paths[1] && !old.input) await reach();
        }
        return bytes;
      });

      let clockHits = 0, current, currentAtRelease, after, manifestAfter, stampAfter;
      const alternate = mode === 'late coalesced proposal' ? { rowLimit: 7 } : undefined;
      let joinPending;
      const pending = byRequest.run({ old: true }, () => query(alternate));
      try {
        await Promise.race([entered.promise,
          pending.then(reply => assert.fail('BOOK Matrices returned before the observed boundary: ' + JSON.stringify(reply.error)))]);
        assert.equal(old.hits, 1);
        const readManifests = old.reads.filter(row => row.role === 'manifest');
        assert.ok(readManifests.length > 0);
        assert.ok(readManifests.every(row => row.sha === sha(manifestBefore)));
        assert.deepEqual(old.reads.slice(readManifests.length), [
          { role: a, sha: prior[0].digest }, { role: b, sha: prior[1].digest },
        ]);
        if (mode === 'late retained proposal') {
          assert.deepEqual([old.proposal.mode, old.proposal.jobId, old.finalEntries], ['retained', warm.analyticsScheduler.jobId, 0]);
        } else if (mode === 'late coalesced proposal') {
          assert.deepEqual([old.proposal.mode, old.finalEntries], ['completed', 1]);
          const beforeJoin = scheduler.inspect();
          assert.equal(beforeJoin.retainedJobs.some(job => job.jobId === old.proposal.jobId), false);
          joinPending = byRequest.run({ join: true }, () => query(alternate));
          await Promise.race([joined.promise, joinPending.then(() => assert.fail('Join returned before entering the Scheduler'))]);
          assert.equal(scheduler.inspect().counters.coalesced, beforeJoin.counters.coalesced + 1);
        } else {
          assert.equal(old.input, undefined);
        }
        if (mode === 'unchanged manifest') {
          const invalidation = JSON.parse(manifestBefore).proDataInvalidation;
          assert.ok(invalidation.changedSceneIds.includes(path.relative(path.dirname(manifestPath), paths[0])));
          const toISOString = Date.prototype.toISOString;
          const clock = st.mock.method(Date.prototype, 'toISOString', function () {
            if (byRequest.getStore()?.save && /applyFreeEditProDataInvalidation.+proRoundtripPreservation\.mjs:/u.test(new Error().stack)) {
              clockHits++;
              return invalidation.updatedAtUtc;
            }
            return toISOString.call(this);
          });
          try {
            assert.equal((await byRequest.run({ save: true }, () => command('cmd.project.save'))).ok, true);
          } finally { clock.mock.restore(); }
          assert.equal(clockHits, 1);
        } else {
          assert.equal((await command('cmd.project.save')).ok, true);
        }
        assert.deepEqual(acks, [generation]);
        assert.deepEqual([host.editor.documentId, host.editor.generation], [a, generation]);
        assert.deepEqual([a, b].map(scenePath), paths);
        after = await Promise.all(paths.map(physical));
        assert.deepEqual(after[1], prior[1]);
        assert.equal(after[0].text, editedText);
        assert.equal(after[0].wp201.revision, generation);
        assert.notEqual(after[0].wp201.transactionId, prior[0].wp201.transactionId);
        assert.notEqual(after[0].marker, prior[0].marker);
        assert.notEqual(after[0].digest, prior[0].digest);
        manifestAfter = readFileSync(manifestPath);
        stampAfter = stamp(manifestPath);
        if (mode === 'unchanged manifest') {
          assert.deepEqual([manifestAfter, stampAfter], [manifestBefore, stampBefore]);
        } else {
          assert.notDeepEqual(manifestAfter, manifestBefore);
        }
        if (mode === 'new result first') {
          current = await query();
          assert.deepEqual(cells(current), [boris]);
          currentAtRelease = scheduler.inspect();
        }
      } finally { release.resolve(); }
      const obsolete = await pending;
      const obsoleteJoin = await joinPending;
      const afterOld = scheduler.inspect();
      const fresh = current || await query();
      const retained = await countDerivedCalls(query, ['deriveAtlasMentionIndex.mjs', 'deriveAtlasMentionIndex', 'buildAtlasMentionIndex']);
      st.diagnostic('REGISTERED_MATRICES_SAVE ' + JSON.stringify({
        mode, hits: old.hits, acks, clockHits, oldReads: old.reads, oldSchedule: old.input, oldFinalReads: old.finalEntries,
        warm: warm.analyticsScheduler, oldProposal: old.proposal, oldReply: { ok: obsolete.ok, error: obsolete.error,
          scheduler: obsolete.analyticsScheduler, cells: cells(obsolete) },
        joinedReply: obsoleteJoin && { ok: obsoleteJoin.ok, error: obsoleteJoin.error },
        fresh: fresh.analyticsScheduler, freshCells: cells(fresh), repeat: retained.output.analyticsScheduler, repeatCounts: retained.counts,
        manifests: { before: sha(manifestBefore), after: sha(manifestAfter), stampBefore, stampAfter },
        before: prior, after, retainedAtRelease: currentAtRelease?.retainedJobs, retainedAfterOld: afterOld.retainedJobs,
        invalidationsAtRelease: currentAtRelease?.counters.invalidations, invalidationsAfterOld: afterOld.counters.invalidations,
      }));
      for (const reply of [obsolete, ...(obsoleteJoin ? [obsoleteJoin] : [])]) {
        assert.equal(reply.ok, false, 'An obsolete Matrices result must not be published');
        assert.equal(reply.error?.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
        assert.equal(reply.atlasMatrices, undefined);
      }
      if (obsoleteJoin) {
        assert.equal(afterOld.activeJobs.length, 0);
        assert.equal(afterOld.retainedJobs.some(job => job.jobId === old.proposal.jobId), false);
      }
      assert.deepEqual([fresh.ok, fresh.analyticsScheduler.mode, fresh.atlasMatrices.state], [true, 'completed', 'ready']);
      assert.notEqual(fresh.analyticsScheduler.sourceRevision, warm.analyticsScheduler.sourceRevision);
      assert.notEqual(fresh.analyticsScheduler.jobId, warm.analyticsScheduler.jobId);
      assert.deepEqual(cells(fresh), [boris]);
      assert.deepEqual(fresh.atlasMatrices.entitySceneMatrix.columns.map(column => column.sceneId), [a, b]);
      if (currentAtRelease) {
        assert.deepEqual(afterOld.retainedJobs, currentAtRelease.retainedJobs);
        assert.equal(afterOld.counters.invalidations, currentAtRelease.counters.invalidations);
      }
      assertRetained(retained.output, fresh);
      assert.deepEqual(retained.counts, { deriveAtlasMentionIndex: 0, buildAtlasMentionIndex: 0 });
      assert.deepEqual(await Promise.all(paths.map(physical)), after);
    });
  }
});

test('registered Matrices builds one mention index and keeps scoped saved evidence', async t => {
  const sceneTexts = ['🧭 Anna crossed the bridge. Later.', 'By 🧭 Boris.'];
  const entities = [['matrix-anna', 'Anna'], ['matrix-boris', 'Boris']];
  const requests = [];
  const { host, projectId, first: a, second: b, scenePath, manifestPath, save } = await openSavedOverviewBook(t,
    'Matrices single mention index', (input, scheduler) => {
      if (input.queryId === queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_MATRICES) {
        requests.push({ key: input.requestKey, revision: input.sourceRevision });
      }
      return scheduler.schedule(input);
    }, { sceneTexts, entities });
  assert.equal(new URL(host.url).searchParams.get('PRODUCT_PROFILE'), 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21');
  const matrices = payload => workspaceQuery(host, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_MATRICES, { projectId, ...payload });
  const measure = () => countDerivedCalls(matrices,
    ['deriveAtlasMentionIndex.mjs', 'deriveAtlasMentionIndex', 'buildAtlasMentionIndex'],
    ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']);
  const cellsIn = matrix => matrix.entitySceneMatrix.rows.flatMap(row => row.cells);
  const omitted = matrix => ['omittedEntityCount', 'omittedSceneCount', 'omittedEntitySceneCellCount', 'omittedRelationCellCount']
    .map(key => matrix.summary[key]);
  // The fixture uses only strings and flat records of scalar values for these ID digests.
  const canonicalHash = value => crypto.createHash('sha256').update(JSON.stringify(typeof value === 'string' ? value
    : Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])))).digest('hex');
  const savedText = sceneId => {
    const parsed = documentEnvelope.parseObservablePayload(readFileSync(scenePath(sceneId), 'utf8'));
    assert.equal(parsed.issue, null);
    return parsed.text;
  };
  const exactEvidence = (sceneId, entityId, quote, startOffset, endOffset, text) => {
    assert.equal(text.slice(startOffset, endOffset), quote);
    const term = { projectId, sceneId, entityId, termId: 'entity-name:' + entityId,
      startOffset, endOffset, quoteHash: canonicalHash(quote) };
    const anchorId = 'atlas-anchor:' + canonicalHash({ ...term, sceneTextHash: canonicalHash(text) });
    const mentionId = 'atlas-mention:' + canonicalHash(term);
    const candidateId = 'atlas-candidate:' + canonicalHash({ analyzerId: 'BASIC_EXACT_TERM_V1', mentionId, anchorId });
    const observationId = 'atlas-observation:' + canonicalHash({ candidateId, evidenceAnchorId: anchorId, entityId, sceneId });
    return { anchorId, observationId };
  };
  const sceneIds = [a, b];
  const names = [entities[0][0], entities[1][0]];
  const texts = sceneIds.map(savedText);
  assert.deepEqual(texts, sceneTexts);
  const expected = [
    exactEvidence(a, names[0], 'Anna', 3, 7, texts[0]),
    exactEvidence(b, names[1], 'Boris', 6, 11, texts[1]),
  ];
  const checkCell = (cell, evidence) => {
    assert.ok(cell);
    assert.deepEqual([cell.appearanceCount, cell.hasEvidence, cell.observationIds, cell.evidenceAnchorIds], evidence
      ? [1, true, [evidence.observationId], [evidence.anchorId]] : [0, false, [], []]);
  };
  const first = await measure();
  const matrix = first.output.atlasMatrices;
  assert.deepEqual([first.output.ok, first.output.analyticsScheduler.mode, matrix?.state], [true, 'completed', 'ready']);
  assert.deepEqual(omitted(matrix), [0, 0, 0, 0]);
  const cells = cellsIn(matrix);
  assert.equal(cells.length, 4);
  for (const [i, entityId] of names.entries()) {
    for (const [j, sceneId] of sceneIds.entries()) {
      checkCell(cells.find(cell => cell.entityId === entityId && cell.sceneId === sceneId), i === j ? expected[i] : null);
    }
  }
  t.diagnostic('REGISTERED_MATRICES_INDEX ' + JSON.stringify({
    counts: first.counts, mode: first.output.analyticsScheduler.mode, omitted: omitted(matrix), sceneIds, expected,
  }));
  assert.deepEqual(first.counts, { deriveAtlasMentionIndex: 1, buildAtlasMentionIndex: 1, deriveAtlasObservationAggregate: 1 });
  const repeated = await measure();
  assert.deepEqual([repeated.output.analyticsScheduler.mode, repeated.output.analyticsScheduler.jobId, repeated.output.atlasMatrices],
    ['retained', first.output.analyticsScheduler.jobId, matrix]);
  assert.deepEqual(repeated.counts, { deriveAtlasMentionIndex: 0, buildAtlasMentionIndex: 0, deriveAtlasObservationAggregate: 0 });

  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  async function physical(sceneId) {
    const file = scenePath(sceneId);
    const marker = projectTransaction.commitPathFor(file);
    const wp201 = await projectTransaction.readVerifiedProjectTransaction({
      manifestPath, scenePath: file, verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }),
    });
    const bytes = readFileSync(file);
    assert.equal(wp201.sceneDigest, sha(bytes));
    return { file, sceneSHA256: sha(bytes), markerSHA256: sha(readFileSync(marker)), wp201 };
  }
  async function sceneHash(sceneId, expectedText) {
    const plainText = savedText(sceneId);
    assert.equal(plainText, expectedText);
    const digest = hashCanonicalValue(plainText);
    assert.equal(digest, canonicalHash(plainText));
    const reply = await workspaceQuery(host, queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId, nodeId: sceneId });
    assert.deepEqual([reply.ok, reply.atlasCurrentScene?.sceneId, reply.atlasCurrentScene?.summary?.sceneTextHash], [true, sceneId, digest]);
    return digest;
  }
  const fragment = sceneTextHash => ({ kind: 'FRAGMENT', sceneId: a, sceneTextHash, startOffset: 3, endOffset: 7 });
  const scoped = sourceScope => matrices({ sourceScope });
  const assertFragment = (reply, sourceScope, evidence) => {
    const value = reply.atlasMatrices;
    assert.deepEqual([reply.ok, value?.state, value?.sourceScope], [true, 'ready', sourceScope]);
    assert.deepEqual(value.entitySceneMatrix.columns.map(column => column.sceneId), [a]);
    assert.deepEqual(omitted(value), [0, 0, 0, 0]);
    const contributing = cellsIn(value).filter(cell => cell.appearanceCount);
    assert.deepEqual(contributing.map(cell => [cell.entityId, cell.sceneId]), [[names[0], a]]);
    checkCell(contributing[0], evidence);
  };
  const before = await Promise.all(sceneIds.map(physical));
  const oldScope = fragment(await sceneHash(a, texts[0]));
  const oldReady = await scoped(oldScope);
  assertFragment(oldReady, oldScope, expected[0]);
  const editedText = '🧭 Anna crossed the bridge. Latxr.';
  const savedA = await save(a, editedText);
  const after = await Promise.all(sceneIds.map(physical));
  assert.deepEqual(after[1], before[1]);
  assert.equal(after[0].file, before[0].file);
  assert.notEqual(after[0].sceneSHA256, before[0].sceneSHA256);
  assert.notEqual(after[0].markerSHA256, before[0].markerSHA256);
  assert.notEqual(savedA.transactionId, before[0].wp201.transactionId);
  assert.equal(savedA.revision, host.editor.generation);
  assert.deepEqual(after[0].wp201, savedA);

  const newScope = fragment(await sceneHash(a, editedText));
  assert.notEqual(oldScope.sceneTextHash, newScope.sceneTextHash);
  const refused = await scoped(oldScope);
  const fallback = refused.atlasMatrices;
  assert.deepEqual([refused.ok, fallback?.state, fallback?.unavailableReason, fallback?.error?.code,
    fallback?.entitySceneMatrix?.rows, fallback?.relationMatrix?.rows],
  [true, 'unavailable', 'ATLAS_MATRICES_SCOPE_SOURCE_CHANGED', 'E_ATLAS_MATRICES_SCOPE_SOURCE_CHANGED', [], []]);
  const next = await scoped(newScope);
  const newEvidence = exactEvidence(a, names[0], 'Anna', 3, 7, editedText);
  assertFragment(next, newScope, newEvidence);
  const [oldRequest, refusedRequest, nextRequest] = requests.slice(-3);
  assert.notEqual(oldRequest.key, refusedRequest.key);
  assert.notEqual(oldRequest.revision, refusedRequest.revision);
  assert.equal(refusedRequest.revision, nextRequest.revision);
  assert.notEqual(refusedRequest.key, nextRequest.key);
  assert.notEqual(refused.analyticsScheduler.jobId, next.analyticsScheduler.jobId);
  assert.deepEqual(await Promise.all(sceneIds.map(physical)), after);
  t.diagnostic('REGISTERED_MATRICES_SCOPE ' + JSON.stringify({
    retained: repeated.counts, oldScope, newScope, oldRequest, refusedRequest, nextRequest,
    refusal: { state: fallback.state, reason: fallback.unavailableReason, code: fallback.error.code },
    savedGeneration: savedA.revision, before, after, freshEvidence: newEvidence,
  }));
});

test('registered Overview computes both Temporal parity operands once per fresh saved revision', async t => {
  const calls = [];
  const book = await openSavedOverviewBook(t, 'Overview Temporal parity', undefined, {
    sceneTexts: ['Anna met Mira.', 'Boris met Mira.'],
    entities: [['parity-anna', 'Anna'], ['parity-boris', 'Boris'], ['parity-mira', 'Mira']],
    observeOverview(derive, input, readIndex) {
      const result = derive(input, readIndex);
      calls.push({ input, result });
      return result;
    },
  });
  const measure = () => countDerivedCalls(book.overview, [
    'deriveAtlasTemporalContinuity.mjs',
    'buildAtlasTemporalContinuityFromObservationAggregate',
    'buildAtlasTemporalContinuityIncrementally',
    'buildTemporalModelFromPackets',
  ], ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']);

  const before = await measure();
  const retained = await measure();
  await book.save(book.first, 'Anxa met Mira.');
  const after = await measure();

  assert.deepEqual([before, retained, after].map(({ output }) => [output.ok, output.analyticsScheduler.mode]),
    [[true, 'completed'], [true, 'retained'], [true, 'completed']]);
  assert.equal(retained.output.analyticsScheduler.jobId, before.output.analyticsScheduler.jobId);
  assert.notEqual(after.output.analyticsScheduler.jobId, before.output.analyticsScheduler.jobId);
  assert.notEqual(after.output.analyticsScheduler.sourceRevision, before.output.analyticsScheduler.sourceRevision);
  assert.deepEqual(retained.output.atlasOverview, before.output.atlasOverview);
  assert.equal(calls.length, 2);
  for (const [index, completed] of [before, after].entries()) {
    const { input, result } = calls[index];
    const project = input.coreState.data.projects[book.projectId];
    assert.deepEqual(project.sceneOrder, [book.first, book.second]);
    assert.deepEqual(result.value, completed.output.atlasOverview);
  }
  assert.notEqual(after.output.atlasOverview.summary.invalidationKey, before.output.atlasOverview.summary.invalidationKey);
  assert.deepEqual([before, after].map(({ output }) => output.atlasOverview.summary.activeObservationCount), [4, 3]);
  const counts = [before.counts, retained.counts, after.counts];
  t.diagnostic('REGISTERED_TEMPORAL_PARITY ' + JSON.stringify({
    counts, projectId: book.projectId,
    sourceRevisions: [before, retained, after].map(({ output }) => output.analyticsScheduler.sourceRevision),
    overviewHashes: [before, retained, after].map(({ output }) => output.atlasOverview.summary.overviewHash),
  }));
  assert.deepEqual(counts, [2, 0, 2].map(models => ({
    buildAtlasTemporalContinuityFromObservationAggregate: models / 2,
    buildAtlasTemporalContinuityIncrementally: models / 2,
    buildTemporalModelFromPackets: models,
    deriveAtlasObservationAggregate: models / 2,
  })));
});

test('Overview computes one Temporal model family while keeping a fresh complete projection', async t => {
  const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const fixture = timelineWireFixture(overviewBook(ids), ids);
  const capabilities = { atlasOverview: true, atlasObservationAggregate: true, atlasTemporalContinuity: true, atlasLocalGraph: true };
  const measure = () => countDerivedCalls(fixture.overview,
    ['deriveAtlasTemporalContinuity.mjs', 'deriveAtlasTemporalContinuity', 'buildTemporalModelFromPackets'],
    ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']);
  async function check(observations) {
    const { output, counts } = await measure();
    assert.equal(output.ok, true, JSON.stringify(output.error));
    assert.equal(output.analyticsScheduler.mode, 'completed');
    assert.equal(output.atlasOverview.summary.observationCount, observations);
    const input = {
      coreState: fixture.snapshot().coreState, params: { projectId, languageCode: '' },
      capabilitySnapshot: { platformId: 'node', capabilities },
    };
    const temporal = deriveAtlasTemporalContinuity(input);
    const graph = deriveAtlasLocalGraph({ ...input, params: { ...input.params, limits: { maxNodes: 96, maxEdges: 192 } } });
    assert.equal(temporal.value.parityProof.matches, true);
    assert.deepEqual(output.atlasOverview.evidence.sourceHashes, {
      aggregateHash: temporal.value.summary.aggregateHash, temporalHash: temporal.value.summary.temporalHash,
      graphHash: graph.value.summary.graphHash,
    });
    t.diagnostic('OVERVIEW_AGGREGATE_CALLS ' + JSON.stringify({
      observations, counts, mode: output.analyticsScheduler.mode, sourceHashes: output.atlasOverview.evidence.sourceHashes,
    }));
    assert.deepEqual(counts, { deriveAtlasTemporalContinuity: 1, buildTemporalModelFromPackets: 2, deriveAtlasObservationAggregate: 1 });
    return output;
  }
  fixture.bytes.set(ids[0], Buffer.from('Лена.'));
  const first = await check(1);
  const repeated = await measure();
  assert.equal(repeated.output.analyticsScheduler.mode, 'retained');
  assert.equal(repeated.output.analyticsScheduler.jobId, first.analyticsScheduler.jobId);
  assert.deepEqual(repeated.output.atlasOverview, first.atlasOverview);
  assert.deepEqual(repeated.counts, { deriveAtlasTemporalContinuity: 0, buildTemporalModelFromPackets: 0, deriveAtlasObservationAggregate: 0 });
  fixture.bytes.set(ids[1], Buffer.from('Лена.'));
  const changed = await check(2);
  assert.notEqual(changed.atlasOverview.summary.invalidationKey, first.atlasOverview.summary.invalidationKey);
  assert.notEqual(changed.atlasOverview.evidence.sourceHashes.temporalHash, first.atlasOverview.evidence.sourceHashes.temporalHash);
});

test('Temporal hashes each cooccurrence pair once per model and preserves its exact evidence', async t => {
  const ids = sceneIds.slice(0, 3);
  const [a, b, c] = ids;
  let coreState = authoredState([ordinal(0), ordinal(1), ordinal(2)], [], ids);
  const project = coreState.data.projects[projectId];
  const texts = ['🧭 Anna met Mira. Anna returned.', 'Anna spoke to Mira. Anna waited.', 'Boris.'];
  for (const [index, id] of ids.entries()) project.scenes[id].text = texts[index];
  project.atlas.entities = Object.fromEntries([
    ['anna-east', 'Anna'], ['anna-west', 'Anna'], ['mira', 'Mira'], ['boris', 'Boris'],
  ].map(([id, name]) => [id, { id, entityKind: 'character', name, aliases: {} }]));
  const input = {
    coreState, params: { projectId }, capabilitySnapshot: { platformId: 'node' },
  };
  const initial = deriveAtlasObservationAggregate(input);
  assert.equal(initial.ok, true, JSON.stringify(initial.error));
  const witness = initial.value.observations.find(row =>
    row.sceneId === a && row.entityId === 'anna-east' && row.startOffset === 3);
  assert.ok(witness);
  assert.equal(witness.endOffset, 7);
  const suppressed = applyCoreSequence(coreState, [{
    type: CORE_COMMAND_IDS.ATLAS_OBSERVATION_SUPPRESS,
    payload: {
      projectId, sceneId: a, entityId: witness.entityId, observationId: witness.observationId,
      mentionId: witness.mentionId, evidenceAnchor: witness.evidenceAnchor, reason: 'Wrong Anna at this occurrence',
    },
  }]);
  assert.equal(suppressed.ok, true, JSON.stringify(suppressed.error));
  coreState = suppressed.state;
  const query = { ...input, coreState };
  const aggregate = deriveAtlasObservationAggregate(query);
  assert.equal(aggregate.ok, true, JSON.stringify(aggregate.error));
  assert.deepEqual(aggregate.value.observations.filter(row => row.suppressionState === 'SUPPRESSED')
    .map(row => row.evidenceAnchorId), [witness.evidenceAnchorId]);

  // Keep the real builders and observe each model at its named entry point.
  const sourceUrl = new URL('../../src/derived/atlas/deriveAtlasTemporalContinuity.mjs', import.meta.url);
  const source = readFileSync(sourceUrl, 'utf8');
  const hashImport = 'deriveView, hashCanonicalValue }';
  assert.equal(source.split(hashImport).length, 2);
  let observedSource = source.replace(hashImport, 'deriveView, hashCanonicalValue as stockHash }')
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_match, from, _quote, specifier) =>
      from + JSON.stringify(new URL(specifier, sourceUrl).href));
  for (const [branch, name] of [
    ['full', 'buildAtlasTemporalContinuityFromObservationAggregate'],
    ['incremental', 'buildAtlasTemporalContinuityIncrementally'],
  ]) {
    const entry = 'export function ' + name + '(';
    assert.equal(observedSource.split(entry).length, 2);
    observedSource = observedSource.replace(entry,
      'export function ' + name + '(input) { return traceModel(' + JSON.stringify(branch)
      + ', input, stock_' + name + '); }\nfunction stock_' + name + '(');
  }
  const leaf = 'function buildTemporalModelFromPackets(';
  assert.equal(observedSource.split(leaf).length, 2);
  observedSource = observedSource.replace(leaf, leaf + 'input) {\n'
    + '  modelCalls.at(-1).leaves.push(input);\n  return buildTemporalModelFromPacketsStock(input);\n'
    + '}\nfunction buildTemporalModelFromPacketsStock(');
  const observed = await import('data:text/javascript;base64,' + Buffer.from(observedSource + `
    export const pairOperands = [];
    export const modelCalls = [];
    export const parityControl = { prepareIncremental: input => input };
    function traceModel(branch, input, build) {
      const operand = branch === 'incremental' ? parityControl.prepareIncremental(input) : input;
      const call = { branch, input: operand, leaves: [] };
      modelCalls.push(call);
      call.result = build(operand);
      return call.result;
    }
    function hashCanonicalValue(value) {
      if (value && Object.hasOwn(value, 'leftEntityId') && Object.hasOwn(value, 'rightEntityId')
        && Object.keys(value).length === 2) pairOperands.push([value.leftEntityId, value.rightEntityId]);
      return stockHash(value);
    }
  `).toString('base64'));
  const { output, counts } = await countDerivedCalls(() => deriveAtlasTemporalContinuity(query),
    ['deriveAtlasTemporalContinuity.mjs', 'buildCooccurrences']);
  assert.equal(output.ok, true, JSON.stringify(output.error));
  assert.deepEqual(observed.deriveAtlasTemporalContinuity(query), output);
  assert.equal(counts.buildCooccurrences, 2);
  const { cooccurrences, entityAppearances, parityProof, summary } = output.value;
  assert.equal(parityProof.matches, true);
  assert.equal(parityProof.fullHash, summary.temporalHash);
  assert.equal(parityProof.incrementalHash, summary.temporalHash);
  const pair = { leftEntityId: 'anna-east', rightEntityId: 'anna-west' };
  const pairId = 'atlas-cooccurrence:' + hashCanonicalValue(pair);
  const annas = cooccurrences.find(row => row.pairId === pairId);
  assert.deepEqual([annas.leftEntityId, annas.rightEntityId], Object.values(pair));
  assert.deepEqual(annas.sceneRefs.map(row => row.sceneId), [a, b]);
  assert.deepEqual(annas.sceneRefs.map(row => row.evidenceAnchorIds.length), [3, 4]);
  for (const sceneRef of annas.sceneRefs) {
    const expected = aggregate.value.observations.filter(row =>
      row.sceneId === sceneRef.sceneId && row.suppressionState !== 'SUPPRESSED'
      && Object.values(pair).includes(row.entityId)).map(row => row.evidenceAnchorId).sort();
    assert.deepEqual([...sceneRef.evidenceAnchorIds].sort(), expected);
  }
  assert.deepEqual([...annas.evidenceAnchorIds].sort(), annas.sceneRefs.flatMap(row => row.evidenceAnchorIds).sort());
  assert.equal(cooccurrences.length, 3);
  assert.ok(cooccurrences.every(row => !row.sceneIds.includes(c) && !row.evidenceAnchorIds.includes(witness.evidenceAnchorId)));
  assert.deepEqual(entityAppearances.find(row => row.entityId === 'boris').appearances.map(row => row.sceneId), [c]);

  const oneModel = [['anna-east', 'anna-west'], ['anna-east', 'mira'], ['anna-west', 'mira']];
  t.diagnostic('TEMPORAL_COOCCURRENCE_PAIR_HASHES ' + JSON.stringify({
    models: counts.buildCooccurrences,
    calls: observed.pairOperands.length,
    temporalHash: summary.temporalHash,
    projectionSHA256: crypto.createHash('sha256').update(JSON.stringify(output)).digest('hex'),
  }));
  assert.deepEqual(observed.pairOperands, [...oneModel, ...oneModel]);

  const checkCalls = calls => {
    assert.deepEqual(calls.map(call => call.branch), ['full', 'incremental']);
    assert.equal(new Set(calls).size, 2);
    for (const call of calls) {
      assert.equal(call.leaves.length, 1, call.branch);
      assert.equal(call.leaves[0].aggregate, call.input.aggregate);
      assert.deepEqual(call.leaves[0].sceneOrder, call.input.sceneOrder);
      assert.deepEqual(call.leaves[0].scenePackets.map(packet => packet.sceneId), ids);
      assert.equal(call.leaves[0].invalidationKey, summary.invalidationKey);
    }
  };
  const calls = observed.modelCalls.splice(0);
  checkCalls(calls);
  const [full, incremental] = calls;
  assert.equal(full.input.aggregate, incremental.input.aggregate);
  assert.equal(full.input.sceneOrder, incremental.input.sceneOrder);
  const { parityProof: _proof, ...returnedModel } = output.value;
  assert.deepEqual(full.result, returnedModel);
  assert.deepEqual([parityProof.fullHash, parityProof.incrementalHash],
    [full.result.summary.temporalHash, incremental.result.summary.temporalHash]);
  const standalone = await countDerivedCalls(() => buildAtlasTemporalContinuityParityProof(full.input),
    ['deriveAtlasTemporalContinuity.mjs', 'buildAtlasTemporalContinuityFromObservationAggregate',
      'buildAtlasTemporalContinuityIncrementally', 'buildTemporalModelFromPackets']);
  assert.deepEqual(standalone.output, parityProof);
  assert.deepEqual(standalone.counts, {
    buildAtlasTemporalContinuityFromObservationAggregate: 1,
    buildAtlasTemporalContinuityIncrementally: 1,
    buildTemporalModelFromPackets: 2,
  });

  observed.parityControl.prepareIncremental = input => ({
    ...input,
    aggregate: { ...input.aggregate, observations: input.aggregate.observations.filter(row => row.sceneId !== c) },
  });
  const { parityProof: divergentProof, ...divergentModel } = observed.deriveAtlasTemporalContinuity(query).value;
  checkCalls(observed.modelCalls);
  const [divergentFull, divergentIncremental] = observed.modelCalls;
  assert.deepEqual(divergentModel, returnedModel);
  assert.deepEqual(divergentFull.result, returnedModel);
  assert.equal(divergentIncremental.input.aggregate.observations.length, divergentFull.input.aggregate.observations.length - 1);
  assert.notEqual(divergentIncremental.result.summary.temporalHash, full.result.summary.temporalHash);
  assert.deepEqual(divergentProof, {
    ...parityProof,
    incrementalHash: divergentIncremental.result.summary.temporalHash,
    matches: false,
  });
  t.diagnostic('TEMPORAL_PARITY_DIVERGENT ' + JSON.stringify(divergentProof));
});

test('Temporal preserves exact orientations and anchor order when legacy strings collate equally', async t => {
  const ids = sceneIds.slice(0, 2);
  const [a, b] = ids;
  const coreState = authoredState([ordinal(0), ordinal(1)], [], ids);
  const project = coreState.data.projects[projectId];
  project.scenes[a].text = 'Anna Boris Anna Anna.';
  project.scenes[b].text = 'Boris Anna.';
  const anna = 'e\u0301';
  const boris = '\u00e9';
  const early = 'a\u0301';
  const late = '\u00e1';
  assert.notEqual(anna, boris);
  assert.notEqual(early, late);
  assert.equal(anna.localeCompare(boris, 'en', { sensitivity: 'variant' }), 0);
  assert.equal(early.localeCompare(late, 'en', { sensitivity: 'variant' }), 0);
  project.atlas.entities = {
    [anna]: { id: anna, entityKind: 'character', name: 'Anna', aliases: {} },
    [boris]: { id: boris, entityKind: 'character', name: 'Boris', aliases: {} },
  };
  const query = { coreState, params: { projectId }, capabilitySnapshot: { platformId: 'node' } };
  const index = deriveAtlasMentionIndex(query);
  assert.equal(index.ok, true, JSON.stringify(index.error));
  const anchors = {
    [a]: { 0: 'root', 5: early, 11: late, 16: early },
    [b]: { 0: 'b-boris', 6: 'b-anna' },
  };
  assert.deepEqual(index.value.mentions.map(row => [row.sceneId, row.startOffset, row.entityId]), [
    [a, 0, anna], [a, 5, boris], [a, 11, anna], [a, 16, anna], [b, 0, boris], [b, 6, anna],
  ]);
  for (const mention of index.value.mentions) {
    mention.evidenceAnchor.anchorId = anchors[mention.sceneId][mention.startOffset];
  }
  const temporal = deriveAtlasTemporalContinuity(query, () => index);
  assert.equal(temporal.ok, true, JSON.stringify(temporal.error));
  const { cooccurrences, parityProof, summary } = temporal.value;
  const expected = [[anna, boris, a, [early, late, 'root']], [boris, anna, b, ['b-anna', 'b-boris']]];
  assert.deepEqual(cooccurrences.map(row => [row.leftEntityId, row.rightEntityId, row.sceneIds[0], row.evidenceAnchorIds]), expected);
  for (const [index, [leftEntityId, rightEntityId, sceneId, evidenceAnchorIds]] of expected.entries()) {
    const row = cooccurrences[index];
    assert.equal(row.pairId, 'atlas-cooccurrence:' + hashCanonicalValue({ leftEntityId, rightEntityId }));
    assert.deepEqual(row.sceneIds, [sceneId]);
    assert.deepEqual(row.sceneRefs, [{ sceneId, sceneOrdinal: index, evidenceAnchorIds }]);
  }
  assert.notEqual(cooccurrences[0].pairId, cooccurrences[1].pairId);
  assert.equal(parityProof.matches, true);
  assert.equal(parityProof.fullHash, summary.temporalHash);
  assert.equal(parityProof.incrementalHash, summary.temporalHash);
  assert.equal(crypto.createHash('sha256').update(JSON.stringify(temporal)).digest('hex'),
    'a1e181792a781a805329073fbfd1f1f4f743de2f51bdc3f53d0a951e3b79af94');

  const constructions = [];
  const comparisons = [];
  let inUniqueSorted = false;
  const observerKey = Symbol.for('yalken.test.temporal.uniqueSorted');
  globalThis[observerKey] = {
    Collator: function (...options) {
      constructions.push(options);
      const compare = new Intl.Collator(...options).compare;
      return {
        compare(left, right) {
          assert.equal(inUniqueSorted, true);
          const order = compare(left, right);
          comparisons.push([left, right, order]);
          return order;
        },
      };
    },
    uniqueSorted(run) {
      inUniqueSorted = true;
      try {
        return run();
      } finally {
        inUniqueSorted = false;
      }
    },
  };
  try {
    const sourceUrl = new URL('../../src/derived/atlas/deriveAtlasTemporalContinuity.mjs', import.meta.url);
    const entry = 'function uniqueSorted(values) {';
    const source = readFileSync(sourceUrl, 'utf8');
    assert.equal(source.split(entry).length, 2);
    const rebound = source.replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_match, from, _quote, specifier) =>
      from + JSON.stringify(new URL(specifier, sourceUrl).href))
      .replace(entry, entry + ' return observer.uniqueSorted(() => stockUniqueSorted(values)); }\n'
        + 'function stockUniqueSorted(values) {');
    const instrumented = "const observer = globalThis[Symbol.for('yalken.test.temporal.uniqueSorted')];\n"
      + 'const Intl = { Collator: observer.Collator };\n' + rebound;
    const observed = await import('data:text/javascript;base64,' + Buffer.from(instrumented).toString('base64'));
    assert.deepEqual(observed.deriveAtlasTemporalContinuity(query, () => index), temporal);
    assert.deepEqual(constructions, [['en', { sensitivity: 'variant' }]]);
    assert.ok(comparisons.some(([left, right, order]) => left === anna && right === boris && order === 0));
    assert.ok(comparisons.some(([left, right, order]) => left === boris && right === anna && order === 0));
    assert.ok(comparisons.some(([left, right, order]) => left === early && right === 'root' && order < 0));
    t.diagnostic('TEMPORAL_UNIQUE_SORT_COLLATOR ' + JSON.stringify({
      constructors: constructions.length, comparisons: comparisons.length,
    }));
  } finally {
    delete globalThis[observerKey];
  }

  t.diagnostic('TEMPORAL_COOCCURRENCE_LEGACY_ORDER ' + JSON.stringify({
    pairIds: cooccurrences.map(row => row.pairId),
    temporalHash: summary.temporalHash,
    projectionSHA256: crypto.createHash('sha256').update(JSON.stringify(temporal)).digest('hex'),
  }));
});

test('Entity Dossier shares only its matching Aggregate with Temporal', async () => {
  // Compare the entire projection, including the ledger and metadata, with a
  // standalone Temporal calculation. Both paths use the real projection builders.
  const url = new URL('../../src/derived/atlas/deriveAtlasEntityDossier.mjs', import.meta.url);
  const reference = readFileSync(url, 'utf8')
    .replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_, from, quote, specifier) =>
      from + JSON.stringify(new URL(specifier, url).href))
    .replace('import { deriveAtlasTemporalContinuity }', 'import { deriveAtlasTemporalContinuity as standalone }')
    + '\nfunction deriveAtlasTemporalContinuity(input) { return standalone(input); }';
  const full = await import('data:text/javascript;base64,' + Buffer.from(reference).toString('base64'));

  const ids = sceneIds.slice(0, 2);
  const book = overviewBook(ids);
  book.data.projects[projectId].atlas.entities = {
    anna: { id: 'anna', entityKind: 'character', name: 'Anna', aliases: {} },
    mira: { id: 'mira', entityKind: 'character', name: 'Mira', aliases: {} },
  };
  function query(first) {
    const coreState = structuredClone(book);
    const scenes = coreState.data.projects[projectId].scenes;
    for (const [index, text] of [first, 'Scene Anna.'].entries()) {
      scenes[ids[index]].text = text;
      scenes[ids[index]].sceneRevision = crypto.createHash('sha256').update(text).digest('hex');
    }
    return { coreState, params: { projectId, entityId: 'anna', limit: 8 }, capabilitySnapshot: { platformId: 'node' } };
  }
  const measure = call => countDerivedCalls(call,
    ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate'],
    ['deriveAtlasTemporalContinuity.mjs', 'deriveAtlasTemporalContinuity'],
    ['deriveAtlasMentionIndex.mjs', 'buildAtlasMentionIndex', 'deriveSceneShard']);
  async function check(input, passes, firstOffset) {
    const expected = await measure(() => full.deriveAtlasEntityDossier(input));
    assert.equal(expected.counts.deriveAtlasObservationAggregate, 2);
    const { output, counts } = await measure(() => deriveAtlasEntityDossier(input));
    assert.deepEqual(output, expected.output);
    assert.equal(output.ok, true, JSON.stringify(output.error));
    assert.equal(output.value.state, firstOffset === null ? 'empty' : 'ready');
    const rows = output.value.evidenceLedger.rows;
    const quotes = rows.map(row => [row.sceneId, row.entityId, row.quote, row.startOffset, row.endOffset, row.evidenceState]);
    assert.deepEqual(quotes.sort(([a], [b]) => a.localeCompare(b)), firstOffset === null ? [] : [
      [ids[0], 'anna', 'Anna', firstOffset, firstOffset + 4, 'CURRENT'],
      [ids[1], 'anna', 'Anna', 6, 10, 'CURRENT'],
    ]);
    assert.deepEqual(counts, {
      deriveAtlasObservationAggregate: passes, deriveAtlasTemporalContinuity: 1,
      buildAtlasMentionIndex: passes, deriveSceneShard: passes * ids.length,
    });
    return output;
  }

  const before = query('🧭 Anna walks.');
  const initial = await check(before, 1, 3);
  await check({ ...before, params: { ...before.params, entityId: 'mira' } }, 1, null);
  // An explicit language changes Aggregate params even when it matches the book.
  for (const languageCode of ['ru', 'en']) {
    await check({ ...before, params: { ...before.params, languageCode } }, 2, 3);
  }
  const after = query('🧭 walks Anna.');
  const changed = await check(after, 1, 9);
  assert.notEqual(changed.meta.coreStateHash, initial.meta.coreStateHash);
  const old = deriveAtlasObservationAggregate({ ...before, params: { projectId } });
  assert.equal(old.ok, true, JSON.stringify(old.error));
  const current = { ...after, params: { projectId } };
  const fallback = await measure(() => deriveAtlasTemporalContinuity(current, undefined, old));
  assert.deepEqual(fallback.output, deriveAtlasTemporalContinuity(current));
  assert.equal(fallback.output.value.summary.temporalHash, changed.value.evidence.sourceHashes.temporalHash);
  assert.equal(fallback.counts.deriveAtlasObservationAggregate, 1);
  assert.equal(fallback.counts.deriveSceneShard, ids.length);
});

test('Temporal only reuses a successful Overview Aggregate for the same input', async t => {
  const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const fixture = timelineWireFixture(overviewBook(ids), ids);
  fixture.bytes.set(ids[0], Buffer.from('Лена.'));
  const coreState = fixture.snapshot().coreState;
  const enabled = { atlasTemporalContinuity: true, atlasObservationAggregate: true };
  const input = {
    coreState, params: { projectId, languageCode: 'ru' }, capabilitySnapshot: { capabilities: enabled },
  };
  const aggregate = deriveAtlasObservationAggregate(input);
  assert.equal(aggregate.ok, true, JSON.stringify(aggregate.error));
  const original = JSON.stringify({ coreState, aggregate });
  const measure = (current, offered) => countDerivedCalls(() => deriveAtlasTemporalContinuity(current, undefined, offered),
    ['deriveAtlasObservationAggregate.mjs', 'deriveAtlasObservationAggregate']);
  const standalone = await measure(input);
  assert.equal(standalone.output.ok, true, JSON.stringify(standalone.output.error));
  assert.equal(standalone.counts.deriveAtlasObservationAggregate, 1);
  assert.equal(standalone.output.value.parityProof.matches, true);
  assert.equal(standalone.output.value.summary.aggregateHash, aggregate.value.summary.aggregateHash);
  const normalized = await measure({ ...input, params: { projectId: ` ${projectId} `, languageCode: ' ru ' } }, aggregate);
  assert.equal(normalized.counts.deriveAtlasObservationAggregate, 0);
  assert.deepEqual(normalized.output, standalone.output);

  const changedCore = structuredClone(coreState);
  changedCore.data.projects[projectId].scenes[ids[0]].text = 'Лена и Лена.';
  const foreignCore = structuredClone(coreState);
  foreignCore.data.projects['foreign-book'] = { ...foreignCore.data.projects[projectId], id: 'foreign-book' };
  const localFromBoth = deriveAtlasObservationAggregate({ ...input, coreState: foreignCore });
  assert.equal(localFromBoth.ok, true, JSON.stringify(localFromBoth.error));
  const mismatchCounts = {};
  for (const [label, current, offered] of [
    ['Core', { ...input, coreState: changedCore }, aggregate],
    ['project', { ...input, coreState: foreignCore, params: { ...input.params, projectId: 'foreign-book' } }, localFromBoth],
    ['language', { ...input, params: { ...input.params, languageCode: 'en' } }, aggregate],
    ['capability', { ...input, capabilitySnapshot: { platformId: 'node', capabilities: enabled } }, aggregate],
    ['view', input, { ...aggregate, meta: { ...aggregate.meta, viewId: 'other.derived.view' } }],
    ['failed', input, { ok: false, error: { code: 'UNAVAILABLE' }, meta: aggregate.meta }],
  ]) {
    const result = await measure(current, offered);
    mismatchCounts[label] = result.counts.deriveAtlasObservationAggregate;
    assert.equal(mismatchCounts[label], 1, label);
    const fallback = deriveAtlasTemporalContinuity(current);
    assert.equal(fallback.ok, true, JSON.stringify(fallback.error));
    assert.deepEqual(result.output, fallback, label);
  }
  for (const [capabilityId, reason, calls] of [
    ['atlasObservationAggregate', 'ATLAS_OBSERVATION_AGGREGATE_DISABLED', 1],
    ['atlasTemporalContinuity', 'ATLAS_TEMPORAL_CONTINUITY_DISABLED', 0],
  ]) {
    const current = { ...input, capabilitySnapshot: { capabilities: { ...enabled, [capabilityId]: false } } };
    const result = await measure(current, aggregate);
    mismatchCounts[capabilityId] = result.counts.deriveAtlasObservationAggregate;
    assert.equal(mismatchCounts[capabilityId], calls);
    assert.deepEqual(result.output, deriveAtlasTemporalContinuity(current));
    assert.deepEqual([result.output.ok, result.output.error.code, result.output.error.reason, Object.hasOwn(result.output, 'value')],
      [false, 'E_CAPABILITY_DISABLED_FOR_COMMAND', reason, false]);
  }
  assert.equal(JSON.stringify({ coreState, aggregate }), original);
  t.diagnostic('TEMPORAL_AGGREGATE_FALLBACK ' + JSON.stringify({
    standalone: standalone.counts.deriveAtlasObservationAggregate, matching: normalized.counts.deriveAtlasObservationAggregate, mismatchCounts,
  }));
});

test('LocalGraph preserves its limits and checks the scope of Overview Temporal reuse', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const fixture = timelineWireFixture(overviewBook(ids), ids);
  fixture.bytes.set(ids[0], Buffer.from('Лена и Мира.'));
  const coreState = fixture.snapshot().coreState;
  const project = coreState.data.projects[projectId];
  project.atlas.entities.mira = { entityId: 'mira', name: 'Мира', aliases: {} };
  const enabled = { atlasLocalGraph: true, atlasTemporalContinuity: true, atlasObservationAggregate: true };
  const input = {
    coreState, params: { projectId, languageCode: 'ru', limits: { maxNodes: 1, maxEdges: 1 } },
    capabilitySnapshot: { capabilities: enabled },
  };
  const temporal = deriveAtlasTemporalContinuity({ ...input, params: { projectId, languageCode: 'ru' } });
  assert.equal(temporal.ok, true, JSON.stringify(temporal.error));
  assert.equal(temporal.value.parityProof.matches, true);
  assert.equal(temporal.value.entityAppearances.length, 2);
  const measure = current => countDerivedCalls(() => deriveAtlasLocalGraph(current, undefined, temporal),
    ['deriveAtlasTemporalContinuity.mjs', 'deriveAtlasTemporalContinuity']);
  const standalone = deriveAtlasLocalGraph(input);
  assert.equal(standalone.ok, true, JSON.stringify(standalone.error));
  assert.equal(standalone.value.summary.nodeCount, 1);
  assert.equal(standalone.value.summary.sourceNodeCount, 2);

  const same = await measure({ ...input, params: { ...input.params, languageCode: ' ru ' } });
  assert.equal(same.counts.deriveAtlasTemporalContinuity, 0);
  assert.deepEqual(same.output, standalone);
  const roomy = { ...input, params: { ...input.params, limits: { maxNodes: 2, maxEdges: 1 } } };
  const expanded = await measure(roomy);
  assert.equal(expanded.counts.deriveAtlasTemporalContinuity, 0);
  assert.equal(expanded.output.value.summary.edgeCount, 1);
  assert.deepEqual(expanded.output, deriveAtlasLocalGraph(roomy));

  const newCore = structuredClone(coreState);
  newCore.data.projects[projectId].scenes[ids[0]].text = 'Лена.';
  const foreignCore = structuredClone(coreState);
  foreignCore.data.projects['foreign-book'] = { ...foreignCore.data.projects[projectId], id: 'foreign-book' };
  const foreignTemporal = deriveAtlasTemporalContinuity({
    coreState: foreignCore, params: { projectId, languageCode: 'ru' }, capabilitySnapshot: input.capabilitySnapshot,
  });
  assert.equal(foreignTemporal.ok, true);
  const foreignInput = { ...input, coreState: foreignCore, params: { ...input.params, projectId: 'foreign-book' } };
  const foreign = await countDerivedCalls(() => deriveAtlasLocalGraph(foreignInput, undefined, foreignTemporal),
    ['deriveAtlasTemporalContinuity.mjs', 'deriveAtlasTemporalContinuity']);
  assert.equal(foreign.counts.deriveAtlasTemporalContinuity, 1);
  assert.deepEqual(foreign.output, deriveAtlasLocalGraph(foreignInput));

  for (const changed of [{ ...input, coreState: newCore },
    { ...input, params: { ...input.params, languageCode: 'en' } },
    { ...input, capabilitySnapshot: { platformId: 'node', capabilities: enabled } }]) {
    const actual = await measure(changed);
    assert.equal(actual.counts.deriveAtlasTemporalContinuity, 1);
    const expected = deriveAtlasLocalGraph(changed);
    assert.equal(expected.ok, true, JSON.stringify(expected.error));
    assert.deepEqual(actual.output, expected);
    assert.notEqual(actual.output.meta.invalidationKey, standalone.meta.invalidationKey);
  }

  for (const [capabilityId, reason] of [['atlasTemporalContinuity', 'ATLAS_TEMPORAL_CONTINUITY_DISABLED'],
    ['atlasObservationAggregate', 'ATLAS_OBSERVATION_AGGREGATE_DISABLED'],
    ['atlasLocalGraph', 'ATLAS_LOCAL_GRAPH_DISABLED']]) {
    const disabled = { ...input, capabilitySnapshot: { capabilities: { ...enabled, [capabilityId]: false } } };
    const refusal = deriveAtlasLocalGraph(disabled);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.error.code, 'E_CAPABILITY_DISABLED_FOR_COMMAND');
    assert.equal(refusal.error.reason, reason);
    assert.equal(Object.hasOwn(refusal, 'value'), false);
    const offered = await measure(disabled);
    assert.deepEqual(offered.output, refusal);
    assert.equal(offered.counts.deriveAtlasTemporalContinuity, capabilityId === 'atlasLocalGraph' ? 0 : 1);
  }
});

test('Overview reuses only unchanged scenes of this book and clears on a new owner', async () => {
  const ids = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const fixture = timelineWireFixture(overviewBook(ids), ids);
  const check = async (count, observations) => {
    const actual = await countShardBuilds(fixture.overview);
    assert.equal(actual.output.analyticsScheduler.mode, 'completed');
    assert.equal(actual.output.atlasOverview.summary.observationCount, observations);
    assert.equal(actual.count, count);
  };
  fixture.bytes.set(ids[0], Buffer.from('Лена.'));
  await check(4, 1);
  fixture.bytes.set(ids[1], Buffer.from('Лена.'));
  await check(1, 2);
  const foreign = await fixture.invoke(queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId }, {});
  assert.equal(foreign.error.code, 'E_ATLAS_OVERVIEW_OWNER');
  fixture.bytes.set(ids[2], Buffer.from('Лена.'));
  const pause = fixture.pauseNextSnapshot();
  const pending = fixture.overview();
  await Promise.race([pause.entered, pending.then(result => assert.fail(JSON.stringify(result)))]);
  fixture.sender.mainFrame = { detached: false };
  pause.release();
  assert.equal((await pending).error.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
  assert.deepEqual(fixture.scheduler.inspect().activeJobs, []);
  await check(4, 3);
  fixture.bytes.set(ids[1], Buffer.from('other'));
  await check(1, 2);
});

test('MentionIndex prepares each eligible scene segment once and preserves the exact multilingual matches', async t => {
  const matcherUrl = new URL('../../src/shared/atlasMultilingualMatcher.cjs', import.meta.url);
  const a = 'tree-node-' + 'a'.repeat(32);
  const b = 'tree-node-' + 'b'.repeat(32);
  const textA = '🔹 I Cafe\u0301 i.';
  const textB = 'B Cafe\u0301.';
  const projectId = 'project-p16-folded-probe';
  const entityId = 'entity-i';
  const checksum = value => crypto.createHash('sha256').update(value).digest('hex');
  const digest = value => checksum(JSON.stringify(value));
  const measure = input => countDerivedCalls(() => deriveAtlasMentionIndex(input),
    ['deriveAtlasMentionIndex.mjs', 'deriveSceneShard'],
    [matcherUrl, 'buildFoldedIndex', 'collectAtlasMultilingualMatches', 'matchAtlasMultilingualTerm']);

  function fixture(languageCode, includeB, firstText = textA) {
    const entries = [[a, firstText], ...(includeB ? [[b, textB]] : [])];
    const scenes = Object.fromEntries(entries.map(([id,text])=>[id,{id,title:id,text,sceneRevision:'sha256:'+checksum(text)}]));
    const aliases = { 'cafe-project': { value: 'Café', scope: 'project' } };
    if (includeB) aliases['cafe-scene-b'] = { value: 'Café', scope: 'scene', sceneId: b };
    const atlas = { entities: { [entityId]: { id: entityId, entityKind: 'character', name: 'i', aliases } } };
    if (languageCode === 'tr') atlas.languageTags = {
      scenes: { [a]: { id: 'tag-scene-a-tr', scopeKind: 'scene', sceneId: a, languageCode } },
    };
    return {
      coreState: { version: 1, data: { lastCommandId: 0, projects: { [projectId]: {
        id: projectId, title: 'P16 folded index witness', sceneOrder: entries.map(([id]) => id), scenes, atlas,
      } } } },
      params: { projectId },
      capabilitySnapshot: { platformId: 'node' },
    };
  }

  // Full result digests captured from the protected MentionIndex before the preparation change.
  const cases = [
    ['und', false, '60df974abf2771d248df033175315b1cad31eec5ea0adcdfc6e7b1b57046d926'],
    ['tr', false, 'dc542b75cfbf63b6de064b430e872f9e47424a24dee075ccaba7bd69ccdfda5f'],
    ['und', true, '3cf716330a9a5d8cf9514b5e5b8c01cef0069e5c1938afffd186622a64fac3c4'],
    ['tr', true, 'f960375cb29fd6989cd645f3d6ac5a5570d3d21c1baf55f7d18531224ee17a3e'],
  ];
  const observed = [];
  for (const [language, includeB, protectedSHA256] of cases) {
    const { output, counts } = await measure(fixture(language, includeB));
    assert.equal(output.ok, true, JSON.stringify(output.error));
    assert.equal(digest(output), protectedSHA256);
    const aRows = output.value.mentions.filter(row => row.sceneId === a);
    assert.deepEqual(aRows.map(row => [row.startOffset, row.endOffset, row.aliasId]), [
      ...(language === 'und' ? [[3, 4, '']] : []), [5, 10, 'cafe-project'], [11, 12, ''],
    ]);
    assert.ok(aRows.every(row => row.languageRoute.languageCode === language
      && row.languageRoute.sourceTagId === (language === 'tr' ? 'tag-scene-a-tr' : '')));
    assert.deepEqual(output.value.mentions.filter(row => row.sceneId === b).map(row => row.aliasId),
      includeB ? ['cafe-project', 'cafe-scene-b'] : []);
    observed.push({
      language, includeB, fullIndexSHA256: protectedSHA256,
      folded: counts.buildFoldedIndex, searches: counts.matchAtlasMultilingualTerm || counts.collectAtlasMultilingualMatches,
      shards: counts.deriveSceneShard,
    });
  }
  t.diagnostic('FOLDED_SEGMENT_MENTION_INDEX ' + JSON.stringify(observed));
  assert.deepEqual(observed.map(row => [row.folded, row.searches, row.shards]),
    [[1, 2, 1], [1, 2, 1], [2, 5, 2], [2, 5, 2]]);

  // Observe the actual map construction and compare the raw verdicts to the protected fixture.
  const matcherSource = readFileSync(matcherUrl, 'utf8');
  const mapReturn = 'return { text, languageCode: normalizeLanguageCode(languageCode), foldedText, graphemes: foldedSegments };';
  assert.equal(matcherSource.split(mapReturn).length, 2);
  const observerPath = fileURLToPath(new URL('./atlas-folded-map-observer.cjs', import.meta.url));
  const observedMatcher = new Module(observerPath);
  observedMatcher.maps = [];
  observedMatcher._compile(matcherSource.replace(mapReturn,
    mapReturn.replace('return {', 'const result = {') + ' module.maps.push(result); return result;'), observerPath);
  const { collectAtlasMultilingualMatches, countAtlasMultilingualMatches, prepareAtlasMultilingualMatcher } = observedMatcher.exports;
  for (const [sourceText, languageCode, needles, mapHash, searchHash] of [
    [textA, 'und', ['i','Café'], '71fcf2f860c8d32495b79f123db61506ec17db51e112a81cc96643643933e2bc',
      'f98223c3ad3bbe3e55179d33a3bb9a561220babc52042fa4e0c19a6708cd438e'],
    [textA, 'tr', ['i','Café'], '43ec82aa44f27005543a22ff2ebc883b633dfe6e34d8622ec3cbf8b3dbbf753e',
      '560325deb7c2c653dcfc95c211898dd42452f375e38d1e1e586883d5660fd5b0'],
    [textB, 'und', ['i','Café','Café'], 'caed8596e373f81758057d2570076a22d79ed925202ae3438dc2fa5f5ee1dc27',
      'ecfc2e30044ed249ed08f0e7105d52ee31ac0621a917cadc8a4816f187d13f51'],
  ]) {
    const inputs = needles.map(needle => ({ sourceText, needle, languageCode }));
    const baseline = inputs.map(input => ({ input, answer: collectAtlasMultilingualMatches(input) }));
    const rawMaps = observedMatcher.maps.splice(0);
    assert.equal(rawMaps.length, needles.length);
    assert.ok(rawMaps.every(map => digest(map) === mapHash));
    if (sourceText === textA) {
      const accent = rawMaps[0].graphemes.find(segment => segment.text === 'e\u0301');
      assert.deepEqual([accent.utf16Start, accent.utf16End, accent.foldedStart, accent.foldedEnd], [8, 10, 8, 9]);
    }
    assert.equal(digest(baseline), searchHash);
    const search = prepareAtlasMultilingualMatcher({ sourceText, languageCode });
    assert.deepEqual(observedMatcher.maps, []);
    assert.deepEqual(search(''), collectAtlasMultilingualMatches({ sourceText, needle: '', languageCode }));
    assert.deepEqual(observedMatcher.maps, []);
    const prepared = inputs.map(input => ({ input, answer: search(input.needle) }));
    assert.deepEqual(prepared, baseline);
    assert.deepEqual(observedMatcher.maps.splice(0), [rawMaps[0]]);
  }

  const replaceInput = { sourceText: textA, needle: 'i', languageCode: 'und' };
  assert.equal(textA.slice(11, 12), 'i');
  assert.equal(countAtlasMultilingualMatches(replaceInput), 2);

  const rangeProjectId = 'project-p16-folded-language-ranges';
  const id = 'tree-node-' + 'e'.repeat(32);
  const text = '🧭 I i I\u0307 '.repeat(2);
  const ranged = {
    coreState: { version: 1, data: { lastCommandId: 0, projects: { [rangeProjectId]: {
      id: rangeProjectId, title: 'Folded range isolation', sceneOrder: [id],
      scenes: { [id]: { id, title: id, text, sceneRevision: 'sha256:' + checksum(text) } },
      atlas: {
        entities: {
          dotted: { id: 'dotted', entityKind: 'character', name: 'i', aliases: {} },
          dotless: { id: 'dotless', entityKind: 'character', name: 'ı', aliases: {} },
        },
        languageTags: { ranges: {
          en: { id: 'range-en', scopeKind: 'range', sceneId: id, startOffset: 0, endOffset: 10, languageCode: 'en' },
          tr: { id: 'range-tr', scopeKind: 'range', sceneId: id, startOffset: 10, endOffset: 20, languageCode: 'tr' },
        } },
      },
    } } } },
    params: { projectId: rangeProjectId },
    capabilitySnapshot: { platformId: 'node' },
  };
  const segmented = await measure(ranged);
  assert.equal(segmented.output.ok, true);
  const rows = segmented.output.value.mentions;
  const matches = rows.map(row => [
    row.entityId, row.startOffset, row.endOffset, row.matchedText, row.languageRoute.languageCode, row.languageRoute.sourceTagId,
  ]);
  assert.deepEqual(matches, [
    ['dotted', 3, 4, 'I', 'en', 'range-en'], ['dotted', 5, 6, 'i', 'en', 'range-en'],
    ['dotless', 13, 14, 'I', 'tr', 'range-tr'], ['dotted', 15, 16, 'i', 'tr', 'range-tr'],
    ['dotted', 17, 19, 'I\u0307', 'tr', 'range-tr'],
  ]);
  const [leftI, rightI] = [rows[1], rows[3]];
  assert.equal(leftI.evidenceAnchor.quoteHash, rightI.evidenceAnchor.quoteHash);
  assert.notEqual(leftI.mentionId, rightI.mentionId);
  assert.notEqual(leftI.evidenceAnchor.anchorId, rightI.evidenceAnchor.anchorId);
  const fullIndexSHA256 = digest(segmented.output);
  assert.equal(fullIndexSHA256, '903ffcbf87abc70e8167ec471cd76e35c3da036b83a389a059ee60d582a3853a');
  assert.deepEqual([segmented.counts.buildFoldedIndex, segmented.counts.matchAtlasMultilingualTerm], [2, 4]);
  t.diagnostic('FOLDED_SEGMENT_LANGUAGE_RANGES ' + JSON.stringify({
    matches, fullIndexSHA256, folded: segmented.counts.buildFoldedIndex, searches: segmented.counts.matchAtlasMultilingualTerm,
  }));
});

test('Overview binds reuse to full language provenance, the dictionary, merges and capability', async () => {
  const coreState = overviewBook(sceneIds);
  const project = coreState.data.projects[projectId];
  const atlas = project.atlas;
  project.scenes[sceneIds[0]].text = 'Лена';
  project.scenes[sceneIds[1]].text = 'Вот Лена';
  const input = { coreState, params: { projectId }, capabilitySnapshot: {} };
  const begin = createOverviewIndexSession();
  async function check(count) {
    const job = begin();
    const actual = await countShardBuilds(() => job.read(input));
    const full = deriveAtlasMentionIndex(input);
    assert.equal(full.ok, true);
    assert.deepEqual(actual.output, full);
    assert.equal(actual.count, count);
    job.commit();
    return full.value;
  }
  const first = await check(4);
  const tag = { id: 'tag-a-ru', sceneId: sceneIds[0], languageCode: 'ru', scopeKind: 'scene' };
  atlas.languageTags = { scenes: { [tag.sceneId]: tag } };
  const tagged = await check(1);
  assert.deepEqual(first.sceneShards, tagged.sceneShards);
  assert.equal(first.mentions[0].languageRoute.sourceKind, 'project-default');
  assert.equal(tagged.mentions[0].languageRoute.sourceKind, 'author-scene');
  assert.equal(tagged.mentions[0].languageRoute.sourceTagId, tag.id);
  assert.deepEqual(first.mentions[0].evidenceAnchor, tagged.mentions[0].evidenceAnchor);
  assert.deepEqual(first.mentions[1], tagged.mentions[1]);
  assert.notEqual(first.meta.indexHash, tagged.meta.indexHash);
  atlas.entities.target = { name: 'Елена', entityId: 'target', aliases: {} };
  atlas.entities.target.aliases.alt = { value: 'Вот', scope: 'scene', sceneId: sceneIds[1] };
  assert.equal((await check(4)).mentions.length, 3);
  Object.assign(atlas.entities.lena, { mergeState: 'MERGED', mergedIntoEntityId: 'target' });
  assert.equal((await check(4)).mentions[0].entityId, 'target');
  input.capabilitySnapshot = { capabilities: { 'atlas.mentionIndex': false } };
  assert.equal(begin().read(input).error.reason, 'ATLAS_MENTION_INDEX_DISABLED');
  input.capabilitySnapshot = { capabilities: { 'atlas.mentionIndex': true } };
  await check(4);
  await check(0);
  // Overflow drops the retained set without truncating the answer.
  for (let i = 4; i < 513; i++) project.scenes['extra-' + i] = { text: '' };
  assert.equal((await check(513)).sceneShards.length, 513);
  for (let i = 4; i < 513; i++) delete project.scenes['extra-' + i];
  await check(4);
});

test('Overview discards a snapshot when a neighboring scene changes before publication', async () => {
  const wireIds = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const state = authoredState(dates.map(date => calendarDate(date)), undefined, wireIds);
  const fixture = timelineWireFixture(state, wireIds);
  const first = await fixture.overview();
  fixture.bytes.set(wireIds[1], Buffer.from('Edited scene'));
  const gate = fixture.pauseNextSnapshot();
  const pending = fixture.overview();
  await Promise.race([gate.entered, pending.then(result => assert.fail(JSON.stringify(result)))]);
  fixture.bytes.set(wireIds[2], Buffer.from('External change'));
  gate.release();
  const stale = await pending;
  assert.equal(stale.error.code, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED');
  assert.equal(Object.hasOwn(stale, 'atlasOverview'), false);
  assert.deepEqual(fixture.scheduler.inspect().retainedJobs, []);
  const fresh = await fixture.overview();
  assert.equal(fresh.analyticsScheduler.mode, 'completed');
  assert.notEqual(fresh.analyticsScheduler.sourceRevision, first.analyticsScheduler.sourceRevision);
  assert.equal((await fixture.overview()).analyticsScheduler.mode, 'retained');
});

test('Overview separates retained and coalesced jobs with different raw sources and identical decoded text', async () => {
  const id = 'tree-node-' + 'a'.repeat(32);
  const lena = { entityId: 'lena', name: 'Лена', entityKind: 'character', aliases: {} };
  const atlas = { entities: { lena }, decisions: {}, savedQueries: {} };
  const core = { version: 1, data: { projects: { [projectId]: { id: projectId, title: 'P16', atlas } } } };
  const before = Buffer.concat([Buffer.from('Лена. '), Buffer.from([0x80])]);
  const after = Buffer.concat([Buffer.from('Лена. '), Buffer.from([0x81])]);
  assert.notDeepEqual(before, after);
  assert.equal(before.toString('utf8'), after.toString('utf8'));
  const scheduler = schedulerModule.createAtlasAnalyticsScheduler();
  const admitted = Promise.withResolvers();
  let requests = 0;
  const fixture = timelineWireFixture(core, [id], {
    ...scheduler,
    schedule(input) {
      const result = scheduler.schedule(input);
      if (++requests === 2) admitted.resolve();
      return result;
    },
  });
  fixture.bytes.set(id, before);
  const gate = fixture.pauseNextSnapshot();
  const pending = fixture.overview();
  let latest, first;
  try {
    await Promise.race([gate.entered, pending.then(result => assert.fail(JSON.stringify(result)))]);
    first = scheduler.inspect().activeJobs[0].jobId;
    fixture.bytes.set(id, after);
    latest = fixture.overview();
    await Promise.race([admitted.promise, latest.then(result => assert.fail(JSON.stringify(result)))]);
    assert.equal(scheduler.inspect().counters.coalesced, 0);
  } finally {
    gate.release();
  }
  const [cancelled, current] = await Promise.all([pending, latest]);
  assert.equal(cancelled.error.code, 'E_ATLAS_ANALYTICS_JOB_CANCELLED');
  assert.equal(cancelled.error.details.jobId, first);
  assert.equal(Object.hasOwn(cancelled, 'atlasOverview'), false);
  assert.equal(current.analyticsScheduler.mode, 'completed');
  assert.notEqual(current.analyticsScheduler.jobId, first);
  assert.deepEqual(scheduler.inspect().activeJobs, []);
  assert.deepEqual(scheduler.inspect().retainedJobs.map(job => job.jobId), [current.analyticsScheduler.jobId]);
  const cold = timelineWireFixture(core, [id]);
  cold.bytes.set(id, after);
  assert.equal(current.atlasOverview.summary.activeObservationCount, 1);
  assert.deepEqual(current.atlasOverview, (await cold.overview()).atlasOverview);
  const warmed = timelineWireFixture(core, [id]);
  warmed.bytes.set(id, before);
  const a = await warmed.overview();
  const hit = await warmed.overview();
  assert.equal(hit.analyticsScheduler.mode, 'retained');
  assert.equal(hit.analyticsScheduler.jobId, a.analyticsScheduler.jobId);
  assert.deepEqual(hit.atlasOverview, a.atlasOverview);
  warmed.bytes.set(id, after);
  const b = await warmed.overview();
  assert.equal(b.analyticsScheduler.mode, 'completed');
  assert.notEqual(b.analyticsScheduler.jobId, a.analyticsScheduler.jobId);
  assert.notEqual(b.atlasOverview.summary.invalidationKey, a.atlasOverview.summary.invalidationKey);
  assert.deepEqual(b.atlasOverview, current.atlasOverview);
  const repeat = await fixture.overview();
  assert.equal(repeat.analyticsScheduler.mode, 'retained');
  assert.equal(repeat.analyticsScheduler.jobId, current.analyticsScheduler.jobId);
  assert.deepEqual(repeat.atlasOverview, current.atlasOverview);
});

test('Overview coalesces with the current job after a superseded final revision read', async () => {
  const wireIds = ['a', 'b', 'c', 'd'].map(hex => 'tree-node-' + hex.repeat(32));
  const state = authoredState(dates.map(date => calendarDate(date)), undefined, wireIds);
  const scheduler = schedulerModule.createAtlasAnalyticsScheduler();
  const first = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const replacement = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const publication = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const joined = Promise.withResolvers();
  let submissions = 0;
  const fixture = timelineWireFixture(state, wireIds, {
    ...scheduler,
    schedule(input) {
      const ordinal = ++submissions;
      const gate = [first, null, replacement][ordinal - 1];
      const result = scheduler.schedule({
        ...input,
        async getCurrentRevision() {
          const revision = await input.getCurrentRevision();
          if (gate) {
            gate.entered.resolve();
            await gate.release.promise;
          }
          return revision;
        },
      });
      if (ordinal === 4) joined.resolve();
      if (ordinal === 3) return result.then(async candidate => {
        publication.entered.resolve();
        await publication.release.promise;
        return candidate;
      });
      return result;
    },
  });
  const overview = limit => fixture.invoke(queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId, limit });
  const retainedIds = () => scheduler.inspect().retainedJobs.map(job => job.jobId);
  try {
    const firstReply = overview(5);
    await first.entered.promise;
    const firstId = scheduler.inspect().activeJobs[0].jobId;
    const other = await overview(3);
    assert.equal(other.analyticsScheduler.mode, 'completed');
    assert.deepEqual(other.atlasOverview.sceneCoverage.map(row => row.sceneId), wireIds.slice(0, 3));
    const otherId = other.analyticsScheduler.jobId;

    const replacementReply = overview(5);
    await replacement.entered.promise;
    const replacementId = scheduler.inspect().activeJobs[0].jobId;
    assert.equal(new Set([firstId, otherId, replacementId]).size, 3);
    first.release.resolve();
    const cancelled = await firstReply;
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.error.code, 'E_ATLAS_ANALYTICS_JOB_CANCELLED');
    assert.equal(cancelled.error.details.jobId, firstId);
    assert.equal(Object.hasOwn(cancelled, 'atlasOverview'), false);
    assert.deepEqual(retainedIds(), [otherId]);

    let repeatSettled = false;
    const repeatReply = overview(5).finally(() => { repeatSettled = true; });
    await joined.promise;
    assert.equal(scheduler.inspect().counters.coalesced, 1);
    assert.deepEqual(scheduler.inspect().activeJobs.map(job => job.jobId), [replacementId]);
    replacement.release.resolve();
    await publication.entered.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(repeatSettled, false);
    assert.deepEqual(retainedIds(), [otherId]);
    assert.deepEqual(scheduler.inspect().activeJobs.map(job => job.jobId), [replacementId]);
    publication.release.resolve();
    const [current, repeat] = await Promise.all([replacementReply, repeatReply]);
    assert.equal(current.analyticsScheduler.mode, 'completed');
    assert.equal(repeat.analyticsScheduler.mode, 'coalesced');
    assert.equal(repeat.analyticsScheduler.jobId, replacementId);
    assert.equal(current.analyticsScheduler.jobId, replacementId);
    assert.deepEqual(current.atlasOverview.sceneCoverage.map(row => row.sceneId), wireIds);
    assert.deepEqual(repeat.atlasOverview, current.atlasOverview);
    assert.deepEqual(retainedIds(), [otherId, replacementId]);
    assert.deepEqual(scheduler.inspect().activeJobs, []);
  } finally {
    first.release.resolve();
    replacement.release.resolve();
    publication.release.resolve();
  }
});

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
  const overviewPass = wireIds.map(id => [id, selector(id).sceneRevision]);
  assert.deepEqual(rawReads.splice(0), [...overviewPass, ...overviewPass], 'Overview checks all raw inputs twice');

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
  assert.deepEqual(bookAfterRaw.atlasTemporalLayout, book.atlasTemporalLayout);
  // Whole-book Timeline keeps its decoded cache. Overview carries the raw Core revision in its invalidation key.
  assert.equal(overviewAfterRaw.analyticsScheduler.mode, 'completed');
  assert.notEqual(overviewAfterRaw.analyticsScheduler.jobId, overview.analyticsScheduler.jobId);
  assert.equal(overviewAfterRaw.analyticsScheduler.sourceRevision, overview.analyticsScheduler.sourceRevision);
  const full = deriveAtlasOverview({
    coreState: fixture.snapshot().coreState, params: { projectId, limit: 5 },
    capabilitySnapshot: { platformId: 'node', capabilities: {
      atlasOverview: true, atlasObservationAggregate: true, atlasTemporalContinuity: true, atlasLocalGraph: true,
    } },
  });
  assert.equal(full.ok, true);
  assert.notEqual(full.value.summary.invalidationKey, overview.atlasOverview.summary.invalidationKey);
  assert.deepEqual(overviewAfterRaw.atlasOverview, full.value);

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
  const detached = { detached: true };
  const detachedBook = { projectId, explicitOpen: true, sceneLimit: 48, segmentLimit: 32, sliderValue: null };
  const queryId = queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_TEMPORAL_LAYOUT;
  const refusedBook = await fixture.invoke(queryId, detachedBook, detached);
  assert.deepEqual(refusedBook, { ok: false, error: { code: 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED' } });
  const selectedOutsideBook = await fixture.invoke(queryId, { ...detachedBook, sceneTimeSelection: selector(a) }, detached);
  assert.equal(selectedOutsideBook.atlasTemporalLayout.selectedSceneTime.date, dates[0]);
  checkUnknown(await fixture.invoke(queryId, { ...detachedBook, sceneTimeSelection: null }, detached));
  const unfamiliar = await fixture.invoke(queryId, { ...detachedBook, extra: true }, detached);
  assert.equal(unfamiliar.ok, true);
  assert.equal(Object.hasOwn(unfamiliar.atlasTemporalLayout, 'selectedSceneTime'), false);
  const closedBook = await fixture.invoke(queryId, { ...detachedBook, explicitOpen: false }, detached);
  assert.equal(closedBook.atlasTemporalLayout.unavailableReason, 'ATLAS_TEMPORAL_LAYOUT_EXPLICIT_OPEN_REQUIRED');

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

function timelineRenderer(fixture, sceneId) {
  const editor = readFileSync(new URL('../../src/renderer/editor.js', import.meta.url), 'utf8');
  const document = { activeElement: null };
  const walk = node => [node, ...node.children.flatMap(walk)];
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.style = { setProperty() {} };
      this.listeners = {};
    }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    replaceChildren(...children) { this.children = children; }
    set innerHTML(value) { assert.equal(value, ''); this.replaceChildren(); }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return name === 'tabindex' ? String(this.tabIndex) : this.attributes[name]; }
    addEventListener(name, listener) { this.listeners[name] = listener; }
    contains(node) { return walk(this).includes(node); }
    matches(selector) {
      const attribute = /^\[data-([a-z-]+)\]$/.exec(selector);
      return attribute && Object.hasOwn(this.dataset, attribute[1].replace(/-([a-z])/g, (_, char) => char.toUpperCase()));
    }
    closest(selector) { return this.matches(selector) ? this : null; }
    querySelectorAll(selector) { return this.children.flatMap(walk).filter(node => node.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { document.activeElement = this; }
  }
  class Input extends Element {}
  document.createElement = tag => tag === 'input' ? new Input(tag) : new Element(tag);
  const host = new Element('div');
  const draft = { storyDate: 'draft retained', rangeExpanded: true };
  const caret = [1, 1];
  const calls = [];
  const { ATLAS_TEMPORAL_LAYOUT: timelineId, ATLAS_RELATION_DOSSIER: dossierId } = queryRegistry.WORKSPACE_QUERY_IDS;
  let text = fixture.bytes.get(sceneId).toString('utf8');
  let pendingRefresh;
  let held;
  let alter;
  let dateBeforeFlowText;
  const dateNode = () => {
    const panel = host.querySelector('[data-atlas-temporal-scene-time]');
    return panel && !panel.hidden ? walk(panel).find(node => node.tag === 'time') : undefined;
  };
  const noop = () => {};
  const env = createContext({
    document, Element, HTMLElement: Element, HTMLInputElement: Input,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20' },
    currentProjectId: projectId, currentDocumentId: sceneId, currentDocumentKind: 'scene', currentRightTab: 'atlas',
    currentAtlasSurface: 'temporal', currentTreeContentPublicationId: 1,
    atlasPublicationEpoch: 0, atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    atlasContinuitySelectedPromisesPublication: null,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false, isTiptapMode: false, flowModeState: { active: false },
    flowModeOpenRequest: null,
    async runFlowOpenCommand() {
      const scenes = [...fixture.bytes].slice(0, 2).map(([id, bytes]) => ({
        nodeId: id, sceneId: id, title: id, kind: 'scene', content: bytes.toString('utf8'),
      }));
      return { ok: true, value: { scenes } };
    },
    dispatchUiCommand: () => assert.fail('clean Flow open must not save'),
    composeFlowDocument, composeFlowReadProjection,
    syncFlowViewModeButtons: noop, updateWordCount: noop, buildFlowModeM9KickoffStatus: noop,
    showEditorPanelFor: title => assert.equal(title, 'Непрерывно'),
    setPlainText(value) { dateBeforeFlowText = dateNode()?.textContent; text = value; },
    atlasTemporalLayoutHost: host, atlasTemporalLayoutShell: new Element('div'), atlasTemporalLayoutExplicitOpen: true,
    atlasTemporalLayoutKeyboardBound: false, atlasTemporalLayoutPublication: null,
    atlasTemporalLayoutState: { state: 'empty', projectId }, atlasTemporalSceneTimeBasis: null,
    ATLAS_TEMPORAL_LAYOUT_QUERY_ID: timelineId, ATLAS_RELATION_DOSSIER_QUERY_ID: dossierId,
    reviewSurfaceIsPlainObject: value => Boolean(value && typeof value === 'object' && !Array.isArray(value)),
    isAtlasSurfaceActive: surface => surface === env.currentAtlasSurface,
    hashCanonicalValue, getPlainText: () => text, composeDocumentContent: () => text,
    parseDocumentContent: value => ({ text: value }),
    applyAtlasResolvedSurfaceBinding: noop, appendAtlasOverviewMetric: noop,
    clearProjectSearchSaveFailureStatus: noop, resetOrdinarySavePresentation: noop, updateStatusText: noop,
    clearPeriodicBackupStatus: noop, invokeSaveLifecycleSignalBridge: noop, updateSaveStateText: noop,
    updatePerfHintText: noop, updateInspectorSnapshot: noop, syncVisibleAuthoringSurfacesSurface: noop,
    scheduleAutoSave: noop, clearAcknowledgedSaveStatuses: noop, loadTree: noop,
    refreshManuscriptNoteReferences: noop, refreshVisibleCommentProjection: noop,
    appendAtlasTemporalAuthorControls(parent) {
      const controls = new Element('details');
      controls.dataset.atlasTemporalAuthorControls = 'true';
      controls.open = true;
      const range = new Element('details');
      range.dataset.atlasTemporalRangeDetails = 'true';
      range.open = draft.rangeExpanded;
      controls.append(range);
      parent.append(controls);
      return controls;
    },
    async invokeWorkspaceQueryBridge(id, payload) {
      const request = structuredClone(payload);
      calls.push({ id, request });
      const gate = held?.id === id ? held : null;
      if (gate) held = undefined;
      const change = alter?.id === id ? alter : null;
      if (change) alter = undefined;
      const response = await fixture.invoke(id, request);
      if (gate) {
        gate.entered.resolve(response);
        await gate.release.promise;
      }
      return change ? change.apply(structuredClone(response)) : response;
    },
  });
  const names = ['invalidateAtlasPublications', 'captureAtlasPublication', 'beginAtlasQueryPublication', 'readAtlasQueryProjection',
    'normalizeAtlasAuthoredAssociations',
    'normalizeFlowSceneRefs', 'handleFlowModeOpenUiPath', 'clearFlowModeState',
    'normalizeAtlasTemporalLayout', 'renderAtlasTemporalLayoutState', 'refreshAtlasTemporalLayout', 'appendAtlasOverviewSection',
    'appendAtlasTemporalLayoutList', 'bindAtlasTemporalLayoutKeyboardNavigation', 'handleAtlasTemporalLayoutKeydown',
    'handleAtlasTemporalLayoutClick', 'handleAtlasTemporalLayoutInput', 'focusAtlasTemporalEvent', 'markAsModified'];
  const scoped = ['invalidateAtlasTemporalSceneTime', 'readAtlasTemporalSceneTimeBasis', 'getAtlasTemporalSceneTimeBasis',
    'appendAtlasTemporalSceneTime'];
  const sourceOf = name => {
    const start = editor.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
    if (start < 0 && scoped.includes(name)) return '';
    const end = editor.indexOf('\n}\n', start);
    assert.ok(start >= 0 && end > start, name);
    return editor.slice(start, end + 2);
  };
  const run = script => runInContext(script, env);
  run([...names, ...scoped].map(sourceOf).join('\n'));
  const refresh = env.refreshAtlasTemporalLayout;
  env.refreshAtlasTemporalLayout = (...args) => { pendingRefresh = refresh(...args); return pendingRefresh; };
  const ackStart = editor.indexOf('window.electronAPI.onSetDirty(');
  const ackEnd = editor.indexOf('\n  });', ackStart);
  assert.ok(ackStart >= 0 && ackEnd > ackStart);
  const acknowledge = run(editor.slice(ackStart + 'window.electronAPI.onSetDirty('.length, ackEnd + '\n  }'.length));
  return {
    calls,
    refresh: () => env.refreshAtlasTemporalLayout(),
    hold(id) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      held = { id, entered, release };
      return { entered: entered.promise, release: release.resolve };
    },
    alter(id, apply) { alter = { id, apply }; },
    select(nextId, kind = 'scene') {
      run('invalidateAtlasPublications(); clearFlowModeState()');
      env.currentDocumentId = nextId;
      env.currentDocumentKind = kind;
      env.currentTreeContentPublicationId += 1;
      text = fixture.bytes.get(nextId)?.toString('utf8') ?? 'Manuscript';
    },
    async enterFlow() {
      const selectionIdentity = () => [env.currentDocumentId, env.currentDocumentKind,
        env.currentTreeContentPublicationId, env.localEditGeneration, env.currentAtlasSurface];
      const before = selectionIdentity();
      await run('handleFlowModeOpenUiPath()');
      assert.equal(env.flowModeState.active, true);
      assert.equal(env.flowModeState.scenes.length, 2);
      assert.equal(text, env.flowModeState.projection.text);
      assert.deepEqual(selectionIdentity(), before, 'stock Flow adoption retains the scene identity and generation counters');
      return dateBeforeFlowText;
    },
    edit(value) { text = value; run('markAsModified()'); },
    acknowledge(generation) {
      pendingRefresh = undefined;
      acknowledge({ ack: { kind: 'SAVED', savedGeneration: generation } });
      return pendingRefresh;
    },
    authoring: () => ({ text, caret: [...caret], draft: { ...draft }, dirty: env.localDirty }),
    date: dateNode,
    status() {
      const panel = host.querySelector('[data-atlas-temporal-scene-time]');
      return panel && !panel.hidden ? walk(panel).map(node => node.textContent || '').join(' ') : '';
    },
    slider: () => host.querySelector('[data-atlas-temporal-slider]'),
    focused: () => document.activeElement,
    moveMarker() {
      const [first, second] = host.querySelectorAll('[data-atlas-temporal-event]');
      first.focus();
      host.listeners.keydown({ key: 'ArrowRight', target: first, preventDefault() {} });
      assert.equal(document.activeElement, second);
      assert.equal(second.tabIndex, 0);
    },
    slide(value) {
      const slider = host.querySelector('[data-atlas-temporal-slider]');
      slider.value = String(value);
      slider.focus();
      host.listeners.input({ target: slider });
      return pendingRefresh;
    },
    book(projectRow = row => row.dataset.atlasTemporalSceneId) {
      return walk(host).filter(node => node.dataset.atlasTemporalSceneId && !node.dataset.atlasTemporalEvent)
        .map(projectRow);
    },
  };
}

test('Atlas Timeline renders only the current saved scene date', async t => {
  const ids = Array.from({ length: 50 }, (_, index) => 'tree-node-' + (index + 1).toString(16).padStart(32, '0'));
  const [a, b, ...bookOnly] = ids;
  const state = authoredState([calendarDate(dates[0]), calendarDate(dates[1]), ...bookOnly.map(() => calendarDate(dates[3]))], undefined, ids);
  const before = hashCoreState(state);
  const fixture = timelineWireFixture(state, ids);
  const { ATLAS_TEMPORAL_LAYOUT: timelineId, ATLAS_RELATION_DOSSIER: dossierId } = queryRegistry.WORKSPACE_QUERY_IDS;
  const dossier = await fixture.invoke(dossierId, { projectId, limit: 1 });
  assert.equal(dossier.ok, true, JSON.stringify(dossier.error));
  const source = dossier.atlasRelationDossier.authoredAssociations;
  assert.deepEqual([source.projectId, source.state, source.total, source.rows.length], [projectId, 'empty', 0, 0]);
  assert.equal(source.sourceScenes.length, ids.length);
  function selector(id) {
    const row = source.sourceScenes.find(scene => scene.sceneId === id);
    assert.equal(row.sceneTextHash, hashCanonicalValue(fixture.bytes.get(id).toString('utf8')));
    const fromSource = { sceneId: id, manifestRevision: source.manifestRevision, sceneRevision: row.sceneRevision };
    assert.deepEqual(fromSource, fixture.selector(id));
    return fromSource;
  }
  const selectedRequest = { explicitOpen: true, sceneLimit: 48, segmentLimit: 32, sliderValue: null };
  const [basisA, basisB] = [selector(a), selector(b)];
  const direct = [];
  for (const sceneTimeSelection of [basisA, basisB]) {
    direct.push(await fixture.invoke(timelineId, { projectId, ...selectedRequest, sceneTimeSelection }));
  }
  for (const [index, response] of direct.entries()) {
    assert.equal(response.ok, true, JSON.stringify(response.error));
    const { selectedSceneTime, layoutPacket } = response.atlasTemporalLayout;
    assert.deepEqual([selectedSceneTime.state, selectedSceneTime.date, selectedSceneTime.projectRevisionId],
      ['ready', dates[index], source.projectRevisionId]);
    assert.deepEqual(layoutPacket.events.map(event => event.sceneId), bookOnly);
  }

  const ui = timelineRenderer(fixture, a);
  const recorded = () => ui.calls.filter(call => call.id === timelineId).at(-1).request;
  const title = () => ui.date()?.textContent;
  const hasScope = request => Object.hasOwn(request, 'sceneTimeSelection');
  const dossierCalls = () => ui.calls.filter(call => call.id === dossierId).length;
  await ui.refresh();
  assert.deepEqual(ui.book(), bookOnly, 'real BOOK DOM clips both A and B');
  assert.equal(ui.slider().min, String(direct[0].atlasTemporalLayout.timeSliderState.min));
  t.diagnostic(JSON.stringify({ knownDates: direct.map(reply => reply.atlasTemporalLayout.selectedSceneTime.date),
    actualSelector: recorded().sceneTimeSelection ?? null, bookRows: ui.book().length }));
  assert.equal(title(), dates[0], 'valid registered scene A date must reach the mounted Timeline DOM');
  assert.deepEqual(recorded().sceneTimeSelection, basisA);
  assert.equal(dossierCalls(), 1);
  assert.deepEqual(ui.authoring(), { text: fixture.bytes.get(a).toString('utf8'), caret: [1, 1],
    draft: { storyDate: 'draft retained', rangeExpanded: true }, dirty: false });

  ui.moveMarker();
  const originalSlider = ui.slider();
  const slideGate = ui.hold(timelineId);
  const slide = ui.slide(1_000_000);
  await slideGate.entered;
  assert.equal(ui.slider(), originalSlider, 'pending slider refresh keeps the focused DOM');
  assert.equal(ui.focused(), originalSlider);
  assert.equal(title(), undefined, 'the scoped date waits for raw admission while the slider retains focus');
  slideGate.release();
  await slide;
  assert.equal(ui.focused(), ui.slider(), 'focus returns only to the replacement slider');
  assert.equal(dossierCalls(), 1, 'same-current slider reuses the admitted basis');
  assert.equal(title(), dates[0]);

  ui.select(a);
  const delayedDossier = ui.hold(dossierId);
  const pendingDossier = ui.refresh();
  await delayedDossier.entered;
  assert.equal(title(), undefined);
  ui.select(b);
  await ui.refresh();
  assert.equal(title(), dates[1]);
  assert.deepEqual(recorded().sceneTimeSelection, basisB);
  const beforeLateDossier = ui.calls.length;
  delayedDossier.release();
  await pendingDossier;
  assert.equal(ui.calls.length, beforeLateDossier, 'late A basis cannot dispatch under B');
  assert.equal(title(), dates[1]);

  ui.select(a);
  const a1Gate = ui.hold(timelineId);
  const a1 = ui.refresh();
  await a1Gate.entered;
  ui.select(b);
  await ui.refresh();
  fixture.bytes.set(a, Buffer.from('A revision two with the same authored date'));
  ui.select(a);
  await ui.refresh();
  assert.notEqual(recorded().sceneTimeSelection.sceneRevision, basisA.sceneRevision);
  assert.deepEqual(recorded().sceneTimeSelection, fixture.selector(a));
  const a2Date = ui.date();
  a1Gate.release();
  await a1;
  assert.equal(ui.date(), a2Date, 'old A1 reply cannot replace current A2 even for the same date');
  assert.equal(title(), dates[0]);

  for (const patch of [{ projectId: 'foreign-project' }, { sceneId: b }, { projectRevisionId: 'sha256:' + 'b'.repeat(64) },
    { manifestRevision: 'sha256:' + 'c'.repeat(64) }, { sceneRevision: 'sha256:' + 'd'.repeat(64) }]) {
    ui.alter(timelineId, response => {
      Object.assign(response.atlasTemporalLayout.selectedSceneTime, patch);
      return response;
    });
    await ui.refresh();
    assert.equal(title(), undefined);
    assert.match(ui.status(), /unavailable/i);
    assert.deepEqual(ui.book(), bookOnly);
  }

  ui.select(a);
  const rawBefore = fixture.bytes.get(a);
  const basis = ui.hold(dossierId);
  const unknown = ui.refresh();
  await basis.entered;
  fixture.bytes.set(a, Buffer.from('Scene A changes during raw admission'));
  basis.release();
  await unknown;
  assert.equal(title(), undefined);
  assert.match(ui.status(), /unavailable/i);
  assert.deepEqual(ui.book(), bookOnly, 'typed UNKNOWN retains the real BOOK rows');
  fixture.bytes.set(a, rawBefore);

  const beforeStale = ui.calls.filter(call => call.id === timelineId).length;
  ui.alter(timelineId, () => ({ ok: false, error: { code: 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED' } }));
  await ui.refresh();
  assert.equal(title(), undefined);
  assert.equal(ui.calls.filter(call => call.id === timelineId).length, beforeStale + 1, 'generic stale error has no speculative BOOK retry');

  ui.select(a);
  await ui.refresh();
  const afterSave = 'A newly authored unsaved text';
  const beforeEdit = dossierCalls();
  ui.edit(afterSave);
  assert.equal(title(), undefined, 'dirty event clears the old scoped date synchronously');
  await ui.refresh();
  assert.equal(dossierCalls(), beforeEdit);
  assert.equal(hasScope(recorded()), false);
  assert.deepEqual(ui.book(), bookOnly);
  assert.equal(ui.acknowledge(1), undefined);
  assert.equal(ui.authoring().dirty, true);
  assert.equal(title(), undefined);
  fixture.bytes.set(a, Buffer.from(afterSave));
  await ui.acknowledge(2);
  assert.equal(title(), dates[0]);
  assert.equal(dossierCalls(), beforeEdit + 1);
  assert.deepEqual(recorded().sceneTimeSelection, fixture.selector(a));
  assert.deepEqual(ui.authoring(), { text: afterSave, caret: [1, 1],
    draft: { storyDate: 'draft retained', rangeExpanded: true }, dirty: false });

  const readyAtFlowMount = await ui.enterFlow();
  assert.equal(readyAtFlowMount, undefined, 'ordinary Flow adoption must clear the READY scene date before installing multi-scene text');
  assert.equal(title(), undefined);
  assert.deepEqual(ui.book(), bookOnly);

  ui.select(a);
  await ui.refresh();
  assert.equal(title(), dates[0], 'adopting an ordinary saved scene restores its own date');
  const heldSceneDate = ui.hold(timelineId);
  const pendingSceneDate = ui.refresh();
  const oldSceneReply = await heldSceneDate.entered;
  assert.equal(oldSceneReply.atlasTemporalLayout.selectedSceneTime.date, dates[0]);
  await ui.enterFlow();
  heldSceneDate.release();
  await pendingSceneDate;
  assert.equal(title(), undefined, 'in-flight single-scene READY cannot appear in Flow');
  assert.equal(ui.status(), '');
  const inFlow = dossierCalls();
  await ui.refresh();
  assert.equal(dossierCalls(), inFlow, 'Flow refresh makes no current-scene Dossier request');
  assert.equal(hasScope(recorded()), false);
  assert.deepEqual(ui.book(), bookOnly);
  ui.select(a);

  for (const failDossier of [() => { throw new Error('Dossier connection lost'); }, response => {
    response.atlasRelationDossier.authoredAssociations.sourceScenes = [];
    return response;
  }]) {
    ui.select(a);
    ui.alter(dossierId, failDossier);
    const beforeUnavailable = dossierCalls();
    await ui.refresh();
    assert.equal(title(), undefined);
    assert.match(ui.status(), /unavailable/i);
    assert.equal(hasScope(recorded()), false, 'unavailable source still sends the original BOOK request');
    assert.deepEqual(ui.book(), bookOnly);
    await ui.slide(1_000_000);
    assert.equal(dossierCalls(), beforeUnavailable + 1, 'a slider does not retry an unavailable source');
    assert.equal(hasScope(recorded()), false);
  }

  const beforeNoBasis = dossierCalls();
  ui.select('manuscript-view', 'manuscript');
  await ui.refresh();
  assert.equal(title(), undefined);
  assert.equal(ui.status(), '');
  assert.equal(dossierCalls(), beforeNoBasis);
  assert.equal(hasScope(recorded()), false);
  assert.deepEqual(ui.book(), bookOnly);
  assert.equal(hashCoreState(state), before, 'all query and UI observations leave authored state unchanged');
});

test('mounted BOOK Timeline keeps the fresh relation row after an old reply', async t => {
  const ids = ['a', 'b'].map(hex => 'tree-node-' + hex.repeat(32));
  const [a, b] = ids;
  const state = authoredState([calendarDate(dates[0]), calendarDate(dates[1])], undefined, ids);
  state.data.projects[projectId].atlas.entities = Object.fromEntries(['Anna', 'Boris', 'Mira'].map(name => {
    const entityId = name.toLowerCase();
    return [entityId, { entityId, name, aliases: {} }];
  }));
  const fixture = timelineWireFixture(state, ids);
  fixture.bytes.set(a, Buffer.from('Anna met Mira.'));
  fixture.bytes.set(b, Buffer.from('Boris met Mira.'));
  const ui = timelineRenderer(fixture, a);
  ui.select('manuscript-view', 'manuscript');
  const relationRows = () => ui.book(row => {
    const [meta, ...extra] = row.children.filter(node =>
      node.tag === 'span' && node.className === 'right-rail-atlas-matrix-list-row__meta');
    assert.ok(meta);
    assert.deepEqual(extra, []);
    const count = / · (\d+) segments$/u.exec(meta.textContent);
    assert.ok(count, meta.textContent);
    return [row.dataset.atlasTemporalSceneId, Number(count[1])];
  });
  const oldRows = [[a, 1], [b, 1]], newRows = [[a, 0], [b, 1]];
  await ui.refresh();
  assert.deepEqual(relationRows(), oldRows);
  const gate = ui.hold(queryRegistry.WORKSPACE_QUERY_IDS.ATLAS_TEMPORAL_LAYOUT);
  const pending = ui.refresh();
  let afterSecond;
  try {
    const reply = await Promise.race([gate.entered, pending.then(() => assert.fail('Old BOOK reply did not reach the Renderer gate'))]);
    assert.deepEqual(reply.atlasTemporalLayout.listParity.rows.map(row => [row.sceneId, row.relationSegmentCount]), oldRows);
    fixture.bytes.set(a, Buffer.from('Anxa met Mira.'));
    await ui.refresh();
    afterSecond = relationRows();
    assert.deepEqual(afterSecond, newRows);
  } finally { gate.release(); }
  await pending;
  assert.deepEqual(relationRows(), newRows);
  const requests = ui.calls.map(call => call.request);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => request.explicitOpen === true && request.sliderValue === null
    && !Object.hasOwn(request, 'sceneTimeSelection')));
  assert.ok(requests.every(request => JSON.stringify(request) === JSON.stringify(requests[0])));
  t.diagnostic('MOUNTED_TIMELINE_BOOK_SAVE_ORDER ' + JSON.stringify({ oldRows, afterSecond, afterRelease: relationRows(), requests }));
});

test('registered Overview bounds both manifest fences before publication', async t => {
  let active, scheduler;
  const { first, second, manifestPath, overview } = await openSavedOverviewBook(t, 'Overview manifest descriptor',
    async (input, stock) => {
      scheduler = stock;
      const result = await stock.schedule(input);
      if (active) {
        active.proposal = result.scheduler?.mode;
        active.phase = 'publication';
      }
      return result;
    });
  const original = readFileSync(manifestPath);
  const warm = await overview();
  assertOverviewCoverage(warm, [first, second], 2);
  const initial = scheduler.inspect();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsSync.constants;
  const boundFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

  const methods = ['lstatSync', 'openSync', 'fstatSync', 'readSync', 'closeSync', 'readFileSync'];
  const real = Object.fromEntries(methods.map(name => [name, fsSync[name]]));
  const isFence = file => active && file === manifestPath && /isOverviewManifestCurrent/u.test(new Error().stack);
  const fault = (row, value) => row.phase === active.faultPhase && active.fault === value;
  const rowForName = () => active.rows[active.phase];
  const descriptors = new Map();
  t.mock.method(fsSync, 'readFileSync', (file, options) => {
    if (isFence(file)) rowForName().namedReads++;
    return real.readFileSync(file, options);
  });
  t.mock.method(fsSync, 'lstatSync', (file, options) => {
    const stat = real.lstatSync(file, options);
    if (!isFence(file)) return stat;
    const row = rowForName();
    row.pathStats++;
    if (fault(row, 'unsuitable path')) return { isFile: () => false };
    if (fault(row, 'length changed')) return { ...stat, isFile: () => true, size: stat.size + 1n };
    if (row.pathStats === 2 && fault(row, 'path moved')) return { ...stat, isFile: () => true, ino: stat.ino + 1n };
    return stat;
  });
  t.mock.method(fsSync, 'openSync', (file, flags, mode) => {
    const fd = real.openSync(file, flags, mode);
    if (isFence(file) && flags === boundFlags) {
      const row = rowForName();
      row.flags.push(flags);
      descriptors.set(fd, row);
    }
    return fd;
  });
  t.mock.method(fsSync, 'fstatSync', (fd, options) => {
    const stat = real.fstatSync(fd, options);
    const row = descriptors.get(fd);
    if (row && fault(row, 'different descriptor')) return { ...stat, isFile: () => true, ino: stat.ino + 1n };
    return stat;
  });
  t.mock.method(fsSync, 'readSync', (fd, buffer, offset, length, position) => {
    const row = descriptors.get(fd);
    if (!row) return real.readSync(fd, buffer, offset, length, position);
    let count;
    if (fault(row, 'short read')) count = 0;
    else if (position === original.length && fault(row, 'grew at EOF')) count = 1;
    else count = real.readSync(fd, buffer, offset, length, position);
    row.reads.push([position, length, count]);
    return count;
  });
  t.mock.method(fsSync, 'closeSync', fd => {
    real.closeSync(fd);
    const row = descriptors.get(fd);
    if (row) row.closes++;
    descriptors.delete(fd);
  });

  const makeRow = phase => ({ phase, pathStats: 0, namedReads: 0, flags: [], reads: [], closes: 0 });
  const observations = [];
  for (const [faultPhase, failure] of [
    ['admission', 'unsuitable path'], ['admission', 'length changed'],
    ['publication', 'different descriptor'], ['publication', 'short read'],
    ['publication', 'grew at EOF'], ['publication', 'path moved'],
    ['publication', null],
  ]) {
    active = { phase: 'admission', fault: failure, faultPhase,
      rows: { admission: makeRow('admission'), publication: makeRow('publication') } };
    let reply;
    try { reply = await overview(); } finally {
      assert.equal(descriptors.size, 0);
      observations.push({ ...active, reply });
      active = undefined;
    }
  }
  const complete = [[0, original.length, original.length], [original.length, 1, 0]];
  t.diagnostic('OVERVIEW_MANIFEST_DESCRIPTOR ' + JSON.stringify({
    size: original.length, boundFlags, observations: observations.map(({ fault, faultPhase, proposal, rows, reply }) => ({
      fault, faultPhase, proposal, rows, ok: reply.ok, code: reply.error?.code,
      hasOverview: Object.hasOwn(reply, 'atlasOverview'), jobId: reply.analyticsScheduler?.jobId,
    })),
  }));
  for (const { fault: failure, faultPhase, proposal, rows, reply } of observations) {
    for (const row of Object.values(rows)) {
      assert.equal(row.namedReads, 0);
      const refusedEarly = faultPhase === 'admission';
      const isFault = failure && row.phase === faultPhase;
      const noDescriptor = refusedEarly;
      const reads = noDescriptor || (isFault && failure === 'different descriptor') ? []
        : isFault && failure === 'short read' ? [[0, original.length, 0]]
          : isFault && failure === 'grew at EOF' ? [...complete.slice(0, -1), [original.length, 1, 1]] : complete;
      assert.deepEqual(row.flags, noDescriptor ? [] : [boundFlags], JSON.stringify({ failure, row }));
      assert.deepEqual(row.reads, reads, JSON.stringify({ failure, row }));
      assert.equal(row.closes, row.flags.length);
    }
    if (failure) {
      assert.deepEqual([reply.ok, reply.error?.code, Object.hasOwn(reply, 'atlasOverview')],
        [false, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', false], failure);
      assert.equal(proposal, faultPhase === 'admission' ? undefined : 'retained');
    } else {
      assertOverviewCoverage(reply, [first, second], 2);
      assert.deepEqual([proposal, reply.analyticsScheduler.mode, reply.analyticsScheduler.jobId],
        ['retained', 'retained', warm.analyticsScheduler.jobId]);
    }
  }
  const after = scheduler.inspect();
  assert.deepEqual(after.retainedJobs, initial.retainedJobs);
  assert.equal(after.counters.retainedHits, initial.counters.retainedHits + 1);
  assert.equal(after.counters.invalidations, initial.counters.invalidations);
  assert.deepEqual(readFileSync(manifestPath), original);
});

test('registered retained Overview rechecks a saved scene even when the manifest is unchanged', async t => {
  const entityId = 'save-overview-lena';
  const sceneTexts = ['🔹 Лена.', 'До 🔹 Лена.'];
  const editedText = 'Вот 🔹 Лена.';
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const ranges = (index, nodes) => index.value.mentions.map(row => [row.sceneId, row.entityId, row.matchedText, row.startOffset, row.endOffset])
    .sort(([left], [right]) => nodes.indexOf(left) - nodes.indexOf(right));
  const stamp = file => {
    const stat = fsSync.lstatSync(file, { bigint: true });
    assert.ok(stat.isFile());
    return ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(stat[key]));
  };
  const named = trace => trace.reads.filter(row => row.kind === 'scene' && row.role === 'source');

  for (const mode of ['no Save', 'changed manifest', 'unchanged manifest']) {
    await t.test(mode, { timeout: 30000 }, async st => {
      const byRequest = new AsyncLocalStorage();
      const reach = trace => {
        trace.hits++;
        trace.entered.resolve();
      };
      let scheduler;
      const book = await openSavedOverviewBook(st, 'Overview during Save ' + mode, async (input, stock) => {
        scheduler = stock;
        const trace = byRequest.getStore()?.trace;
        if (!trace) return stock.schedule(input);
        trace.scheduled = { key: input.requestKey, revision: input.sourceRevision };
        const scheduled = stock.schedule({
          ...input,
          run: args => byRequest.run({ trace, phase: 'core' }, () => input.run(args)),
          getCurrentRevision: () => byRequest.run({ trace, phase: 'revision-out' }, async () => {
            trace.finalEntries++;
            const revision = await input.getCurrentRevision();
            if (trace.hold === 'verified final read') {
              trace.finalRevision = revision;
              reach(trace);
              await trace.release.promise;
            }
            return revision;
          }),
        });
        if (trace.hold === 'joined new limit') reach(trace);
        const reply = await scheduled;
        if (trace.hold === 'retained confirmation') {
          trace.proposal = reply.scheduler;
          reach(trace);
          await trace.release.promise;
        }
        return reply;
      }, {
        sceneTexts,
        entities: [[entityId, 'Лена']],
        observeOverview(derive, input, readIndex) {
          const trace = byRequest.getStore()?.trace;
          if (!trace) return derive(input, readIndex);
          trace.input = structuredClone(input);
          return derive(input, args => {
            trace.index = readIndex(args);
            return trace.index;
          });
        },
      });
      const { projectId, first: a, second: b, host, command, open, scenePath, manifestPath, overview } = book;
      await open(a);
      assert.equal(host.editor.documentId, a);
      const nodes = [a, b], paths = nodes.map(scenePath), markers = paths.map(projectTransaction.commitPathFor);
      const manifestBefore = readFileSync(manifestPath), stampBefore = stamp(manifestPath);
      const beforeBodies = paths.map(file => readFileSync(file));
      const beforeMarkers = markers.map(file => readFileSync(file));
      const invalidation = JSON.parse(manifestBefore).proDataInvalidation;
      assert.ok(invalidation.changedSceneIds.includes(path.relative(path.dirname(manifestPath), paths[0])));
      const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
      const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
      const verified = file => projectTransaction.readVerifiedProjectTransaction({
        manifestPath, scenePath: file, verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }),
      });
      const beforeCommits = await Promise.all(paths.map(verified));
      const acks = [];
      const send = host.window.webContents.send.bind(host.window.webContents);
      host.window.webContents.send = (channel, payload) => {
        if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') acks.push(payload.ack.savedGeneration);
        return send(channel, payload);
      };
      const generation = host.editor.generation + 1;
      const content = documentEnvelope.composeObservablePayload({ doc: documentEnvelope.buildParagraphDocumentFromText(editedText) });
      host.editor = { ...host.editor, generation, plainText: editedText, content };
      const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
      assert.equal(dirty.ok, true, JSON.stringify(dirty));

      const readFile = fs.readFile;
      const roles = new Map([[manifestPath, ['manifest', null]],
        ...paths.map((file, i) => [file, ['scene', nodes[i]]]), ...markers.map((file, i) => [file, ['marker', nodes[i]]])]);
      st.mock.method(fs, 'readFile', async (file, options) => {
        const scope = byRequest.getStore();
        const kind = roles.get(file);
        if (!scope?.trace || !kind) return readFile(file, options);
        const { trace, phase } = scope;
        const call = new Error().stack;
        const role = /readAtlasAnalyticsSourceRecord/u.test(call) ? 'source'
          : /buildProductCoreStateForCurrentProject/u.test(call) ? 'core' : 'proof';
        const bytes = await readFile(file, options);
        trace.reads.push({ phase, role, kind: kind[0], sceneId: kind[1], bytes: Buffer.byteLength(bytes), sha256: sha(bytes) });
        if (trace.hold === 'input read' && phase === 'revision-in' && role === 'source' && file === paths[1]) {
          reach(trace);
          await trace.release.promise;
        }
        return bytes;
      });

      const traceFor = hold => ({ hold, reads: [], hits: 0, finalEntries: 0,
        ...(hold ? { entered: Promise.withResolvers(), release: Promise.withResolvers() } : {}) });
      const request = (trace, limit = 5) => byRequest.run({ trace, phase: 'revision-in' }, () => overview(limit));
      const warmTrace = traceFor(), old = traceFor('input read');
      const warm = await request(warmTrace);
      const oldRanges = [[a, entityId, 'Лена', 3, 7], [b, entityId, 'Лена', 6, 10]];
      assertOverviewCoverage(warm, nodes, 2);
      assert.equal(warm.analyticsScheduler.mode, 'completed');
      assert.deepEqual(ranges(warmTrace.index, nodes), oldRanges);
      const beforeHeld = scheduler.inspect();

      const heldRequests = new Map(), heldReplies = new Map();
      const holdAt = async (trace, limit) => {
        const pending = request(trace, limit);
        heldRequests.set(trace, pending);
        await Promise.race([trace.entered.promise,
          pending.then(reply => assert.fail('Overview returned before ' + trace.hold + ': ' + JSON.stringify(reply.error)))]);
        assert.equal(trace.hits, 1);
      };
      let clockHits = 0, manifestAfter, stampAfter, afterBodies, afterMarkers, commitsAfter;
      try {
        await holdAt(old);
        assert.equal(old.scheduled, undefined);
        assert.deepEqual(named(old).map(row => [row.sceneId, row.sha256]),
          nodes.map((id, i) => [id, sha(beforeBodies[i])]));
        assert.equal(old.reads.find(row => row.kind === 'manifest' && row.role === 'source').sha256, sha(manifestBefore));

        if (mode === 'changed manifest') {
          assert.equal((await command('cmd.project.save')).ok, true);
        } else if (mode === 'unchanged manifest') {
          const retained = traceFor('retained confirmation');
          await holdAt(retained);
          assert.deepEqual([retained.proposal.mode, retained.proposal.jobId, retained.finalEntries],
            ['retained', warm.analyticsScheduler.jobId, 0]);
          const final = traceFor('verified final read');
          await holdAt(final, 4);
          assert.notEqual(final.scheduled.key, warmTrace.scheduled.key);
          assert.equal(final.finalRevision, warmTrace.scheduled.revision);
          const joined = traceFor('joined new limit');
          await holdAt(joined, 4);
          assert.deepEqual(joined.scheduled, final.scheduled);
          assert.equal(scheduler.inspect().counters.coalesced, beforeHeld.counters.coalesced + 1);
          const toISOString = Date.prototype.toISOString;
          const clock = st.mock.method(Date.prototype, 'toISOString', function () {
            if (byRequest.getStore()?.save && /applyFreeEditProDataInvalidation.+proRoundtripPreservation\.mjs:/u.test(new Error().stack)) {
              clockHits++;
              return invalidation.updatedAtUtc;
            }
            return toISOString.call(this);
          });
          try {
            const result = await byRequest.run({ save: true }, () => command('cmd.project.save'));
            assert.equal(result.ok, true);
          } finally { clock.mock.restore(); }
          assert.equal(clockHits, 1, 'only the stock Save invalidation timestamp is fixed');
        }
        manifestAfter = readFileSync(manifestPath);
        stampAfter = stamp(manifestPath);
        afterBodies = paths.map(file => readFileSync(file));
        afterMarkers = markers.map(file => readFileSync(file));
        commitsAfter = await Promise.all(paths.map(verified));
        assert.deepEqual(nodes.map(scenePath), paths);
        assert.equal(host.editor.documentId, a);
        assert.equal(host.editor.generation, generation);
        assert.deepEqual([afterBodies[1], afterMarkers[1]], [beforeBodies[1], beforeMarkers[1]]);
        assert.deepEqual([commitsAfter[1].transactionId, commitsAfter[1].sceneDigest], [beforeCommits[1].transactionId, sha(beforeBodies[1])]);
        if (mode === 'no Save') {
          assert.deepEqual(acks, []);
          assert.deepEqual([afterBodies[0], afterMarkers[0]], [beforeBodies[0], beforeMarkers[0]]);
        } else {
          assert.deepEqual(acks, [generation]);
          assert.notDeepEqual(afterMarkers[0], beforeMarkers[0]);
          assert.notEqual(commitsAfter[0].transactionId, beforeCommits[0].transactionId);
          assert.deepEqual([commitsAfter[0].revision, commitsAfter[0].sceneDigest, commitsAfter[0].manifestDigest,
            documentEnvelope.parseObservablePayload(afterBodies[0].toString('utf8')).text],
          [generation, sha(afterBodies[0]), sha(manifestAfter), editedText]);
          assert.notDeepEqual(afterBodies[0], beforeBodies[0]);
        }
        if (mode === 'changed manifest') {
          assert.notDeepEqual(manifestAfter, manifestBefore);
          assert.notDeepEqual(stampAfter, stampBefore);
        } else {
          assert.deepEqual(manifestAfter, manifestBefore);
          assert.deepEqual(stampAfter, stampBefore);
        }
      } finally {
        for (const trace of heldRequests.keys()) trace.release.resolve();
        await Promise.all([...heldRequests].map(async ([trace, pending]) => heldReplies.set(trace, await pending)));
      }

      const oldReply = heldReplies.get(old);
      const oldCache = scheduler.inspect();
      assert.deepEqual(oldCache.activeJobs, []);
      assert.deepEqual(oldCache.retainedJobs, beforeHeld.retainedJobs);
      const fresh = traceFor();
      const measured = await countShardBuilds(() => request(fresh));
      const actual = measured.output;
      assertOverviewCoverage(actual, nodes, 2);
      const expected = mode === 'no Save' ? oldRanges : [[a, entityId, 'Лена', 7, 11], oldRanges[1]];
      const actualRanges = ranges(mode === 'no Save' ? warmTrace.index : fresh.index, nodes);
      assert.deepEqual(actualRanges, expected);
      assert.equal(old.hits, 1);
      assert.equal(old.finalEntries, 0);
      if (mode === 'no Save') {
        assert.equal(actual.analyticsScheduler.jobId, warm.analyticsScheduler.jobId);
        assert.equal(actual.analyticsScheduler.mode, 'retained');
        assert.equal(measured.count, 0);
        assert.deepEqual(actual.atlasOverview, warm.atlasOverview);
      } else {
        assert.equal(actual.analyticsScheduler.mode, 'completed');
        assert.notEqual(actual.analyticsScheduler.sourceRevision, warm.analyticsScheduler.sourceRevision);
        let fullIndex;
        const full = deriveAtlasOverview(fresh.input, input => {
          fullIndex = deriveAtlasMentionIndex(input);
          return fullIndex;
        });
        assert.ok(full.ok, JSON.stringify(full.error));
        assert.deepEqual(actual.atlasOverview, full.value);
        assert.deepEqual(fresh.index, fullIndex);
        assert.equal(measured.count, 1);
        const repeated = await request(traceFor());
        assert.deepEqual([repeated.analyticsScheduler.mode, repeated.analyticsScheduler.jobId, repeated.atlasOverview],
          ['retained', actual.analyticsScheduler.jobId, actual.atlasOverview]);
      }
      assert.deepEqual([paths.map(file => readFileSync(file)), markers.map(file => readFileSync(file)), readFileSync(manifestPath)],
        [afterBodies, afterMarkers, manifestAfter]);
      const samePayloadAsWarm = oldReply.ok && JSON.stringify(oldReply.atlasOverview) === JSON.stringify(warm.atlasOverview);
      const oldOutcome = { ok: oldReply.ok, code: oldReply.error?.code || null, hasOverview: Object.hasOwn(oldReply, 'atlasOverview'),
        jobId: oldReply.analyticsScheduler?.jobId || null, mode: oldReply.analyticsScheduler?.mode || null,
        samePayloadAsWarm, ranges: samePayloadAsWarm ? oldRanges : null };
      const blocked = [...heldReplies].filter(([trace]) => trace !== old).map(([trace, reply]) => ({
        boundary: trace.hold, hits: trace.hits, finalEntries: trace.finalEntries, finalRevision: trace.finalRevision,
        proposedMode: trace.proposal?.mode, ok: reply.ok, code: reply.error?.code, hasOverview: Object.hasOwn(reply, 'atlasOverview'),
      }));
      const observeCommit = commit => ({ id: commit.transactionId, scene: commit.sceneDigest, revision: commit.revision, manifest: commit.manifestDigest });
      const counts = { directScenes: fresh.reads.filter(row => row.kind === 'scene' && row.role !== 'proof').length,
        auxiliaryScenes: fresh.reads.filter(row => row.kind === 'scene' && row.role === 'proof').length,
        manifests: fresh.reads.filter(row => row.kind === 'manifest').length, markers: fresh.reads.filter(row => row.kind === 'marker').length,
        shards: measured.count };
      st.diagnostic('OVERVIEW_DURING_SAVE ' + JSON.stringify({ mode, projectId, nodes, generation, acks, clockHits, oldOutcome, counts,
        manifest: { before: sha(manifestBefore), after: sha(manifestAfter), stampBefore, stampAfter },
        receipts: { before: beforeCommits.map(observeCommit), after: commitsAfter.map(observeCommit),
          rawBefore: beforeMarkers.map(sha), rawAfter: afterMarkers.map(sha) },
        warm: { ...warmTrace.scheduled, jobId: warm.analyticsScheduler.jobId }, held: old.scheduled, blocked, fresh: { ...fresh.scheduled,
          ranges: actualRanges, jobId: actual.analyticsScheduler.jobId, mode: actual.analyticsScheduler.mode },
        retainedHits: [beforeHeld.counters.retainedHits, oldCache.counters.retainedHits],
        oldReads: old.reads, freshReads: fresh.reads }));

      if (mode === 'no Save') {
        assert.deepEqual([oldOutcome.ok, oldOutcome.mode, oldOutcome.jobId, oldOutcome.ranges],
          [true, 'retained', warm.analyticsScheduler.jobId, oldRanges]);
        assert.equal(oldCache.counters.retainedHits, beforeHeld.counters.retainedHits + 1);
      } else {
        assert.deepEqual([oldOutcome.ok, oldOutcome.code, oldOutcome.hasOverview],
          [false, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', false], JSON.stringify(oldOutcome));
        assert.equal(old.scheduled, undefined, 'the obsolete source does not reach scheduling');
        for (const attempt of blocked) assert.deepEqual([attempt.ok, attempt.code, attempt.hasOverview],
          [false, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', false], attempt.boundary);
        assert.equal(oldCache.counters.retainedHits, beforeHeld.counters.retainedHits);
      }
    });
  }
});

test('registered Overview after retained Undo rejects stale work and reads both restored mentions', async t => {
  const entityId = 'retained-overview-lena';
  const sceneTexts = ['🔹 Лена.', 'До 🔹 Лена.'];
  const quote = 'Лена';
  const warmLimit = 5, newLimit = 4;
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const capabilities = { platformId: 'node', capabilities: {
    atlasOverview: true, atlasObservationAggregate: true, atlasTemporalContinuity: true, atlasLocalGraph: true,
  } };
  const expectedStale = { ok: false, code: 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED', hasOverview: false };

  for (const [mode, hold] of [
    ['final read of a new request', 'revision-out'],
    ['initial read of a retained request', 'revision-in'],
    ['retained result before confirmation', 'confirmation'],
  ]) {
    await t.test(mode, { timeout: 30000 }, async st => {
      const final = hold === 'revision-out', initial = hold === 'revision-in';
      const byRequest = new AsyncLocalStorage();
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      let scheduler;
      let boundaryHits = 0;
      const book = await openSavedOverviewBook(st, 'Overview restores after ' + mode, async (input, stock) => {
        scheduler = stock;
        const trace = byRequest.getStore()?.trace;
        if (!trace) return stock.schedule(input);
        trace.request = { key: input.requestKey, revision: input.sourceRevision };
        const reply = await stock.schedule({
          ...input,
          run: args => byRequest.run({ trace, phase: 'core' }, () => {
            trace.jobId = args.jobId;
            return input.run(args);
          }),
          getCurrentRevision: () => byRequest.run({ trace, phase: 'revision-out' }, async () => {
            trace.finalEntries++;
            if (trace.hold === 'revision-out') {
              boundaryHits++;
              entered.resolve({ trace, reads: trace.reads.length });
              await release.promise;
            }
            const result = await input.getCurrentRevision();
            trace.finalRevision = result;
            return result;
          }),
        });
        trace.scheduled = reply.ok ? reply.scheduler : { error: reply.error };
        if (trace.hold === 'confirmation') {
          boundaryHits++;
          entered.resolve({ trace, scheduled: trace.scheduled });
          await release.promise;
        }
        return reply;
      }, {
        sceneTexts,
        entities: [[entityId, quote]],
        observeOverview(derive, input, readIndex) {
          const trace = byRequest.getStore()?.trace;
          if (!trace) return derive(input, readIndex);
          trace.input = structuredClone(input);
          trace.derived = derive(input, args => {
            trace.index = readIndex(args);
            return trace.index;
          });
          return trace.derived;
        },
      });
      const { projectId: id, first: a, second: b, host, command, manifest, manifestPath, tree, walk, scenePath, overview } = book;
      const nodes = [a, b];
      const paths = nodes.map(scenePath);
      const markers = paths.map(projectTransaction.commitPathFor);
      const rawBodies = paths.map(file => readFileSync(file));
      const rawMarkers = markers.map(file => readFileSync(file));
      const originalManifest = readFileSync(manifestPath);
      const physical = () => [...paths, ...markers].map(file => readFileSync(file));
      const originalPhysical = physical();
      const originalTree = await tree();
      const order = result => walk(result.root).filter(node => node.kind === 'scene').map(node => node.nodeId);
      assert.deepEqual(order(originalTree), nodes);
      assert.equal(host.editor.documentId, b);
      const deletion = await command('cmd.project.tree.deleteNode', { projectId: id, nodeId: a });
      const deleted = await tree();
      assert.deepEqual([deletion.removed, deleted.treeRevision, deleted.lastMutation.id, order(deleted)],
        [true, originalTree.treeRevision + 1, deletion.transactionId, [b]]);
      assert.equal(host.editor.documentId, b);
      assert.deepEqual(physical(), originalPhysical);
      const deletedManifest = readFileSync(manifestPath);
      assert.equal(JSON.parse(deletedManifest).treeIdentity.nodes[a].present, false);

      const readFile = fs.readFile;
      const pathRoles = new Map([[manifestPath, ['manifest', null]],
        ...paths.map((file, i) => [file, ['scene', nodes[i]]]),
        ...markers.map((file, i) => [file, ['marker', nodes[i]]])]);
      st.mock.method(fs, 'readFile', async (file, options) => {
        const scope = byRequest.getStore();
        const kind = pathRoles.get(file);
        if (!scope || !kind) return readFile(file, options);
        const { trace, phase } = scope;
        const site = new Error().stack.split('\n').slice(1).find(line =>
          /\/src\/(?:main\.js|core\/project-transaction-v1\.cjs|product\/mainProjectManifestAuthority\.mjs):/u.test(line)) || '';
        const role = /readAtlasAnalyticsSourceRecord/u.test(site) ? 'source-revision'
          : /buildProductCoreStateForCurrentProject/u.test(site) ? 'core-source'
            : /project-transaction-v1\.cjs/u.test(site) ? 'retained-proof' : 'other';
        const bytes = await readFile(file, options);
        const read = { phase, role, kind: kind[0], sceneId: kind[1], encoding: typeof options === 'string' ? options : options?.encoding || 'buffer',
          bytes: Buffer.byteLength(bytes), sha256: sha(bytes), site: site.trim().replace(/^.*\/src\//u, '') };
        trace.reads.push(read);
        if (role === 'source-revision' && phase === 'revision-in' && file === manifestPath) {
          trace.capturedManifest = Buffer.from(bytes);
        }
        if (trace.hold === 'revision-in' && role === 'source-revision' && phase === 'revision-in' && file === paths[1]) {
          assert.deepEqual(trace.capturedManifest, deletedManifest);
          assert.deepEqual(bytes, rawBodies[1]);
          boundaryHits++;
          entered.resolve({ trace, manifest: sha(trace.capturedManifest), read });
          await release.promise;
        }
        return bytes;
      });

      const readSync = fsSync.readFileSync;
      st.mock.method(fsSync, 'readFileSync', (file, options) => {
        const scope = byRequest.getStore();
        const bytes = readSync(file, options);
        if (scope && file === manifestPath) {
          const site = new Error().stack.split('\n').slice(1).find(line => /\/src\/main\.js:/u.test(line)) || '';
          scope.trace.reads.push({ phase: scope.phase, role: 'sync-other', kind: 'manifest', sceneId: null,
            encoding: typeof options === 'string' ? options : options?.encoding || 'buffer',
            bytes: Buffer.byteLength(bytes), sha256: sha(bytes), site: site.trim().replace(/^.*\/src\//u, '') });
        }
        return bytes;
      });
      const { openSync, readSync: readDescriptor, closeSync } = fsSync;
      const manifestDescriptors = new Map();
      st.mock.method(fsSync, 'openSync', (file, flags, mode) => {
        const fd = openSync(file, flags, mode);
        const scope = byRequest.getStore();
        if (scope && file === manifestPath && /isOverviewManifestCurrent/u.test(new Error().stack)) {
          const phase = scope.trace.request ? 'publication' : scope.phase;
          manifestDescriptors.set(fd, {
            trace: scope.trace, hash: crypto.createHash('sha256'),
            row: { phase, role: 'manifest-fence', kind: 'manifest', sceneId: null, encoding: 'buffer', bytes: 0, calls: [] },
          });
        }
        return fd;
      });
      st.mock.method(fsSync, 'readSync', (fd, buffer, offset, length, position) => {
        const count = readDescriptor(fd, buffer, offset, length, position);
        const descriptor = manifestDescriptors.get(fd);
        if (descriptor) {
          descriptor.hash.update(buffer.subarray(offset, offset + count));
          descriptor.row.bytes += count;
          descriptor.row.calls.push([position, length, count]);
        }
        return count;
      });
      st.mock.method(fsSync, 'closeSync', fd => {
        closeSync(fd);
        const descriptor = manifestDescriptors.get(fd);
        if (descriptor) {
          descriptor.trace.reads.push({ ...descriptor.row, sha256: descriptor.hash.digest('hex') });
          manifestDescriptors.delete(fd);
        }
      });

      const traceFor = hold => ({ hold, reads: [], finalEntries: 0 });
      const request = (trace, limit) => byRequest.run({ trace, phase: 'revision-in' }, () => overview(limit));
      const warm = traceFor();
      const ready = await request(warm, warmLimit);
      assertOverviewCoverage(ready, [b], 1);
      assert.equal(ready.analyticsScheduler.mode, 'completed');
      assert.deepEqual(warm.index.value.mentions.map(row => [row.sceneId, row.entityId, row.matchedText, row.startOffset, row.endOffset]),
        [[b, entityId, quote, 6, 10]]);
      const stable = traceFor();
      const hit = await request(stable, warmLimit);
      assertOverviewCoverage(hit, [b], 1);
      assert.deepEqual([hit.analyticsScheduler.mode, hit.analyticsScheduler.jobId], ['retained', ready.analyticsScheduler.jobId]);
      assert.equal(stable.finalEntries, 0);
      assert.equal(stable.input, undefined);
      assert.deepEqual(stable.reads.filter(row => row.kind === 'scene' && row.role === 'source-revision').map(row => row.sceneId), [b]);

      const retainedBefore = scheduler.inspect().retainedJobs;
      assert.ok(retainedBefore.some(job => job.jobId === ready.analyticsScheduler.jobId));
      assert.equal(host.editor.documentId, b);
      const old = traceFor(hold), fresh = traceFor();
      const oldLimit = final ? newLimit : warmLimit;
      const pending = request(old, oldLimit);
      let inverse, oldReply, reply, atRelease;
      try {
        const gate = await Promise.race([
          entered.promise,
          pending.then(result => assert.fail('Overview returned before entering its read boundary: ' + JSON.stringify({
            error: result.error, scheduler: result.analyticsScheduler, reads: old.reads, finalEntries: old.finalEntries,
          }))),
        ]);
        assert.equal(gate.trace, old);
        assert.equal(boundaryHits, 1);
        assert.equal(old.finalEntries, final ? 1 : 0);
        if (final) {
          assert.equal(old.request.revision, ready.analyticsScheduler.sourceRevision);
          assert.notEqual(old.request.key, warm.request.key);
          assert.ok(old.derived.ok);
          assert.equal(old.derived.value.summary.observationCount, 1);
          assert.deepEqual(scheduler.inspect().activeJobs.map(job => job.jobId), [old.jobId]);
        } else if (initial) {
          assert.equal(gate.manifest, sha(deletedManifest));
          assert.deepEqual([gate.read.kind, gate.read.sceneId], ['scene', b]);
          assert.equal(old.request, undefined);
        } else {
          assert.deepEqual([gate.scheduled.mode, gate.scheduled.jobId], ['retained', ready.analyticsScheduler.jobId]);
          assert.deepEqual(old.capturedManifest, deletedManifest);
        }
        inverse = await command('cmd.project.tree.undoLastMutation', { projectId: id,
          expectedTreeRevision: deleted.treeRevision, mutationId: deleted.lastMutation.id });
        assert.equal(inverse.treeRevision, deleted.treeRevision + 1);
        assert.equal(host.editor.documentId, b);
        assert.notDeepEqual(readFileSync(manifestPath), deletedManifest);
        if (initial) {
          // A current result can be accepted while the old request still holds B's original read.
          reply = await request(fresh, oldLimit);
          assertOverviewCoverage(reply, nodes, 2);
          assert.equal(reply.analyticsScheduler.mode, 'completed');
          assert.ok(scheduler.inspect().retainedJobs.some(job => job.jobId === reply.analyticsScheduler.jobId));
        }
        atRelease = scheduler.inspect();
      } finally {
        release.resolve();
        oldReply = await pending;
      }

      assert.equal(boundaryHits, 1);
      assert.equal(host.editor.documentId, b);
      const after = scheduler.inspect();
      const cacheAfter = after.retainedJobs;
      assert.deepEqual(scheduler.inspect().activeJobs, []);
      const restoredTree = await tree();
      assert.deepEqual([restoredTree.treeRevision, restoredTree.lastMutation.id, order(restoredTree)],
        [inverse.treeRevision, inverse.transactionId, nodes]);
      const restoredManifest = manifest();
      const head = restoredManifest.retainedSceneHeadV1;
      delete restoredManifest.retainedSceneHeadV1;
      assert.deepEqual(restoredManifest, JSON.parse(originalManifest));
      assert.deepEqual(head, { operationId: inverse.transactionId, phase: 'retained-scene-undo', treeRevision: inverse.treeRevision });
      assert.deepEqual(nodes.map(scenePath), paths);
      assert.deepEqual(physical(), originalPhysical);
      const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
      const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
      const wp201 = await Promise.all(paths.map((file, i) => projectTransaction.readVerifiedProjectTransaction({
        manifestPath, scenePath: file, verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId: id }),
      }).then(value => {
        assert.equal(value.sceneDigest, sha(rawBodies[i]));
        return { sceneId: nodes[i], sha256: value.sceneDigest, marker: sha(rawMarkers[i]), transactionId: value.transactionId };
      })));
      const activeManifest = readFileSync(manifestPath);

      let shardBuilds;
      if (final) {
        const measured = await countShardBuilds(() => request(fresh, oldLimit));
        reply = measured.output;
        shardBuilds = measured.count;
      } else if (!initial) {
        reply = await request(fresh, oldLimit);
      }
      assertOverviewCoverage(reply, nodes, 2);
      assert.equal(reply.analyticsScheduler.mode, 'completed');
      assert.notEqual(reply.analyticsScheduler.sourceRevision, ready.analyticsScheduler.sourceRevision);
      assert.notEqual(reply.analyticsScheduler.jobId, ready.analyticsScheduler.jobId);
      assert.notEqual(reply.analyticsScheduler.jobId, old.jobId);
      assert.deepEqual(fresh.capturedManifest, activeManifest);
      assert.deepEqual(physical(), originalPhysical);
      assert.equal(host.editor.documentId, b);
      assert.deepEqual(fresh.input.capabilitySnapshot, capabilities);
      const oldOutcome = { ok: oldReply.ok, code: oldReply.error?.code || null, hasOverview: Object.hasOwn(oldReply, 'atlasOverview'),
        mode: oldReply.analyticsScheduler?.mode || null, jobId: oldReply.analyticsScheduler?.jobId || null,
        source: oldReply.analyticsScheduler?.sourceRevision || null,
        scenes: oldReply.atlasOverview?.sceneCoverage.map(row => row.sceneId) || [] };
      const direct = fresh.reads.filter(row => row.kind === 'scene' && ['source-revision', 'core-source'].includes(row.role));
      const auxiliary = fresh.reads.filter(row => row.kind === 'scene' && !direct.includes(row));
      const fences = fresh.reads.filter(row => row.role === 'manifest-fence');
      assert.deepEqual(fences.map(({ phase, bytes, sha256 }) => [phase, bytes, sha256]),
        ['revision-in', 'publication'].map(phase => [phase, activeManifest.length, sha(activeManifest)]));
      for (const fence of fences) assert.deepEqual(fence.calls.at(-1), [activeManifest.length, 1, 0]);
      assert.equal(manifestDescriptors.size, 0);
      st.diagnostic('OVERVIEW_RETAINED_UNDO ' + JSON.stringify({
        mode, projectId: id, a, b, deleteId: deletion.transactionId, undoId: inverse.transactionId,
        wp201, boundaryHits, oldFinalEntries: old.finalEntries, oldJobId: old.jobId || null, oldRequest: old.request,
        oldManifest: sha(deletedManifest), currentManifest: sha(activeManifest), oldOutcome,
        warm: { ...ready.analyticsScheduler, coverage: [b] }, fresh: { ...reply.analyticsScheduler, coverage: nodes },
        before: retainedBefore, atRelease: atRelease.retainedJobs, after: cacheAfter,
        invalidations: [atRelease.counters.invalidations, after.counters.invalidations],
        retainedHits: [atRelease.counters.retainedHits, after.counters.retainedHits],
        validRetained: { jobId: hit.analyticsScheduler.jobId, mode: hit.analyticsScheduler.mode, finalEntries: stable.finalEntries },
        counts: { directScene: direct.length, retainedScene: auxiliary.filter(row => row.role === 'retained-proof').length,
          otherScene: auxiliary.filter(row => row.role !== 'retained-proof').length,
          manifest: fresh.reads.filter(row => row.kind === 'manifest').length,
          manifestFences: fences.length,
          manifestFenceReads: fences.reduce((count, row) => count + row.calls.length, 0),
          markers: fresh.reads.filter(row => row.kind === 'marker').length,
          shards: shardBuilds ?? null },
        reads: final ? fresh.reads : undefined, heldReads: old.reads,
      }));
      assert.deepEqual(cacheAfter, atRelease.retainedJobs);
      assert.equal(after.counters.invalidations, atRelease.counters.invalidations);
      assert.equal(after.counters.retainedHits, atRelease.counters.retainedHits);
      const retainedFresh = await request(traceFor(), oldLimit);
      assert.deepEqual([retainedFresh.analyticsScheduler.mode, retainedFresh.analyticsScheduler.jobId, retainedFresh.atlasOverview],
        ['retained', reply.analyticsScheduler.jobId, reply.atlasOverview]);
      if (final) {
        assert.equal(cacheAfter.some(job => job.jobId === old.jobId), false);
        assert.equal(old.finalEntries, 1);
        assert.notEqual(old.finalRevision, old.request.revision);
        const counts = direct.map(row => [row.phase, row.sceneId, row.sha256]);
        assert.deepEqual(counts, ['revision-in', 'core', 'revision-out']
          .flatMap(phase => nodes.map((sceneId, i) => [phase, sceneId, sha(rawBodies[i])])));
        assert.equal(shardBuilds, 1);
        let fullIndex;
        const full = deriveAtlasOverview(fresh.input, input => {
          assert.equal(fullIndex, undefined);
          fullIndex = deriveAtlasMentionIndex(input);
          return fullIndex;
        });
        assert.equal(full.ok, true, JSON.stringify(full.error));
        assert.deepEqual(fresh.derived, full);
        assert.deepEqual(reply.atlasOverview, full.value);
        assert.deepEqual(fresh.index, fullIndex);
        const offsets = [3, 6].map((startOffset, i) => {
          const sceneId = nodes[i], endOffset = startOffset + 4;
          const text = documentEnvelope.parseObservablePayload(rawBodies[i].toString('utf8')).text;
          assert.equal(text.slice(startOffset, endOffset), quote);
          const source = { projectId: id, sceneId, entityId, termId: 'entity-name:' + entityId,
            startOffset, endOffset, quoteHash: hashCanonicalValue(quote) };
          return [sceneId, entityId, quote, startOffset, endOffset, 'atlas-mention:' + hashCanonicalValue(source),
            'atlas-anchor:' + hashCanonicalValue({ ...source, sceneTextHash: hashCanonicalValue(text) })];
        }).sort((l, r) => l[0].localeCompare(r[0]));
        const mentions = fullIndex.value.mentions.map(row => [row.sceneId, row.entityId, row.matchedText, row.startOffset, row.endOffset,
          row.mentionId, row.evidenceAnchor.anchorId]).sort((l, r) => l[0].localeCompare(r[0]));
        assert.deepEqual(mentions, offsets);
        st.diagnostic('OVERVIEW_FULL_ORACLE ' + JSON.stringify({ projectId: id, mentions, indexHash: fullIndex.value.meta.indexHash,
          incrementalMatchesFull: true, inMemoryFileReads: 0 }));
      } else {
        assert.equal(old.finalEntries, 0);
        if (initial) assert.equal(old.request, undefined);
        else assert.equal(old.scheduled.mode, 'retained');
      }
      assert.deepEqual({ ok: oldOutcome.ok, code: oldOutcome.code, hasOverview: oldOutcome.hasOverview }, expectedStale);
    });
  }
});
