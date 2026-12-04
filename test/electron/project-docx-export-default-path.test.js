'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');

const ordinary = 'cmd.project.export.docxMin';
const reviewScene = 'cmd.project.review.exportDocxReviewPacket';
const reviewFull = 'cmd.project.review.exportFullManuscriptDocxReviewPacket';
const manifestName = 'project.craftsman.json';

function readBook(directory) {
  return fs.readdirSync(directory, { recursive: true }).sort().map(relative => {
    const file = path.join(directory, relative);
    return [relative, fs.statSync(file).isFile() ? fs.readFileSync(file) : null];
  });
}

function assertRefused(reply, code, reason) {
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.value?.error?.code, code, JSON.stringify(reply));
  assert.equal(reply.value.error.reason, reason);
}

async function assertExported(reply, outPath, expectedText) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.value.outPath, outPath);
  const bytes = fs.readFileSync(outPath);
  assert.equal(reply.value.bytesWritten, bytes.length);
  const bridge = await import('../../src/io/revisionBridge/index.mjs');
  const report = bridge.buildDocxContentPreviewFromZipBytes(bytes);
  const plan = bridge.buildDocxNovelImportPreviewPlanFromContentPreview(report);
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.deepEqual(plan.candidateCreatePlan.entries.map(entry => parseObservablePayload(entry.content).text), [expectedText]);
}

test('ordinary and Review DOCX suggest external paths without granting them write authority', { timeout: 12000 }, async t => {
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const blank = {
    content: '', title: '', documentId: '', kind: 'empty', metaEnabled: false, projectId: '', bookProfile: null,
  };
  assert.deepEqual(host.startup.events, [
    { channel: 'load-file-fulfilled' },
    { channel: 'editor:set-text', payload: blank },
    { channel: 'set-dirty', payload: { state: false, ack: null } },
  ]);
  assert.equal(host.startup.receiveCount, 1);
  assert.deepEqual(host.editor, { ...blank, generation: 0 });

  let sequence = 0;
  const invoke = async (phase, channel, command, payload = {}) => {
    const number = ++sequence;
    t.diagnostic(JSON.stringify({ kind: 'ingress', phase, number, command, requestId: payload.requestId }));
    const reply = await host.invoke(channel, command, payload);
    t.diagnostic(JSON.stringify({ kind: 'reply', phase, number, command, ok: reply?.ok,
      code: reply?.value?.error?.code ?? reply?.code }));
    return reply;
  };
  const library = path.join(host.documents, 'craftsman');
  const ambient = await invoke('startup-ambient', 'ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  assert.equal(ambient.ok, false, JSON.stringify(ambient));
  assert.equal(ambient.code, 'E_PROJECT_MANIFEST_UNAVAILABLE');
  assert.equal(fs.existsSync(path.join(library, 'Роман', manifestName)), false);
  assert.deepEqual(host.editor, { ...blank, generation: 0 });

  const name = 'Synthetic DOCX chooser book';
  const created = await invoke('setup', 'ui:command-bridge', 'cmd.project.lifecycle.create', { projectName: name });
  assert.equal(created.ok, true, JSON.stringify(created));
  const { projectId, documentId } = created.value;
  assert.equal(host.editor.projectId, projectId);
  assert.equal(host.editor.documentId, documentId);
  const tree = await invoke('setup', 'ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree));
  assert.equal(tree.projectId, projectId);
  const manuscript = 'Scene default destination.';
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, documentId, content: manuscript, plainText: manuscript, generation };
  const dirty = await invoke('setup', 'ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const saved = await invoke('setup', 'ui:command-bridge', 'cmd.project.save');
  assert.equal(saved.ok, true, JSON.stringify(saved));

  const book = path.join(library, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(book, manifestName), 'utf8'));
  assert.equal(manifest.projectId, projectId);
  const bindingKey = manifest.treeIdentity.nodes[documentId].bindingKey;
  assert.match(bindingKey, /^file:/u);
  const scene = path.join(book, bindingKey.slice('file:'.length));
  assert.equal(fs.readFileSync(scene, 'utf8'), manuscript);
  const bookBefore = readBook(book);
  const publicationCount = host.startup.receiveCount;
  const basename = path.parse(scene).name;
  const ordinaryDefault = path.join(library, `${basename}.docx`);
  const reviewName = `${basename}.review.docx`;
  const reviewDefault = path.join(library, reviewName);
  const internal = path.join(path.dirname(scene), 'inside.docx');

  async function exportOnce(phase, command, offer, selection, outPath) {
    const dialogs = [];
    host.dialog.showSaveDialog = async (window, options) => {
      assert.equal(window, host.window);
      dialogs.push(options.defaultPath);
      assert.deepEqual(options.filters, [{ name: 'DOCX', extensions: ['docx'] }]);
      return selection === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: selection };
    };
    const payload = { requestId: phase, confirmed: true, ...(outPath ? { outPath } : {}) };
    const reply = await invoke(phase, 'ui:command-bridge', command, payload);
    assert.deepEqual(dialogs, offer === null ? [] : [offer], JSON.stringify(reply));
    assert.deepEqual(readBook(book), bookBefore);
    assert.equal(host.startup.receiveCount, publicationCount);
    return reply;
  }

  await assertExported(await exportOnce('ordinary-default', ordinary, ordinaryDefault, ordinaryDefault), ordinaryDefault, manuscript);

  assertRefused(await exportOnce('review-scene-cancel', reviewScene, reviewDefault, null),
    'E_REVIEW_DOCX_EXPORT_CANCELED', 'EXPORT_DIALOG_CANCELED');
  assert.equal(fs.existsSync(reviewDefault), false);

  assertRefused(await exportOnce('review-full-picked-inside', reviewFull, reviewDefault, internal),
    'E_REVIEW_DOCX_EXPORT_TARGET_FORBIDDEN', 'EXTERNAL_TARGET_INSIDE_PROJECT_DENIED');
  assert.equal(fs.existsSync(internal), false);

  assertRefused(await exportOnce('ordinary-explicit-inside', ordinary, null, null, internal),
    'E_EXPORT_TARGET_FORBIDDEN', 'EXTERNAL_TARGET_INSIDE_PROJECT_DENIED');
  assert.equal(fs.existsSync(internal), false);

  const explicit = path.join(host.root, 'explicit.docx');
  await assertExported(await exportOnce('ordinary-explicit-outside', ordinary, null, null, explicit), explicit, manuscript);

  fs.mkdirSync(reviewDefault);
  const fallback = path.join(host.documents, reviewName);
  assertRefused(await exportOnce('review-invalid-library-fallback', reviewScene, fallback, null),
    'E_REVIEW_DOCX_EXPORT_CANCELED', 'EXPORT_DIALOG_CANCELED');
  assert.equal(fs.existsSync(fallback), false);
  assert.deepEqual(fs.readdirSync(reviewDefault), []);
});
