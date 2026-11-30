'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const editor = readFileSync(join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const queryId = 'query.atlasCurrentScene';
const text = 'Анна открыла письмо.';
const hashText = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function editorSection(start, end) {
  const first = editor.indexOf(start);
  const last = editor.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, 'Missing editor section: ' + start);
  return editor.slice(first, last);
}

const route = [
  editorSection('function readAtlasQueryProjection(', '\nfunction manualMapNumber('),
  editorSection('function renderAtlasLanguageAnalysis(', '\nfunction renderAtlasCurrentSceneState('),
].join('\n');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.dataset = {};
    this.attributes = {};
    this.children = [];
    this.textContent = '';
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener() {}
}

function analysisHarness(reason, { dirty = false, acknowledgedGeneration = 3 } = {}) {
  const calls = [];
  const projectId = 'synthetic-book', sceneId = 'synthetic-scene';
  const scene = { projectId, sceneId, state: 'ready', summary: { sceneTextHash: hashText(text) } };
  const context = vm.createContext({
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20' },
    document: { createElement: tag => new Element(tag) },
    ATLAS_CURRENT_SCENE_QUERY_ID: queryId,
    atlasLanguageAnalysisView: null,
    atlasLanguageAnalysisState: { state: 'idle', current: null, result: null, reason: '' },
    currentRightTab: 'atlas', currentAtlasSurface: 'currentScene',
    currentProjectId: projectId, currentDocumentId: sceneId, atlasCurrentSceneState: scene,
    localDirty: dirty, localEditGeneration: 3, lastAckedGeneration: acknowledgedGeneration,
    beginAtlasQueryPublication: () => () => true,
    composeDocumentContent: () => text,
    parseDocumentContent: content => ({ text: content, issue: null }),
    getPlainText: () => text,
    hashCanonicalValue: hashText,
    invokeWorkspaceQueryBridge: async (id, payload) => {
      calls.push({ id, payload: JSON.parse(JSON.stringify(payload)) });
      return { ok: true, atlasCurrentScene: { ...scene,
        languageAnalysis: { state: 'unavailable', reason, certified: false, releaseTrust: false },
      } };
    },
  });
  vm.runInContext(route + '\nrenderAtlasLanguageAnalysis();', context);
  return {
    calls, view: context.atlasLanguageAnalysisView,
    request: () => vm.runInContext('requestAtlasLanguageAnalysis()', context),
  };
}

test('a saved scene with unavailable language resources reports the resource failure', async () => {
  const h = analysisHarness('E_ATLAS_LANGUAGE_RESOURCE_UNAVAILABLE');
  await h.request();
  assert.deepEqual(h.calls, [{
    id: queryId, payload: { projectId: 'synthetic-book', nodeId: 'synthetic-scene', analyzeLanguage: true },
  }]);
  assert.equal(h.view.status.textContent, 'Ресурсы локального разбора недоступны.');
  assert.equal(h.view.section.dataset.atlasLanguageAnalysis, 'unavailable');
  assert.equal(h.view.status.attributes.role, 'status');
  assert.equal(h.view.status.attributes['aria-live'], 'polite');
  assert.equal(h.view.button.disabled, false);
  assert.equal(h.view.content.children.length, 0);
});

test('a dirty or unacknowledged scene still needs a save and cannot request analysis', async () => {
  for (const options of [{ dirty: true }, { acknowledgedGeneration: 2 }]) {
    const h = analysisHarness('E_ATLAS_LANGUAGE_RESOURCE_UNAVAILABLE', options);
    await h.request();
    assert.equal(h.view.status.textContent, 'Сохраните сцену перед разбором.');
    assert.equal(h.view.button.disabled, true);
    assert.deepEqual(h.calls, []);
  }
});

test('busy, timeout and generic analysis messages keep their existing actions', async () => {
  for (const [reason, message] of [
    ['E_ATLAS_LANGUAGE_BUSY', 'Предыдущий разбор завершается. Повторите попытку.'],
    ['E_ATLAS_LANGUAGE_TIMEOUT', 'Разбор занял слишком много времени. Попробуйте более короткую сцену.'],
    ['E_ATLAS_LANGUAGE_WORKER_FAILED', 'Локальный разбор недоступен. Сохраните сцену и повторите попытку.'],
  ]) {
    const h = analysisHarness(reason);
    await h.request();
    assert.equal(h.view.status.textContent, message);
  }
});
