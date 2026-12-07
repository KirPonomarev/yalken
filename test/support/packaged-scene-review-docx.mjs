import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import authorityCodec from '../../src/core/word-review-authority-codec-v1.cjs';
import documentCodec from '../../src/core/document-content-envelope-v1.cjs';

const profile = 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20';
const projectName = 'Synthetic packaged scene Review DOCX';
const first = ['Перенесённая сцена · Cafe\u0301 🧭', 'עברית · العربية'];
const second = ['Соседняя сцена · Ω 👩🏽‍💻', '最後'];
const reviewCommand = 'cmd.project.review.exportDocxReviewPacket';
const fullReviewCommand = 'cmd.project.review.exportFullManuscriptDocxReviewPacket';
const authorityPath = '.yalken/word-review/return-authority-store.v1.json';
const workWindowMs = 80000;
const exportWindowMs = 25000;
const quitWindowMs = 8000;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const shaField = value => `sha256:${sha256(value)}`;
const receipt = (phase, fields = {}) => console.log(JSON.stringify({ phase, ...fields }));

function isWithin(parent, child) {
  const remainder = relative(parent, child);
  return remainder !== '' && !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith('../');
}

function isPackagedEditor(url, rendererPath) {
  const target = new URL(url || 'about:blank');
  return target.protocol === 'file:' && fileURLToPath(target) === rendererPath
    && target.searchParams.get('PRODUCT_PROFILE') === profile
    && target.searchParams.get('USE_TIPTAP') === '1';
}

function stockRendererReady(document, browser) {
  const host = document.querySelector('#editor[data-editor-surface="tiptap"]');
  const view = host?.querySelector('.tiptap.ProseMirror');
  const api = browser.electronAPI;
  return document.readyState === 'complete' && document.visibilityState === 'visible'
    && host?.isConnected && view?.isConnected && view.editor?.isDestroyed === false
    && view.editor.view.dom === view
    && document.querySelector('[data-save-state]')?.textContent === 'Save: saved'
    && typeof browser.require === 'undefined'
    && typeof api?.onEditorSetText === 'function' && typeof api?.invokeUiCommandBridge === 'function'
    && typeof api?.invokeWorkspaceQueryBridge === 'function' ? String(browser.location.href) : null;
}

function workTimeout(deadline, requestLimit, now = performance.now()) {
  const remaining = Math.floor(deadline - now);
  if (remaining <= 0) throw new Error('packaged work budget exhausted before the next operation');
  return Math.min(remaining, requestLimit);
}

function readOwnedFile(file) {
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && realpathSync(file) === file, 'expected a physical owned file');
  return readFileSync(file);
}

function inventory(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true }).sort().map(entry => {
    const file = join(root, entry);
    const stat = lstatSync(file, { bigint: true });
    const mode = Number(stat.mode & 0o777n);
    if (stat.isDirectory()) return [entry, { kind: 'directory', mode }];
    return [entry, { kind: 'file', mode, inode: String(stat.ino), modified: String(stat.mtimeNs),
      sha256: sha256(readOwnedFile(file)) }];
  }));
}

async function until(read, label, timeout = 9000, onDeadline) {
  const deadline = performance.now() + timeout;
  for (let remaining = timeout; remaining > 0; remaining = deadline - performance.now()) {
    const found = await read(Math.ceil(remaining));
    if (found) return found;
    await delay(Math.max(0, Math.min(80, deadline - performance.now())));
  }
  const error = new Error(`${label}: readiness deadline exceeded`);
  onDeadline?.(error);
  throw error;
}

function stopFileEvidence(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) return { state: 'unreadable-shape' };
    const bytes = readOwnedFile(file);
    return { state: 'read', bytes: bytes.length, sha256: shaField(bytes) };
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable', code: error.code || error.name };
  }
}

// Chromium's inherited debugging pipe uses FD 3 for requests and FD 4 for
// replies. The runner has no debugger listener and the app gets no Main inspector.
function connectPipe(child) {
  const [send, receive] = child.stdio.slice(3);
  const awaiting = new Map();
  let serial = 0;
  let remaining = Buffer.alloc(0);
  let failure;

  function close(error) {
    failure ||= error;
    for (const waiter of awaiting.values()) waiter.reject(failure);
  }

  receive.on('data', bytes => {
    if (failure) return;
    try {
      remaining = Buffer.concat([remaining, bytes]);
      assert.ok(remaining.length <= 1024 * 1024, 'debugging reply too large');
      let end;
      while ((end = remaining.indexOf(0)) !== -1) {
        const reply = JSON.parse(remaining.subarray(0, end).toString('utf8'));
        remaining = remaining.subarray(end + 1);
        const waiter = awaiting.get(reply.id);
        if (!waiter) continue;
        if (reply.error) waiter.reject(new Error(`${waiter.method}: ${reply.error.message}`));
        else waiter.resolve(reply.result);
      }
    } catch (error) {
      close(error);
    }
  });
  receive.on('end', () => close(new Error('packaged debugging pipe closed')));
  send.on('error', close);
  receive.on('error', close);
  child.on('error', close);
  child.on('exit', (code, signal) => close(new Error(`packaged process exited: ${code ?? signal}`)));

  return (method, params = {}, sessionId, timeout = 10000) => {
    if (failure) throw failure;
    const id = ++serial;
    let timer;
    return new Promise((resolveReply, reject) => {
      awaiting.set(id, { method, resolve: resolveReply, reject });
      timer = setTimeout(() => reject(new Error(`${method}: reply deadline exceeded`)), timeout);
      send.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    }).finally(() => {
      clearTimeout(timer);
      awaiting.delete(id);
    });
  };
}

function inspectDocx(file, forbiddenText, timeout = 5000, fullSha256 = '') {
  const reader = `
import hashlib, io, json, sys, zipfile
from xml.etree import ElementTree as ET

source = sys.argv[1]
full_sha256 = sys.argv[3]
if full_sha256:
    with open(source, 'rb') as physical:
        readback = physical.read(2 * 1024 * 1024 + 1)
    assert len(readback) <= 2 * 1024 * 1024
    assert hashlib.sha256(readback).hexdigest() == full_sha256
    source = io.BytesIO(readback)
with zipfile.ZipFile(source) as docx:
    parts = docx.infolist()
    assert len(parts) == len({part.filename for part in parts}) <= 64
    assert sum(part.file_size for part in parts) <= 2 * 1024 * 1024
    assert docx.testzip() is None
    word = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
    forbidden = json.loads(sys.argv[2])
    for part in parts:
        if part.filename.startswith('word/') and part.filename.endswith('.xml'):
            story = ET.fromstring(docx.read(part))
            text = ''.join(node.text or '' for node in story.iter()
                           if node.tag in (word + 't', word + 'delText', word + 'instrText', word + 'delInstrText'))
            assert all(value not in text for value in forbidden), part.filename
    body = ET.fromstring(docx.read('word/document.xml')).find(word + 'body')
    assert body is not None
    assert all(node.tag in (word + 'p', word + 'sectPr') for node in body)
    paragraphs = body.findall(word + 'p')
    if full_sha256:
        assert [node.tag for node in body] == [word + 'p'] * 4 + [word + 'sectPr']
        internal = [p.findall(word + 'pPr/' + word + 'sectPr') for p in paragraphs]
        assert [len(sections) for sections in internal] == [0, 1, 0, 0]
        assert [node.attrib.get(word + 'val') for node in internal[1][0].findall(word + 'type')] == ['nextPage']
        assert not body[-1].findall(word + 'type')
    print(json.dumps([''.join(node.text or '' for node in p.iter(word + 't')) for p in paragraphs]))
`;
  return JSON.parse(execFileSync('/usr/bin/python3', ['-c', reader, file, JSON.stringify(forbiddenText),
    fullSha256], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 }));
}

function requireTreeChild(parent, id, kind) {
  const matches = Array.isArray(parent?.children) ? parent.children.filter(row => row?.nodeId === id) : [];
  assert.equal(matches.length, 1, `expected one direct ${kind} ${id}`);
  assert.equal(matches[0].kind, kind, `unexpected kind for ${id}`);
  return matches[0];
}

async function readFreshTree(read, phase, beforeRetry) {
  const stale = 'E_TREE_READ_STALE';
  let reply = await read();
  receipt(phase, { attempt: 1, reply });
  if (reply?.ok === false && Object.keys(reply).sort().join(',') === 'code,error,ok,reason'
    && reply.error === stale && reply.code === stale && reply.reason === stale) {
    // A refused projection has no usable revision. Take a single fresh read.
    if (beforeRetry) await beforeRetry();
    reply = await read();
    receipt(phase, { attempt: 2, reply });
  }
  return reply;
}

function readInitialTreeBindings(manifest, projectId, firstId, wireId) {
  assert.equal(manifest.projectId, projectId, 'initial saved manifest project');
  assert.equal(wireId, 'roman/Imported/01 Начало.txt', 'stock first scene path');
  const nodes = Object.entries(manifest.treeIdentity.nodes);
  const bindingId = (key, kind) => {
    const matches = nodes.filter(([, node]) => node?.bindingKey === key && node.present === true);
    assert.equal(matches.length, 1, `expected one live initial binding ${key}`);
    const [[id, node]] = matches;
    assert.equal(node.kind, kind, `unexpected initial kind for ${key}`);
    assert.match(id, /^tree-node-[a-f0-9]{32}$/u);
    return id;
  };
  const tabId = bindingId('virtual:roman-tab-root', 'roman-tab-root');
  const romanId = bindingId('file:roman', 'roman-root');
  const chapterId = bindingId('file:roman/Imported', 'chapter-folder');
  assert.equal(bindingId(`file:${wireId}`, 'scene'), firstId, 'initial stable scene binding');
  return { tabId, romanId, chapterId };
}

