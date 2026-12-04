'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const transaction = require('../../src/core/project-transaction-v1.cjs');

const projectId = 'project-map-promotion';
const parentNodeId = 'tree-node-' + '1'.repeat(32);
const label = '🧪 Авторский текст [cards]';
const mapId = 'own-map';
const nodeId = 'own-note';
const relativePath = 'roman/01_Chapter/02 New scene.txt';
const targetRole = relativePath + '.wp201-commit.json';

async function fixture(t) {
  const model = await import('../../src/core/project-tree-cohort-v1.mjs');
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'map-promotion-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'project.craftsman.json');
  const source = { id: nodeId, nodeKind: 'note', label, position: { x: 17, y: -4 }, target: { kind: '', id: '' } };
  const manifest = { schemaVersion: 1, projectId, lastCommandId: 9,
    treeIdentity: { schemaVersion: 1, nodes: {
      [parentNodeId]: { bindingKey: 'file:roman/01_Chapter', kind: 'chapter-folder', present: true },
    } },
    manualMaps: { schemaVersion: 'manualMap.author.v1', maps: {
      [mapId]: { id: mapId, nodes: { [nodeId]: source, adjacent: { id: 'adjacent', label: 'Adjacent' } },
        edges: { link: { from: nodeId, to: 'adjacent' } } },
    } },
  };
  const before = JSON.stringify(manifest) + '\n';
  const original = 'roman/01_Chapter/01_Existing.txt';
  await fs.mkdir(path.join(root, 'roman/01_Chapter'), { recursive: true });
  await fs.writeFile(manifestPath, before);
  await fs.writeFile(path.join(root, original), 'Existing manuscript');
  const input = {
    projectId, mapId, nodeId, parentNodeId, relativePath, manifestPath,
    beforeManifestText: before, operationId: 'promotion-test', expectedTreeRevision: 0,
    notesText: null, commentsText: null, sourceDigest: model.readManualMapScenePromotionSource(manifest, { projectId, mapId, nodeId }).sourceDigest,
  };
  const options = { manifestPath, revision: 1, revalidate() {}, async publishManifest({ manifestPath: target, expectedText, nextText }) {
    assert.equal(target, manifestPath);
    assert.equal(await fs.readFile(target, 'utf8'), expectedText);
    await fs.writeFile(target, nextText);
  } };
  const read = target => fs.readFile(path.join(root, target), 'utf8');
  return { model, root, manifest, input, before, original, options, read, manifestPath };
}

test('published promotion packet regenerates and exact Undo keeps the source and neighboring manuscript', async t => {
  const f = await fixture(t);
  const plan = f.model.planManualMapScenePromotion(f.input);
  assert.equal(f.model.validateProjectTreeCohort(plan), plan);
  const sceneId = plan.createdNodeIds[0];
  const savedManifest = JSON.parse(plan.manifestText);
  const [beforeMap, afterMap] = [f.manifest, savedManifest].map(manifest => manifest.manualMaps.maps[mapId]);
  assert.deepEqual(afterMap.nodes[nodeId], { ...beforeMap.nodes[nodeId], target: { kind: 'scene', id: sceneId } });
  assert.deepEqual(afterMap.nodes.adjacent, beforeMap.nodes.adjacent);
  assert.deepEqual(afterMap.edges, beforeMap.edges);
  assert.equal(savedManifest.treeIdentity.nodes[sceneId].bindingKey, 'file:' + relativePath);
  const one = await transaction.commitProjectTransaction({ ...f.options, treeCohort: plan });
  assert.equal(one.treeRevision, 1);
  assert.equal(parseObservablePayload(await f.read(relativePath)).text, label);
  assert.equal(JSON.parse(await f.read(targetRole)).transactionId, one.transactionId);
  const byReader = await transaction.readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId });
  assert.equal(byReader.lastMutation.canUndo, true);
  assert.equal(byReader.retainedPacket.plan.kind, 'manual-map-promote-scene');
  const undoInput = { projectId, expectedTreeRevision: 1, lastMutation: one.transactionId,
    operationId: 'explicit-undo', receipt: byReader.receipt, retainedPacket: byReader.retainedPacket,
    currentManifestText: plan.manifestText };
  const inventory = [
    { relativePath, role: 'scene', contentBase64: Buffer.from(await f.read(relativePath)).toString('base64') },
    { relativePath: targetRole, role: 'sceneCommit', contentBase64: Buffer.from(await f.read(targetRole)).toString('base64') },
  ];
  assert.throws(() => f.model.planProjectTreeUndo({ ...undoInput, currentInventory: [
    { ...inventory[0], contentBase64: Buffer.from('later saved draft').toString('base64') }, inventory[1],
  ] }), { code: 'E_TREE_UNDO_CAS' });
  const undone = await transaction.commitProjectTransaction({ ...f.options, revision: 2,
    treeCohort: f.model.planProjectTreeUndo({ ...undoInput, currentInventory: inventory }) });
  assert.equal(undone.treeRevision, 2);
  assert.equal(await f.read('project.craftsman.json'), f.before);
  for (const relative of [relativePath, targetRole]) await assert.rejects(f.read(relative), { code: 'ENOENT' });
  assert.equal(await f.read(f.original), 'Existing manuscript');
  const after = await transaction.readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId });
  assert.equal(after.lastMutation.kind, 'undo');
  assert.equal(after.retainedPacket.plan.input.retainedPacket.plan.kind, 'manual-map-promote-scene');
});

