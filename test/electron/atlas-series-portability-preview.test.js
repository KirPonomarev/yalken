'use strict';

const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');

const queryId = 'query.atlasSeriesPortabilityPreview';
const staleCode = 'E_ATLAS_SERIES_PORTABILITY_PREVIEW_STALE';

function expectedQueryFailure(code, reason) {
  return { ok: false, error: { code, reason }, code, reason };
}

function bookSnapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) return [relative, 'directory'];
    assert.equal(stat.isFile(), true, relative);
    return [relative, 'file', createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

test('Series identity Preview reports a bound collision and rejects mismatched or stale requests without disk writes', async t => {
  const h = await openMain(t);
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const command = async (id, payload) => {
    const wire = await h.invoke('ui:command-bridge', id, payload);
    assert.equal(wire.ok, true, JSON.stringify(wire));
    return wire.value;
  };
  const query = payload => h.invoke('ui:workspace-query-bridge', queryId, payload);
  const projectName = 'Synthetic C02 Series Preview';
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(h.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const sceneBinding = manifest.treeIdentity.nodes[documentId].bindingKey;
  assert.ok(sceneBinding.startsWith('file:roman/'));
  const scenePath = path.join(book, sceneBinding.slice('file:'.length));
  const intent = { projectId, identityLinks: [{
    id: 'identity-link-missing', localEntityId: 'entity-missing', sharedIdentityId: 'series-person-missing',
  }] };
  const initial = bookSnapshot(book);
  const wire = await query(intent);
  assert.equal(wire.ok, true, JSON.stringify(wire));
  const preview = wire.atlasSeriesPortabilityPreview;
  assert.equal(preview.schemaVersion, 'atlas.seriesPortabilityIdentityPreview.v1');
  assert.equal(preview.projectId, projectId);
  assert.match(preview.projectRevisionId, /^sha256:[a-f0-9]{64}$/u);
  assert.match(preview.previewHash, /^[a-f0-9]{64}$/u);
  assert.equal(preview.state, 'needs-author-resolution');
  assert.equal(preview.applyAllowed, false);
  assert.deepEqual(preview.collisionReport, [{
    code: 'IDENTITY_LOCAL_ENTITY_NOT_FOUND', subjectId: 'identity-link-missing', blocksApply: true,
  }]);
  assert.deepEqual(await query(intent), wire);
  assert.deepEqual(
    await query({ ...intent, projectId: 'project-other-synthetic' }),
    expectedQueryFailure('E_ATLAS_SERIES_PORTABILITY_PROJECT_MISMATCH', 'PROJECT_MISMATCH'),
  );
  const invalidIntent = expectedQueryFailure('E_ATLAS_SERIES_PORTABILITY_PREVIEW_INTENT_INVALID', 'PREVIEW_INTENT_INVALID');
  assert.deepEqual(await query({ ...intent, previewPlan: {} }), invalidIntent);
  assert.deepEqual(await query({ ...intent, projectId: 'constructor' }), invalidIntent);
  for (const [field, key] of [['id', '__proto__'], ['localEntityId', 'constructor']]) {
    const link = { ...intent.identityLinks[0], [field]: key };
    assert.deepEqual(await query({ ...intent, identityLinks: [link] }), invalidIntent);
  }
  assert.deepEqual(bookSnapshot(book), initial);

  const oldRevision = { ...intent, expectedProjectRevisionId: preview.projectRevisionId };
  const scope = new AsyncLocalStorage();
  const marker = Symbol('publication check');
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readFile = fs.promises.readFile;
  let readScene = false;
  let paused = false;
  const mock = t.mock.method(fs.promises, 'readFile', async (file, ...options) => {
    if (scope.getStore() === marker) {
      // The tree counters read scenes with 'utf8'. This is the first snapshot's canonical byte read.
      if (file === scenePath && options.length === 0) {
        const bytes = await readFile(file, ...options);
        readScene = true;
        return bytes;
      }
      if (file === manifestPath && readScene && !paused) {
        paused = true;
        reached.resolve();
        await release.promise;
      }
    }
    return readFile(file, ...options);
  });
  const pending = scope.run(marker, () => query(oldRevision));
  let timer;
  let afterSetup;
  try {
    await Promise.race([
      reached.promise,
      pending.then(result => { throw new Error('Preview returned before publication latch: ' + JSON.stringify(result)); }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Preview never reached the publication snapshot')), 5000);
      }),
    ]);
    await command('atlas.entity.create', {
      projectId, editorMode: 'tiptap', entityId: 'entity-unrelated', name: 'Unrelated', entityKind: 'character',
    });
    afterSetup = bookSnapshot(book);
    assert.notDeepEqual(afterSetup, initial);
  } finally {
    clearTimeout(timer);
    release.resolve();
    // Complete the in-flight call before restoring the shared file method.
    await Promise.allSettled([pending]);
    mock.mock.restore();
  }

  assert.deepEqual(await pending, expectedQueryFailure(staleCode, 'PREVIEW_PUBLICATION_STALE'));
  assert.deepEqual(bookSnapshot(book), afterSetup);
  assert.deepEqual(await query(oldRevision), expectedQueryFailure(staleCode, 'PREVIEW_INPUT_REVISION_STALE'));
  assert.deepEqual(bookSnapshot(book), afterSetup);
});
