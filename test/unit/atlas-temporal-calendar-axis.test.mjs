import assert from 'node:assert/strict';
import test from 'node:test';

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

function authoredState(storyRanges, calendars = [defineCalendar()]) {
  const created = applyCoreSequence(createInitialCoreState(), [{
    type: CORE_COMMAND_IDS.PROJECT_CREATE,
    payload: { projectId, sceneId: sceneIds[0], title: 'Temporal axis' },
  }]);
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const state = structuredClone(created.state);
  const project = state.data.projects[projectId];
  project.sceneOrder = [...sceneIds];
  for (const sceneId of sceneIds.slice(1)) {
    project.scenes[sceneId] = { id: sceneId, title: sceneId, text: '' };
  }
  const authored = applyCoreSequence(state, [
    ...calendars,
    ...sceneIds.map((sceneId, index) => ({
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