function requireInitialTree(reply, projectId, firstId, { tabId, romanId, chapterId }) {
  assert.equal(reply?.ok, true, 'initial tree read was refused or malformed');
  assert.equal(reply.projectId, projectId, 'unexpected original tree project');
  assert.deepEqual([reply.treeRevision, reply.lastMutation], [0, null], 'expected original tree revision');
  assert.deepEqual([reply.root?.nodeId, reply.root?.kind], [tabId, 'roman-tab-root']);
  const origin = requireTreeChild(reply.root, romanId, 'roman-root');
  const chapter = requireTreeChild(origin, chapterId, 'chapter-folder');
  assert.equal(reply.root.children.filter(row => row?.kind === 'roman-root').length, 1);
  assert.equal(origin.children.filter(row => row?.kind === 'chapter-folder').length, 1);
  assert.deepEqual([chapter.name, chapter.imported], ['Imported', true]);
  assert.ok(Array.isArray(chapter.children));
  assert.deepEqual(chapter.children.map(row => [row?.nodeId, row?.kind]), [[firstId, 'scene']]);
  return { origin, chapter };
}

async function readMoveTreeRevision(read, { projectId, baseline, originId, chapterId, firstId, secondId, destination }) {
  const reply = await readFreshTree(read, 'move-tree-read');
  assert.equal(reply?.ok, true, 'Move tree read was refused or malformed');
  assert.equal(reply.projectId, projectId, 'unexpected Move tree project');
  assert.ok(Number.isSafeInteger(reply.treeRevision) && reply.treeRevision >= 0, 'invalid Move tree revision');
  assert.equal(reply.treeRevision, baseline.treeRevision, 'tree revision changed before the first Move');
  assert.deepEqual([reply.root?.nodeId, reply.root?.kind], [baseline.root.nodeId, 'roman-tab-root']);
  const origin = requireTreeChild(reply.root, originId, 'roman-root');
  const chapter = requireTreeChild(origin, chapterId, 'chapter-folder');
  requireTreeChild(chapter, firstId, 'scene');
  requireTreeChild(chapter, secondId, 'scene');
  assert.ok(typeof destination === 'string' && destination.length > 0 && destination !== chapterId,
    'expected a distinct destination chapter');
  requireTreeChild(origin, destination, 'chapter-folder');
  return reply.treeRevision;
}