test('promotion refuses foreign sources, changed binding and any occupied scene; unfinished publication recovers', async t => {
  const f = await fixture(t);
  assert.throws(() => f.model.planManualMapScenePromotion({ ...f.input, projectId: 'other' }), { code: 'E_MAP_PROMOTION_PROJECT' });
  assert.throws(() => f.model.planManualMapScenePromotion({ ...f.input, sourceDigest: 'different' }), { code: 'E_MAP_PROMOTION_SOURCE_STALE' });
  assert.throws(() => f.model.planManualMapScenePromotion({ ...f.input, relativePath: 'roman/outside.txt' }), { code: 'E_MAP_PROMOTION_PARENT' });
  const plan = f.model.planManualMapScenePromotion(f.input);
  await fs.writeFile(path.join(f.root, relativePath), 'independent file');
  await assert.rejects(transaction.commitProjectTransaction({ ...f.options, treeCohort: plan }), { code: 'E_TREE_COHORT_UNKNOWN_BYTES' });
  assert.equal(await f.read(relativePath), 'independent file');
  assert.equal(await f.read('project.craftsman.json'), f.before);
  await fs.unlink(path.join(f.root, relativePath));
  await assert.rejects(transaction.commitProjectTransaction({ ...f.options, treeCohort: plan,
    afterTreeFilesPublish() { throw new Error('test cut before durable receipt'); },
  }), /test cut before durable receipt/);
  assert.equal(parseObservablePayload(await f.read(relativePath)).text, label);
  assert.equal((await transaction.recoverProjectTransaction(f.options)).outcome, 'UNCOMMITTED_ROLLED_BACK');
  assert.equal(await f.read('project.craftsman.json'), f.before);
  assert.equal(await f.read(f.original), 'Existing manuscript');
  for (const relative of [relativePath, targetRole]) await assert.rejects(f.read(relative), { code: 'ENOENT' });
  assert.equal((await transaction.readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId })).treeRevision, 0);
});

test('committed promotion marker validates through the existing domain event contract', async () => {
  const domain = await import('../../src/core/domainEvents.mjs');
  const event = domain.buildCommittedMapScenePromotionEvent({ projectId, mapId, nodeId, sceneId: 'own-scene',
    commandSeq: 10, previousStateHash: 'a'.repeat(64), nextStateHash: 'b'.repeat(64) });
  assert.equal(event.type, 'MapNodePromoted');
  assert.deepEqual(event.payload, { projectId, mapId, nodeId, targetKind: 'scene', targetId: 'own-scene',
    promotionKind: 'explicitAuthorPromotion' });
  assert.equal(domain.validateCoreDomainEvent(event).ok, true);
});
