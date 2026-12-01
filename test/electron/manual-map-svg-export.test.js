'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');

const exportCommand = 'manualMap.export.imagePdf';
const canceledCode = 'E_MANUAL_MAP_EXPORT_CANCELED';
const canceledReason = 'MANUAL_MAP_EXPORT_CANCELED';
const projectName = 'Synthetic MAC-14 SVG';
const mapId = 'mac14-harbor';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function inventory(directory) {
  return fs.readdirSync(directory, { recursive: true }).sort().map(relative => {
    const file = path.join(directory, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) return [relative, 'directory'];
    assert.equal(stat.isFile(), true, relative);
    return [relative, 'file', stat.size, sha256(fs.readFileSync(file))];
  });
}

function authoredFiles(rows) {
  return rows.filter(([name]) => name !== '.stage10-local' && !name.startsWith('.stage10-local/'));
}

function manifestIdentity(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  assert.equal(stat.isFile(), true);
  return { inode: String(stat.ino), modifiedNs: String(stat.mtimeNs) };
}

test('Export SVG keeps author files byte-identical and a canceled picker makes no writes', {
  skip: process.platform !== 'darwin' && 'Physical SVG uses the macOS exclusive publisher',
}, async t => {
  const host = await openMain(t);
  const keepEvidence = process.env.YALKEN_TEST_KEEP_MANUAL_MAP_SVG_FIXTURE === '1';
  if (!keepEvidence) t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const evidence = path.join(host.root, 'svg-evidence');
  if (keepEvidence) fs.mkdirSync(evidence);
  function saveEvidence(name, value) {
    if (keepEvidence) fs.writeFileSync(path.join(evidence, name), value, { flag: 'wx' });
  }
  function saveJson(name, value) {
    saveEvidence(name, JSON.stringify(value, null, 2) + '\n');
  }

  const invoke = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function success(id, payload) {
    const wire = await invoke(id, payload);
    assert.equal(wire.ok, true, JSON.stringify({ id, wire }));
    return wire.value;
  }
  const { projectId } = await success('cmd.project.lifecycle.create', { projectName });
  const binding = { projectId, mapId, editorMode: 'tiptap' };
  await success('manualMap.create', { ...binding, title: 'Маршрут MAC-14' });
  await success('manualMap.node.add', {
    ...binding, nodeId: 'dock', nodeKind: 'note', label: 'Пристань & маяк', position: { x: 12, y: 24 },
  });
  await success('manualMap.node.add', {
    ...binding, nodeId: 'trail', nodeKind: 'note', label: 'Тропа 🧭', position: { x: 140, y: 64 },
  });
  await success('manualMap.edge.add', {
    ...binding, edgeId: 'walk', edgeKind: 'link', fromNodeId: 'dock', toNodeId: 'trail', label: 'Переход',
  });
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifest = path.join(book, 'project.craftsman.json');
  const userData = path.join(host.root, 'userData');
  const targetDir = path.join(host.root, 'selected');
  fs.mkdirSync(targetDir);
  const target = path.join(targetDir, 'mac14-map.svg');
  const snapshot = () => ({
    book: inventory(book), userData: inventory(userData), target: inventory(targetDir),
    manifestIdentity: manifestIdentity(manifest),
  });
  const before = snapshot();
  const beforeBytes = fs.readFileSync(manifest);
  const map = JSON.parse(beforeBytes).manualMaps.maps[mapId];
  assert.deepEqual(Object.keys(map.nodes).sort(), ['dock', 'trail']);
  assert.deepEqual(Object.keys(map.edges), ['walk']);
  assert.deepEqual([map.edges.walk.fromNodeId, map.edges.walk.toNodeId], ['dock', 'trail']);
  assert.deepEqual(before.target, []);

  const picker = [];
  host.dialog.showSaveDialog = async (window, options) => {
    picker.push({ boundWindow: window === host.window, options });
    return { canceled: false, filePath: target };
  };
  saveEvidence('MANIFEST-BEFORE.bin', beforeBytes);
  saveJson('BEFORE.json', before);
  const wire = await invoke(exportCommand, binding);
  saveJson('EXPORT-WIRE.json', wire);
  const afterBytes = fs.readFileSync(manifest);
  const after = snapshot();
  saveEvidence('MANIFEST-AFTER.bin', afterBytes);
  saveJson('AFTER.json', after);
  saveJson('PICKER.json', picker);
  assert.equal(wire.ok, true, JSON.stringify(wire));
  const { receipt, export: response } = wire.value;
  assert.equal(receipt.status, 'APPLIED');
  assert.equal(receipt.commandId, exportCommand);
  assert.equal(receipt.capabilityRevalidated, true);
  assert.equal(receipt.storageWritten, true);
  assert.equal(response.format, 'svg');
  assert.equal(response.localFileWritten, true);
  assert.equal(picker.length, 1);
  assert.equal(picker[0].boundWindow, true);
  assert.equal(picker[0].options.defaultPath, 'manual-map.svg');
  assert.deepEqual(picker[0].options.filters, [{ name: 'Scalable Vector Graphics', extensions: ['svg'] }]);

  const svg = fs.readFileSync(target);
  assert.equal(svg.length, response.byteLength);
  assert.equal(sha256(svg), response.svgSha256);
  assert.deepEqual(after.target, [['mac14-map.svg', 'file', svg.length, sha256(svg)]]);
  const image = svg.toString('utf8');
  assert.equal([...image.matchAll(/<circle\b/gu)].length, 2);
  assert.match(image, /<circle cx="102" cy="104"/u);
  assert.match(image, /<circle cx="230" cy="144"/u);
  assert.match(image, />Пристань &amp; маяк<\/text>/u);
  assert.match(image, />Тропа 🧭<\/text>/u);
  assert.equal([...image.matchAll(/<line\b/gu)].length, 1);
  assert.match(image, /<line x1="102" y1="104" x2="230" y2="144"/u);
  assert.deepEqual(afterBytes, beforeBytes);
  assert.deepEqual(after.manifestIdentity, before.manifestIdentity);
  assert.deepEqual(authoredFiles(after.book), authoredFiles(before.book));

  let canceledCalls = 0;
  host.dialog.showSaveDialog = async () => {
    canceledCalls += 1;
    return { canceled: true };
  };
  const canceled = await invoke(exportCommand, binding);
  const afterCancel = snapshot();
  saveJson('CANCEL-WIRE.json', canceled);
  saveJson('AFTER-CANCEL.json', afterCancel);
  assert.equal(canceledCalls, 1);
  assert.equal(canceled.ok, false);
  assert.equal(canceled.reason, canceledReason);
  assert.equal(canceled.value.error.code, canceledCode);
  assert.equal(canceled.value.error.reason, canceledReason);
  assert.deepEqual(afterCancel, after);
});