async function exercise(cdp, budget, rendererPath, root, setPhase, setStopEvidence) {
  const target = await until(async timeout => {
    const { targetInfos } = await cdp('Target.getTargets', {}, undefined, timeout);
    const pages = targetInfos.filter(target => target.type === 'page' && isPackagedEditor(target.url, rendererPath));
    assert.ok(pages.length <= 1, 'packaged renderer target must be unique');
    return pages[0];
  }, 'packaged editor target', 14000);
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  assert.ok(sessionId);
  const send = (method, params, timeout) => cdp(method, params, sessionId, timeout);
  async function evaluate(expression, timeout) {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
    if (reply.exceptionDetails) {
      throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    }
    return reply.result.value;
  }
  const command = (commandId, payload = {}, timeout) => evaluate(
    `window.electronAPI.invokeUiCommandBridge(${JSON.stringify({ commandId, payload })})`, timeout);
  const query = (queryId, payload = {}) => evaluate(
    `window.electronAPI.invokeWorkspaceQueryBridge(${JSON.stringify({ queryId, payload })})`);
  async function ok(id, payload) {
    const reply = await command(id, payload);
    assert.equal(reply?.ok, true, JSON.stringify({ id, reply }));
    assert.equal(reply.value?.ok, true, JSON.stringify({ id, reply }));
    return reply.value;
  }

  setPhase('stock-preload');
  const shellUrl = await until(timeout => evaluate(`(${stockRendererReady})(document, window)`, timeout),
    'visible stock document, mounted Tiptap and startup Save state');
  assert.ok(isPackagedEditor(shellUrl, rendererPath));
  const collabScopeReply = await query('query.collabScopeLocal');
  const optionalSystemDisabled = 'WRITER_LOCAL_PROFILE_OPTIONAL_SYSTEM_DISABLED';
  assert.deepEqual(collabScopeReply, {
    ok: false, error: optionalSystemDisabled, code: optionalSystemDisabled,
    reason: optionalSystemDisabled, profileId: profile,
  });
  await evaluate(`
    window.__packagedReviewDocxPublication = { serial: 0 };
    window.electronAPI.onEditorSetText(({ projectId, documentId, content }) => {
      window.__packagedReviewDocxPublication = {
        serial: window.__packagedReviewDocxPublication.serial + 1, projectId, documentId, content,
      };
    });
  `);
  receipt('stock-preload', { profile, mountedTiptap: true, startupSaveState: 'Save: saved', collabScopeReply });

  setPhase('synthetic-donor');
  const { projectId, documentId: firstId, created, stage10Bootstrap } = await ok('cmd.project.lifecycle.create', {
    projectName,
  });
  assert.ok(created && stage10Bootstrap?.ok && projectId && firstId, 'stock synthetic book create');
  const book = join(root, 'Documents', 'craftsman', projectName);
  assert.equal(realpathSync(book), book);
  const manifestPath = join(book, 'project.craftsman.json');
  const publication = timeout => evaluate('window.__packagedReviewDocxPublication', timeout);
  const published = (id, after = 0) => until(async timeout => {
    const last = await publication(timeout);
    return last.projectId === projectId && last.documentId === id && last.serial > after && last;
  }, 'current scene publication');
  const saveState = timeout => evaluate("document.querySelector('[data-save-state]')?.textContent", timeout);
  function scene(id) {
    const manifest = JSON.parse(readOwnedFile(manifestPath));
    assert.equal(manifest.projectId, projectId);
    const binding = manifest.treeIdentity.nodes[id];
    assert.deepEqual([binding?.kind, binding?.present], ['scene', true]);
    assert.match(binding.bindingKey, /^file:roman\/[^\r\n]+\.txt$/u);
    const wireId = binding.bindingKey.slice(5);
    const file = resolve(book, wireId);
    assert.ok(isWithin(book, file));
    return { file, wireId };
  }
  async function open(id) {
    const { serial } = await publication();
    assert.equal((await ok('cmd.project.document.open', { projectId, nodeId: id })).documentId, id);
    return published(id, serial);
  }
  async function writeScene(id, paragraphs) {
    const editable = '#editor .tiptap.ProseMirror[contenteditable="true"]';
    await until(timeout => evaluate(`
      (() => {
        const editor = document.querySelector(${JSON.stringify(editable)});
        if (!editor || !editor.getClientRects().length) return false;
        editor.focus();
        return document.activeElement === editor;
      })()
    `, timeout), 'visible editable scene');
    for (const [index, text] of paragraphs.entries()) {
      if (index) {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await send('Input.dispatchKeyEvent', { ...enter, type: 'rawKeyDown' });
        await send('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
      }
      await send('Input.insertText', { text });
    }
    await until(async timeout => (await saveState(timeout)) === 'Save: unsaved', 'real editor draft');
    await ok('cmd.project.save');
    await until(async timeout => (await saveState(timeout)) === 'Save: saved', 'ordinary Save receipt');
    const bytes = readOwnedFile(scene(id).file);
    const decoded = documentCodec.parseObservablePayload(bytes.toString('utf8'));
    assert.equal(decoded.issue, null);
    assert.equal(decoded.text, paragraphs.join('\n'));
    return bytes;
  }
  const readTree = () => query('query.projectTree', { tab: 'roman', projectId });
  const createNode = (parentNodeId, kind, name) =>
    ok('cmd.project.tree.createNode', { projectId, parentNodeId, kind, name });
  await published(firstId);
  const beforeMove = scene(firstId);
  const firstBytes = await writeScene(firstId, first);
  setPhase('initial-tree-baseline');
  const firstMarkerPath = `${beforeMove.file}.wp201-commit.json`;
  const treeMarkerPath = `${manifestPath}.wp201-tree-commit.json`;
  const journalPath = `${manifestPath}.wp201-transaction.json`;
  setStopEvidence(() => ({
    selected: stopFileEvidence(beforeMove.file), manifest: stopFileEvidence(manifestPath),
    sceneMarker: stopFileEvidence(firstMarkerPath), treeMarker: stopFileEvidence(treeMarkerPath),
    journal: stopFileEvidence(journalPath),
  }));
  async function readInitialWitness() {
    const editing = await evaluate(`
      (({ projectId, documentId, serial }) => ({ projectId, documentId, serial,
        state: document.querySelector('[data-save-state]')?.textContent }))(window.__packagedReviewDocxPublication)
    `);
    assert.deepEqual([editing.projectId, editing.documentId, editing.state], [projectId, firstId, 'Save: saved']);
    assert.ok(Number.isSafeInteger(editing.serial) && editing.serial > 0);
    const manifest = JSON.parse(readOwnedFile(manifestPath));
    const bindings = readInitialTreeBindings(manifest, projectId, firstId, beforeMove.wireId);
    assert.deepEqual(readOwnedFile(beforeMove.file), firstBytes, 'initial physical scene changed after Save');
    const markerBytes = readOwnedFile(firstMarkerPath);
    const marker = JSON.parse(markerBytes);
    assert.deepEqual([marker.scenePath, marker.manifestPath, marker.sceneDigest],
      [beforeMove.file, manifestPath, sha256(firstBytes)]);
    assert.match(marker.transactionId, /^[a-f0-9]{64}$/u);
    assert.ok(Number.isSafeInteger(marker.revision) && marker.revision > 0);
    assert.throws(() => lstatSync(treeMarkerPath), { code: 'ENOENT' });
    assert.throws(() => lstatSync(journalPath), { code: 'ENOENT' });
    return { editing, bindings, markerSHA256: sha256(markerBytes) };
  }
  const initialWitness = await readInitialWitness();
  const assertInitialWitness = async () => {
    assert.deepEqual(await readInitialWitness(), initialWitness, 'initial saved fixture changed during the tree read');
  };
  const baseline = await readFreshTree(readTree, 'baseline-tree-read', assertInitialWitness);
  const { origin, chapter } = requireInitialTree(baseline, projectId, firstId, initialWitness.bindings);
  await assertInitialWitness();
  setStopEvidence(undefined);
  setPhase('synthetic-donor');
  const { nodeId: secondId } = await createNode(chapter.nodeId, 'scene', 'Соседняя сцена');
  assert.ok(secondId && secondId !== firstId);
  await open(secondId);
  const secondBytes = await writeScene(secondId, second);
  const { nodeId: destination } = await createNode(origin.nodeId, 'chapter-folder', 'Новая глава');
  const treeRevision = await readMoveTreeRevision(readTree, {
    projectId, baseline, originId: origin.nodeId, chapterId: chapter.nodeId, firstId, secondId, destination,
  });
  const moved = await ok('cmd.project.tree.moveNode', {
    projectId, nodeId: firstId, targetParentNodeId: destination, targetIndex: 0, expectedTreeRevision: treeRevision,
  });
  assert.deepEqual([moved.nodeId, moved.treeRevision], [firstId, treeRevision + 1]);
  const selected = scene(firstId);
  assert.notEqual(selected.file, beforeMove.file);
  const destinationBinding = JSON.parse(readOwnedFile(manifestPath)).treeIdentity.nodes[destination];
  assert.deepEqual([destinationBinding?.kind, destinationBinding?.present], ['chapter-folder', true]);
  assert.equal(destinationBinding.bindingKey, `file:${dirname(selected.wireId)}`);
  assert.throws(() => lstatSync(beforeMove.file), { code: 'ENOENT' });
  assert.deepEqual(readOwnedFile(selected.file), firstBytes);
  assert.deepEqual(readOwnedFile(scene(secondId).file), secondBytes);
  const active = await open(firstId);
  assert.deepEqual(Buffer.from(active.content, 'utf8'), firstBytes);
  await until(async timeout => (await saveState(timeout)) === 'Save: saved', 'clean scene after stock Open');

  const outPath = join(root, 'external', 'scene-review.docx');
  mkdirSync(join(root, 'external'), { mode: 0o700 });
  assert.ok(!isWithin(book, outPath));
  assert.throws(() => lstatSync(outPath), { code: 'ENOENT' });
  const before = inventory(book);
  assert.ok(!Object.hasOwn(before, authorityPath));
  const requestId = 'int08-packaged-scene-review';
  const keyRoot = join(root, 'appData', 'craftsman', 'review-round-keys-v1');
  assert.throws(() => lstatSync(keyRoot), { code: 'ENOENT' });
  const storePath = join(book, authorityPath);
  const siblingPath = scene(secondId).file;
  setStopEvidence(() => ({
    docx: stopFileEvidence(outPath), authority: stopFileEvidence(storePath),
    selected: stopFileEvidence(selected.file), sibling: stopFileEvidence(siblingPath),
    manifest: stopFileEvidence(manifestPath),
    before: { selected: shaField(firstBytes), sibling: shaField(secondBytes),
      manifest: `sha256:${before['project.craftsman.json'].sha256}` },
  }));

  assert.equal(budget(exportWindowMs + 500), exportWindowMs + 500, 'insufficient work budget for one Review export');
  setPhase('review-export-pending');
  receipt('review-export-dispatch', { command: reviewCommand, requestId, projectId, documentId: firstId });
  // A local reply timeout does not cancel the in-progress Main command.
  const reply = await command(reviewCommand, { requestId, outPath }, exportWindowMs);
  const result = reply?.value;
  receipt('review-export-reply', { reply });
  assert.deepEqual([reply?.ok, result?.ok, result?.exported], [true, true, true], 'stock Review export result');
  setPhase('review-physical-readback');
  assert.deepEqual([result.commandId, result.outPath], [reviewCommand, outPath]);
  const bytes = readOwnedFile(outPath);
  const artifactHash = shaField(bytes);
  assert.ok(bytes.length > 0 && bytes.length <= 2 * 1024 * 1024);
  assert.equal(bytes.length, result.bytesWritten);
  assert.deepEqual([result.publicationGate?.ok, result.publicationGate?.publishAllowed,
    result.publicationGate?.finalArtifactSha256], [true, true, artifactHash]);
  const paragraphs = inspectDocx(outPath, second, budget(5000));
  assert.deepEqual(paragraphs, first);
  assert.deepEqual(readOwnedFile(outPath), bytes);
  assert.deepEqual(readdirSync(dirname(outPath)), [basename(outPath)]);

  const capsule = result.exportCapsule;
  const rawHash = shaField(firstBytes);
  assert.deepEqual([capsule.projectId, capsule.sceneId, capsule.sceneRevision, capsule.rawSha256, capsule.blockCount,
    capsule.fullManuscript, capsule.secretEmbeddedInDocx], [projectId, selected.wireId, rawHash, rawHash, first.length, false, false]);
  assert.match(capsule.roundId, /^round-[a-f0-9]{32}$/u);
  assert.match(capsule.coreManifestDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.match(capsule.transportManifestDigest, /^sha256:[a-f0-9]{64}$/u);
  const storeBytes = readOwnedFile(storePath);
  const store = authorityCodec.decode(storeBytes.toString('utf8'));
  assert.deepEqual([result.activation?.storePath, result.activation?.authorityStoreDigest, store.lastRoundId,
    Object.keys(store.roundsById)], [storePath, store.authorityStoreDigest, capsule.roundId, [capsule.roundId]]);
  const round = authorityCodec.unpackRound(store.roundsById[capsule.roundId]);
  assert.deepEqual([round.lifecycleState, round.recordVersion, round.scenePath, round.expectedAuthority.sceneId,
    round.expectedAuthority.rawSha256, round.expectedAuthority.roundId, round.expectedAuthority.exportId],
  ['PUBLISHED_ACTIVE', 2, selected.file, selected.wireId, rawHash, capsule.roundId, capsule.exportId]);
  assert.match(round.keyRef, /^[a-f0-9]{64}$/u);
  const keyDir = join(keyRoot, sha256(book));
  for (const dir of [keyRoot, keyDir]) {
    const stat = lstatSync(dir);
    assert.ok(stat.isDirectory() && realpathSync(dir) === dir && (stat.mode & 0o077) === 0);
  }
  assert.deepEqual(readdirSync(keyRoot), [basename(keyDir)]);
  assert.deepEqual(readdirSync(keyDir), [`${round.keyRef}.key`]);
  const keyStat = lstatSync(join(keyDir, `${round.keyRef}.key`));
  assert.ok(keyStat.isFile() && keyStat.nlink === 1 && keyStat.size > 0 && (keyStat.mode & 0o077) === 0);

  const after = inventory(book);
  const changes = Object.keys(after).filter(entry => !Object.hasOwn(before, entry));
  const allowedAdditions = ['.yalken', '.yalken/word-review', authorityPath]
    .filter(entry => !Object.hasOwn(before, entry));
  assert.deepEqual(changes, allowedAdditions);
  assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([entry]) => !changes.includes(entry))), before);
  assert.equal((await publication()).serial, active.serial);
  receipt('review-docx-verified', { command: reviewCommand, projectId, documentId: firstId,
    sceneId: selected.wireId, sceneSha256: rawHash, roundId: capsule.roundId, state: round.lifecycleState,
    docxBytes: bytes.length, docxSha256: artifactHash, roundStoreSha256: shaField(storeBytes),
    exactParagraphs: paragraphs.length, siblingAndDonorPreserved: true });

  setPhase('full-review-source');
  const sibling = scene(secondId);
  const orderedSceneIds = ['roman/02_Новая глава/01_01 Начало.txt', 'roman/Imported/01_Соседняя сцена.txt'];
  assert.deepEqual([selected.wireId, sibling.wireId], orderedSceneIds);
  const physicalPaths = [selected.file, sibling.file];
  const savedScenes = physicalPaths.map(file => {
    const saved = readOwnedFile(file);
    assert.deepEqual(Buffer.from(saved.toString('utf8'), 'utf8'), saved, 'lossless saved UTF-8');
    return saved;
  });
  assert.deepEqual(savedScenes, [firstBytes, secondBytes]);
  assert.equal(await saveState(), 'Save: saved');
  assert.equal((await publication()).serial, active.serial);
  // Main sorts each object's keys for this digest. Keep these literal keys in that order.
  const sceneHashes = savedScenes.map((saved, sceneOrdinal) => ({
    rawSha256: shaField(saved), sceneId: orderedSceneIds[sceneOrdinal], sceneOrdinal,
  }));
  const fullBookRawSha256 = shaField(JSON.stringify(sceneHashes));

  const external = dirname(outPath);
  const fullPath = join(external, 'full-review.docx');
  setStopEvidence(() => ({
    docx: stopFileEvidence(fullPath), priorDocx: stopFileEvidence(outPath), authority: stopFileEvidence(storePath),
    selected: stopFileEvidence(selected.file), sibling: stopFileEvidence(sibling.file),
    manifest: stopFileEvidence(manifestPath), priorRoundId: capsule.roundId,
    expected: { projectId, orderedSceneIds, fullBookRawSha256 },
  }));
  assert.ok(!isWithin(book, fullPath));
  assert.throws(() => lstatSync(fullPath), { code: 'ENOENT' });
  const sceneFile = inventory(external);
  assert.deepEqual(Object.keys(sceneFile), [basename(outPath)]);
  assert.equal(sceneFile[basename(outPath)].sha256, sha256(bytes), 'verified Scene DOCX before Full');
  const sceneKey = inventory(keyDir);
  const sceneKeyName = `${round.keyRef}.key`;
  assert.deepEqual(Object.keys(sceneKey), [sceneKeyName]);

  assert.equal(budget(exportWindowMs + 500), exportWindowMs + 500, 'insufficient work budget for one Full Review export');
  setPhase('full-review-export-pending');
  const fullRequestId = 'int08-packaged-full-review';
  receipt('full-review-export-dispatch', { command: fullReviewCommand, requestId: fullRequestId, projectId, orderedSceneIds });
  const fullReply = await command(fullReviewCommand, { requestId: fullRequestId, outPath: fullPath }, exportWindowMs);
  receipt('full-review-export-reply', { reply: fullReply });
  const fullResult = fullReply?.value;
  assert.deepEqual([fullReply?.ok, fullResult?.ok, fullResult?.exported], [true, true, true], 'stock Full Review export result');

  setPhase('full-review-physical-readback');
  const fullBytes = readOwnedFile(fullPath);
  const fullHash = shaField(fullBytes);
  assert.deepEqual([fullResult.commandId, fullResult.outPath, fullResult.bytesWritten], [fullReviewCommand, fullPath, fullBytes.length]);
  assert.deepEqual([fullResult.canAutoApply, fullResult.canWriteManuscript, fullResult.canImportMutate], [false, false, false]);
  const fullCapsule = fullResult.exportCapsule;
  assert.deepEqual([fullCapsule.projectId, fullCapsule.scope, fullCapsule.fullManuscript, fullCapsule.sceneCount,
    fullCapsule.blockCount, fullCapsule.orderedSceneIds, fullCapsule.fullBookRawSha256, fullCapsule.secretEmbeddedInDocx],
  [projectId, 'full-manuscript', true, 2, 4, orderedSceneIds, fullBookRawSha256, false]);
  assert.deepEqual([fullCapsule.sceneId, fullCapsule.sceneRevision, fullCapsule.rawSha256], ['', '', '']);
  assert.match(fullCapsule.roundId, /^round-[a-f0-9]{32}$/u);
  assert.notEqual(fullCapsule.roundId, capsule.roundId);
  assert.match(fullCapsule.exportId, /^export-[a-f0-9]{32}$/u);
  assert.notEqual(fullCapsule.exportId, capsule.exportId);
  assert.match(fullCapsule.coreManifestDigest, /^sha256:[a-f0-9]{64}$/u);
  const gate = fullResult.publicationGate;
  assert.deepEqual([gate?.code, gate?.ok, gate?.publishAllowed, gate?.provisionalSelfParseVerified,
    gate?.finalSelfParseSemanticEquivalent, gate?.yrtk2Verified, gate?.finalArtifactSha256, gate?.coreManifestDigest],
  ['RTK_V4_DOUBLE_SELF_PARSE_PASS', true, true, true, true, true, fullHash, fullCapsule.coreManifestDigest]);
  const fullParagraphs = inspectDocx(fullPath, [], budget(5000), sha256(fullBytes));
  assert.deepEqual(fullParagraphs, [...first, ...second], 'Full Review DOCX contains both scenes in order');

  const fullStoreBytes = readOwnedFile(storePath);
  const fullStore = authorityCodec.decode(fullStoreBytes.toString('utf8'));
  assert.deepEqual([fullResult.activation?.storePath, fullResult.activation?.authorityStoreDigest, fullStore.scope,
    fullStore.lastRoundId, Object.keys(fullStore.roundsById).sort()],
  [storePath, fullStore.authorityStoreDigest, 'full-manuscript', fullCapsule.roundId, [capsule.roundId, fullCapsule.roundId].sort()]);
  assert.notEqual(fullStore.authorityStoreDigest, store.authorityStoreDigest);
  assert.deepEqual(fullStore.roundsById[capsule.roundId], store.roundsById[capsule.roundId]);
  const fullRound = authorityCodec.unpackRound(fullStore.roundsById[fullCapsule.roundId]);
  const expectedAuthority = fullRound.expectedAuthority;
  assert.deepEqual([fullRound.lifecycleState, fullRound.recordVersion, fullRound.scope, expectedAuthority.scope,
    expectedAuthority.roundId, expectedAuthority.exportId, expectedAuthority.sceneCount, expectedAuthority.orderedSceneIds,
    expectedAuthority.fullBookRawSha256, fullRound.scenePathBySceneId],
  ['PUBLISHED_ACTIVE', 2, 'full-manuscript', 'full-manuscript', fullCapsule.roundId, fullCapsule.exportId,
    2, orderedSceneIds, fullBookRawSha256, Object.fromEntries(orderedSceneIds.map((id, index) => [id, physicalPaths[index]]))]);
  const exportMap = fullRound.exportMap;
  assert.deepEqual([exportMap.scope, exportMap.roundId], ['full-manuscript', fullCapsule.roundId]);
  assert.deepEqual(exportMap.scenes.map(({ rawSha256, sceneId, sceneOrdinal }) => ({ rawSha256, sceneId, sceneOrdinal })), sceneHashes);
  assert.deepEqual(exportMap.scenes.map(({ blocks }) => blocks.map(block => block.documentParagraphIndex)), [[0, 1], [2, 3]]);
  assert.match(fullRound.keyRef, /^[a-f0-9]{64}$/u);
  assert.notEqual(fullRound.keyRef, round.keyRef);
  assert.deepEqual(readdirSync(keyRoot), [basename(keyDir)]);
  const keyName = `${fullRound.keyRef}.key`;
  const keysAfterFull = inventory(keyDir);
  assert.deepEqual(Object.keys(keysAfterFull).sort(), [sceneKeyName, keyName].sort());
  assert.deepEqual(keysAfterFull[sceneKeyName], sceneKey[sceneKeyName]);
  const fullKeyStat = lstatSync(join(keyDir, keyName));
  assert.ok(fullKeyStat.isFile() && fullKeyStat.nlink === 1 && fullKeyStat.size > 0 && (fullKeyStat.mode & 0o077) === 0);
  const externalAfterFull = inventory(external);
  assert.deepEqual(Object.keys(externalAfterFull).sort(), [basename(outPath), basename(fullPath)].sort());
  assert.deepEqual(externalAfterFull[basename(outPath)], sceneFile[basename(outPath)]);
  assert.equal(externalAfterFull[basename(fullPath)].sha256, sha256(fullBytes), 'verified Full DOCX after XML readback');
  const bookAfterFull = inventory(book);
  assert.equal(bookAfterFull[authorityPath]?.sha256, sha256(fullStoreBytes));
  assert.deepEqual(bookAfterFull, { ...after, [authorityPath]: bookAfterFull[authorityPath] },
    'only the existing authority store may change during Full Review export');
  assert.equal((await publication()).serial, active.serial);
  receipt('full-review-docx-verified', { command: fullReviewCommand, projectId, orderedSceneIds, fullBookRawSha256,
    roundId: fullCapsule.roundId, state: fullRound.lifecycleState, docxBytes: fullBytes.length, docxSha256: fullHash,
    roundStoreSha256: shaField(fullStoreBytes), exactParagraphs: fullParagraphs.length,
    previousRoundAndDocxPreserved: true, sourceAndSiblingPreserved: true });
}

async function main() {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'run only in the packaged public Product step');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.argv.length, 3, 'expected exactly one verified app bundle');
  const app = realpathSync(process.argv[2]);
  assert.equal(basename(app), 'Yalken.app');
  assert.ok(isWithin(realpathSync('dist'), app));
  const executable = join(app, 'Contents', 'MacOS', 'Yalken');
  const resources = join(app, 'Contents', 'Resources');
  assert.ok(lstatSync(executable).isFile());
  const asar = join(resources, 'app.asar');
  assert.ok(lstatSync(asar).isFile());
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'yalken-int08-review-'));
  const workDeadline = performance.now() + workWindowMs;
  const child = spawn(executable, ['--remote-debugging-pipe'], {
    cwd: root,
    env: { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmp, YALKEN_AUTONOMOUS_APP_PATH_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  const transport = connectPipe(child);
  const budget = limit => workTimeout(workDeadline, limit);
  const cdp = (method, params, sessionId, timeout = 10000) =>
    transport(method, params, sessionId, budget(timeout));
  let phase = 'packaged-startup';
  let diagnostic = '';
  let verified = false;
  let stopEvidence;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', bytes => { diagnostic = (diagnostic + bytes.toString('utf8')).slice(-3000); });
  }
  try {
    receipt(phase, { executable, asarSha256: shaField(readFileSync(asar)), pid: child.pid,
      workWindowMs, exportWindowMs, quitWindowMs });
    await exercise(cdp, budget, join(asar, 'src', 'renderer', 'index.html'), root,
      next => { phase = next; }, read => { stopEvidence = read; });
    verified = true;
  } catch (error) {
    receipt('first-stop', { step: phase, reason: error.message, packagedDiagnostics: diagnostic });
    if (stopEvidence) receipt('first-stop-physical', stopEvidence());
    throw error;
  } finally {
    child.stdio[3].end();
    let cleanup = 'eof';
    let outcome = await Promise.race([exited, delay(quitWindowMs, null, { ref: false })]);
    if (!outcome) {
      cleanup = 'SIGTERM';
      child.kill('SIGTERM');
      outcome = await Promise.race([exited, delay(5000, null, { ref: false })]);
    }
    if (!outcome) {
      cleanup = 'SIGKILL';
      child.kill('SIGKILL');
      outcome = await Promise.race([exited, delay(3000, null, { ref: false })]);
    }
    if (!outcome) {
      child.stdio.forEach(stream => stream?.destroy());
      child.unref();
    }
    receipt('packaged-exit', { cleanup, outcome });
    if (verified && (cleanup !== 'eof' || outcome?.code !== 0 || outcome.signal !== null)) {
      receipt('first-stop', { step: 'packaged-close', cleanup, outcome });
      throw new Error('packaged app did not quit cleanly after EOF');
    }
  }
}

const mac14Fixture = Object.freeze({
  projectName: 'MAC14 packaged Workbench',
  mapId: 'mac14-packaged-map',
  nodeId: 'source-node',
  sourceText: 'Исходная сцена MAC‑14 🧭',
  mapText: 'Авторский замысел 🧭',
  sceneName: 'MAC14 сцена из карты',
  edit: ' — первая правка.',
});
const mac14MapHost = '[data-manual-map-workbench-host]';

async function mac14Editor(cdp, rendererPath) {
  const target = await until(async timeout => {
    const { targetInfos } = await cdp('Target.getTargets', {}, undefined, timeout);
    const pages = targetInfos.filter(page => page.type === 'page' && isPackagedEditor(page.url, rendererPath));
    assert.ok(pages.length <= 1, 'packaged editor target must be unique');
    return pages[0];
  }, 'MAC-14 packaged editor target', 14000);
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  assert.ok(sessionId);
  const send = (method, params, timeout) => cdp(method, params, sessionId, timeout);
  async function evaluate(expression, timeout) {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result.value;
  }
  await until(timeout => evaluate(`(${stockRendererReady})(document, window)`, timeout), 'MAC-14 stock Tiptap');
  function clickPoint(selector, observeFailure) {
    const button = document.querySelector(selector);
    if (!button?.getClientRects().length) {
      return observeFailure?.(selector, {
        branch: button ? 'no-client-rect' : 'selector-absent', button, clientRects: button ? false : null,
      }) ?? null;
    }
    const disabled = button.disabled;
    if (disabled) return observeFailure?.(selector, { branch: 'disabled', button, clientRects: true, disabled }) ?? null;
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = button.getBoundingClientRect();
    const left = rect.left, width = rect.width, x = left + width / 2;
    const top = rect.top, height = rect.height, y = top + height / 2;
    const hit = document.elementFromPoint(x, y);
    if (button.contains(hit)) return { x, y };
    return observeFailure?.(selector, {
      branch: 'center-miss', button, clientRects: true, disabled, geometry: { left, top, width, height, x, y }, hit,
    }) ?? null;
  }

  function normalizeMapWitness(witness) {
    if (!witness || typeof witness !== 'object' || Array.isArray(witness)) return null;
    const member = (value, allowed) => allowed.includes(value) ? value : null;
    const flag = value => typeof value === 'boolean' ? value : null;
    const css = (value, minimum = -1_000_000) => Number.isFinite(value) && value >= minimum && value <= 1_000_000 ? value : null;
    return {
      branch: member(witness.branch, ['selector-absent', 'no-client-rect', 'disabled', 'center-miss']),
      selectedRightTab: member(witness.selectedRightTab, ['inspector', 'comments', 'history', 'atlas']),
      matchCount: member(witness.matchCount, [0, 1, 2]),
      present: flag(witness.present), connected: flag(witness.connected), disabled: flag(witness.disabled),
      clientRects: flag(witness.clientRects), finiteRect: flag(witness.finiteRect), finiteCenter: flag(witness.finiteCenter),
      left: css(witness.left), top: css(witness.top), width: css(witness.width, 0), height: css(witness.height, 0),
      x: css(witness.x), y: css(witness.y),
      centerHitPresent: flag(witness.centerHitPresent), hitWithinTarget: flag(witness.hitWithinTarget), hitIsTarget: flag(witness.hitIsTarget),
      hitTag: member(witness.hitTag, ['button', 'div', 'span', 'nav', 'svg', 'path', 'main', 'aside', 'dialog', 'html', 'body', 'other']),
      hitClass: member(witness.hitClass, ['right-rail-atlas-nav__button', 'right-rail-atlas-nav', 'x101-tab-button', 'sidebar__tree', 'other']),
    };
  }

  function observeMapFailure(selector, { branch, button, clientRects, disabled, geometry, hit }, normalize) {
    try {
      const selected = document.querySelectorAll('[data-right-tabs] [data-right-tab][aria-selected="true"]');
      const hitTag = hit?.localName;
      const tags = ['button', 'div', 'span', 'nav', 'svg', 'path', 'main', 'aside', 'dialog', 'html', 'body'];
      const classes = ['right-rail-atlas-nav__button', 'right-rail-atlas-nav', 'x101-tab-button', 'sidebar__tree'];
      return { point: null, witness: normalize({
        branch, selectedRightTab: selected.length === 1 ? selected[0].dataset.rightTab : null,
        matchCount: Math.min(document.querySelectorAll(selector).length, 2), present: Boolean(button),
        connected: button?.isConnected, disabled, clientRects,
        finiteRect: geometry ? [geometry.left, geometry.top, geometry.width, geometry.height].every(Number.isFinite) : null,
        finiteCenter: geometry ? [geometry.x, geometry.y].every(Number.isFinite) : null,
        ...geometry,
        centerHitPresent: geometry ? Boolean(hit) : null, hitWithinTarget: geometry ? false : null,
        hitIsTarget: geometry ? hit === button : null,
        hitTag: hit ? (tags.includes(hitTag) ? hitTag : 'other') : null,
        hitClass: hit ? (classes.find(name => hit.classList.contains(name)) || 'other') : null,
      }) };
    } catch {
      return null;
    }
  }

  async function click(selector, readinessRole) {
    const readinessPhase = readinessRole === 'warm' ? 'mac14-warm-map-readiness'
      : readinessRole === 'clean0' ? 'mac14-clean0-map-readiness' : null;
    const observe = readinessPhase !== null && selector === '[data-atlas-surface-button="manualMap"]';
    const observer = observe ? `(...args) => (${observeMapFailure})(...args, ${normalizeMapWitness})` : 'null';
    const read = timeout => evaluate(`(${clickPoint})(${JSON.stringify(selector)}, ${observer})`, timeout);
    let point;
    if (observe) {
      let deadlineError, witness = null;
      try {
        point = await until(async timeout => {
          const result = await read(timeout);
          witness = null;
          if (result && Object.hasOwn(result, 'witness')) {
            witness = normalizeMapWitness(result.witness);
            return null;
          }
          return result;
        }, selector, undefined, error => { deadlineError = error; });
      } catch (error) {
        if (deadlineError && error === deadlineError) {
          try {
            // This witness precedes the deadline: it belongs to the last completed failed poll.
            receipt(readinessPhase, {
              selector, sampleKind: witness ? 'last-completed-failed-poll' : 'unavailable', witness,
            });
          } catch {
            // The diagnostic cannot replace the original readiness failure.
          }
        }
        throw error;
      }
    } else {
      point = await until(read, selector);
    }
    await send('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
  }
  async function command(step, commandId, payload = {}) {
    const reply = await evaluate(`window.electronAPI.invokeUiCommandBridge(${JSON.stringify({ commandId, payload })})`);
    receipt(step, { commandId, reply });
    assert.equal(reply?.ok, true, commandId);
    assert.notEqual(reply.value?.ok, false, commandId);
    return reply.value;
  }
  const readTree = () => evaluate(`window.electronAPI.invokeWorkspaceQueryBridge(${JSON.stringify({
    queryId: 'query.projectTree', payload: { tab: 'roman' },
  })})`);
  const saveState = timeout => evaluate("document.querySelector('[data-save-state]')?.textContent", timeout);
  const waitSave = (value, label) => until(async timeout => await saveState(timeout) === value, label);
  return { send, evaluate, click, command, readTree, waitSave };
}

function mac14Book(book, projectId) {
  const manifestPath = join(book, 'project.craftsman.json');
  const manifestBytes = readOwnedFile(manifestPath);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.projectId, projectId);
  const nodes = manifest.treeIdentity.nodes;
  const mapNode = manifest.manualMaps?.maps?.[mac14Fixture.mapId]?.nodes?.[mac14Fixture.nodeId];
  return { manifestPath, manifestSha256: shaField(manifestBytes), nodes, mapNode };
}

function assertMac14UnlinkedTarget(target) {
  assert.deepEqual(target, { id: '', kind: '' }, 'Preview requires an unlinked owned note');
}

function mac14Scene(book, nodes, id, expectedText, rich) {
  const node = nodes[id];
  assert.deepEqual([node?.kind, node?.present], ['scene', true]);
  assert.match(node.bindingKey, /^file:roman\/[^\r\n]+\.txt$/u);
  const wireId = node.bindingKey.slice(5);
  const file = resolve(book, wireId);
  assert.ok(isWithin(book, file) && relative(book, file) === wireId, 'scene leaf must be owned and literal');
  const bytes = readOwnedFile(file);
  const decoded = documentCodec.parseObservablePayload(bytes.toString('utf8'));
  assert.equal(decoded.issue, null);
  assert.equal(decoded.text, expectedText);
  if (rich) assert.ok(decoded.doc && decoded.version === 2, 'expected a stock rich document');
  const marker = readOwnedFile(`${file}.wp201-commit.json`);
  const commit = JSON.parse(marker);
  assert.deepEqual([commit.scenePath, commit.manifestPath, commit.sceneDigest],
    [file, join(book, 'project.craftsman.json'), sha256(bytes)]);
  const { transactionId, manifestDigest } = commit;
  assert.match(transactionId, /^[a-f0-9]{64}$/u);
  assert.match(manifestDigest, /^[a-f0-9]{64}$/u);
  return { id, wireId, file, text: decoded.text, bytes: bytes.length, sha256: shaField(bytes),
    markerSha256: shaField(marker), transactionId, manifestSha256: `sha256:${manifestDigest}` };
}

function mac14Continuity(root, projectId, book, wireId) {
  const profileRoot = join(root, 'appData', 'craftsman');
  const { sessionContinuityV1 } = JSON.parse(readOwnedFile(join(profileRoot, 'settings.json')));
  assert.deepEqual([sessionContinuityV1?.schemaVersion, sessionContinuityV1?.projectId,
    sessionContinuityV1?.documentRelativePath], ['yalken.sessionContinuity.v1', projectId, wireId]);
  const library = JSON.parse(readOwnedFile(join(profileRoot, 'project-library-index.v1.json')));
  const entries = library.entries.filter(entry => entry.projectId === projectId);
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].projectRoot, entries[0].manifestPath], [book, join(book, 'project.craftsman.json')]);
  return { projectId, wireId, revision: sessionContinuityV1.revision };
}

function readMac14EmptyEditor() {
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  const editor = view?.editor;
  const rows = [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.getClientRects().length);
  return {
    active: rows.map(row => row.dataset.documentId),
    projectId: window.__mac14Publication?.projectId,
    visibleStock: Boolean(view?.getClientRects().length && editor?.view.dom === view
      && editor.isDestroyed === false && editor.isEditable),
    text: view?.textContent,
    doc: editor?.getJSON(),
    saveState: document.querySelector('[data-save-state]')?.textContent,
  };
}

function assertMac14EmptyEditor(snapshot, projectId, sourceId) {
  assert.deepEqual([snapshot.active, snapshot.projectId, snapshot.visibleStock, snapshot.text, snapshot.saveState],
    [[sourceId], projectId, true, '', 'Save: saved']);
  assert.deepEqual([snapshot.doc?.type, snapshot.doc?.content?.length], ['doc', 1]);
  const [paragraph] = snapshot.doc.content;
  assert.equal(paragraph.type, 'paragraph');
  assert.deepEqual(paragraph.content ?? [], []);
}

function mac14EmptyScene(book, nodes, id, observe) {
  const node = nodes[id];
  assert.deepEqual([node?.kind, node?.present], ['scene', true]);
  assert.match(node.bindingKey, /^file:roman\/[^\r\n]+\.txt$/u);
  const wireId = node.bindingKey.slice(5);
  const file = resolve(book, wireId);
  assert.ok(isWithin(book, file) && relative(book, file) === wireId, 'empty scene leaf must be owned and literal');
  const marker = file + '.wp201-commit.json';
  observe?.(file, marker);
  const bytes = readOwnedFile(file);
  const wp201 = stopFileEvidence(marker);
  assert.equal(bytes.length, 0, 'clean0 source must stay zero bytes');
  assert.equal(wp201.state, 'missing', 'clean0 source must have no WP201');
  const stat = lstatSync(file, { bigint: true });
  return { id, wireId, file, bytes: bytes.length, sha256: shaField(bytes), wp201,
    inode: String(stat.ino), modified: String(stat.mtimeNs), mode: Number(stat.mode & 0o777n) };
}

function assertMac14Clean0Cohort(before, after, scene, beforeRoman, afterRoman, treeReceipt, projectId) {
  assert.equal(Object.hasOwn(before.nodes, scene.id), false, 'promotion needs a new stable scene id');
  assert.deepEqual(after.nodes, { ...before.nodes, [scene.id]: {
    bindingKey: 'file:' + scene.wireId, kind: 'scene', present: true,
  } });
  assert.deepEqual(after.mapNode, { ...before.mapNode, target: { kind: 'scene', id: scene.id } });
  assert.equal(scene.text, before.mapNode.label);
  assert.equal(scene.manifestSha256, after.manifestSha256, 'scene WP201 must bind the promoted manifest');
  assert.deepEqual([treeReceipt.kind, treeReceipt.projectId, treeReceipt.transactionId],
    ['manual-map-promote-scene', projectId, scene.transactionId]);

  const leaf = scene.wireId.slice('roman/'.length);
  const added = [leaf, leaf + '.wp201-commit.json'].sort();
  assert.deepEqual(Object.keys(afterRoman).filter(name => !Object.hasOwn(beforeRoman, name)).sort(), added);
  assert.ok(added.every(name => afterRoman[name].kind === 'file'));
  assert.deepEqual(Object.fromEntries(Object.entries(afterRoman).filter(([name]) => !added.includes(name))), beforeRoman);
}

function mac14PackagedMainProof(packedMain, gitMain) {
  return { asarMainSha256: shaField(packedMain), gitMainSha256: shaField(gitMain), exact: packedMain.equals(gitMain) };
}

async function exerciseMac14Warm(driver, root, setPhase, observe, clean0 = false) {
  const { mapId, nodeId, sourceText, mapText, sceneName, edit } = mac14Fixture;
  const projectName = clean0 ? 'MAC14 packaged Workbench clean0' : mac14Fixture.projectName;
  const step = name => clean0 ? 'mac14-clean0-' + name : 'mac14-' + name;
  const { evaluate, send, click, command, readTree, waitSave } = driver;
  await evaluate(`window.__mac14Publication = null;
    window.electronAPI.onEditorSetText(({ projectId, documentId, content }) => {
      window.__mac14Publication = { projectId, documentId, content };
    });`);
  const publication = timeout => evaluate('window.__mac14Publication', timeout);
  const published = (projectId, id) => until(async timeout => {
    const value = await publication(timeout);
    return value?.projectId === projectId && value?.documentId === id && value;
  }, `MAC-14 warm publication for ${id}`);
  const append = async text => {
    await until(timeout => evaluate(`(() => {
      const view = document.querySelector('#editor .tiptap.ProseMirror[contenteditable="true"]');
      if (!view?.getClientRects().length || view.editor?.isDestroyed !== false) return false;
      view.editor.commands.focus('end');
      return document.activeElement === view;
    })()`, timeout), 'focused editable MAC-14 Tiptap');
    await send('Input.insertText', { text });
    await waitSave('Save: unsaved', 'MAC-14 dirty draft');
  };

  setPhase('source-setup');
  const created = await command(step('create'), 'cmd.project.lifecycle.create', { projectName });
  const { projectId, documentId: sourceId } = created;
  assert.ok(created.created && created.stage10Bootstrap?.ok && projectId && sourceId);
  const book = join(root, 'Documents', 'craftsman', projectName);
  assert.equal(realpathSync(book), book);
  observe(join(book, 'project.craftsman.json'));
  await published(projectId, sourceId);
  if (!clean0) {
    await append(sourceText);
    await command('mac14-source-save', 'cmd.project.save');
    await waitSave('Save: saved', 'MAC-14 setup Save');
  }
  const before = mac14Book(book, projectId);
  const source = clean0 ? mac14EmptyScene(book, before.nodes, sourceId, observe)
    : mac14Scene(book, before.nodes, sourceId, sourceText, true);
  observe(source.file, `${source.file}.wp201-commit.json`);
  const treeReceiptPath = before.manifestPath + '.wp201-tree-commit.json';
  if (clean0) observe(treeReceiptPath);
  receipt(step(clean0 ? 'source' : 'source-rich'), { projectId, source });
  const tree = await readFreshTree(readTree, 'mac14-source-tree');
  assert.equal(tree?.ok, true);
  assert.equal(tree.projectId, projectId);
  const roman = tree.root.children.find(node => node.kind === 'roman-root');
  const chapter = roman?.children.find(node => node.kind === 'chapter-folder'
    && node.children.some(child => child.nodeId === sourceId));
  assert.ok(chapter?.nodeId);
  const owned = { projectId, mapId, editorMode: 'tiptap' };
  await command(step('map-create'), 'manualMap.create', { ...owned, title: 'MAC14 owned map' });
  await command(step('node-add'), 'manualMap.node.add', { ...owned, nodeId, nodeKind: 'note', label: mapText,
    position: { x: 52, y: 85 } });

  setPhase('workbench-preview');
  await click('[data-right-tab="atlas"]');
  await click('[data-atlas-surface-button="manualMap"]', clean0 ? 'clean0' : 'warm');
  await click(`${mac14MapHost} [data-row-kind="node"][data-item-id="${nodeId}"]`);
  await click(`${mac14MapHost} [data-manual-map-promote-scene]`);
  const form = `${mac14MapHost} [data-manual-map-command-form]`;
  const fields = { form, chapterId: chapter.nodeId, sceneName };
  const chapterLabel = await until(timeout => evaluate(`(({ form, chapterId, sceneName }) => {
    const host = document.querySelector(form);
    const folder = host?.querySelector('[data-manual-map-command-field="parentNodeId"]');
    const name = host?.querySelector('[data-manual-map-command-field="name"]');
    const option = Array.from(folder?.options ?? []).find(option => option.value === chapterId);
    if (!host?.getClientRects().length || !option || !name) return null;
    folder.value = chapterId;
    folder.dispatchEvent(new Event('change', { bubbles: true }));
    name.value = sceneName;
    name.dispatchEvent(new Event('input', { bubbles: true }));
    return option.textContent;
  })(${JSON.stringify(fields)})`, timeout), 'MAC-14 actual chapter picker and name');
  const apply = `${form} [data-manual-map-command-apply]`;
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(apply)})?.textContent`), 'Предпросмотр');
  const prePreview = mac14Book(book, projectId);
  assert.equal(prePreview.mapNode?.label, mapText);
  assertMac14UnlinkedTarget(prePreview.mapNode.target);
  const romanRoot = join(book, 'roman');
  const beforePreviewFiles = inventory(romanRoot);
  const checkClean0Start = async action => {
    const snapshot = await evaluate(`(${readMac14EmptyEditor})()`);
    const current = mac14Book(book, projectId);
    receipt(step('before-' + action), { projectId, sourceId, snapshot,
      source: stopFileEvidence(source.file), wp201: stopFileEvidence(source.file + '.wp201-commit.json'),
      manifestSha256: current.manifestSha256, target: current.mapNode?.target });
    assertMac14EmptyEditor(snapshot, projectId, sourceId);
    assert.deepEqual(mac14EmptyScene(book, current.nodes, sourceId), source);
    assert.equal(current.manifestSha256, prePreview.manifestSha256);
    assert.deepEqual(inventory(romanRoot), beforePreviewFiles);
    assert.equal(stopFileEvidence(treeReceiptPath).state, 'missing');
  };
  if (clean0) await checkClean0Start('preview');
  await click(apply);
  const preview = await until(timeout => evaluate(`(({ form, mapText, sceneName }) => {
    const host = document.querySelector(form);
    const impact = host?.querySelector('[data-manual-map-impact-preview]');
    const placement = host?.querySelector('[data-manual-map-promotion-placement]');
    const risk = host?.querySelector('[data-manual-map-confirm-risk]');
    const result = host?.querySelector('[data-manual-map-operation-result]');
    if (result?.dataset.manualMapOperationResult === 'Предпросмотр недоступен') return { refusal: result.textContent };
    if (!impact?.getClientRects().length || !placement?.getClientRects().length || !risk?.getClientRects().length) return null;
    return impact.textContent === mapText && placement.textContent.includes(sceneName)
      ? { text: impact.textContent, placement: placement.textContent, checked: risk.checked } : null;
  })(${JSON.stringify({ form, mapText, sceneName })})`, timeout), 'literal visible MAC-14 preview');
  receipt(step('preview'), { projectId, mapId, nodeId, chapterId: chapter.nodeId, chapterLabel, ...preview });
  assert.equal(preview.refusal, undefined, preview.refusal);
  assert.equal(preview.checked, false);
  assert.equal(mac14Book(book, projectId).manifestSha256, prePreview.manifestSha256);
  assert.deepEqual(inventory(join(book, 'roman')), beforePreviewFiles);

  setPhase('workbench-confirm');
  await click(`${form} [data-manual-map-confirm-risk]`);
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(apply)})?.textContent`), 'Создать сцену');
  if (clean0) await checkClean0Start('confirm');
  await click(apply);
  const confirm = await until(timeout => evaluate(`((selector, requireVisible) => {
    const result = document.querySelector(selector)?.querySelector('[data-manual-map-operation-result]');
    const status = result?.dataset.manualMapOperationResult;
    if (requireVisible && !result?.getClientRects().length) return null;
    return status === 'Сцена создана' || status === 'Не удалось создать сцену'
      ? { status, text: result.textContent } : null;
  })(${JSON.stringify(mac14MapHost)}, ${clean0})`, timeout), 'visible MAC-14 Confirm result');
  receipt(step('confirm-result'), { projectId, mapId, nodeId, ...confirm });
  assert.equal(confirm.text, 'Сцена создана');
  const open = `${mac14MapHost} [data-manual-map-open-scene]`;
  if (!clean0) {
    await until(timeout => evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(open)});
      return !!button?.getClientRects().length && !button.disabled;
    })()`, timeout), 'ordinary Open from the promoted map node');
  }
  const confirmed = mac14Book(book, projectId);
  assert.equal(confirmed.mapNode?.label, mapText);
  const target = confirmed.mapNode?.target;
  assert.equal(target?.kind, 'scene');
  const sceneId = target.id;
  assert.match(sceneId, /^tree-node-[a-f0-9]{32}$/u);
  assert.deepEqual(confirmed.mapNode, { ...prePreview.mapNode, target });
  assert.deepEqual(Object.keys(confirmed.nodes).filter(id => !Object.hasOwn(prePreview.nodes, id)), [sceneId]);
  const scene = mac14Scene(book, confirmed.nodes, sceneId, mapText, false);
  assert.equal(dirname(scene.wireId), dirname(source.wireId), 'Confirm must create the scene in the selected chapter');
  observe(scene.file, `${scene.file}.wp201-commit.json`);
  const treeReceipt = JSON.parse(readOwnedFile(treeReceiptPath));
  assert.deepEqual([treeReceipt.kind, treeReceipt.projectId, treeReceipt.transactionId],
    ['manual-map-promote-scene', projectId, scene.transactionId]);
  if (clean0) {
    setPhase('clean0-confirmed-physical');
    const afterRoman = inventory(romanRoot);
    assert.deepEqual(mac14EmptyScene(book, confirmed.nodes, sourceId), source);
    assertMac14Clean0Cohort(prePreview, confirmed, scene, beforePreviewFiles, afterRoman, treeReceipt, projectId);
    receipt('mac14-clean0-confirmed', { projectId, mapId, nodeId, source, scene, target, treeReceipt,
      manifestSha256: confirmed.manifestSha256, beforeIds: Object.keys(prePreview.nodes),
      afterIds: Object.keys(confirmed.nodes) });
    return { book, projectId, source, scene, confirmed, afterRoman,
      treeReceiptSha256: shaField(readOwnedFile(treeReceiptPath)) };
  }
  assert.deepEqual(mac14Scene(book, confirmed.nodes, sourceId, sourceText, true), source);
  receipt('mac14-confirmed', { projectId, mapId, nodeId, scene, target, treeReceipt });

  setPhase('workbench-open');
  await click(open);
  const opened = await published(projectId, sceneId);
  assert.equal(shaField(opened.content), scene.sha256);
  receipt('mac14-opened', { projectId, sceneId, bytes: Buffer.byteLength(opened.content), sha256: scene.sha256 });
  setPhase('promoted-save');
  await append(edit);
  assert.equal(shaField(readOwnedFile(scene.file)), scene.sha256, 'draft must not publish before ordinary Save');
  await command('mac14-ordinary-save', 'cmd.project.save');
  await waitSave('Save: saved', 'MAC-14 promoted Save');
  const saved = mac14Book(book, projectId);
  const edited = mac14Scene(book, saved.nodes, sceneId, mapText + edit, true);
  assert.notEqual(edited.transactionId, scene.transactionId);
  assert.equal(edited.manifestSha256, saved.manifestSha256, 'ordinary Save WP201 must bind the current manifest');
  assert.deepEqual(saved.mapNode, confirmed.mapNode);
  assert.deepEqual(mac14Scene(book, saved.nodes, sourceId, sourceText, true), source);
  const continuity = mac14Continuity(root, projectId, book, edited.wireId);
  receipt('mac14-saved', { projectId, mapId, nodeId, source, edited, target, continuity,
    manifestSha256: saved.manifestSha256 });
  return { book, projectId, source, edited, mapNode: saved.mapNode, manifestSha256: saved.manifestSha256 };
}

async function exerciseMac14Cold(driver, root, expected, observe) {
  const { book, projectId, source, edited } = expected;
  observe(join(book, 'project.craftsman.json'), source.file, `${source.file}.wp201-commit.json`,
    edited.file, `${edited.file}.wp201-commit.json`);
  // The startup IPC may already have fired. Use the actual visible cold editor and active Navigator instead.
  const visible = await until(timeout => driver.evaluate(`(({ id, text }) => {
    const row = Array.from(document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]'))
      .filter(node => node.getClientRects().length);
    const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
    const state = document.querySelector('[data-save-state]')?.textContent;
    return row.length === 1 && row[0].dataset.documentId === id && view?.getClientRects().length
      && view.editor?.view.dom === view && view.textContent === text && state === 'Save: saved'
      ? { sceneId: row[0].dataset.documentId, text: view.textContent, state } : null;
  })(${JSON.stringify({ id: edited.id, text: edited.text })})`, timeout), 'cold active Navigator and literal Tiptap');
  const tree = await readFreshTree(driver.readTree, 'mac14-cold-tree');
  assert.deepEqual([tree?.ok, tree?.projectId], [true, projectId]);
  const physical = mac14Book(book, projectId);
  assert.equal(physical.manifestSha256, expected.manifestSha256);
  assert.deepEqual(physical.mapNode, expected.mapNode);
  assert.deepEqual(mac14Scene(book, physical.nodes, source.id, source.text, true), source);
  assert.deepEqual(mac14Scene(book, physical.nodes, edited.id, edited.text, true), edited);
  const continuity = mac14Continuity(root, projectId, book, edited.wireId);
  receipt('mac14-cold-verified', { projectId, mapId: mac14Fixture.mapId, nodeId: mac14Fixture.nodeId,
    source, edited, visible, continuity, manifestSha256: physical.manifestSha256, wireObserved: false });
}

function mac14EofAccepted(cleanup, outcome, alreadyExited, inBudget) {
  return cleanup === 'eof' && outcome?.code === 0 && outcome.signal === null && !alreadyExited && inBudget;
}

async function runMac14Session(session, name, exercise) {
  const { executable, asar, asarSha256, root, tmp, deadline } = session;
  const clean0 = name === 'clean0';
  if (clean0) workTimeout(deadline, 30000);
  assert.equal(shaField(readOwnedFile(asar)), asarSha256, 'MAC-14 launches must use the same verified ASAR');
  const child = spawn(executable, ['--remote-debugging-pipe'], {
    cwd: root,
    env: { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmp, YALKEN_AUTONOMOUS_APP_PATH_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  const transport = connectPipe(child);
  let phase = 'startup';
  let diagnostic = '';
  let verified = false;
  const observed = new Set();
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', bytes => { diagnostic = (diagnostic + bytes.toString('utf8')).slice(-3000); });
  }
  const pid = child.pid;
  try {
    assert.ok(pid, 'MAC-14 app did not start');
    receipt('mac14-startup', { name, pid, executable, asarSha256 });
    const cdp = (method, params, id, timeout = 10000) => transport(method, params, id, workTimeout(deadline, timeout));
    const driver = await mac14Editor(cdp, join(asar, 'src', 'renderer', 'index.html'));
    const result = await exercise(driver, next => { phase = next; }, (...files) => {
      for (const file of files) observed.add(file);
    });
    verified = true;
    return { pid, result };
  } catch (error) {
    receipt('mac14-first-stop', { name, pid, step: phase, reason: error.message, packagedDiagnostics: diagnostic });
    receipt('mac14-first-stop-physical', Object.fromEntries([...observed].map(file => [file, stopFileEvidence(file)])));
    throw error;
  } finally {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    child.stdio[3].end();
    let cleanup = 'eof';
    const quitWait = clean0 ? Math.max(0, Math.min(quitWindowMs, deadline - performance.now())) : quitWindowMs;
    let outcome = await Promise.race([exited, delay(quitWait, null, { ref: false })]);
    const inBudget = !clean0 || performance.now() <= deadline;
    if (!outcome) {
      cleanup = 'SIGTERM';
      child.kill('SIGTERM');
      outcome = await Promise.race([exited, delay(5000, null, { ref: false })]);
    }
    if (!outcome) {
      cleanup = 'SIGKILL';
      child.kill('SIGKILL');
      outcome = await Promise.race([exited, delay(3000, null, { ref: false })]);
    }
    if (!outcome) {
      child.stdio.forEach(stream => stream?.destroy());
      child.unref();
    }
    receipt('mac14-exit', { name, pid, cleanup, outcome });
    if (clean0) {
      receipt('mac14-clean0-post-exit-physical', { pid, cleanup, outcome, alreadyExited, inBudget,
        files: Object.fromEntries([...observed].map(file => [file, stopFileEvidence(file)])) });
    }
    if (verified && !mac14EofAccepted(cleanup, outcome, clean0 && alreadyExited, inBudget)) {
      receipt('mac14-first-stop', { name, pid, step: 'close', cleanup, outcome });
      throw new Error('MAC-14 packaged app did not quit cleanly after EOF');
    }
  }
}

async function runMac14Clean0(session, head, tree, previousPids) {
  const started = performance.now();
  const deadline = Math.min(session.deadline, started + 30000);
  const root = mkdtempSync(join(session.tmp, 'yalken-mac14-clean0-'));
  let phase = 'binding';
  try {
    const { extractFile } = createRequire(import.meta.url)('@electron/asar');
    const mainProof = mac14PackagedMainProof(extractFile(session.asar, 'src/main.js'),
      execFileSync('git', ['show', head + ':src/main.js'], { maxBuffer: 32 * 1024 * 1024 }));
    receipt('mac14-clean0-binding', { head, tree, asarSha256: session.asarSha256, root,
      budgetMs: Math.max(0, deadline - started), ...mainProof });
    assert.ok(mainProof.exact, 'packaged Main bytes must equal the exact checked-out Git blob');
    assert.equal(shaField(readOwnedFile(session.asar)), session.asarSha256);
    workTimeout(deadline, 30000);
    phase = 'session';
    const { pid, result } = await runMac14Session({ ...session, root, deadline }, 'clean0',
      (driver, setPhase, observe) => exerciseMac14Warm(driver, root, setPhase, observe, true));
    phase = 'post-eof';
    assert.ok(!previousPids.includes(pid), 'clean0 must run in a separate packaged process');
    assert.equal(shaField(readOwnedFile(session.asar)), session.asarSha256);
    const { book, projectId, source, scene, confirmed, afterRoman, treeReceiptSha256 } = result;
    const physical = mac14Book(book, projectId);
    assert.deepEqual(physical, confirmed);
    const sourceAfterExit = mac14EmptyScene(book, physical.nodes, source.id);
    assert.deepEqual(sourceAfterExit, source);
    assert.deepEqual(mac14Scene(book, physical.nodes, scene.id, scene.text, false), scene);
    assert.deepEqual(inventory(join(book, 'roman')), afterRoman);
    assert.equal(shaField(readOwnedFile(physical.manifestPath + '.wp201-tree-commit.json')), treeReceiptSha256);
    workTimeout(deadline, 30000);
    receipt('mac14-clean0-complete', { head, tree, asarSha256: session.asarSha256, pid, projectId,
      source: sourceAfterExit, scene, manifestSha256: physical.manifestSha256, treeReceiptSha256,
      elapsedMs: performance.now() - started });
  } catch (error) {
    receipt('mac14-clean0-stop', { step: phase, reason: error.message, head, tree });
    throw error;
  }
}

async function mainMac14() {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'run only in the packaged public Product step');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.argv.length, 4, 'expected --mac14 and exactly one verified app bundle');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  assert.equal(head, process.env.GITHUB_SHA);
  const app = realpathSync(process.argv[3]);
  assert.equal(basename(app), 'Yalken.app');
  assert.ok(isWithin(realpathSync('dist'), app));
  const executable = join(app, 'Contents', 'MacOS', 'Yalken');
  const asar = join(app, 'Contents', 'Resources', 'app.asar');
  assert.ok(lstatSync(executable).isFile());
  const asarSha256 = shaField(readOwnedFile(asar));
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'yalken-mac14-workbench-'));
  receipt('mac14-binding', { head, tree, app, asarSha256, root });
  const session = { executable, asar, asarSha256, root, tmp, deadline: performance.now() + 120000 };
  const warm = await runMac14Session(session, 'warm', (driver, phase, observe) =>
    exerciseMac14Warm(driver, root, phase, observe));
  const cold = await runMac14Session(session, 'cold', (driver, phase, observe) => {
    phase('cold-visible-continuity');
    return exerciseMac14Cold(driver, root, warm.result, observe);
  });
  assert.notEqual(warm.pid, cold.pid);
  receipt('mac14-complete', { head, tree, asarSha256, warmPid: warm.pid, coldPid: cold.pid });
  await runMac14Clean0(session, head, tree, [warm.pid, cold.pid]);
}

if (process.argv[2] === '--mac14') await mainMac14();
else await main();
