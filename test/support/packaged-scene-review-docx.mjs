import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, promises as fsPromises, readFileSync,
  readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Script } from 'node:vm';
import authorityCodec from '../../src/core/word-review-authority-codec-v1.cjs';
import documentCodec from '../../src/core/document-content-envelope-v1.cjs';
import projectTransaction from '../../src/core/project-transaction-v1.cjs';
import manuscriptNotes from '../../src/core/word-manuscript-notes-v1.cjs';
import { buildEmptyNotesDocument, buildNotesReadModel, computeNotesHash, toPublicNote } from '../../src/core/notesStorage.mjs';
import { isMac07FinalizedSizeRefusal } from './product-required-evidence.mjs';

const profile = 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21';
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

async function until(read, label, timeout = 9000, onDeadline, onStart) {
  const deadline = performance.now() + timeout;
  onStart?.(deadline);
  for (let remaining = timeout; remaining > 0; remaining = deadline - performance.now()) {
    const found = await read(Math.ceil(remaining));
    if (found) return found;
    await delay(Math.max(0, Math.min(80, deadline - performance.now())));
  }
  const error = new Error(`${label}: readiness deadline exceeded`);
  onDeadline?.(error, deadline);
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
function connectPipe(child, observe, confirmationLimit = 1) {
  const [send, receive] = child.stdio.slice(3);
  const awaiting = new Map();
  let serial = 0;
  let remaining = Buffer.alloc(0);
  let failure;
  let confirmReplyId;
  const confirmIds = new Set();
  let confirmFailure;
  assert.ok(confirmationLimit === 1 || confirmationLimit === 3);

  function close(error) {
    failure ||= error;
    for (const waiter of awaiting.values()) waiter.reject(failure);
  }

  receive.on('data', bytes => {
    if (failure) return;
    let wholeBatch = false;
    try {
      remaining = Buffer.concat([remaining, bytes]);
      assert.ok(remaining.length <= 1024 * 1024, 'debugging reply too large');
      let end;
      while ((end = remaining.indexOf(0)) !== -1) {
        const reply = JSON.parse(remaining.subarray(0, end).toString('utf8'));
        remaining = remaining.subarray(end + 1);
        const waiter = awaiting.get(reply.id);
        if (confirmIds.has(reply.id)) {
          try {
            assert.ok(waiter && !waiter.received, 'duplicate or stale confirm reply');
            assert.equal(reply.sessionId, waiter.sessionId, 'confirm reply belongs to a different renderer');
            waiter.received = true;
          } catch (error) {
            confirmFailure = error;
            throw error;
          }
        }
        if (!waiter) {
          if (!Object.hasOwn(reply, 'id')) observe?.(reply);
          continue;
        }
        if (waiter.focusReply && waiter.focusReceipt) {
          waiter.focusReceipt.duplicate = true;
          continue;
        }
        if (waiter.focusReply && !reply.error) {
          const envelope = { duplicate: false };
          waiter.focusReceipt = envelope;
          waiter.resolve({ reply: reply.result, qualifies: () => wholeBatch && !failure && !envelope.duplicate
            && Number.isSafeInteger(reply.id) && reply.id > 0 && reply.sessionId === waiter.sessionId
            && typeof reply.sessionId === 'string' && reply.sessionId.length > 0 });
          continue;
        }
        if (reply.error) waiter.reject(new Error(`${waiter.method}: ${reply.error.message}`));
        else if (confirmIds.has(reply.id)) waiter.resolve({ id: reply.id, sessionId: reply.sessionId, result: reply.result });
        else waiter.resolve(reply.result);
      }
      wholeBatch = remaining.length === 0;
    } catch (error) {
      close(error);
    }
  });
  receive.on('end', () => close(new Error('packaged debugging pipe closed')));
  send.on('error', close);
  receive.on('error', close);
  child.on('error', close);
  child.on('exit', (code, signal) => close(new Error(`packaged process exited: ${code ?? signal}`)));

  const request = (method, params = {}, sessionId, timeout = 10000, focusReply = false) => {
    if (failure) throw failure;
    const id = ++serial;
    if (observe && method === 'Page.handleJavaScriptDialog') {
      assert.ok(confirmIds.size < confirmationLimit && !awaiting.has(confirmReplyId), 'confirm answer is outside its sequence');
      confirmReplyId = id;
      confirmIds.add(id);
    }
    let timer;
    return new Promise((resolveReply, reject) => {
      awaiting.set(id, { method, sessionId, received: false, resolve: resolveReply, reject, focusReply });
      timer = setTimeout(() => reject(new Error(`${method}: reply deadline exceeded`)), timeout);
      send.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    }).finally(() => {
      clearTimeout(timer);
      awaiting.delete(id);
    });
  };
  request.assertConfirmReplies = () => { if (confirmFailure) throw confirmFailure; };
  return request;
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

async function readMoveTreeRevision(read, { projectId, createdTree, originId, chapterId, firstId, secondId, destination }) {
  const reply = await readFreshTree(read, 'move-tree-read');
  assert.equal(reply?.ok, true, 'Move tree read was refused or malformed');
  assert.equal(reply.projectId, projectId, 'unexpected Move tree project');
  assert.ok(Number.isSafeInteger(reply.treeRevision) && reply.treeRevision >= 0, 'invalid Move tree revision');
  assert.equal(reply.treeRevision, createdTree.treeRevision, 'tree revision changed between Create and the first Move');
  assert.deepEqual(reply.lastMutation, createdTree.lastMutation, 'Create receipt changed before the first Move');
  assert.deepEqual([reply.root?.nodeId, reply.root?.kind], [createdTree.root.nodeId, 'roman-tab-root']);
  const origin = requireTreeChild(reply.root, originId, 'roman-root');
  const chapter = requireTreeChild(origin, chapterId, 'chapter-folder');
  requireTreeChild(chapter, firstId, 'scene');
  requireTreeChild(chapter, secondId, 'scene');
  assert.deepEqual(chapter.children.map(scene => scene.nodeId), [firstId, secondId]);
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
  setPhase('ordered-scene-create');
  const secondName = 'Соседняя сцена';
  const creation = await createNode(chapter.nodeId, 'scene', secondName);
  const { nodeId: secondId, transactionId } = creation;
  assert.ok(secondId && secondId !== firstId);
  assert.match(transactionId, /^[a-f0-9]{64}$/u);
  const createdRevision = baseline.treeRevision + 1;
  assert.equal(creation.treeRevision, createdRevision);
  const createdTree = await readFreshTree(readTree, 'ordered-create-tree');
  assert.deepEqual([createdTree?.ok, createdTree?.projectId, createdTree?.treeRevision], [true, projectId, createdRevision]);
  assert.deepEqual([createdTree.root?.nodeId, createdTree.root?.kind], [baseline.root.nodeId, 'roman-tab-root']);
  const createdChapter = requireTreeChild(requireTreeChild(createdTree.root, origin.nodeId, 'roman-root'), chapter.nodeId, 'chapter-folder');
  assert.deepEqual(createdChapter.children.map(row => [row.nodeId, row.kind, row.label]),
    [[firstId, 'scene', chapter.children[0].label], [secondId, 'scene', secondName]]);
  const { receipt: createdReceipt, retainedPacket, lastMutation } =
    await projectTransaction.readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.deepEqual([createdReceipt.projectId, createdReceipt.transactionId, createdReceipt.treeRevision, createdReceipt.kind],
    [projectId, transactionId, createdRevision, 'legacy-create-and-order-scene']);
  assert.deepEqual([lastMutation.id, lastMutation.canUndo], [transactionId, false]);
  assert.deepEqual(createdTree.lastMutation, lastMutation);
  assert.deepEqual(creation.lastMutation, lastMutation);
  const retained = retainedPacket.plan;
  const retainedFirstPath = dirname(beforeMove.wireId) + '/01_' + basename(beforeMove.wireId);
  const secondPath = dirname(beforeMove.wireId) + '/02_' + secondName + '.txt';
  assert.deepEqual(retained.createdNodeIds, [secondId]);
  assert.deepEqual(retained.pathBindings, [{ nodeId: firstId, newNodeId: firstId,
    fromRelativePath: beforeMove.wireId, toRelativePath: retainedFirstPath, copy: false }]);
  assert.deepEqual(retained.entries.filter(row => row.role === 'scene' && row.relativePath === secondPath),
    [{ relativePath: secondPath, role: 'scene', beforeBase64: null, afterBase64: '' }]);
  const keptFirst = scene(firstId), newSecond = scene(secondId);
  assert.deepEqual([keptFirst.wireId, newSecond.wireId], [retainedFirstPath, secondPath]);
  assert.deepEqual([readOwnedFile(keptFirst.file), readOwnedFile(newSecond.file)], [firstBytes, Buffer.alloc(0)]);
  assert.throws(() => lstatSync(beforeMove.file), { code: 'ENOENT' });
  const marker = await projectTransaction.readVerifiedProjectTransaction({ manifestPath, scenePath: keptFirst.file });
  assert.deepEqual([marker.transactionId, marker.sceneDigest], [transactionId, sha256(firstBytes)]);
  receipt('ordered-scene-create-verified', { projectId, firstId, secondId, transactionId, treeRevision: createdRevision });
  setPhase('synthetic-donor');
  await open(secondId);
  const secondBytes = await writeScene(secondId, second);
  const { nodeId: destination } = await createNode(origin.nodeId, 'chapter-folder', 'Новая глава');
  const treeRevision = await readMoveTreeRevision(readTree, {
    projectId, createdTree, originId: origin.nodeId, chapterId: chapter.nodeId, firstId, secondId, destination,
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
  const siblingPathAfterMove = `${dirname(secondPath)}/01_${secondName}.txt`;
  const orderedSceneIds = ['roman/02_Новая глава/01_01 Начало.txt', siblingPathAfterMove];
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

async function mac14Editor(cdp, rendererPath, label = 'MAC-14', trace) {
  const target = await until(async timeout => {
    trace?.at('target-list');
    const { targetInfos } = await cdp('Target.getTargets', {}, undefined, timeout);
    trace?.at('target-list-shape');
    const pages = targetInfos.filter(page => page.type === 'page' && isPackagedEditor(page.url, rendererPath));
    trace?.at('target-ambiguous');
    assert.ok(pages.length <= 1, 'packaged editor target must be unique');
    trace?.at(pages.length === 0 ? 'target-absent' : undefined);
    return pages[0];
  }, `${label} packaged editor target`, 14000);
  trace?.at('target-attach');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  trace?.at('target-session');
  assert.ok(sessionId);
  const send = (method, params, timeout) => cdp(method, params, sessionId, timeout);
  async function evaluate(expression, timeout, focus) {
    const params = { expression, awaitPromise: true, returnByValue: true };
    let envelope;
    if (focus) {
      try {
        envelope = await cdp('Runtime.evaluate', params, sessionId, timeout, true);
      } catch (error) {
        focus.record('focus-refusal-unknown');
        throw error;
      }
    }
    const reply = focus ? envelope.reply : await send('Runtime.evaluate', params, timeout);
    if (focus && !reply?.exceptionDetails) {
      const result = reply?.result;
      if (!envelope.qualifies() || !focus.current() || result?.type !== 'boolean'
        || typeof result.value !== 'boolean' || !Object.hasOwn(result, 'value')
        || Object.keys(result).length !== 2 || Object.keys(reply).length !== 1) {
        focus.record('focus-refusal-unknown');
        throw new Error('MAC16_FOCUS_RESULT_UNQUALIFIED');
      }
      return result.value;
    }
    if (reply.exceptionDetails) {
      const refusal = focus && mac16FocusRefusal(reply.exceptionDetails, focus.site,
        envelope.qualifies() && focus.current());
      focus?.record(refusal?.code ?? 'focus-refusal-unknown');
      throw new Error(refusal?.message ?? (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  }
  trace?.at('renderer-ready');
  await until(timeout => evaluate(`(${stockRendererReady})(document, window)`, timeout), `${label} stock Tiptap`);
  function clickPoint(selector, observeFailure, acceptPoint) {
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
    if (button.contains(hit)) return acceptPoint ? acceptPoint(button, { x, y }) : { x, y };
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

  function armClean0AtlasTab(button, point) {
    const key = '__mac14Clean0AtlasTab';
    const unique = selector => {
      const entries = document.querySelectorAll(selector);
      return entries.length === 1 && entries[0].isConnected ? entries[0] : null;
    };
    const rail = unique('[data-right-tabs]');
    const panel = unique('[data-right-panel-atlas]');
    const historyPanel = unique('[data-right-panel-history]');
    const map = unique('[data-atlas-surface-button="manualMap"]');
    const live = () => rail && panel && historyPanel && map && unique('[data-right-tabs]') === rail
      && unique('[data-right-tab="atlas"]') === button && rail.contains(button)
      && unique('[data-right-panel-atlas]') === panel && panel.parentElement === rail.parentElement
      && unique('[data-right-panel-history]') === historyPanel && historyPanel.parentElement === rail.parentElement
      && unique('[data-atlas-surface-button="manualMap"]') === map && panel.contains(map);
    const knownTab = value => ['inspector', 'comments', 'history', 'atlas'].includes(value) ? value : null;
    const selected = () => {
      if (!live()) return null;
      const current = knownTab(rail.dataset.activeRightTab);
      const choices = rail.querySelectorAll('[data-right-tab][aria-selected="true"]');
      if (!current || choices.length !== 1 || choices[0].dataset.rightTab !== current
        || panel.hidden !== (current !== 'atlas') || historyPanel.hidden !== (current !== 'history')
        || (current === 'atlas' && (choices[0] !== button
          || rail.dataset.activeRightProvider !== 'query.atlasCurrentScene'))) return null;
      return current;
    };
    const before = selected();
    if (!before || window[key]) return { atlas: { code: 'MAC14_ATLAS_OWNER_CHANGED' } };

    let delivery = 'unseen', captured = null, after = null, count = 0, code = null;
    const transitions = [];
    const record = records => {
      for (let i = 0; i < records.length && !code; i += 1) {
        const from = knownTab(records[i].oldValue);
        const to = knownTab(i + 1 < records.length ? records[i + 1].oldValue : rail.dataset.activeRightTab);
        if (!from || !to) code = 'MAC14_ATLAS_OWNER_CHANGED';
        else if (from !== to) {
          if (transitions.length === 6) code = 'MAC14_ATLAS_OBSERVER_OVERFLOW';
          else transitions.push({ from, to });
        }
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(rail, { attributes: true, attributeOldValue: true, attributeFilter: ['data-active-right-tab'] });
    const dispose = () => {
      observer.disconnect();
      window.removeEventListener('click', capture, true);
      window.removeEventListener('click', bubble);
      window.removeEventListener('pagehide', dispose);
      if (window[key] === probe) delete window[key];
    };
    function capture(event) {
      // CDP uses CSS pixels and MouseEvent may round fractional coordinates.
      if (event.button !== 0 || event.detail !== 1 || !Number.isFinite(event.clientX)
        || !Number.isFinite(event.clientY) || Math.abs(event.clientX - point.x) > 1
        || Math.abs(event.clientY - point.y) > 1) return;
      record(observer.takeRecords());
      count = Math.min(count + 1, 2);
      if (code) return;
      if (count !== 1 || selected() !== before || transitions.length) code = 'MAC14_ATLAS_OWNER_CHANGED';
      else if (event.isTrusted !== true) { delivery = 'untrusted'; code = 'MAC14_ATLAS_UNTRUSTED'; }
      else if (event.target?.closest?.('[data-right-tab]') !== button
        || !event.composedPath().includes(button) || !event.composedPath().includes(rail)) {
        delivery = 'wrong'; code = 'MAC14_ATLAS_WRONG_TARGET';
      } else {
        delivery = 'atlas';
        captured = event;
      }
    }
    function bubble(event) {
      // The delegated click runs on the rail before this window listener.
      if (event !== captured || after || code) return;
      after = selected();
      if (!after) {
        code = 'MAC14_ATLAS_OWNER_CHANGED';
        return;
      }
      // Another listener may already have changed the same rail before this sample.
      record(observer.takeRecords());
    }
    const probe = {
      sample(expire) {
        record(observer.takeRecords());
        const current = selected();
        if (!current) code ||= 'MAC14_ATLAS_OWNER_CHANGED';
        if (after && (transitions.some(change => change.from === 'atlas')
          || (after === 'atlas' && current !== 'atlas'))) {
          code ||= 'MAC14_ATLAS_OVERRIDDEN';
        } else if (after && after !== 'atlas') {
          code ||= 'MAC14_ATLAS_NOT_SELECTED';
        }
        if (expire && !after) code ||= captured ? 'MAC14_ATLAS_AFTER_UNAVAILABLE' : 'MAC14_ATLAS_DELIVERY_MISSING';
        const fact = { before, delivery, after, current, count, transitions: transitions.slice(), code,
          ready: !code && after === 'atlas' && current === 'atlas' };
        if (code) dispose();
        return fact;
      },
      dispose,
    };
    window[key] = probe;
    window.addEventListener('click', capture, true);
    window.addEventListener('click', bubble);
    window.addEventListener('pagehide', dispose);
    return point;
  }

  function sampleClean0Map(probe, clickMap, expire) {
    const initial = probe?.sample(expire) ?? { code: 'MAC14_ATLAS_OWNER_CHANGED' };
    if (!initial.ready) return { atlas: initial };
    const result = clickMap();
    const atlas = probe.sample(false);
    if (!atlas.ready) return { atlas };
    if (expire || result && !Object.hasOwn(result, 'witness')) probe.dispose();
    return { ...result, atlas };
  }

  async function click(selector, readinessRole) {
    const readinessPhase = readinessRole === 'warm' ? 'mac14-warm-map-readiness'
      : readinessRole === 'clean0' ? 'mac14-clean0-map-readiness' : null;
    const observe = readinessPhase !== null && selector === '[data-atlas-surface-button="manualMap"]';
    const observer = observe ? `(...args) => (${observeMapFailure})(...args, ${normalizeMapWitness})` : 'null';
    const clean0Atlas = readinessRole === 'clean0-atlas' && selector === '[data-right-tab="atlas"]';
    const clean0Map = observe && readinessRole === 'clean0';
    const pointExpression = `(${clickPoint})(${JSON.stringify(selector)}, ${observer}${clean0Atlas ? ', ' + armClean0AtlasTab : ''})`;
    // At most one poll remains once until's ordinary 80 ms wait would consume the budget.
    const read = timeout => evaluate(clean0Map
      ? `(${sampleClean0Map})(window.__mac14Clean0AtlasTab, () => ${pointExpression}, ${timeout <= 80})`
      : pointExpression, timeout);
    function atlasRefusal(fact) {
      receipt('mac14-clean0-atlas-handoff', { witness: fact });
      return Object.assign(new Error(fact.code), { code: fact.code });
    }
    let point;
    if (observe) {
      let deadlineError, witness = null, atlas = null;
      try {
        point = await until(async timeout => {
          const result = await read(timeout);
          witness = null;
          if (clean0Map) {
            atlas = result.atlas;
            if (atlas.code) throw atlasRefusal(atlas);
            if (!atlas.ready) return null;
            if (Number.isFinite(result.x) && Number.isFinite(result.y)) {
              receipt('mac14-clean0-atlas-handoff', { witness: atlas });
              return { x: result.x, y: result.y };
            }
          }
          if (result && Object.hasOwn(result, 'witness')) {
            witness = normalizeMapWitness(result.witness);
            return null;
          }
          return clean0Map ? null : result;
        }, selector, undefined, error => { deadlineError = error; });
      } catch (error) {
        if (deadlineError && error === deadlineError) {
          if (clean0Map && atlas && !atlas.ready) {
            throw atlasRefusal({ ...atlas, code: atlas.delivery === 'atlas'
              ? 'MAC14_ATLAS_AFTER_UNAVAILABLE' : 'MAC14_ATLAS_DELIVERY_MISSING' });
          }
          try {
            // This witness precedes the deadline: it belongs to the last completed failed poll.
            receipt(readinessPhase, {
              selector, sampleKind: witness ? 'last-completed-failed-poll' : 'unavailable', witness,
            });
            if (clean0Map && atlas?.ready) receipt('mac14-clean0-atlas-handoff', { witness: atlas });
          } catch {
            // The diagnostic cannot replace the original readiness failure.
          }
        }
        throw error;
      }
    } else if (trace) {
      const mac16Observer = '(_, sample) => ({ mac16Readiness: sample.branch })';
      point = await until(async timeout => {
        trace.at('click-evaluate');
        const result = await evaluate(`(${clickPoint})(${JSON.stringify(selector)}, ${mac16Observer})`, timeout);
        if (['selector-absent', 'no-client-rect', 'disabled', 'center-miss'].includes(result?.mac16Readiness)) {
          trace.at('click-' + result.mac16Readiness);
          return null;
        }
        if (!result) trace.at('click-sample-unavailable');
        return result;
      }, selector);
    } else {
      point = await until(read, selector);
      if (clean0Atlas && point.atlas?.code) throw atlasRefusal(point.atlas);
    }
    trace?.at('click-press');
    await send('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
    trace?.at('click-release');
    await send('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
  }
  async function command(step, commandId, payload = {}) {
    const reply = await evaluate(`window.electronAPI.invokeUiCommandBridge(${JSON.stringify({ commandId, payload })})`);
    receipt(step, { commandId, reply });
    trace?.at('command-reply-status');
    assert.equal(reply?.ok, true, commandId);
    trace?.at('command-value-status');
    assert.notEqual(reply.value?.ok, false, commandId);
    return reply.value;
  }
  const readTree = () => evaluate(`window.electronAPI.invokeWorkspaceQueryBridge(${JSON.stringify({
    queryId: 'query.projectTree', payload: { tab: 'roman' },
  })})`);
  const saveState = timeout => evaluate("document.querySelector('[data-save-state]')?.textContent", timeout);
  const waitSave = (value, label) => until(async timeout => {
    const saved = await saveState(timeout) === value;
    return trace ? trace.test(value === 'Save: saved' ? 'save-status-not-saved' : 'save-status-not-dirty', saved) : saved;
  }, label);
  return { send, evaluate, click, command, readTree, waitSave, sessionId, targetId: target.targetId };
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
  await click('[data-right-tab="atlas"]', clean0 ? 'clean0-atlas' : undefined);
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

function mac14EofAccepted(cleanup, outcome, alreadyExited, inBudget, trace) {
  if (!trace) return cleanup === 'eof' && outcome?.code === 0 && outcome.signal === null && !alreadyExited && inBudget;
  return trace.test('eof-cleanup-role', cleanup === 'eof')
    && trace.test(outcome == null ? 'eof-outcome-unavailable' : 'eof-exit-code', outcome?.code === 0)
    && trace.test('eof-exit-signal', outcome.signal === null)
    && trace.test('eof-already-exited', !alreadyExited)
    && trace.test('eof-budget', inBudget);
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

const markdownFixture = {
  sourceName: 'MAC05-small-unicode.md',
  source: '## Cafe\u0301 🧭\n\nМаршрут **שלום**.\n',
  sha256: '0e7101c0b061f572d8891e11d97a753a1a8134d7efc52b02655389829596d102',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Cafe\u0301 🧭' }] },
    { type: 'paragraph', content: [
      { type: 'text', text: 'Маршрут ' },
      { type: 'text', text: 'שלום', marks: [{ type: 'bold' }] },
      { type: 'text', text: '.' },
    ] },
  ],
  edit: 'Сцена сохранена 🧭',
};
const markdownEditedContent = [...markdownFixture.content,
  { type: 'paragraph', content: [{ type: 'text', text: markdownFixture.edit }] }];
const markdownImportedDocument = { type: 'doc', content: markdownFixture.content };
const markdownSavedDocument = {
  type: 'doc',
  attrs: { wordPendingRevisions: null, wordUserBookmarks: null },
  content: markdownEditedContent.map(node => ({ ...node, attrs: { ...node.attrs, textAlign: null } })),
};

// The mounted schema adds these defaults before getJSON. The Save envelope
// keeps only the defaults present in markdownSavedDocument above.
function expectedMarkdownVisibleDocument(content) {
  return {
    type: 'doc',
    attrs: {
      wordDefaultTabStop: null,
      wordPendingRevisions: null,
      wordUserBookmarks: null,
      wordStories: null,
      wordSections: null,
    },
    content: content.map(node => ({ ...node, attrs: {
      ...node.attrs,
      textAlign: null,
      wordParagraphIndent: null,
      wordParagraphTabs: null,
      wordParagraphSpacing: null,
      wordParagraphMarkLanguage: null,
      wordParagraphMarkTypography: null,
    } })),
  };
}

const markdownImportedVisibleDocument = expectedMarkdownVisibleDocument(markdownFixture.content);
const markdownEditedVisibleDocument = expectedMarkdownVisibleDocument(markdownEditedContent);
const markdownStartupText = 'MAC05 owned startup text';
const markdownConfirmMessage = 'Markdown: ' + markdownFixture.sourceName
  + '. Bytes: 45. Scenes ready: 1. Losses: 0.\n\nCreate a new project from this Markdown file?';
const markdownFormat = '[data-import-surface-modal]:not([hidden]) [data-import-surface-format="markdown"]';

function observeMarkdownConfirm(now = () => performance.now(), { message = markdownConfirmMessage, accept = true } = {}) {
  let owner, deadline, opening, closed, failure;
  let requested = false;
  let finished = false;

  function checkTime() {
    if (failure) throw failure;
    assert.ok(deadline > now(), 'Markdown confirm deadline exceeded');
  }

  return {
    bind(binding) {
      assert.equal(owner, undefined);
      for (const key of ['targetId', 'sessionId', 'frameId', 'loaderId', 'url']) {
        assert.ok(typeof binding[key] === 'string' && binding[key].length, 'missing confirm ' + key);
      }
      owner = { ...binding };
    },
    arm(end) {
      assert.ok(owner && deadline === undefined && Number.isFinite(end), 'Markdown confirm is not uniquely bound');
      deadline = end;
      checkTime();
    },
    observe(event) {
      try {
        const { method, sessionId, params } = event;
        if (owner && !finished) {
          if (method === 'Target.detachedFromTarget' && params?.sessionId === owner.sessionId) {
            assert.fail('Markdown confirm target detached');
          }
          if (sessionId === owner.sessionId) {
            if (method === 'Page.frameDetached' && params?.frameId === owner.frameId) {
              assert.fail('Markdown confirm frame detached');
            }
            if (method === 'Page.frameNavigated' && params?.frame?.id === owner.frameId) {
              assert.deepEqual([params.frame.loaderId, params.frame.url], [owner.loaderId, owner.url],
                'Markdown confirm frame navigated');
            }
          }
        }
        if (method !== 'Page.javascriptDialogOpening' && method !== 'Page.javascriptDialogClosed') return;
        assert.ok(owner && deadline !== undefined && !finished, 'unexpected or unarmed Markdown confirm');
        checkTime();
        assert.equal(sessionId, owner.sessionId, 'unexpected dialog session');
        assert.equal(params?.frameId, owner.frameId, 'missing or wrong dialog frame');
        if (method === 'Page.javascriptDialogOpening') {
          assert.equal(opening, undefined, 'duplicate Markdown confirm opening');
          assert.deepEqual([params.type, params.hasBrowserHandler, params.url, params.message],
            ['confirm', true, owner.url, message], 'unexpected Markdown confirm');
          opening = params;
        } else {
          assert.ok(opening && requested && !closed && params.result === accept, 'unexpected Markdown confirm close');
          closed = params;
        }
      } catch (error) {
        failure ||= error;
        throw error;
      }
    },
    opening() { checkTime(); return opening; },
    closed() { checkTime(); return closed; },
    request() {
      checkTime();
      assert.ok(opening && !requested && !closed, 'Markdown confirm cannot be accepted again or before opening');
      requested = true;
      return { accept };
    },
    finish(reply) {
      checkTime();
      assert.ok(opening && requested && closed && !finished, 'Markdown confirm opening/acceptance/close incomplete');
      assert.ok(Number.isSafeInteger(reply?.id) && reply.id > 0 && reply.sessionId === owner.sessionId,
        'Markdown confirm acceptance reply missing or malformed');
      assert.deepEqual(reply.result, {}, 'Markdown confirm acceptance result missing or malformed');
      finished = true;
      return { ...owner, opening, closed, acceptance: { method: 'Page.handleJavaScriptDialog', accept, reply } };
    },
  };
}

function markdownFile(file) {
  assert.equal(realpathSync(file), file, 'Markdown evidence must use its physical path');
  const identity = stat => Object.fromEntries(['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .map(key => [key, String(stat[key])]));
  const before = lstatSync(file, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n, file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    assert.deepEqual(identity(fstatSync(fd, { bigint: true })), identity(before));
    const bytes = readFileSync(fd);
    assert.equal(BigInt(bytes.length), before.size);
    assert.deepEqual(identity(fstatSync(fd, { bigint: true })), identity(before));
    assert.deepEqual(identity(lstatSync(file, { bigint: true })), identity(before));
    return { bytes, proof: { ...identity(before), sha256: sha256(bytes) } };
  } finally {
    closeSync(fd);
  }
}

function markdownVisibleScene() {
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  const rows = [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.getClientRects().length);
  if (!view?.getClientRects().length || view.editor?.view.dom !== view || !rows.length) return null;
  return { sceneIds: rows.map(row => row.dataset.documentId), doc: view.editor.getJSON(),
    state: document.querySelector('[data-save-state]')?.textContent,
    documentEpoch: document.querySelector('#status')?.ordinarySaveDocumentEpoch || 0 };
}

function markdownEditFocused(document, owner, expected, observeRefusal, retainView) {
  let checkedView;
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror[contenteditable="true"]');
  const rows = [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.getClientRects().length);
  const epoch = document.querySelector('#status')?.ordinarySaveDocumentEpoch || 0;
  let reason;
  const refused = (value, code) => {
    if (value) reason = code;
    return value;
  };
  if (refused(!owner, 'owner-missing') || refused(!view?.isConnected, 'view-disconnected')
    || refused(!view.getClientRects().length, 'view-hidden') || refused(view.editor?.isDestroyed !== false, 'editor-liveness')
    || refused((checkedView = view.editor.view).dom !== view, 'editor-view') || refused(rows.length !== 1, 'row-cardinality')
    || refused(rows[0].dataset.documentId !== expected.documentId, 'row-document')
    || refused(epoch !== expected.documentEpoch, 'save-epoch')
    || refused(owner.view && (owner.view !== view || owner.editor !== view.editor), 'retained-owner')) {
    const prefix = 'editable Markdown scene changed while waiting for focus';
    const error = new Error(observeRefusal ? prefix + ' [MAC16_FOCUS:' + reason + ']' : prefix);
    observeRefusal?.(error);
    throw error;
  }
  if (!owner.view) {
    owner.view = view;
    owner.editor = view.editor;
    if (owner.observeSaveAck) {
      owner.documentId = expected.documentId;
      owner.documentEpoch = expected.documentEpoch;
    }
    retainView?.(checkedView);
    // On Chromium Tiptap may defer the actual DOM focus to the next frame.
    view.editor.commands.focus('end');
  }
  return document.activeElement === view;
}

const mac05AckWitnessLabel = 'YALKEN_MAC05_ACK_V1 ';
const mac05AckWitnessLimit = 8;
const mac05AckProfile = 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21';

function observeMac05AckWitness() {
  const records = [];
  const lineLimit = 512;
  let frame, frameChanged = false, malformed = false, remainder = '', lineMode = 'BUFFER';
  const pendingWire = () => lineMode === 'DISCARD' || (remainder.length > 0
    && (mac05AckWitnessLabel.startsWith(remainder) || remainder.startsWith(mac05AckWitnessLabel)));
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  function accept(line) {
    try {
      if (line.length > lineLimit || records.length > mac05AckWitnessLimit) throw new Error();
      const data = JSON.parse(line.slice(mac05AckWitnessLabel.length));
      const { binding, ordinal, kind } = data;
      if (!digest(binding) || !Number.isSafeInteger(ordinal) || ordinal !== records.length + 1) throw new Error();
      const earlyUnbound = kind === 'UNBOUND' && ordinal <= mac05AckWitnessLimit && records.every(record => record.kind === 'UNBOUND');
      const capped = kind === 'CAPPED' && ordinal === mac05AckWitnessLimit + 1;
      if ((earlyUnbound || capped) && Object.keys(data).length === 3) {
        records.push({ binding, ordinal, kind });
        return;
      }
      const { producer, attempt, request, saved, latest, revision, transactionClass, idempotent } = data;
      if (kind !== 'SAVED' || ordinal > mac05AckWitnessLimit || Object.keys(data).length !== 11
        || !['ORDINARY', 'AUTO', 'UNKNOWN'].includes(producer)
        || (request !== null && !digest(request))
        || [attempt, saved, latest, revision, transactionClass].some(value => value !== null && count(value) === null)
        || (transactionClass !== null && (transactionClass < 1 || transactionClass > ordinal))
        || (idempotent !== null && typeof idempotent !== 'boolean')) throw new Error();
      records.push({ binding, ordinal, kind, producer, attempt, request, saved, latest, revision, transactionClass, idempotent });
    } catch {
      malformed = true;
    }
  }
  return {
    bind(owner) { frame = owner; },
    observe({ method, sessionId, params }) {
      if (!frame) return;
      if ((method === 'Target.detachedFromTarget' && params?.sessionId === frame.sessionId)
        || (sessionId === frame.sessionId && method === 'Page.frameDetached' && params?.frameId === frame.frameId)
        || (sessionId === frame.sessionId && method === 'Page.frameNavigated' && params?.frame?.id === frame.frameId)) frameChanged = true;
    },
    consume(bytes, other) {
      const text = bytes.toString('utf8');
      for (let start = 0; start < text.length;) {
        const newline = text.indexOf('\n', start);
        const end = newline === -1 ? text.length : newline;
        if (lineMode === 'FORWARD') {
          other(text.slice(start, newline === -1 ? end : end + 1));
        } else if (lineMode === 'BUFFER') {
          const prefix = remainder + text.slice(start, Math.min(end, start + mac05AckWitnessLabel.length));
          const witness = prefix.startsWith(mac05AckWitnessLabel);
          if (remainder.length + end - start > lineLimit) {
            if (witness) {
              malformed = true;
              // An oversized witness remains private through its final LF, across chunks.
              lineMode = 'DISCARD';
            } else {
              lineMode = 'FORWARD';
              other(remainder + text.slice(start, newline === -1 ? end : end + 1));
            }
            remainder = '';
          } else {
            remainder += text.slice(start, end);
            if (newline !== -1) {
              if (witness) accept(remainder);
              else other(remainder + '\n');
              remainder = '';
            }
          }
        }
        if (newline === -1) break;
        lineMode = 'BUFFER';
        start = end + 1;
      }
    },
    trailingDiagnostics() {
      return pendingWire() ? '' : remainder;
    },
    summarize(proof, job) {
      const sample = proof?.ackProvenance;
      const bound = Boolean(frame && !frameChanged && sample?.profile === mac05AckProfile);
      const jobBasis = [job.pid, job.root, mac05AckProfile, job.projectId];
      const sceneBinding = bound ? sha256(JSON.stringify([...jobBasis, job.documentId])) : null;
      const provisionalBinding = bound ? sha256(JSON.stringify([...jobBasis, null])) : null;
      const hasSceneRecord = records.some(record => record.kind === 'SAVED');
      const mainTrusted = sceneBinding && !malformed && !pendingWire() && records.length > 0
        && records.every(record => record.kind === 'UNBOUND' ? record.binding === provisionalBinding
          : record.binding === sceneBinding || (record.kind === 'CAPPED' && !hasSceneRecord && record.binding === provisionalBinding));
      const mainCapped = mainTrusted && records.at(-1).kind === 'CAPPED';
      const snapshot = proof?.saves?.length === 1 ? proof.saves[0] : null;
      const request = typeof snapshot?.requestId === 'string' && /^[a-f0-9]{16}$/u.test(snapshot.requestId)
        ? sha256(snapshot.requestId) : null;
      const mainRows = mainTrusted ? records.filter(record => record.kind === 'SAVED').map(record => ({
        ordinal: record.ordinal, producer: record.producer, attempt: record.attempt,
        request: record.request && request === record.request && snapshot.attempt === record.attempt
          ? 'EXACT_ORDINARY_SNAPSHOT' : record.request ? 'MAIN_SNAPSHOT_ONLY' : 'UNKNOWN',
        saved: record.saved, latest: record.latest, revision: record.revision,
        transactionClass: record.transactionClass, idempotent: record.idempotent,
        receiptLink: record.transactionClass === null ? 'UNKNOWN' : 'DURABLE_RECEIPT_AT_SEND',
      })) : [];
      const receivedCount = count(sample?.observed);
      const rendererRows = bound && Array.isArray(sample?.rows) ? sample.rows.slice(0, mac05AckWitnessLimit).map((row, index) => ({
        ordinal: index + 1, owner: row?.owner === true ? 'BOUND' : 'UNKNOWN',
        saved: count(row?.saved), latest: count(row?.latest),
      })) : [];
      const rendererCapped = receivedCount !== null && receivedCount > rendererRows.length && bound;
      return {
        owner: bound ? 'OWNED_WARM' : 'UNKNOWN',
        main: { observed: mainTrusted ? records.length : null, count: mainCapped ? 'AT_LEAST' : mainTrusted ? 'RECORDS_OBSERVED' : 'UNKNOWN',
          unbound: mainTrusted ? records.filter(record => record.kind === 'UNBOUND').length : null,
          retained: mainRows.length, rows: mainRows },
        renderer: { observed: bound ? receivedCount : null, count: bound && receivedCount !== null ? 'CALLBACKS_OBSERVED' : 'UNKNOWN',
          retained: rendererRows.length, capped: rendererCapped, rows: rendererRows },
        // Stdout can still be in flight when the independent CDP sample arrives.
        commonCut: 'UNPROVEN', comparison: 'UNKNOWN', deliveryLink: 'UNKNOWN',
      };
    },
  };
}

function markdownObserveWarmEditor() {
  const evidence = { publications: [], saves: [], acks: [], outcomes: [],
    ackProvenance: { profile: window.__PRODUCT_PROFILE, observed: 0, rows: [] } };
  const retain = (list, value) => { if (list.length < 2) list.push(value); };
  window.__mac05MarkdownEvidence = evidence;
  window.__mac05MarkdownEditOwner = { observeSaveAck: true };
  window.electronAPI.onEditorSetText(({ projectId, documentId, content }) => {
    retain(evidence.publications, { projectId, documentId, content });
  });
  window.electronAPI.onEditorSnapshotRequest(request => {
    if (!Object.hasOwn(request, 'ordinarySaveAttempt')) return;
    const pending = document.querySelector('#status')?.ordinarySavePending;
    retain(evidence.saves, { requestId: request.requestId, attempt: request.ordinarySaveAttempt,
      presentationId: request.ordinarySavePresentationId, pending: pending ? { ...pending } : null,
      state: document.querySelector('[data-save-state]')?.textContent });
  });
  window.electronAPI.onSetDirty(message => {
    if (message?.ack?.kind !== 'SAVED') return;
    retain(evidence.acks, message);
    const received = evidence.ackProvenance;
    received.observed = Math.min(Number.MAX_SAFE_INTEGER, received.observed + 1);
    if (received.rows.length >= 8) return;
    const owner = window.__mac05MarkdownEditOwner;
    const number = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    received.rows.push({ saved: number(message.ack.savedGeneration), latest: number(message.ack.latestEditGeneration),
      owner: Boolean(owner?.view?.isConnected && owner.view.editor === owner.editor && owner.editor?.isDestroyed === false
        && evidence.publications.length === 1 && owner.documentId === evidence.publications[0].documentId
        && owner.documentEpoch === document.querySelector('#status')?.ordinarySaveDocumentEpoch) });
  });
  window.electronAPI.onStatusUpdate(message => {
    if (message?.type === 'ordinary-scene-save') retain(evidence.outcomes, message);
  });
  return true;
}

function assertMarkdownVisibleDocument(visible, expected, documentId, state, documentEpoch) {
  assert.ok(Number.isSafeInteger(documentEpoch) && documentEpoch > 0, 'expected a positive Markdown document epoch');
  assert.deepEqual([visible?.sceneIds, visible?.state, visible?.documentEpoch], [[documentId], state, documentEpoch]);
  assert.deepEqual(visible.doc, expected);
}

function assertMarkdownSave(proof, expected) {
  assert.deepEqual([proof?.saves?.length, proof?.acks?.length, proof?.outcomes?.length], [1, 1, 1],
    'expected one ordinary snapshot, Save ACK and outcome');
  const [save] = proof.saves;
  const [message] = proof.acks;
  const [outcome] = proof.outcomes;
  const pending = save.pending;
  assert.ok(typeof save.requestId === 'string' && save.requestId.length > 0
    && Number.isSafeInteger(save.attempt) && save.attempt > 0
    && typeof save.presentationId === 'string' && save.presentationId.length > 0, 'missing fresh ordinary Save owner');
  assert.deepEqual([pending?.id, pending?.attempt, pending?.projectId, pending?.documentId, pending?.documentEpoch, save.state],
    [save.presentationId, save.attempt, expected.projectId, expected.documentId, expected.documentEpoch, 'Save: unsaved']);
  const generation = pending.generation;
  assert.ok(Number.isSafeInteger(generation) && generation > 0, 'missing exact dirty generation');
  assert.deepEqual([message.state, message.ack?.kind, message.ack?.savedGeneration, message.ack?.latestEditGeneration],
    [false, 'SAVED', generation, generation]);
  assert.deepEqual([outcome.attempt, outcome.projectId, outcome.documentId, outcome.generation, outcome.outcome],
    [save.attempt, expected.projectId, expected.documentId, generation, 'saved']);
  return { requestId: save.requestId, attempt: save.attempt, projectId: pending.projectId,
    documentId: pending.documentId, documentEpoch: pending.documentEpoch, generation, ack: message.ack };
}

function assertMarkdownCold(visible, tree, expected, pid, warmPid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== warmPid, 'cold Markdown must use a distinct process');
  assert.deepEqual([tree?.ok, tree?.projectId], [true, expected.projectId]);
  assertMarkdownVisibleDocument(visible, markdownEditedVisibleDocument, expected.documentId, 'Save: saved',
    visible?.documentEpoch);
}

function markdownBook(book, projectId, documentId, expectedDocument) {
  const manifestPath = join(book, 'project.craftsman.json');
  const manifest = markdownFile(manifestPath);
  const source = JSON.parse(manifest.bytes);
  assert.equal(source.projectId, projectId);
  const node = source.treeIdentity.nodes[documentId];
  assert.deepEqual([node?.kind, node?.present], ['scene', true]);
  assert.match(node.bindingKey, /^file:roman\/Imported\/[^\r\n/]+\.txt$/u);
  const wireId = node.bindingKey.slice(5);
  const scenePath = resolve(book, wireId);
  assert.equal(relative(book, scenePath), wireId);
  assert.ok(isWithin(book, scenePath));
  const scene = markdownFile(scenePath);
  const content = new TextDecoder('utf-8', { fatal: true }).decode(scene.bytes);
  const doc = documentCodec.parseObservablePayload(content);
  assert.equal(doc.issue, null);
  assert.equal(doc.version, 2);
  assert.equal(doc.payloadVersion, 2);
  assert.deepEqual(doc.doc, expectedDocument);
  const frameStart = content.indexOf('[doc-v2 length=');
  const expectedFrame = documentCodec.composeObservablePayload({ doc: expectedDocument });
  assert.ok(frameStart >= 0 && content.startsWith(expectedFrame, frameStart), 'expected exact Markdown V2 document frame');
  return { manifestPath, scenePath, wireId, manifest: manifest.proof, scene: scene.proof };
}

async function markdownSaved(book, projectId, documentId) {
  const saved = markdownBook(book, projectId, documentId, markdownSavedDocument);
  const { scenePath, manifestPath } = saved;
  const marker = markdownFile(scenePath + '.wp201-commit.json');
  const wp201 = await projectTransaction.readVerifiedProjectTransaction({ scenePath, manifestPath });
  assert.deepEqual([wp201.scenePath, wp201.manifestPath, wp201.sceneDigest, wp201.manifestDigest],
    [scenePath, manifestPath, saved.scene.sha256, saved.manifest.sha256]);
  assert.match(wp201.transactionId, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.parse(marker.bytes).transactionId, wp201.transactionId);
  return { ...saved, marker: marker.proof, revision: wp201.revision, transactionId: wp201.transactionId };
}

async function markdownTopFrame(driver, cdp, rendererPath, trace) {
  trace?.at('frame-target-read');
  const { targetInfo } = await cdp('Target.getTargetInfo', { targetId: driver.targetId });
  trace?.at('frame-target-id');
  assert.equal(targetInfo?.targetId, driver.targetId);
  trace?.at('frame-target-type');
  assert.equal(targetInfo?.type, 'page');
  trace?.at('frame-target-url');
  assert.ok(isPackagedEditor(targetInfo.url, rendererPath));
  trace?.at('frame-tree-read');
  const { frameTree } = await driver.send('Page.getFrameTree');
  const frame = frameTree?.frame;
  trace?.at('frame-top-own');
  assert.ok(frame && !frame.parentId && isPackagedEditor(frame.url, rendererPath), 'expected authoritative editor frame');
  trace?.at('frame-top-url');
  assert.equal(frame.url, targetInfo.url);
  trace?.at('frame-id-loader');
  assert.ok(typeof frame.id === 'string' && frame.id.length && typeof frame.loaderId === 'string' && frame.loaderId.length);
  return { targetId: driver.targetId, sessionId: driver.sessionId, frameId: frame.id, loaderId: frame.loaderId, url: frame.url };
}

async function markdownKey(send, key, code, windowsVirtualKeyCode, modifiers = 0) {
  const event = { key, code, windowsVirtualKeyCode, modifiers };
  await send('Input.dispatchKeyEvent', { ...event, type: 'rawKeyDown' });
  await send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
}

async function confirmMarkdownPreview(driver, cdp, rendererPath, confirm, deadline, checkNoWrite) {
  const frame = await markdownTopFrame(driver, cdp, rendererPath);
  confirm.bind(frame);
  await driver.send('Page.enable');
  await markdownKey(driver.send, 'I', 'KeyI', 73, 12);
  await until(async timeout => await driver.evaluate('(() => {' +
    'const dialogs = [...document.querySelectorAll(\'[role="dialog"][aria-label="Content Import"]\')]' +
    '.filter(node => node.getClientRects().length); return dialogs.length === 1;})()', timeout), 'stock Markdown Content Import');
  assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
  const end = performance.now() + workTimeout(deadline, 10000);
  confirm.arm(end);
  const opening = until(() => confirm.opening(), 'actual Markdown confirm opening', workTimeout(end, 10000));
  // The trusted click can be awaiting its reply while the modal blocks that renderer.
  const clicked = driver.click(markdownFormat);
  const observed = await Promise.race([opening, clicked.then(() => opening)]);
  const protectedAtOpening = checkNoWrite();
  receipt('mac05-markdown-confirm-opened', {
    ...frame, opening: observed, writeEffectsObserved: false, picker: 'assisted-owned-documents', protectedAtOpening,
  });
  const reply = driver.send('Page.handleJavaScriptDialog', confirm.request(), workTimeout(end, 10000));
  const [accepted] = await Promise.all([
    reply,
    until(() => confirm.closed(), 'actual Markdown confirm close', workTimeout(end, 10000)),
    clicked,
  ]);
  const acceptedEvidence = confirm.finish(accepted);
  assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
  receipt('mac05-markdown-confirm-accepted', acceptedEvidence);
  return frame;
}

function markdownDirectoryIdentity(directory, { device, owner }, role) {
  let stat, physical;
  try {
    stat = lstatSync(directory, { bigint: true });
    if (stat.isDirectory()) physical = realpathSync(directory);
  } catch {
    assert.fail('Markdown ' + role + ' directory is unavailable');
  }
  assert.ok(stat.isDirectory() && stat.dev === device && stat.uid === owner
    && (stat.mode & 0o022n) === 0n && physical === directory,
  'Markdown ' + role + ' must be an owned physical directory');
  return [stat.dev, stat.ino, stat.uid, stat.gid, stat.mode].join(':');
}

function assertMarkdownDirectoryNames(directory, names, role) {
  let entries;
  try {
    entries = readdirSync(directory).sort();
  } catch {
    assert.fail('Markdown ' + role + ' roster is unavailable');
  }
  assert.ok(entries.length === names.length && names.every((name, index) => entries[index] === name),
    'Markdown ' + role + ' roster differs (count ' + entries.length + ')');
}

function bindMarkdownWarmRoot(root, tmp) {
  assert.ok(dirname(root) === tmp && realpathSync(tmp) === tmp, 'Markdown requires its own temporary root');
  const binding = { root, owner: BigInt(process.getuid()), device: lstatSync(tmp, { bigint: true }).dev };
  const documents = join(root, 'Documents');
  const picker = join(documents, 'markdown-input');
  binding.rootIdentity = markdownDirectoryIdentity(root, binding, 'root');
  binding.documentsIdentity = markdownDirectoryIdentity(documents, binding, 'Documents');
  binding.pickerIdentity = markdownDirectoryIdentity(picker, binding, 'input directory');
  assertMarkdownDirectoryNames(root, ['Documents', 'external-control.txt'], 'fresh root');
  assertMarkdownDirectoryNames(documents, ['markdown-input'], 'fresh Documents');
  assertMarkdownDirectoryNames(picker, [markdownFixture.sourceName], 'input directory');
  return binding;
}

function seedMarkdownWarmContext(root) {
  // With blank settings, ordinary Main creates the default book on startup.
  // A remembered external file keeps this fresh profile on the stock no-project path.
  const appData = join(root, 'appData');
  const profile = join(appData, 'craftsman');
  mkdirSync(appData, { mode: 0o700 });
  mkdirSync(profile, { mode: 0o700 });
  const file = join(profile, 'MAC05-owned-startup-context.txt');
  writeFileSync(file, markdownStartupText, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({ lastExternalFilePath: file }) + '\n',
    { flag: 'wx', mode: 0o600 });
  return file;
}

function readMarkdownWarmLibrary(binding, before = null, bookName = null) {
  const documents = join(binding.root, 'Documents');
  const picker = join(documents, 'markdown-input');
  const library = join(documents, 'craftsman');
  assert.ok(markdownDirectoryIdentity(binding.root, binding, 'root') === binding.rootIdentity,
    'Markdown root identity changed');
  assert.ok(markdownDirectoryIdentity(documents, binding, 'Documents') === binding.documentsIdentity,
    'Markdown Documents identity changed');
  assertMarkdownDirectoryNames(documents, ['craftsman', 'markdown-input'], 'Documents');
  assert.ok(markdownDirectoryIdentity(picker, binding, 'input directory') === binding.pickerIdentity,
    'Markdown input directory identity changed');
  assertMarkdownDirectoryNames(picker, [markdownFixture.sourceName], 'input directory');
  const libraryIdentity = markdownDirectoryIdentity(library, binding, 'library');
  assertMarkdownDirectoryNames(library, bookName ? ['.autosave', bookName] : ['.autosave'], 'library');
  const autosave = join(library, '.autosave');
  const autosaveIdentity = markdownDirectoryIdentity(autosave, binding, 'autosave');
  assertMarkdownDirectoryNames(autosave, [], 'autosave');
  assert.ok(!before || (libraryIdentity === before.libraryIdentity && autosaveIdentity === before.autosaveIdentity),
    'Markdown library metadata identity changed');
  const bookIdentity = bookName ? markdownDirectoryIdentity(join(library, bookName), binding, 'new book') : null;
  return { libraryIdentity, autosaveIdentity, bookIdentity };
}

function markdownExternalStartupReady(document, expected) {
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  return Boolean(view?.isConnected && view.getClientRects().length && view.editor?.isDestroyed === false
    && view.editor.view.dom === view && view.textContent === expected
    && !document.querySelector('.tree__row[data-active-document="true"][aria-current="true"]')
    && document.querySelector('[data-save-state]')?.textContent === 'Save: saved');
}

async function exerciseMarkdownWarm({ driver, cdp, rendererPath, confirm, session, phase, pid, ackWitness }) {
  const { root, deadline, assertProtected, warmRoot } = session;
  const documents = join(root, 'Documents');
  const library = join(documents, 'craftsman');
  const before = readMarkdownWarmLibrary(warmRoot);
  const startup = `(${markdownExternalStartupReady})(document, ${JSON.stringify(markdownStartupText)})`;
  await until(timeout => driver.evaluate(startup, timeout), 'saved non-project Markdown startup view',
    workTimeout(deadline, 10000));
  readMarkdownWarmLibrary(warmRoot, before);
  assertProtected();
  const documentsBefore = inventory(documents);
  readMarkdownWarmLibrary(warmRoot, before);
  const checkNoWrite = () => {
    readMarkdownWarmLibrary(warmRoot, before);
    const protectedFiles = assertProtected();
    const currentDocuments = inventory(documents);
    assert.deepEqual(currentDocuments, documentsBefore,
      'Preview and pending confirmation must leave the owned Documents footprint unchanged');
    readMarkdownWarmLibrary(warmRoot, before);
    return { ...protectedFiles, documents: currentDocuments };
  };
  assert.equal(await driver.evaluate('(' + markdownObserveWarmEditor + ')()'), true);
  phase('preview-confirm');
  ackWitness.bind(await confirmMarkdownPreview(driver, cdp, rendererPath, confirm, deadline, checkNoWrite));
  phase('first-created-visible-scene');
  const warmEvidence = 'window.__mac05MarkdownEvidence';
  const firstPublication = await until(async timeout => {
    const evidence = await driver.evaluate(warmEvidence, timeout);
    if (!evidence.publications.length) return null;
    assert.equal(evidence.publications.length, 1, 'unexpected additional warm editor publication');
    return evidence.publications[0];
  }, 'first stock warm Markdown publication');
  const { projectId, documentId, content } = firstPublication;
  assert.match(projectId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  assert.match(documentId, /^tree-node-[a-f0-9]{32}$/u);
  const bookName = 'Markdown-' + projectId;
  const book = join(library, bookName);
  const createdLibrary = readMarkdownWarmLibrary(warmRoot, before, bookName);
  const imported = markdownBook(book, projectId, documentId, markdownImportedDocument);
  assert.ok([imported.manifest, imported.scene].every(file =>
    file.dev === String(warmRoot.device) && file.uid === String(warmRoot.owner)),
  'Markdown new book readback must be on the owned filesystem');
  assert.ok(readMarkdownWarmLibrary(warmRoot, before, bookName).bookIdentity === createdLibrary.bookIdentity,
    'Markdown new book identity changed during readback');
  assert.equal(sha256(content), imported.scene.sha256, 'the first warm stock publication must match the imported file');
  const readVisible = timeout => driver.evaluate('(' + markdownVisibleScene + ')()', timeout);
  const visible = await until(readVisible, 'first warm active Markdown scene');
  assertMarkdownVisibleDocument(visible, markdownImportedVisibleDocument, documentId, 'Save: saved',
    visible.documentEpoch);
  assertProtected();
  receipt('mac05-markdown-warm-imported', { projectId, documentId, physical: imported, visible });

  phase('one-visible-edit');
  const editOwner = { documentId, documentEpoch: visible.documentEpoch };
  const readFocus = `(${markdownEditFocused})(document, window.__mac05MarkdownEditOwner, ${JSON.stringify(editOwner)})`;
  const focusDeadline = performance.now() + workTimeout(deadline, 9000);
  await until(timeout => driver.evaluate(readFocus, timeout), 'focused editable owned Markdown scene', workTimeout(focusDeadline, 9000));
  workTimeout(focusDeadline, 9000);
  await markdownKey(driver.send, 'Enter', 'Enter', 13);
  await driver.send('Input.insertText', { text: markdownFixture.edit });
  await driver.waitSave('Save: unsaved', 'MAC-05 deliberate visible draft before Save');
  const dirty = await readVisible();
  assertMarkdownVisibleDocument(dirty, markdownEditedVisibleDocument, documentId, 'Save: unsaved',
    visible.documentEpoch);
  assert.deepEqual(markdownBook(book, projectId, documentId, markdownImportedDocument), imported);
  const beforeSave = await driver.evaluate(warmEvidence);
  assert.deepEqual([beforeSave.saves.length, beforeSave.acks.length, beforeSave.outcomes.length], [0, 0, 0]);
  const priorMarker = stopFileEvidence(imported.scenePath + '.wp201-commit.json');
  assert.ok(['read', 'missing'].includes(priorMarker.state), 'unknown pre-Save WP201 marker');

  phase('ordinary-save');
  await markdownKey(driver.send, 's', 'KeyS', 83, 4);
  const job = { pid, root, projectId, documentId };
  const capture = proof => {
    try { return ackWitness.summarize(proof, job); }
    catch { return { owner: 'UNKNOWN', comparison: 'UNKNOWN', deliveryLink: 'UNKNOWN' }; }
  };
  let sampled, save, witness;
  let failurePhase = 'SIGNAL_WAIT';
  try {
    const savedSignals = await until(async timeout => {
      const evidence = await driver.evaluate(warmEvidence, timeout);
      sampled = evidence;
      return evidence.saves.length && evidence.acks.length && evidence.outcomes.length ? evidence : null;
    }, 'same ordinary Save attempt and acknowledged generation');
    failurePhase = 'SAVE_ASSERTION';
    witness = capture(savedSignals);
    save = assertMarkdownSave(savedSignals, { projectId, documentId, documentEpoch: dirty.documentEpoch });
  } catch (error) {
    try {
      receipt('mac05-markdown-save-ack-provenance', { failurePhase, ...(witness || capture(sampled)) });
    } catch {
      // Preserve the original assertion or observation failure.
    }
    throw error;
  }
  await driver.waitSave('Save: saved', 'MAC-05 exact saved state');
  const saved = await markdownSaved(book, projectId, documentId);
  assert.equal(saved.revision, save.generation);
  assert.notEqual(saved.scene.sha256, imported.scene.sha256);
  assert.notEqual('sha256:' + saved.marker.sha256, priorMarker.sha256);
  const after = await readVisible();
  assertMarkdownVisibleDocument(after, markdownEditedVisibleDocument, documentId, 'Save: saved',
    visible.documentEpoch);
  const continuity = mac14Continuity(root, projectId, book, saved.wireId);
  assertProtected();
  receipt('mac05-markdown-warm-saved', { ...save, physical: saved, continuity });
  return { book, projectId, documentId, saved, continuity };
}

async function verifyMarkdownPreserved(session, expected) {
  session.assertProtected();
  const { book, projectId, documentId, saved } = expected;
  assert.deepEqual(await markdownSaved(book, projectId, documentId), saved);
  const continuity = mac14Continuity(session.root, projectId, book, saved.wireId);
  assert.ok(Number.isSafeInteger(continuity.revision) && continuity.revision >= expected.continuity.revision,
    'cold continuity must retain the saved project and document on a current revision');
  return continuity;
}

async function runMarkdownSession(session, name, exercise, previousPid) {
  const { executable, rendererPath, asar, root, tmp, deadline, assertBuild } = session;
  assertBuild();
  workTimeout(deadline, 1000);
  const confirm = name === 'warm' ? observeMarkdownConfirm() : null;
  const picker = confirm ? {
    YALKEN_AUTONOMOUS_FILE_DIALOG_ROOT: dirname(session.source),
    YALKEN_AUTONOMOUS_FILE_DIALOG_OPEN_MARKDOWN: session.source,
  } : {};
  const child = spawn(executable, ['--remote-debugging-pipe'], {
    cwd: root,
    env: { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmp, YALKEN_AUTONOMOUS_APP_PATH_ROOT: root, ...picker },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  const ackWitness = confirm ? observeMac05AckWitness() : null;
  const transport = connectPipe(child, confirm ? event => { confirm.observe(event); ackWitness.observe(event); } : null);
  const cdp = (method, params, sessionId, timeout = 10000) =>
    transport(method, params, sessionId, workTimeout(deadline, timeout));
  const pid = child.pid;
  let step = 'startup';
  let verified = false;
  let diagnostics = '';
  const appendDiagnostics = text => { diagnostics = (diagnostics + text).slice(-3000); };
  child.stderr.on('data', bytes => appendDiagnostics(bytes.toString('utf8')));
  child.stdout.on('data', bytes => {
    if (ackWitness) ackWitness.consume(bytes, appendDiagnostics);
    else appendDiagnostics(bytes.toString('utf8'));
  });
  try {
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== previousPid, 'expected a new own packaged process');
    receipt('mac05-markdown-startup', { name, pid, executable, asar, head: session.head, tree: session.tree });
    const driver = await mac14Editor(cdp, rendererPath, 'MAC-05');
    const result = await exercise({ driver, cdp, rendererPath, confirm, ackWitness, session, pid, phase: value => { step = value; } });
    verified = true;
    return { pid, result };
  } catch (error) {
    const trailing = ackWitness?.trailingDiagnostics() || '';
    receipt('mac05-markdown-first-stop', { name, pid, step, reason: error.message, diagnostics: (diagnostics + trailing).slice(-3000),
      source: stopFileEvidence(session.source), external: stopFileEvidence(session.control) });
    throw error;
  } finally {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    child.stdio[3].end();
    const inBudget = Math.max(0, Math.min(quitWindowMs, deadline - performance.now()));
    const outcome = await Promise.race([exited, delay(inBudget, null, { ref: false })]);
    if (!outcome) {
      child.stdio.forEach(stream => stream?.destroy());
      child.unref();
    }
    receipt('mac05-markdown-exit', { name, pid, cleanup: 'eof', outcome, alreadyExited });
    if (verified) assert.ok(mac14EofAccepted('eof', outcome, alreadyExited, performance.now() <= deadline),
      'packaged Markdown session did not reach ordinary EOF with code zero');
  }
}

async function mainMarkdownPackaged() {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'run only in the packaged public Product step');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.argv.length, 4, 'expected --mac05-markdown and exactly one verified app bundle');
  const gitId = ref => execFileSync('git', ['--no-optional-locks', 'rev-parse', ref], { encoding: 'utf8' }).trim();
  const head = gitId('HEAD');
  const tree = gitId('HEAD^{tree}');
  assert.equal(head, process.env.GITHUB_SHA);
  const app = realpathSync(process.argv[3]);
  assert.equal(basename(app), 'Yalken.app');
  assert.ok(isWithin(realpathSync('dist'), app));
  const executable = join(app, 'Contents', 'MacOS', 'Yalken');
  const asar = join(app, 'Contents', 'Resources', 'app.asar');
  const executableIdentity = lstatSync(executable, { bigint: true });
  assert.ok(executableIdentity.isFile() && executableIdentity.nlink === 1n && (executableIdentity.mode & 0o111n)
    && realpathSync(executable) === executable);
  const asarSha256 = shaField(readOwnedFile(asar));
  const executableProof = markdownFile(executable).proof;
  const { extractFile } = createRequire(import.meta.url)('@electron/asar');
  const modules = {};
  for (const path of ['src/main.js', 'src/renderer/index.html', 'src/renderer/editor.bundle.js', 'src/preload.bundle.cjs']) {
    const packed = extractFile(asar, path);
    const expected = path.includes('.bundle.') ? readOwnedFile(resolve(path))
      : execFileSync('git', ['--no-optional-locks', 'show', head + ':' + path], { maxBuffer: 32 * 1024 * 1024 });
    assert.ok(packed.length > 0 && packed.equals(expected), 'packed module drift: ' + path);
    modules[path] = shaField(packed);
  }
  const assertBuild = () => {
    assert.deepEqual([gitId('HEAD'), gitId('HEAD^{tree}'), shaField(readOwnedFile(asar))], [head, tree, asarSha256]);
    assert.deepEqual(markdownFile(executable).proof, executableProof);
  };

  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'yalken-mac05-markdown-'));
  const picker = join(root, 'Documents', 'markdown-input');
  mkdirSync(picker, { recursive: true, mode: 0o700 });
  const source = join(picker, markdownFixture.sourceName);
  const control = join(root, 'external-control.txt');
  assert.equal(Buffer.byteLength(markdownFixture.source), 45);
  assert.equal(sha256(markdownFixture.source), markdownFixture.sha256);
  writeFileSync(source, markdownFixture.source, { flag: 'wx', mode: 0o600 });
  writeFileSync(control, 'Independent MAC-05 control\n', { flag: 'wx', mode: 0o600 });
  const warmRoot = bindMarkdownWarmRoot(root, tmp);
  const startup = seedMarkdownWarmContext(root);
  const protectedSource = markdownFile(source);
  const protectedControl = markdownFile(control);
  const protectedStartup = markdownFile(startup);
  const assertProtected = () => {
    assert.deepEqual(markdownFile(source), protectedSource);
    assert.deepEqual(markdownFile(control), protectedControl);
    assert.deepEqual(markdownFile(startup), protectedStartup);
    return { source: protectedSource.proof, external: protectedControl.proof, startup: protectedStartup.proof };
  };
  const session = { root, tmp, source, control, executable, asar, rendererPath: join(asar, 'src', 'renderer', 'index.html'),
    head, tree, assertBuild, assertProtected, warmRoot, deadline: performance.now() + 120000 };
  receipt('mac05-markdown-binding', { head, tree, asarSha256, executableProof, modules, root, ...assertProtected() });
  const warm = await runMarkdownSession(session, 'warm', exerciseMarkdownWarm);
  const beforeCold = await verifyMarkdownPreserved(session, warm.result);
  receipt('mac05-markdown-warm-closed', { pid: warm.pid, continuity: beforeCold, physical: warm.result.saved });
  const cold = await runMarkdownSession(session, 'cold', async ({ driver, cdp, rendererPath, phase, pid }) => {
    phase('first-visible-auto-open');
    const frame = await markdownTopFrame(driver, cdp, rendererPath);
    const visible = await until(timeout => driver.evaluate('(' + markdownVisibleScene + ')()', timeout),
      'first cold active Navigator row and mounted Tiptap before any manual Open');
    const current = await readFreshTree(driver.readTree, 'MAC-05 cold tree');
    assertMarkdownCold(visible, current, warm.result, pid, warm.pid);
    const continuity = await verifyMarkdownPreserved(session, warm.result);
    assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
    const final = await driver.evaluate('(' + markdownVisibleScene + ')()');
    assert.deepEqual(final, visible);
    receipt('mac05-markdown-cold-visible', { pid, ...frame, projectId: current.projectId, visible, continuity, wireObserved: false });
  }, warm.pid);
  const finalContinuity = await verifyMarkdownPreserved(session, warm.result);
  assertBuild();
  receipt('mac05-markdown-complete', { head, tree, asarSha256, warmPid: warm.pid, coldPid: cold.pid,
    projectId: warm.result.projectId, documentId: warm.result.documentId, physical: warm.result.saved,
    continuation: finalContinuity, source: protectedSource.proof, external: protectedControl.proof, wireObserved: false });
}

async function testMarkdownPackagedPredicates() {
  assert.equal(process.argv.length, 3, 'inert Markdown self-test takes no app bundle');
  const { test } = await import('node:test');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const binding = { targetId: 'target', sessionId: 'session', frameId: 'top', loaderId: 'loader', url: 'file:///owned-editor' };
  const open = { method: 'Page.javascriptDialogOpening', sessionId: binding.sessionId, params: {
    frameId: binding.frameId, url: binding.url, type: 'confirm', hasBrowserHandler: true, message: markdownConfirmMessage,
  } };
  const close = { method: 'Page.javascriptDialogClosed', sessionId: binding.sessionId,
    params: { frameId: binding.frameId, result: true } };
  const prepare = clock => {
    const guard = observeMarkdownConfirm(clock ?? (() => 1));
    guard.bind(binding);
    guard.arm(10);
    return guard;
  };
  function fakePipe(observe) {
    const child = new EventEmitter();
    const [send, receive] = [new PassThrough(), new PassThrough()];
    child.stdio = [null, null, null, send, receive];
    const requests = [];
    send.on('data', data => requests.push(JSON.parse(data.toString().slice(0, -1))));
    const call = connectPipe(child, observe);
    const emit = frame => receive.write(JSON.stringify(frame) + '\0');
    return { call, emit, receive, requests };
  }

  await test('the packaged Markdown library admits only its own empty startup metadata and first new book', () => {
    const tmp = mkdtempSync(join(realpathSync(tmpdir()), 'yalken-mac05-library-proof-'));
    const fixture = () => {
      const root = mkdtempSync(join(tmp, 'root-'));
      const documents = join(root, 'Documents');
      const picker = join(documents, 'markdown-input');
      const source = join(picker, markdownFixture.sourceName);
      const control = join(root, 'external-control.txt');
      mkdirSync(picker, { recursive: true, mode: 0o700 });
      writeFileSync(source, markdownFixture.source, { flag: 'wx', mode: 0o600 });
      writeFileSync(control, 'Independent MAC-05 control\n', { flag: 'wx', mode: 0o600 });
      const binding = bindMarkdownWarmRoot(root, tmp);
      const library = join(documents, 'craftsman');
      mkdirSync(library, { mode: 0o700 });
      return { binding, documents, library, autosave: join(library, '.autosave'), source, control };
    };
    const own = fixture();
    const startup = seedMarkdownWarmContext(own.binding.root);
    const settings = join(dirname(startup), 'settings.json');
    assert.equal(dirname(startup), join(own.binding.root, 'appData', 'craftsman'));
    assert.equal(markdownFile(startup).bytes.toString(), markdownStartupText);
    assert.deepEqual(JSON.parse(markdownFile(settings).bytes), { lastExternalFilePath: startup });
    const protectedPaths = [own.source, own.control, startup, settings];
    const protectedBefore = protectedPaths.map(markdownFile);
    assert.throws(() => seedMarkdownWarmContext(own.binding.root), { code: 'EEXIST' });
    const view = { isConnected: true, textContent: markdownStartupText, getClientRects: () => [1],
      editor: { isDestroyed: false, view: {} } };
    view.editor.view.dom = view;
    let activeScene = null;
    const doc = { querySelector: selector => selector.startsWith('#editor') ? view
      : selector.startsWith('.tree__row') ? activeScene : { textContent: 'Save: saved' } };
    assert.equal(markdownExternalStartupReady(doc, markdownStartupText), true);
    assert.equal(markdownExternalStartupReady(doc, 'different text'), false);
    activeScene = {};
    assert.equal(markdownExternalStartupReady(doc, markdownStartupText), false);

    mkdirSync(own.autosave, { mode: 0o700 });
    const documentsBefore = inventory(own.documents);
    const before = readMarkdownWarmLibrary(own.binding);
    assert.deepEqual(readMarkdownWarmLibrary(own.binding, before), before);
    assert.deepEqual(inventory(own.documents), documentsBefore);
    assert.throws(() => bindMarkdownWarmRoot(own.binding.root, tmp), /fresh root roster/u);
    assert.throws(() => readMarkdownWarmLibrary({ ...own.binding, owner: own.binding.owner + 1n }),
      /root must be an owned physical directory/u);

    const projectId = 'c6154dc6-7dc7-4e26-a56c-209128ea40df';
    const bookName = 'Markdown-' + projectId;
    const book = join(own.library, bookName);
    const manifest = join(book, 'project.craftsman.json');
    mkdirSync(book, { mode: 0o700 });
    writeFileSync(manifest, JSON.stringify({ projectId }), { flag: 'wx', mode: 0o600 });
    const manifestBefore = markdownFile(manifest);
    const withBook = readMarkdownWarmLibrary(own.binding, before, bookName);
    assert.ok(withBook.bookIdentity && withBook.autosaveIdentity === before.autosaveIdentity);
    assert.throws(() => readMarkdownWarmLibrary(own.binding), /library roster differs/u);
    const extra = join(own.library, 'unknown.txt');
    writeFileSync(extra, 'unchanged', { flag: 'wx', mode: 0o600 });
    const extraBefore = markdownFile(extra);
    assert.throws(() => readMarkdownWarmLibrary(own.binding, before, bookName), /library roster differs/u);
    assert.deepEqual(markdownFile(extra), extraBefore);
    assert.deepEqual(markdownFile(manifest), manifestBefore);
    assert.deepEqual(protectedPaths.map(markdownFile), protectedBefore);

    const foreign = fixture();
    mkdirSync(foreign.autosave, { mode: 0o700 });
    const draft = join(foreign.autosave, 'autosave.txt');
    writeFileSync(draft, 'unexpected draft', { flag: 'wx', mode: 0o600 });
    const draftBefore = markdownFile(draft);
    assert.throws(() => readMarkdownWarmLibrary(foreign.binding), /autosave roster differs/u);
    assert.deepEqual(markdownFile(draft), draftBefore);

    const linked = fixture();
    symlinkSync(own.autosave, linked.autosave);
    assert.throws(() => readMarkdownWarmLibrary(linked.binding), /autosave must be an owned physical directory/u);
    assert.ok(lstatSync(linked.autosave).isSymbolicLink());
    const wrongKind = fixture();
    writeFileSync(wrongKind.autosave, '', { flag: 'wx', mode: 0o600 });
    const regularBefore = markdownFile(wrongKind.autosave);
    assert.throws(() => readMarkdownWarmLibrary(wrongKind.binding), /autosave must be an owned physical directory/u);
    assert.deepEqual(markdownFile(wrongKind.autosave), regularBefore);

    const distinct = fixture();
    assert.throws(() => bindMarkdownWarmRoot(distinct.binding.root, tmp), /fresh Documents roster/u);
    assert.throws(() => readMarkdownWarmLibrary({ ...own.binding, root: distinct.binding.root }), /root identity changed/u);
    const formerRoot = distinct.binding.root + '-held';
    renameSync(distinct.binding.root, formerRoot);
    mkdirSync(distinct.binding.root, { mode: 0o700 });
    assert.throws(() => readMarkdownWarmLibrary(distinct.binding), /root identity changed/u);
    assert.equal(markdownDirectoryIdentity(formerRoot, distinct.binding, 'root'), distinct.binding.rootIdentity);
  });

  await test('packaged pipe retains legacy framing and reply isolation', async () => {
    const pipe = fakePipe();
    const pending = pipe.call('Runtime.evaluate', { expression: 'example' }, 'legacy');
    assert.deepEqual(pipe.requests, [{ id: 1, method: 'Runtime.evaluate', params: { expression: 'example' }, sessionId: 'legacy' }]);
    pipe.emit(open);
    pipe.emit({ id: 99, result: { wrong: true } });
    pipe.receive.write('{"id":1,"result":');
    pipe.receive.write('{"value":"actual"}}\0');
    assert.deepEqual(await pending, { value: 'actual' });
  });

  await test('Markdown confirm binds the exact pending owned dialog', async () => {
    const guard = prepare();
    const pipe = fakePipe(guard.observe);
    assert.equal(guard.opening(), undefined);
    pipe.emit(open);
    assert.deepEqual(guard.opening(), open.params);
    const pending = pipe.call('Page.handleJavaScriptDialog', guard.request(), binding.sessionId);
    assert.deepEqual(pipe.requests, [{ id: 1, method: 'Page.handleJavaScriptDialog', params: { accept: true }, sessionId: 'session' }]);
    assert.throws(() => guard.request(), /cannot be accepted again/u);
    pipe.emit(close);
    pipe.emit({ id: 1, sessionId: binding.sessionId, result: {} });
    const accepted = guard.finish(await pending);
    assert.deepEqual(accepted, { ...binding, opening: open.params, closed: close.params,
      acceptance: { method: 'Page.handleJavaScriptDialog', accept: true, reply: { id: 1, sessionId: 'session', result: {} } } });
    pipe.emit({ id: 1, sessionId: binding.sessionId, result: {} });
    assert.throws(() => pipe.call('Runtime.evaluate'), /duplicate or stale confirm reply/u);
  });

  await test('Markdown confirm refuses stale, foreign and malformed dialogs', () => {
    assert.throws(() => observeMarkdownConfirm(() => 1).observe(open), /unarmed/u);
    for (const [changed, error] of [
      [{ ...open, sessionId: 'other' }, /session/u],
      [{ ...open, params: { ...open.params, frameId: null } }, /frame/u],
      [{ ...open, params: { ...open.params, frameId: undefined } }, /frame/u],
      [{ ...open, params: { ...open.params, frameId: 'child' } }, /frame/u],
      [{ ...open, params: { ...open.params, hasBrowserHandler: false } }, /unexpected Markdown confirm/u],
      [{ ...open, params: { ...open.params, type: 'alert' } }, /unexpected Markdown confirm/u],
      [{ ...open, params: { ...open.params, url: 'file:///foreign' } }, /unexpected Markdown confirm/u],
      [{ ...open, params: { ...open.params, message: markdownConfirmMessage.replace('Losses: 0', 'Losses: 1') } }, /unexpected Markdown confirm/u],
      [{ method: 'Page.frameNavigated', sessionId: binding.sessionId,
        params: { frame: { id: binding.frameId, loaderId: 'other', url: binding.url } } }, /frame navigated/u],
    ]) {
      const guard = prepare();
      assert.throws(() => guard.observe(changed), error);
      assert.throws(() => guard.request(), error);
    }
    const duplicate = prepare();
    duplicate.observe(open);
    assert.throws(() => duplicate.observe(open), /duplicate/u);
  });

  await test('Markdown confirm refuses missing replies, mismatched close and timeout', async () => {
    assert.throws(() => prepare().observe(close), /confirm close/u);
    const wrongClose = prepare();
    wrongClose.observe(open);
    wrongClose.request();
    assert.throws(() => wrongClose.observe({ ...close, params: { ...close.params, frameId: 'other' } }), /dialog frame/u);
    const declined = prepare();
    declined.observe(open);
    declined.request();
    assert.throws(() => declined.observe({ ...close, params: { ...close.params, result: false } }), /confirm close/u);
    const pending = prepare();
    pending.observe(open);
    pending.request();
    assert.throws(() => pending.finish({}), /incomplete/u);
    pending.observe(close);
    assert.throws(() => pending.finish(undefined), /reply missing/u);
    const pipe = fakePipe(() => {});
    const mismatch = pipe.call('Page.handleJavaScriptDialog', { accept: true }, binding.sessionId);
    pipe.emit({ id: 1, sessionId: 'other', result: {} });
    await assert.rejects(mismatch, /different renderer/u);
    const timed = fakePipe(() => {});
    const unanswered = timed.call('Page.handleJavaScriptDialog', { accept: true }, binding.sessionId, 5);
    timed.emit({ id: 99, sessionId: binding.sessionId, result: {} });
    await assert.rejects(unanswered, /reply deadline/u);
    let time = 1;
    const expired = prepare(() => time);
    time = 11;
    assert.throws(() => expired.observe(open), /deadline/u);
  });

  await test('Markdown document claims distinguish visible schema from the stored V2 body', () => {
    const documentId = 'tree-node-9581456973974a0f820457dec4415f84';
    const first = { sceneIds: [documentId], doc: markdownImportedVisibleDocument,
      state: 'Save: saved', documentEpoch: 4 };
    const edited = { ...first, doc: markdownEditedVisibleDocument, state: 'Save: unsaved' };
    assertMarkdownVisibleDocument(first, markdownImportedVisibleDocument, documentId, 'Save: saved', 4);
    assertMarkdownVisibleDocument(edited, markdownEditedVisibleDocument, documentId, 'Save: unsaved', 4);
    assert.deepEqual(documentCodec.canonicalizeDocumentJson(edited.doc), markdownSavedDocument);
    assert.throws(() => assertMarkdownVisibleDocument({ ...first, doc: markdownImportedDocument },
      markdownImportedVisibleDocument, documentId, 'Save: saved', 4));
    assert.throws(() => assertMarkdownVisibleDocument({ ...edited, doc: markdownSavedDocument },
      markdownEditedVisibleDocument, documentId, 'Save: unsaved', 4));

    for (const change of [
      doc => { doc.attrs.unknown = null; },
      doc => { doc.content[2].attrs.unknown = true; },
      doc => { doc.attrs.wordUserBookmarks = {}; },
      doc => { doc.content[0].attrs.textAlign = 'center'; },
      doc => { delete doc.content[1].attrs.textAlign; },
      doc => { doc.content[0].content[0].attrs = { textAlign: null }; },
      doc => { doc.content[0].content[0].text = 'Café 🧭'; },
      doc => { doc.content[0].type = 'paragraph'; },
      doc => { delete doc.content[1].content[1].marks; },
    ]) {
      const doc = structuredClone(edited.doc);
      change(doc);
      assert.throws(() => assertMarkdownVisibleDocument({ ...edited, doc }, markdownEditedVisibleDocument,
        documentId, 'Save: unsaved', 4));
    }
    assert.throws(() => assertMarkdownVisibleDocument({ ...edited, sceneIds: ['other'] },
      markdownEditedVisibleDocument, documentId, 'Save: unsaved', 4));
    assert.throws(() => assertMarkdownVisibleDocument({ ...edited, documentEpoch: 5 },
      markdownEditedVisibleDocument, documentId, 'Save: unsaved', 4));
  });

  await test('Markdown Save and cold claims require exact fresh ownership', async () => {
    const own = { projectId: 'project', documentId: 'scene', documentEpoch: 4 };
    const row = { dataset: { documentId: own.documentId }, getClientRects: () => [1] };
    const view = { isConnected: true, getClientRects: () => [1] };
    let activeView = view;
    let focusNextFrame;
    const focusCalls = [];
    const document = { activeElement: {}, querySelector: selector => selector === '#status'
      ? { ordinarySaveDocumentEpoch: own.documentEpoch } : activeView, querySelectorAll: () => [row] };
    view.editor = { view: { dom: view }, isDestroyed: false, commands: { focus(position) {
      focusCalls.push(position);
      focusNextFrame = () => { document.activeElement = view; };
    } } };
    const focusOwner = {};
    const focusSamples = [];
    const focused = until(async () => {
      const sample = markdownEditFocused(document, focusOwner, own);
      focusSamples.push(sample);
      if (focusSamples.length === 1) {
        await new Promise(resolve => setImmediate(resolve));
        focusNextFrame();
      }
      return sample;
    }, 'inert deferred Markdown focus', 500);
    assert.deepEqual(focusSamples, [false]);
    assert.equal(await focused, true);
    assert.deepEqual(focusSamples, [false, true]);
    document.activeElement = {};
    await assert.rejects(until(() => markdownEditFocused(document, focusOwner, own),
      'inert focus loss without a second focus request', 10), /readiness deadline/u);
    assert.throws(() => markdownEditFocused(document, undefined, own), /editable Markdown scene changed/u);
    row.dataset.documentId = 'other';
    assert.throws(() => markdownEditFocused(document, focusOwner, own), /editable Markdown scene changed/u);
    row.dataset.documentId = own.documentId;
    activeView = { ...view, editor: { ...view.editor } };
    activeView.editor.view = { dom: activeView };
    assert.throws(() => markdownEditFocused(document, focusOwner, own), /editable Markdown scene changed/u);
    assert.deepEqual(focusCalls, ['end']);
    const pending = { id: 'presentation', attempt: 9, ...own, generation: 7 };
    const fresh = {
      saves: [{ requestId: 'snapshot', attempt: 9, presentationId: 'presentation', state: 'Save: unsaved', pending }],
      acks: [{ state: false, ack: { kind: 'SAVED', savedGeneration: 7, latestEditGeneration: 7 } }],
      outcomes: [{ attempt: 9, projectId: own.projectId, documentId: own.documentId, generation: 7, outcome: 'saved' }],
    };
    assert.equal(assertMarkdownSave(fresh, own).generation, 7);
    for (const adjust of [
      copy => { copy.saves[0].pending = null; },
      copy => { copy.saves[0].pending.documentEpoch = 3; },
      copy => { copy.saves[0].state = 'Save: saved'; },
      copy => { copy.saves[0].pending.documentId = 'other'; },
      copy => { copy.saves[0].pending.id = 'old-presentation'; },
      copy => { copy.acks.length = 0; },
      copy => { copy.acks[0].ack.savedGeneration = 6; },
      copy => { copy.acks[0].ack.latestEditGeneration = 8; },
      copy => { copy.outcomes[0].attempt = 8; },
    ]) {
      const stale = structuredClone(fresh);
      adjust(stale);
      assert.throws(() => assertMarkdownSave(stale, own));
    }
    const visible = { sceneIds: [own.documentId], doc: markdownEditedVisibleDocument,
      state: 'Save: saved', documentEpoch: 2 };
    const tree = { ok: true, projectId: own.projectId };
    assertMarkdownCold(visible, tree, own, 42, 41);
    assert.throws(() => assertMarkdownCold(visible, tree, own, 41, 41), /distinct process/u);
    assert.throws(() => assertMarkdownCold({ ...visible, sceneIds: ['other'] }, tree, own, 42, 41));
    assert.throws(() => assertMarkdownCold({ ...visible, documentEpoch: 0 }, tree, own, 42, 41), /positive Markdown document epoch/u);
    assert.throws(() => assertMarkdownCold(visible, { ...tree, projectId: 'other' }, own, 42, 41));
    assert.throws(() => assertMarkdownCold({ ...visible, doc: markdownImportedVisibleDocument }, tree, own, 42, 41));
  });

  test('MAC-05 keeps actual Main sends and independent ACK callbacks distinct', async () => {
    const { runInNewContext } = await import('node:vm');
    const path = await import('node:path');
    const require = createRequire(import.meta.url);
    const { bindSaveReceiptToAck } = require('../../src/core/save-receipt-ack-v1.cjs');
    const { SAVE_ACK_KINDS } = require('../../src/core/dirty-admission-v1.cjs');
    const { mergeSignaledGeneration } = require('../../src/core/autosave-generation-v1.cjs');
    const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
    const slice = (from, to) => {
      const start = main.indexOf(from), end = main.indexOf(to, start + 1);
      assert.ok(start >= 0 && end > start);
      return main.slice(start, end);
    };
    const source = slice('const mac05AckWitnessLimit', 'async function publishUserBookmarkSaveReceipt')
      + slice('function requestEditorSnapshot(', 'async function requestEditorText(');
    const root = '/private/tmp/yalken-mac05-markdown-model', projectId = 'owned-project', pid = 6205;
    const documentId = 'tree-node-' + 'a'.repeat(32), documentEpoch = 5, content = 'unpublished private test text';
    const job = { root, projectId, pid, documentId };
    const project = 'Markdown-' + projectId;
    const file = path.join(root, 'Documents', 'craftsman', project, 'roman', 'Imported', 'private.txt');
    const frame = { detached: false };
    const savedAck = generation => ({ state: false, ack: { kind: 'SAVED', reason: '', savedGeneration: generation,
      latestEditGeneration: generation } });
    function fixture(enabled = true, deferWire = false) {
      const output = observeMac05AckWitness();
      output.bind(binding);
      const callbacks = {}, effects = [], pendingWire = [];
      const consumeWire = text => output.consume(Buffer.from(text), () => assert.fail('wire records must not leak into logs'));
      const status = { ordinarySaveDocumentEpoch: documentEpoch };
      const document = { querySelector: key => key === '#status' ? status : { textContent: 'Save: unsaved' } };
      const window = { __PRODUCT_PROFILE: mac05AckProfile, electronAPI: Object.fromEntries(
        ['onEditorSetText', 'onEditorSnapshotRequest', 'onSetDirty', 'onStatusUpdate'].map(key => [key, fn => { callbacks[key] = fn; }])) };
      assert.equal(runInNewContext('(' + markdownObserveWarmEditor + ')()', { document, window }), true);
      const editor = { isDestroyed: false };
      Object.assign(window.__mac05MarkdownEditOwner, { view: { isConnected: true, editor }, editor, documentId, documentEpoch });
      callbacks.onEditorSetText({ projectId, documentId, content });
      const evidence = window.__mac05MarkdownEvidence;
      const webContents = { mainFrame: frame, isDestroyed: () => false, send(name, data) {
        effects.push([name, structuredClone(data)]);
        if (name === 'editor:snapshot-request') {
          const { requestId, ordinarySaveAttempt: attempt, ordinarySavePresentationId: id } = data;
          status.ordinarySavePending = attempt && { id, attempt, projectId, documentId, documentEpoch, generation: realm.generation() };
          callbacks.onEditorSnapshotRequest(data);
          return;
        }
        assert.equal(name, 'set-dirty');
      } };
      const pendingSnapshotRequests = new Map();
      let serial = 0;
      const realm = runInNewContext(source + '\n({ beginMac05AckObservation, bindMac05AckSnapshot, requestEditorSnapshot,'
        + 'setDirtyState, acknowledgeMainOwnedSave, generation: () => lastSignaledEditGeneration, edit(value) { lastSignaledEditGeneration = value; } })', {
        crypto: { randomBytes: bytes => Buffer.alloc(bytes, ++serial) }, computeHash: sha256, path, os: { tmpdir: () => '/private/tmp' },
        process: { pid, platform: 'darwin', arch: 'arm64', env: { YALKEN_AUTONOMOUS_APP_PATH_ROOT: root,
          YALKEN_AUTONOMOUS_FILE_DIALOG_ROOT: path.join(root, 'Documents', 'markdown-input'),
          YALKEN_AUTONOMOUS_FILE_DIALOG_OPEN_MARKDOWN: enabled
            ? path.join(root, 'Documents', 'markdown-input', markdownFixture.sourceName) : '' } },
        app: { isPackaged: true, commandLine: { hasSwitch: key => key === 'remote-debugging-pipe' },
          getPath: key => path.join(root, key === 'documents' ? 'Documents' : key) },
        mainWindow: { webContents, isDestroyed: () => false }, activeStage10ApplicationBootstrap: { getProjectId: () => projectId },
        getWriterLocalRuntimeProfile: () => ({ profileId: mac05AckProfile }), currentProjectName: project, currentFilePath: file,
        commentAuthoringSessionId: 'original', activePendingRecording: null, pendingSnapshotRequests,
        bindSaveReceiptToAck, mergeSignaledGeneration, SAVE_ACK_KINDS, lastSignaledEditGeneration: 7,
        lastAcknowledgedEditGeneration: 6, isDirty: true, setTimeout: () => 1,
        preparePendingRecordingSnapshot: snapshot => snapshot,
        console: { info: line => {
          assert.equal(effects.at(-1)[0], 'set-dirty', 'observation follows the original send');
          assert.doesNotMatch(line, /private test text|private\.txt|owned-project/u);
          if (deferWire) pendingWire.push(line + '\n');
          else {
            consumeWire(line.slice(0, 12));
            consumeWire(line.slice(12) + '\n');
          }
        } },
      });
      return { evidence, effects, output, edit: realm.edit, receive: callbacks.onSetDirty, frame: webContents,
        deliverNextWire() { consumeWire(pendingWire.shift()); },
        sendUnbound(generation) {
          const message = savedAck(generation);
          realm.setDirtyState(message.state, message.ack);
          return effects.at(-1)[1];
        },
        async prepareSend(producer, attempt, generation, idempotent, identity = 'b') {
          const observed = realm.beginMac05AckObservation(producer, attempt);
          const pending = realm.requestEditorSnapshot(2500, null, null, false, false, attempt || 0, 'presentation', observed);
          const requestId = effects.at(-1)[1].requestId;
          await pendingSnapshotRequests.get(requestId).resolve({ projectId, documentId, generation });
          realm.bindMac05AckSnapshot(observed, await pending);
          return async () => {
            const result = await realm.acknowledgeMainOwnedSave({ success: true, projectTransaction: true,
              phases: projectTransaction.TRANSACTION_PHASE_CHAIN, transactionId: identity.repeat(64),
              sceneDigest: sha256(content), revision: generation, idempotent }, content, generation, observed);
            assert.deepEqual(structuredClone(result), savedAck(generation).ack);
            return effects.at(-1)[1];
          };
        },
        async makeSend(...args) { return (await this.prepareSend(...args))(); },
        outcome(attempt = 9) { callbacks.onStatusUpdate({ type: 'ordinary-scene-save', attempt,
          projectId, documentId, generation: 7, outcome: 'saved' }); },
        witness() { return output.summarize(structuredClone(evidence), job); } };
    }
    const assertSave = state => assertMarkdownSave(state.evidence, { projectId, documentId, documentEpoch });
    const pass = fixture(), disabled = fixture(false);
    for (const control of [pass, disabled]) {
      control.receive(await control.makeSend('ORDINARY', 9, 7, false));
      control.outcome();
      assert.equal(assertSave(control).generation, 7);
    }
    assert.deepEqual(pass.effects, disabled.effects);
    assert.equal(pass.witness().main.rows[0].request, 'EXACT_ORDINARY_SNAPSHOT');
    pass.output.consume(Buffer.from(mac05AckWitnessLabel.slice(0, 7)), () => assert.fail('partial wire was logged'));
    assert.equal(pass.witness().comparison, 'UNKNOWN');
    assert.equal(pass.output.trailingDiagnostics(), '');
    assert.equal(disabled.witness().main.observed, null);

    const same = fixture();
    const ordinaryAfterContinuity = await same.prepareSend('ORDINARY', 9, 7, false);
    same.receive(await same.makeSend('AUTO', null, 7, true));
    same.receive(await ordinaryAfterContinuity());
    same.outcome();
    assert.throws(() => assertSave(same), /expected one ordinary snapshot, Save ACK and outcome/u);
    assert.deepEqual(same.witness().main.rows.map(row => [row.producer, row.transactionClass, row.idempotent]),
      [['AUTO', 1, true], ['ORDINARY', 1, false]]);
    assert.equal(same.witness().comparison, 'UNKNOWN');
    assert.equal(same.witness().deliveryLink, 'UNKNOWN');

    const prior = fixture();
    prior.edit(6);
    const old = await prior.makeSend('AUTO', null, 6, false, 'a');
    prior.edit(7);
    prior.receive(await prior.makeSend('ORDINARY', 9, 7, false));
    prior.receive(old);
    prior.outcome();
    assert.throws(() => assertSave(prior), /expected one ordinary snapshot/u);
    assert.deepEqual(prior.witness().renderer.rows.map(row => row.saved), [7, 6]);
    assert.deepEqual(prior.witness().main.rows.map(row => row.transactionClass), [1, 2]);
    assert.equal(prior.witness().deliveryLink, 'UNKNOWN');

    const duplicate = fixture();
    const delivery = await duplicate.makeSend('ORDINARY', 9, 7, false);
    duplicate.receive(delivery);
    duplicate.receive(delivery);
    duplicate.outcome();
    assert.throws(() => assertSave(duplicate), /expected one ordinary snapshot/u);
    assert.deepEqual([duplicate.witness().main.observed, duplicate.witness().renderer.observed, duplicate.witness().comparison],
      [1, 2, 'UNKNOWN']);
    assert.equal(duplicate.witness().commonCut, 'UNPROVEN');

    const delayed = fixture(true, true);
    delayed.receive(await delayed.makeSend('ORDINARY', 9, 7, false));
    delayed.receive(await delayed.makeSend('AUTO', null, 7, true));
    delayed.outcome();
    delayed.deliverNextWire();
    assert.throws(() => assertSave(delayed), /expected one ordinary snapshot/u);
    assert.deepEqual([delayed.witness().main.observed, delayed.witness().renderer.observed, delayed.witness().comparison],
      [1, 2, 'UNKNOWN']);
    delayed.deliverNextWire();
    assert.deepEqual([delayed.witness().main.observed, delayed.witness().renderer.observed, delayed.witness().comparison],
      [2, 2, 'UNKNOWN']);

    const unbound = fixture();
    unbound.receive(unbound.sendUnbound(7));
    assert.deepEqual([unbound.witness().main.observed, unbound.witness().main.unbound, unbound.witness().main.retained],
      [1, 1, 0]);
    unbound.receive(await unbound.makeSend('ORDINARY', 9, 7, false));
    unbound.outcome();
    assert.throws(() => assertSave(unbound), /expected one ordinary snapshot/u);
    const laterBound = unbound.witness();
    assert.deepEqual([laterBound.main.observed, laterBound.main.unbound, laterBound.main.rows[0].ordinal, laterBound.comparison],
      [2, 1, 2, 'UNKNOWN']);

    const two = fixture();
    two.receive(await two.makeSend('ORDINARY', 9, 7, false));
    two.receive(await two.makeSend('ORDINARY', 10, 7, true));
    two.outcome(10);
    assert.throws(() => assertSave(two), /expected one ordinary snapshot/u);
    assert.deepEqual(two.witness().main.rows.map(row => row.attempt), [9, 10]);
    for (let index = 0; index < 9; index++) two.receive(await two.makeSend('AUTO', null, 7, true));
    const capped = two.witness();
    assert.deepEqual([capped.main.observed, capped.main.count, capped.main.retained, capped.renderer.observed,
      capped.renderer.retained, capped.renderer.capped, capped.comparison, two.evidence.acks.length],
    [9, 'AT_LEAST', 8, 11, 8, true, 'UNKNOWN', 2]);

    const foreign = fixture();
    const staleSend = await foreign.prepareSend('ORDINARY', 9, 7, false);
    foreign.frame.mainFrame = { detached: true };
    foreign.receive(await staleSend());
    assert.equal(foreign.witness().main.observed, null);
    pass.output.observe({ method: 'Page.frameDetached', sessionId: binding.sessionId, params: { frameId: binding.frameId } });
    assert.equal(pass.witness().comparison, 'UNKNOWN');
    duplicate.output.consume(Buffer.from(mac05AckWitnessLabel + '{"secret":"/private-data"}\n'), () => assert.fail('malformed wire was logged'));
    const untrusted = duplicate.witness();
    assert.equal(untrusted.comparison, 'UNKNOWN');
    assert.doesNotMatch(JSON.stringify(untrusted), /private-data|private\.txt|owned-project/u);

    for (const suffix of ['', '\n', '\nordinary after witness\n']) {
      const output = observeMac05AckWitness();
      let diagnostic = '';
      const receive = text => output.consume(Buffer.from(text), ordinary => { diagnostic += ordinary; });
      receive(mac05AckWitnessLabel.slice(0, 7));
      receive(mac05AckWitnessLabel.slice(7) + 'L'.repeat(700));
      receive('PRIVATE_WITNESS_TAIL' + suffix);
      assert.equal(output.trailingDiagnostics(), '');
      assert.equal(diagnostic, suffix.endsWith('ordinary after witness\n') ? 'ordinary after witness\n' : '');
    }
  });
}


const mac07DocxTexts = [
  'Точный размер DOCX.', 'Янтарь и море.', 'Мох и слива.', 'Графит и снег.', 'Контроль Preview без записи.',
];
const mac07DocxSha = 'c6154dc6f8f5d79dc8330869e5f5cb5c15473d24aa7445b49d52e4e323e5e302';
const mac07DocxLimit = 16 * 1024 * 1024;
const mac07DocxNames = ['DOCX-EXACT-16MIB-TEXT.docx', 'DOCX-EXACT-16MIB-PLUS-ONE.docx'];
const mac07RearmLabel = 'YALKEN_DOCX_REARM_V1 ';
const mac07ReadLabel = 'YALKEN_DOCX_OWNED_V1 ';

function mac07DocxFixture(over, crc32) {
  const contentTypes = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const relationships = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  const prefix = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>';
  const suffix = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>';
  const line = '\n' + ' '.repeat(71);
  const gap = line.repeat(58248) + line.slice(0, 47);
  const paragraphs = mac07DocxTexts.map(text => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>');
  const document = prefix + paragraphs.slice(0, 4).join(gap)
    + gap.slice(0, over ? gap.length : -1) + paragraphs[4] + suffix;
  const entries = [
    ['[Content_Types].xml', contentTypes], ['_rels/.rels', relationships], ['word/document.xml', document],
  ];
  const local = [];
  const central = [];
  let offset = 0;
  for (const [member, xml] of entries) {
    const name = Buffer.from(member);
    const body = Buffer.from(xml);
    const metadata = Buffer.alloc(26);
    metadata.writeUInt16LE(20, 0);
    metadata.writeUInt16LE(0x5d87, 8);
    metadata.writeUInt32LE(crc32(body), 10);
    metadata.writeUInt32LE(body.length, 14);
    metadata.writeUInt32LE(body.length, 18);
    metadata.writeUInt16LE(name.length, 22);
    local.push(Buffer.from([0x50, 0x4b, 3, 4]), metadata, name, body);
    const directoryEntry = Buffer.alloc(46);
    directoryEntry.writeUInt32LE(0x02014b50, 0);
    directoryEntry.writeUInt16LE(0x0314, 4);
    metadata.copy(directoryEntry, 6);
    directoryEntry.writeUInt32LE(0x81a40000, 38);
    directoryEntry.writeUInt32LE(offset, 42);
    central.push(directoryEntry, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const bytes = Buffer.concat([...local, directory, end]);
  assert.equal(bytes.length, mac07DocxLimit + Number(over));
  if (!over) assert.equal(sha256(bytes), mac07DocxSha);
  return bytes;
}

function mac07OwnedIdentity(file, directory, stamped) {
  assert.equal(realpathSync(file), file);
  const stat = lstatSync(file, { bigint: true });
  assert.equal(stat.uid, BigInt(process.geteuid()));
  assert.equal(stat.mode & 0o7777n, directory ? 0o700n : 0o400n);
  assert.ok(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  const fields = ['dev', 'ino', 'uid', 'gid', 'mode'];
  if (stamped) fields.push('nlink', 'size', 'mtimeNs', 'ctimeNs');
  return fields.map(field => String(stat[field]));
}

function observeMac07Rearm() {
  const contexts = new Map();
  const seenIds = new Set();
  const completed = new Set();
  let owner;
  let selected;
  let marker;
  let terminalRearm;
  let armed = false;
  let invalid = false;
  let repeated = false;
  let firstFailure;
  function observe(event) {
    if (!owner || event.sessionId !== owner.sessionId) {
      if (event.method === 'Target.detachedFromTarget' && event.params?.sessionId === owner?.sessionId) invalid = true;
      return;
    }
    const params = event.params || {};
    if (event.method === 'Runtime.executionContextCreated') {
      const context = params.context;
      if (!Number.isSafeInteger(context?.id) || context.id < 1 || typeof context?.uniqueId !== 'string'
        || !context.uniqueId || seenIds.has(context.id) || contexts.size >= 24) { invalid = true; return; }
      seenIds.add(context.id);
      contexts.set(context.id, context);
      if (selected && context.auxData?.frameId === owner.frameId) invalid = true;
    } else if (event.method === 'Runtime.executionContextDestroyed') {
      if (selected && (params.executionContextId === selected.id || params.executionContextUniqueId === selected.uniqueId)) invalid = true;
      contexts.delete(params.executionContextId);
    } else if (event.method === 'Runtime.executionContextsCleared') {
      contexts.clear();
      if (selected) invalid = true;
    } else if (event.method === 'Page.frameNavigated' && params.frame?.id === owner.frameId
      || event.method === 'Page.frameDetached' && params.frameId === owner.frameId) {
      invalid = true;
    } else if (event.method === 'Runtime.consoleAPICalled') {
      const args = params.args;
      if (!args?.some(arg => typeof arg.value === 'string' && arg.value.startsWith(mac07RearmLabel))) return;
      const value = args[0]?.value;
      const callsite = params.stackTrace?.callFrames?.[0];
      const correlation = typeof value === 'string' ? value.slice(mac07RearmLabel.length) : '';
      const currentMarker = params.type === 'info' && args.length === 1 && args[0].type === 'string'
        && typeof value === 'string' && value.startsWith(mac07RearmLabel) && /^corr-[a-z0-9-]{8,122}$/u.test(correlation)
        && contextFor(params.executionContextId) === selected
        && owner.preloadUrls.includes(callsite?.url) && callsite?.lineNumber === owner.preloadLine - 1
        && typeof callsite?.scriptId === 'string' && callsite.scriptId.length > 0;
      if (args.some(arg => typeof arg.value === 'string' && arg.value.startsWith(mac07RearmLabel)
        && completed.has(arg.value.slice(mac07RearmLabel.length)))) {
        repeated = true;
        invalid = true;
      }
      if (!armed) {
        if (terminalRearm) {
          if (terminalRearm.seen || !currentMarker || sha256(correlation) !== terminalRearm.hash) repeated = true;
          else terminalRearm.seen = true;
        }
        return;
      }
      if (marker || !currentMarker) {
        invalid = true;
        return;
      }
      marker = { correlation, preloadLine: callsite.lineNumber + 1 };
    }
  }
  function contextFor(id) {
    return contexts.get(id);
  }
  function traceField(trace, key) {
    return trace && typeof trace === 'object' && !Array.isArray(trace) ? Object.getOwnPropertyDescriptor(trace, key) : undefined;
  }
  function describe(trace) {
    const match = (available, equal) => !available ? 'unavailable' : equal ? 'match' : 'mismatch';
    const evidence = { isolated: 'absent', correlation: 'unavailable', callsite: 'unavailable' };
    if (invalid || !armed || !selected || contextFor(selected.id) !== selected) {
      return { ...evidence, isolated: 'invalid-or-stale' };
    }
    if (!marker) return evidence;
    const correlation = traceField(trace, 'correlationSha256')?.value;
    const line = traceField(trace, 'receiptLine')?.value;
    return {
      isolated: 'observed',
      correlation: match(typeof correlation === 'string' && /^[a-f0-9]{64}$/u.test(correlation),
        correlation === sha256(marker.correlation)),
      callsite: match(Number.isSafeInteger(line) && line > 0, line === marker.preloadLine),
    };
  }
  function describeFailure(trace, ordinal, predicate) {
    const main = trace == null ? 'absent' : traceField(trace, 'ordinal')?.value === ordinal ? 'present' : 'invalid';
    const evidence = describe(main === 'present' ? trace : undefined);
    const sameWitness = main === 'present' && evidence.isolated === 'observed' && evidence.correlation === 'match';
    const operands = {};
    for (const key of ['ordinal', 'receipts', 'receiptOrdinal', 'receiptLine', 'readOrdinal', 'readCalls', 'firstBytes']) {
      const field = sameWitness ? traceField(trace, key) : undefined;
      if (!sameWitness) operands[key] = 'unavailable';
      else if (!field) operands[key] = 'missing';
      else if (field.value === null) operands[key] = 'unavailable';
      else operands[key] = Number.isFinite(field.value) ? field.value : 'invalid';
    }
    return Object.freeze({ main, ...evidence, predicate, operands: Object.freeze(operands) });
  }
  return {
    observe,
    bind(value) {
      assert.equal(owner, undefined);
      owner = value;
    },
    arm() {
      assert.ok(owner && !armed && !invalid && !marker);
      const eligible = [...contexts.values()].filter(context => context.name === 'Electron Isolated Context'
        && context.origin === owner.securityOrigin && context.auxData?.frameId === owner.frameId
        && context.auxData.isDefault === false && context.auxData.type === 'isolated');
      assert.equal(eligible.length, 1, 'expected one current isolated preload context');
      if (selected) assert.strictEqual(eligible[0], selected);
      selected = eligible[0];
      armed = true;
    },
    describe,
    finishSizeRefusal(trace) {
      assert.ok(armed && !invalid && selected && contextFor(selected.id) === selected,
        'stale isolated owner for the finalized DOCX refusal');
      assert.ok(isMac07FinalizedSizeRefusal(trace), 'invalid finalized DOCX refusal');
      if (marker) assert.equal(sha256(marker.correlation), trace.correlationSha256);
      terminalRearm = { hash: trace.correlationSha256, seen: Boolean(marker) };
      marker = undefined;
      armed = false;
    },
    finish(trace, ordinal) {
      let predicate = 'isolated-witness';
      try {
        assert.ok(armed && !invalid && marker && contextFor(selected.id) === selected, 'incomplete DOCX preload witness');
        predicate = 'ordinal';
        assert.equal(trace.ordinal, ordinal);
        predicate = 'correlation';
        assert.equal(trace.correlationSha256, sha256(marker.correlation));
        predicate = 'receipt-count';
        assert.equal(trace.receipts, 1);
        predicate = 'receipt-line';
        assert.equal(trace.receiptLine, marker.preloadLine);
        predicate = 'receipt-ordinal';
        assert.ok(Number.isSafeInteger(trace.receiptOrdinal) && trace.receiptOrdinal > 0);
        if (ordinal === 0) {
          const message = 'DOCX actual read was not independently ordered after renderer rearm';
          predicate = 'read-ordinal';
          assert.ok(Number.isSafeInteger(trace.readOrdinal), message);
          predicate = 'read-after-rearm';
          assert.ok(trace.receiptOrdinal < trace.readOrdinal, message);
          predicate = 'read-calls';
          assert.ok(Number.isSafeInteger(trace.readCalls) && trace.readCalls > 0, message);
          predicate = 'first-bytes';
          assert.ok(trace.firstBytes > 0, message);
        } else {
          predicate = 'over-limit-no-read';
          assert.deepEqual([trace.readOrdinal, trace.readCalls, trace.firstBytes], [null, 0, 0]);
        }
      } catch (error) {
        try {
          firstFailure ??= { error, evidence: describeFailure(trace, ordinal, predicate) };
        } catch { /* Preserve the original failure. */ }
        throw error;
      }
      completed.add(marker.correlation);
      marker = undefined;
      armed = false;
    },
    failureFor(error) {
      return firstFailure?.error === error ? firstFailure?.evidence : undefined;
    },
    assertNoLateDuplicate() {
      assert.equal(repeated, false, 'duplicate terminal DOCX rearm marker');
    },
  };
}

async function testOwnedDocxBase() {
  const { test } = await import('node:test');
  const { runInNewContext } = await import('node:vm');
  const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../../src/preload.js', import.meta.url), 'utf8');
  assert.equal(sha256(main), '5a8be86ad5328ce9b8bed17b65ac7bffa6b6f23739528fc997d4c2d3f6bd772f');
  assert.equal(sha256(preload), '9d7638e44b000ffa706092d5e670afa2b3b8fbfffb2270839ee30457347f1b45');
  await test('stock native selection describes a path without an assisted ownership receipt', async () => {
    const calls = [];
    const picked = '/inert/only.docx';
    const picker = runInNewContext(main.slice(
      main.indexOf('async function pickDocxImportLocalFilePreviewFile('),
      main.indexOf('async function readDocxImportLocalFilePreviewBytes('),
    ) + '\npickDocxImportLocalFilePreviewFile', {
      dialog: { showOpenDialog: async () => ({ filePaths: [picked] }) },
      mainWindow: {}, fileManager: { getDocumentsPath: () => '/inert' },
      fs: { stat: async path => { calls.push(path); return { isFile: () => true, size: 16777216 }; } },
      path: { basename }, normalizeDocxImportLocalFilePreviewRequestId: x => x,
    });
    const result = await picker({ requestId: 'old-fixture' });
    assert.deepEqual(calls, [picked]);
    assert.equal(result.size, 16777216);
    assert.equal(result.path, picked);
  });
  await test('inert putative assisted read inside the stock dialog wait runs with the timer paused', async () => {
    const marks = [];
    let active = false;
    let signal;
    const commandId = 'cmd.project.docx.previewLocalFile';
    const correlationId = 'old-fixture';
    const budget = runInNewContext(preload.slice(
      preload.indexOf('function withManualMapNativeDialogBudget('),
      preload.indexOf('function invokeManualMapNativeDialogCommand('),
    ) + '\nwithManualMapNativeDialogBudget', {
      performance: { now: () => 0 },
      isManualMapNativeDialogCommand: value => value === commandId,
      setTimeout: () => { active = true; return 1; },
      clearTimeout: () => { active = false; },
    });
    const notify = phase => signal({ v: 1, correlationId, commandId, phase });
    await budget(async () => {
      notify('open');
      marks.push(active); // Instrument the proposed machine read without opening a file.
      notify('closed');
      marks.push(active);
    }, { timeoutMs: 120000, correlationId, commandId, subscribe: listener => {
      signal = listener;
      return () => {};
    } });
    assert.deepEqual(marks, [false, true]);
  });
}


async function testOwnedDocxQualified() {
  const { test } = await import('node:test');
  const { runInNewContext } = await import('node:vm');
  const { EventEmitter, getEventListeners } = await import('node:events');
  const main = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../../src/preload.js', import.meta.url), 'utf8');
  const repoRequire = createRequire(import.meta.url);
  const { createDocxImportLocalFilePreview } = repoRequire('../../src/utils/docxImportLocalFilePreview.js');
  const { crc32 } = repoRequire('../../src/export/archive/projectArchiveExportHandler.js');
  const exact = mac07DocxFixture(false, crc32);
  const over = mac07DocxFixture(true, crc32);
  const owner = 501n;
  const fixtureRoot = '/inert/own';
  const picker = fixtureRoot + '/docx-input';
  const allowedFields = ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
  const stamp = (ino, dir, size = 0, props = {}) => ({
    dev: 1n, ino: BigInt(ino), uid: owner, gid: 20n, mode: dir ? 0o40700n : 0o100400n,
    nlink: 1n, size: BigInt(size), mtimeNs: 1n, ctimeNs: 2n,
    isFile: () => !dir, isDirectory: () => dir, ...props,
  });
  const rootStamp = stamp(20, true);
  const directoryStamp = stamp(21, true);
  const fileStamp = stamp(22, false, exact.length);
  const overStamp = stamp(23, false, over.length);
  const fields = (stat, length = allowedFields.length) => allowedFields.slice(0, length).map(field => String(stat[field]));
  const fixtures = new Map([
    [fixtureRoot, rootStamp], [picker, directoryStamp], [join(picker, mac07DocxNames[0]), fileStamp],
    [join(picker, mac07DocxNames[1]), overStamp],
  ]);
  const configuration = JSON.stringify({ root: fields(rootStamp, 5),
    directory: fields(directoryStamp), files: [fields(fileStamp), fields(overStamp)] });
  const correlation = 'corr-old00001-actual';
  const source = main.slice(main.indexOf('const docxOwnedInputNames'), main.indexOf('async function pickDocxImportLocalFilePreviewFile('));
  function fixture({ bytes = exact, ancestors = () => {}, paths = fixtures, descriptors = fixtures,
    afterOpen, afterRead, afterStat, failedOpen = false, budget, manualReceipt = false, flags = constants } = {}) {
    const calls = [];
    const window = new EventEmitter();
    const frame = { detached: false };
    window.mainFrame = frame;
    window.isDestroyed = () => false;
    const ownerWindow = { webContents: window, isDestroyed: () => false };
    const timers = new Map();
    let clock = 0;
    let context = 'fixture-project';
    let active = true;
    const current = () => { if (!active) throw Error('fixture stale'); };
    const fakePath = { join, sep: '/' };
    const realpath = file => file;
    realpath.native = realpath;
    const realm = runInNewContext(source + `\n({
      createDocxOwnedInput,
      bind(job, probe) { docxImportComputeJob = job; docxOwnedReplyProbe = probe; },
    })`, {
      fsSync: { constants: flags, realpathSync: realpath, lstatSync: file => paths.get(file) },
      fs: { async open(file, flags) {
        calls.push(['open', file, flags]);
        if (failedOpen && file !== picker) throw Error('fixture open refused');
        afterOpen?.(file);
        return {
          async stat() {
            await afterStat?.(file);
            return descriptors.get(file);
          },
          async close() { calls.push(['close', file]); },
          async read(buffer, offset, length, position) {
            calls.push(['read', file]);
            afterRead?.();
            return { bytesRead: bytes.copy(buffer, offset, position, position + length) };
          },
        };
      } },
      process: { platform: 'darwin', arch: 'arm64', geteuid: () => Number(owner),
        env: { YALKEN_AUTONOMOUS_APP_PATH_ROOT: fixtureRoot } },
      app: { isPackaged: true, getPath: () => fixtureRoot + '/Documents' },
      path: fakePath, os: { tmpdir: () => '/inert' }, __dirname: '/inert/build',
      getProjectRootPath: () => fixtureRoot + '/Documents/craftsman/book',
      getAutonomousAppPathRoot: () => fixtureRoot,
      isPlainObjectValue: value => value !== null && typeof value === 'object' && !Array.isArray(value),
      require: () => ({ assertNoFollowComponents: ancestors }), DOCX_IMPORT_LOCAL_FILE_PREVIEW_MAX_BYTES: mac07DocxLimit,
      mainWindow: ownerWindow, pathToFileURL: path => ({ href: 'file://' + path }),
      docxImportComputeJob: null, docxOwnedReplyProbe: null, captureDocxImportPreviewContext: () => context,
      performance: { now: () => clock },
      setTimeout: (callback, ms) => {
        const timer = { unref() {} };
        timers.set(timer, { callback, ms });
        return timer;
      },
      clearTimeout: timer => timers.delete(timer),
      Buffer, crypto: { createHash }, console: { info: line => calls.push(['info', line]) },
    });
    const notify = overrides => window.emit('console-message', {
      frame, level: 'info', message: mac07RearmLabel + correlation,
      sourceId: '/inert/build/preload.bundle.cjs', lineNumber: 92, ...overrides,
    });
    const wait = budget ? callback => budget(callback, notify) : async callback => {
      calls.push(['port']);
      const selected = callback();
      if (!manualReceipt) notify();
      return selected;
    };
    let attempts = 0;
    let job;
    const attach = (requestId = 'owned', config = configuration, port = {
      run: wait, docxOwnedCorrelation: correlation, docxOwnedCaller: { window: ownerWindow, sender: window, frame },
    }) => {
      const input = realm.createDocxOwnedInput(config, port, requestId, current);
      job = { requestId, context, window: ownerWindow, controller: new AbortController() };
      const probe = { requestId, correlation, job, frame, step: 'local' };
      realm.bind(job, probe);
      const isExact = attempts++ === 0;
      return { ...input, select: () => input.select(isExact ? probe : undefined) };
    };
    return {
      calls, attach, notify, window, timers,
      stale: () => { active = false; },
      replaceContext: () => { context = 'different-project'; },
      replaceJob: () => realm.bind({ ...job }, null),
      abort: () => job.controller.abort(),
      abortListeners: () => getEventListeners(job.controller.signal, 'abort').length,
      advance: ms => { clock += ms; },
      expire: () => {
        assert.deepEqual([...timers.values()].map(({ ms }) => ms), [9000]);
        clock += 9000;
        [...timers.values()][0].callback();
      },
    };
  }
  const readCount = ({ calls }) => calls.filter(([op]) => op === 'read').length;
  const closeCount = ({ calls }) => calls.filter(([op]) => op === 'close').length;
  const assertTornDown = probe => {
    assert.equal(closeCount(probe), 2);
    assert.deepEqual(probe.window.eventNames(), []);
    assert.equal(probe.timers.size, 0);
    assert.equal(probe.abortListeners(), 0);
  };
  const ownedRefusal = { code: 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_OWNED_INPUT_REFUSED' };
  const negative = async (probe, expected) => {
    const input = probe.attach();
    try { await assert.rejects(input.select(), expected); } finally { await input.finish(); }
    assert.equal(readCount(probe), 0);
  };
  await test('owned handles open before the stock pause and bytes begin only after metadata and closure', async () => {
    const times = [];
    let listener;
    let active = false;
    const commandId = 'cmd.project.docx.previewLocalFile';
    const arm = runInNewContext(preload.slice(preload.indexOf('function withManualMapNativeDialogBudget('),
      preload.indexOf('function invokeManualMapNativeDialogCommand(')) + '\nwithManualMapNativeDialogBudget', {
      isManualMapNativeDialogCommand: () => true,
      performance: { now: () => 1 },
      setTimeout: () => { active = true; return 1; },
      clearTimeout: () => { active = false; },
      process: { env: { YALKEN_AUTONOMOUS_DOCX_OWNED_INPUT: '{}' } }, console: { info: () => times.push('rearmed') },
    });
    const probe = fixture({ budget: (callback, notify) => arm(async () => {
      assert.deepEqual(probe.calls.map(row => row[0]), ['open', 'open']);
      listener({ v: 1, correlationId: correlation, commandId, phase: 'open' });
      assert.equal(active, false);
      const selection = callback();
      assert.equal(probe.calls.length, 2);
      listener({ v: 1, correlationId: correlation, commandId, phase: 'closed' });
      assert.equal(active, true);
      notify();
      return selection;
    }, { timeoutMs: 120000, correlationId: correlation, commandId, subscribe: next => {
      listener = next;
      return () => {};
    } }) });
    const input = probe.attach();
    let trace;
    try { assert.equal(sha256(await input.read(await input.select())), mac07DocxSha); } finally { trace = await input.finish(); }
    assert.deepEqual(times, ['rearmed']);
    assert.ok(trace.receiptOrdinal < trace.readOrdinal && trace.firstBytes > 0);
    assert.equal(closeCount(probe), 2);
  });
  await test('a late Main rearm delivery precedes the first physical read', async () => {
    const probe = fixture({ manualReceipt: true });
    const input = probe.attach();
    let trace, before;
    try {
      const reading = input.read(await input.select());
      await new Promise(resolve => setImmediate(resolve));
      before = readCount(probe);
      probe.notify();
      assert.equal(sha256(await reading), mac07DocxSha);
    } finally { trace = await input.finish(); }
    assert.deepEqual([before, trace.receipts, trace.receiptOrdinal, trace.readOrdinal, trace.readCalls, trace.firstBytes],
      [0, 1, 1, 2, 2, mac07DocxLimit]);
    assertTornDown(probe);
  });
  const noFirstRead = async (probe, interrupt) => {
    const input = probe.attach();
    const selected = await input.select();
    const rejected = assert.rejects(input.read(selected), ownedRefusal);
    try {
      interrupt(probe);
      await rejected;
      assert.equal(readCount(probe), 0);
      assertTornDown(probe);
    } finally { await input.finish(); }
    assertTornDown(probe);
  };
  await test('missing or foreign Main receipts refuse without reading and tear down the owned input', async () => {
    for (const interrupt of [
      probe => probe.expire(),
      probe => { probe.notify({ message: mac07RearmLabel + 'corr-unrelated' }); probe.expire(); },
      probe => probe.notify({ frame: {} }),
      probe => probe.notify({ sourceId: '/inert/foreign.js' }),
      probe => probe.notify({ level: 'debug' }),
      probe => probe.notify({ lineNumber: 0 }),
    ]) await noFirstRead(fixture({ manualReceipt: true }), interrupt);
  });
  await test('an unclosed dialog cannot supply the receipt even from the expected frame and preload', async () => {
    let probe;
    probe = fixture({ manualReceipt: true, afterStat: () => probe.notify() });
    const input = probe.attach();
    try {
      await assert.rejects(input.select(), ownedRefusal);
      assert.equal(readCount(probe), 0);
      assertTornDown(probe);
    } finally { await input.finish(); }
  });
  await test('the stock Preview carries the typed receipt timeout and never hands off to the worker', async () => {
    const probe = fixture({ manualReceipt: true });
    const input = probe.attach();
    let workers = 0;
    const preview = createDocxImportLocalFilePreview({ requestId: 'owned' }, {
      pickLocalFile: input.select, readLocalFileBytes: input.read, oneWayManuscript: true,
      computePreview: () => { workers += 1; },
    });
    try {
      await new Promise(resolve => setImmediate(resolve));
      probe.expire();
      assert.deepEqual(await preview, { ok: false, error: {
        ...ownedRefusal, reason: 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_OWNED_INPUT_REFUSED',
      } });
      assert.equal(workers, 0);
      assert.equal(readCount(probe), 0);
      assertTornDown(probe);
    } finally { await input.finish(); }
  });
  await test('a cancelled, stale or expired attempt, and a duplicate before reading, refuse with zero reads', async () => {
    for (const interrupt of [
      probe => probe.abort(),
      probe => { probe.replaceJob(); probe.notify(); },
      probe => { probe.replaceContext(); probe.notify(); },
      probe => { probe.window.mainFrame = {}; probe.notify(); },
      probe => probe.window.emit('did-start-navigation'),
      probe => { probe.advance(9000); probe.notify(); },
      probe => { probe.notify(); probe.notify(); },
    ]) await noFirstRead(fixture({ manualReceipt: true }), interrupt);
    await noFirstRead(fixture(), probe => probe.advance(9000));
  });
  await test('matching rearm is followed by fresh path and descriptor checks before bytes', async () => {
    const file = join(picker, mac07DocxNames[0]);
    for (const source of ['paths', 'descriptors']) {
      const stamps = new Map(fixtures);
      const probe = fixture({ [source]: stamps, manualReceipt: true });
      await noFirstRead(probe, () => {
        probe.notify();
        stamps.set(file, stamp(220, false, exact.length));
      });
    }
    for (const interrupt of [probe => probe.notify(), probe => probe.replaceJob(), probe => probe.abort()]) {
      let duringVerification;
      const probe = fixture({ manualReceipt: true, afterStat: file => {
        if (file === picker && duringVerification) interrupt(probe);
      } });
      await noFirstRead(probe, () => {
        duringVerification = true;
        probe.notify();
      });
    }
  });
  await test('a matching duplicate after read stays visible to the strict independent observer', async () => {
    let probe;
    probe = fixture({ afterRead: () => { if (readCount(probe) === 1) probe.notify(); } });
    const input = probe.attach();
    assert.equal(sha256(await input.read(await input.select())), mac07DocxSha);
    const trace = await input.finish();
    assert.deepEqual([trace.receipts, trace.receiptOrdinal, trace.readOrdinal, trace.readCalls],
      [2, 1, 2, 2]);
    assertTornDown(probe);
  });
  await test('the accepted exact fixture reaches stock parser, plan and same content preview without a write', async () => {
    const probe = fixture();
    const input = probe.attach();
    try {
      const preview = await createDocxImportLocalFilePreview({ requestId: 'owned' }, {
        pickLocalFile: input.select, readLocalFileBytes: input.read, novelImport: true, oneWayManuscript: true,
        contentPreviewBudgets: { maxBlocks: 50000, maxWorkerOutputBytes: 64 * 1024 * 1024 },
      });
      assert.equal(preview.code, 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_READY', JSON.stringify(preview.diagnostics || preview.error));
      assert.equal(preview.writeEffects, false);
      assert.equal(preview.docxContentPreviewReport.sourceArtifactSha256.replace(/^sha256:/u, ''), mac07DocxSha);
      assertDocxOwnedParagraphs(preview.docxImportPreviewPlan);
      const { buildDocxNovelImportPreviewPlanFromContentPreview } = await import('../../src/io/revisionBridge/index.mjs');
      const plan = buildDocxNovelImportPreviewPlanFromContentPreview(preview.docxContentPreviewReport);
      assertDocxOwnedParagraphs(plan);
      assert.equal(plan.source.sourceArtifactSha256, preview.docxImportPreviewPlan.source.sourceArtifactSha256);
      const { prepareDocxNewProject } = await import('../../src/core/docx-new-project-v1.mjs');
      const { summary } = prepareDocxNewProject({ plan, projectId: 'ba40cac1-cdd2-4c00-8c55-ef5f61e65fcb',
        projectName: 'Synthetic preview', operationId: 'docx-new-6eff8ea5-1da8-4645-8ca6-e424a420c450',
        createdAtUtc: '2026-12-07T00:00:00.000Z' });
      assert.deepEqual([summary.sceneCount, summary.revisionCount, summary.noteCount, summary.commentCount], [1, 0, 0, 0]);
    } finally { await input.finish(); }
  });
  await test('the valid one-byte-over selection returns the stock size refusal before content or worker', async () => {
    const probe = fixture({ bytes: over });
    await probe.attach('first').finish();
    const input = probe.attach('second');
    let workers = 0;
    try {
      const reply = await createDocxImportLocalFilePreview({ requestId: 'second' }, {
        pickLocalFile: input.select, readLocalFileBytes: input.read, oneWayManuscript: true,
        computePreview: () => { workers += 1; },
      });
      assert.equal(reply.error?.code, 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE');
      assert.equal(reply.error.details.maxBytes, mac07DocxLimit);
      assert.equal(reply.docxImportPreviewPlan, undefined);
      assert.equal(readCount(probe), 0);
      assert.equal(workers, 0);
    } finally { await input.finish(); }
    assert.equal(closeCount(probe), 2);
  });
  await test('the ordinary DOCX picker still uses the stock native dialog', async () => {
    const selected = '/stock/input.docx';
    const pickerSource = main.slice(main.indexOf('async function pickDocxImportLocalFilePreviewFile('),
      main.indexOf('async function readDocxImportLocalFilePreviewBytes('));
    const native = runInNewContext(pickerSource + '\npickDocxImportLocalFilePreviewFile', {
      dialog: { showOpenDialog: async () => ({ filePaths: [selected] }) }, mainWindow: {},
      fileManager: { getDocumentsPath: () => '/stock' }, path: { basename }, normalizeDocxImportLocalFilePreviewRequestId: x => x,
      fs: { stat: async () => ({ size: 12, isFile: () => true }) },
    });
    assert.equal((await native()).path, selected);
  });
  await test('missing port, unavailable descriptor flag and malformed ownership opt-in fail closed', () => {
    assert.throws(() => fixture().attach('a', configuration, {}), /OWNED_INPUT_REFUSED/u);
    assert.throws(() => fixture().attach('a', '{}'), /OWNED_INPUT_REFUSED/u);
    assert.throws(() => fixture({ flags: {} }).attach(), /OWNED_INPUT_REFUSED/u);
  });
  await test('an invalidated owned attempt cannot read its accepted file', async () => {
    const probe = fixture();
    const input = probe.attach();
    try {
      const selected = await input.select();
      probe.stale();
      await assert.rejects(input.read(selected), ownedRefusal);
      assert.equal(readCount(probe), 0);
    } finally { await input.finish(); }
    assert.equal(closeCount(probe), 2);
  });
  await test('symlink ancestry and a replaced input directory fail before a content open', async () => {
    const bad = fixture({ ancestors: () => { throw Error('foreign ancestor'); } });
    await negative(bad, /foreign ancestor/u);
    assert.ok(!bad.calls.some(([op]) => op === 'open'));
    await negative(fixture({ paths: new Map(fixtures).set(picker, stamp(201, true)) }), /OWNED_INPUT_REFUSED/u);
  });
  await test('foreign leaf stat, hard links and a different opened inode refuse with no read', async () => {
    const file = join(picker, mac07DocxNames[0]);
    for (const props of [{ uid: 502n }, { nlink: 2n }, { isFile: () => false }, { mode: 0o100644n }]) {
      await negative(fixture({ paths: new Map(fixtures).set(file, stamp(22, false, exact.length, props)) }), /OWNED_INPUT_REFUSED/u);
    }
    await negative(fixture({ descriptors: new Map(fixtures).set(file, stamp(220, false, exact.length)) }), /OWNED_INPUT_REFUSED/u);
  });
  await test('partial open and late failure close only the actual held handles once', async () => {
    const partial = fixture({ failedOpen: true });
    await negative(partial, /fixture open refused/u);
    assert.equal(closeCount(partial), 1);
    let opened;
    opened = fixture({ afterOpen: file => { if (file !== picker) opened.stale(); } });
    await negative(opened, /fixture stale/u);
    assert.equal(closeCount(opened), 2);
  });
  await test('same-size wrong bytes and in-flight identity change never yield parser input', async () => {
    const wrong = Buffer.from(exact);
    wrong[wrong.length - 1] ^= 1;
    const registry = new Map(fixtures);
    const changes = () => registry.set(join(picker, mac07DocxNames[0]), stamp(22, false, exact.length + 1));
    for (const probe of [fixture({ bytes: wrong }), fixture({ paths: registry, afterRead: changes })]) {
      const input = probe.attach();
      try { await assert.rejects(input.read(await input.select()), /OWNED_INPUT_REFUSED/u); } finally { await input.finish(); }
      assert.ok(readCount(probe) > 0);
      assert.equal(closeCount(probe), 2);
    }
  });
  await test('one shot per actual owned request and exactly two ordered file roles', async () => {
    const probe = fixture();
    await probe.attach('first').finish();
    assert.throws(() => probe.attach('first'), /OWNED_INPUT_REFUSED/u);
    await probe.attach('second').finish();
    assert.throws(() => probe.attach('third'), /OWNED_INPUT_REFUSED/u);
    assert.equal(readCount(probe), 0);
  });
  await test('the passive producer must survive in its exact world and precede the held-read mark', () => {
    const owner = { sessionId: 'session', frameId: 'frame', securityOrigin: 'file://',
      preloadUrls: ['file:///packed/preload.bundle.cjs'], preloadLine: 30 };
    const context = { id: 2, uniqueId: 'isolated-generation', name: 'Electron Isolated Context',
      origin: owner.securityOrigin, auxData: { frameId: owner.frameId, type: 'isolated', isDefault: false } };
    const marker = { type: 'info', executionContextId: 2, args: [{ type: 'string', value: mac07RearmLabel + correlation }],
      stackTrace: { callFrames: [{ url: owner.preloadUrls[0], lineNumber: 29, scriptId: '8' }] } };
    const trace = { correlationSha256: sha256(correlation), ordinal: 0, receipts: 1, receiptOrdinal: 1, receiptLine: 30,
      readOrdinal: 2, readCalls: 2, firstBytes: 1 };
    const setup = () => {
      const observer = observeMac07Rearm();
      observer.bind(owner);
      const send = (method, params) => observer.observe({ sessionId: owner.sessionId, method, params });
      send('Runtime.executionContextCreated', { context });
      return { observer, send };
    };
    const seeded = () => {
      const probe = setup();
      probe.observer.arm();
      probe.send('Runtime.consoleAPICalled', marker);
      return probe;
    };
    const refusal = (observer, sample, ordinal = 0) => {
      let caught;
      assert.throws(() => observer.finish(sample, ordinal), error => {
        caught = error;
        return true;
      });
      return { observer, caught };
    };
    const attachment = ({ observer, caught }) => observer.failureFor(caught);
    const tuple = { ordinal: 0, receipts: 1, receiptOrdinal: 1, receiptLine: 30, readOrdinal: 2, readCalls: 2, firstBytes: 1 };
    const correlated = { main: 'present', isolated: 'observed', correlation: 'match', callsite: 'match' };

    // Both witnesses passed the same isolated checks. Their first failed operands differ.
    const duplicateTrace = { ...trace, receipts: 2 };
    const duplicate = refusal(seeded().observer, duplicateTrace);
    duplicateTrace.receipts = 17;
    assert.equal(duplicate.observer.failureFor(new Error('different failure')), undefined);
    assert.deepEqual(attachment(duplicate), { ...correlated, predicate: 'receipt-count',
      operands: { ...tuple, receipts: 2 } });
    const both = refusal(seeded().observer, { ...trace, receipts: 2, readOrdinal: 1 });
    assert.equal(attachment(both).predicate, 'receipt-count');
    const readFirst = refusal(seeded().observer, { ...trace, receiptOrdinal: 2, readOrdinal: 1 });
    assert.match(readFirst.caught.message, /not independently ordered/u);
    assert.deepEqual(attachment(readFirst), { ...correlated, predicate: 'read-after-rearm',
      operands: { ...tuple, receiptOrdinal: 2, readOrdinal: 1 } });

    for (const [patch, predicate, expected] of [
      [{ receiptLine: 31, receipts: 1 }, 'receipt-line', { receiptLine: 31 }],
      [{ receiptOrdinal: 'raw-internal/path' }, 'receipt-ordinal', { receiptOrdinal: 'invalid' }],
      [{ readOrdinal: false }, 'read-ordinal', { readOrdinal: 'invalid' }],
      [{ readCalls: 0 }, 'read-calls', { readCalls: 0 }],
      [{ firstBytes: null }, 'first-bytes', { firstBytes: 'unavailable' }],
      [{ firstBytes: Infinity, readCalls: 0 }, 'read-calls', { firstBytes: 'invalid', readCalls: 0 }],
    ]) {
      const summary = attachment(refusal(seeded().observer, { ...trace, ...patch }));
      assert.deepEqual(summary, { ...correlated, ...(predicate === 'receipt-line' ? { callsite: 'mismatch' } : {}),
        predicate, operands: { ...tuple, ...expected } });
      assert.doesNotMatch(JSON.stringify(summary), /raw-internal|corr-|scriptId|preload\.bundle/u);
    }
    const withoutCount = { ...trace };
    delete withoutCount.receipts;
    assert.deepEqual(attachment(refusal(seeded().observer, withoutCount)), {
      ...correlated, predicate: 'receipt-count', operands: { ...tuple, receipts: 'missing' },
    });
    const absent = Object.fromEntries(Object.keys(tuple).map(key => [key, 'unavailable']));
    for (const [sample, classes] of [
      [undefined, { main: 'absent', correlation: 'unavailable', callsite: 'unavailable', predicate: 'ordinal' }],
      [{ ...trace, ordinal: 1 }, { main: 'invalid', correlation: 'unavailable', callsite: 'unavailable', predicate: 'ordinal' }],
      [{ ...trace, correlationSha256: sha256('foreign') }, { ...correlated, correlation: 'mismatch', predicate: 'correlation' }],
    ]) {
      assert.deepEqual(attachment(refusal(seeded().observer, sample)), {
        isolated: 'observed', ...classes, operands: absent,
      });
    }
    const stale = seeded();
    stale.send('Runtime.executionContextsCleared', {});
    assert.deepEqual(attachment(refusal(stale.observer, trace)), {
      main: 'present', isolated: 'invalid-or-stale', correlation: 'unavailable', callsite: 'unavailable',
      predicate: 'isolated-witness', operands: absent,
    });

    assert.deepEqual(attachment(refusal(seeded().observer, { ...trace, ordinal: 1, readOrdinal: null,
      readCalls: 1, firstBytes: 0 }, 1)), { ...correlated, predicate: 'over-limit-no-read',
      operands: { ...tuple, ordinal: 1, readOrdinal: 'unavailable', readCalls: 1, firstBytes: 0 } });
    const good = setup();
    good.send('Runtime.consoleAPICalled', marker);
    good.observer.arm();
    good.send('Runtime.consoleAPICalled', marker);
    assert.equal(good.observer.finish(trace, 0), undefined);
    good.observer.arm();
    const secondCorrelation = correlation + '2';
    good.send('Runtime.consoleAPICalled', { ...marker, args: [{ type: 'string', value: mac07RearmLabel + secondCorrelation }] });
    assert.equal(good.observer.finish({ ...trace, correlationSha256: sha256(secondCorrelation),
      ordinal: 1, readOrdinal: null, readCalls: 0, firstBytes: 0 }, 1), undefined);
    good.send('Runtime.consoleAPICalled', marker);
    assert.throws(() => good.observer.assertNoLateDuplicate(), /duplicate terminal/u);
    for (const alter of [
      (send, report) => send('Runtime.consoleAPICalled', { ...report, executionContextId: 1 }),
      (send, report) => send('Runtime.consoleAPICalled', { ...report, args: [{ type: 'object', value: report.args[0].value }] }),
      (send, report) => send('Runtime.consoleAPICalled', { ...report, stackTrace: { callFrames: [{ ...report.stackTrace.callFrames[0], lineNumber: 31 }] } }),
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Runtime.consoleAPICalled', report); },
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Runtime.executionContextsCleared', {}); },
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Runtime.executionContextDestroyed', { executionContextId: 2 }); },
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Runtime.executionContextCreated', { context }); },
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Page.frameNavigated', { frame: { id: owner.frameId } }); },
      (send, report) => { send('Runtime.consoleAPICalled', report); send('Page.frameDetached', { frameId: owner.frameId }); },
      () => {},
    ]) {
      const bad = setup();
      bad.observer.arm();
      alter(bad.send, marker);
      assert.throws(() => bad.observer.finish(trace, 0));
    }
    const wrongWorld = setup();
    wrongWorld.send('Runtime.executionContextCreated', { context: { ...context, id: 3, uniqueId: 'other-world' } });
    assert.throws(() => wrongWorld.observer.arm(), /one current/u);
    const late = setup();
    late.observer.arm();
    late.send('Runtime.consoleAPICalled', marker);
    assert.throws(() => late.observer.finish({ ...trace, receiptOrdinal: 2 }, 0), /not independently ordered/u);
    const world = {};
    const webContents = Object.assign(new EventEmitter(), { mainFrame: world, isDestroyed: () => false });
    const window = { webContents, isDestroyed: () => false };
    const job = { window, context: 'saved-project-context', requestId: 'live-request', controller: new AbortController(), preparing: false };
    const replySource = main.slice(main.indexOf('const docxOwnedInputSha256'), main.indexOf('const docxOwnedInputRequests'));
    const projected = [];
    const realCanvas = createRequire(import.meta.url)('../../src/shared/commandBridgeResponse.cjs');
    let clock = 0;
    const ownRoot = '/inert/own';
    const project = runInNewContext(replySource +
      '\n({ bind(probe) { docxOwnedReplyProbe = probe; }, recordDocxOwnedReply, armDocxOwnedSizeRefusal, beginDocxOwnedPreviewOrder })', {
      mainWindow: window, docxImportComputeJob: job, captureDocxImportPreviewContext: () => job.context,
      DOCX_IMPORT_LOCAL_FILE_PREVIEW_COMMAND_ID: 'cmd.project.docx.previewLocalFile',
      DOCX_IMPORT_LOCAL_FILE_PREVIEW_MAX_BYTES: mac07DocxLimit,
      crypto: { createHash }, require: createRequire(import.meta.url.replace('/test/support/', '/src/')),
      process: { pid: 19, platform: 'darwin', arch: 'arm64',
        env: { YALKEN_AUTONOMOUS_DOCX_OWNED_INPUT: '1', YALKEN_AUTONOMOUS_APP_PATH_ROOT: ownRoot } },
      app: { isPackaged: true, getPath: () => ownRoot + '/Documents' }, path: { join, sep: '/' },
      currentFilePath: ownRoot + '/Documents/craftsman/book/scene', computeHash: sha256,
      performance: { now: () => clock }, setTimeout, clearTimeout,
      console: { info: line => projected.push(JSON.parse(line.slice(mac07ReadLabel.length))) },
    });
    const control = (change = 'none') => {
      projected.length = 0;
      clock = 0;
      const requestId = job.requestId;
      const overLimit = change.startsWith('over-');
      const probe = { correlation, requestId, job, frame: world, step: 'local', usedCorrelations: new Set(),
        trace: { ...trace, requestSha256: sha256(requestId), ordinal: overLimit ? 1 : 0,
          ...(overLimit ? { readCalls: 0, readOrdinal: null, firstBytes: 0,
            receipts: 0, receiptOrdinal: null, receiptLine: null, closedSizeSource: {
              sourceBytes: change === 'over-size' ? mac07DocxLimit : mac07DocxLimit + 1,
              sourceIdentitySha256: '6'.repeat(64), descriptorClosed: true,
            } } : {}) } };
      project.bind(probe);
      const contentRef = '1'.repeat(64), planRef = '2'.repeat(64);
      const source = { sourceArtifactSha256: change === 'digest' ? 'c'.repeat(64) : mac07DocxSha };
      const plan = { ok: true, type: 'docx.import.preview', schemaVersion: 'revision-bridge.docx-import-preview.v1',
        writeEffects: false, source, candidateCreatePlan: { mode: 'create-only',
          entries: [{ content: change === 'paragraphs' ? mac07DocxTexts.slice(1).join('\n') : mac07DocxTexts.join('\n') }] } };
      const send = (commandId, payload, response, corr, port) => {
        const held = JSON.stringify(response);
        project.recordDocxOwnedReply(probe, webContents, change === 'frame' ? {} : world, commandId, payload, corr, response, port);
        assert.equal(JSON.stringify(response), held);
      };
      const firstCommand = 'cmd.project.docx.previewLocalFile';
      const firstPayload = { requestId, target: 'new-project' };
      const first = realCanvas.makeCommandBridgeSuccess({ ok: true, requestId, status: 'preview',
        code: 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_READY', contentPreviewOk: true, importPreviewOk: true,
        writeEffects: false, docxContentPreviewRef: contentRef, docxContentPreviewReport: { sourceArtifactSha256: mac07DocxSha } });
      const planCommand = 'cmd.project.docx.previewImportPlan';
      const rawPlan = realCanvas.makeCommandBridgeSuccess({ ok: true, requestId, importPreviewOk: true,
        docxImportPreviewPlan: plan, docxImportPreviewRef: change === 'same-ref' ? contentRef : planRef });
      if (overLimit) {
        const error = { code: 'E_DOCX_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE', op: firstCommand,
          reason: 'DOCX_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE', details: { maxBytes: mac07DocxLimit } };
        const port = { docxOwnedCorrelation: correlation, docxOwnedCaller: { window, sender: webContents, frame: world } };
        probe.writeOrder = project.beginDocxOwnedPreviewOrder(port.docxOwnedCaller, requestId);
        const producer = '/inert/build/preload.bundle.cjs';
        const mark = () => webContents.emit('console-message', { frame: world, level: 'info',
          message: mac07RearmLabel + correlation, sourceId: producer, lineNumber: 30 });
        project.armDocxOwnedSizeRefusal(probe, port);
        if (change === 'over-early') mark();
        if (change === 'over-expired') clock += 9000;
        if (change === 'over-stale') webContents.emit('did-start-navigation');
        if (change === 'over-worker') probe.overLimitReceipt.entries.workerEntered = true;
        assert.equal(projected.length, 0);
        const reply = realCanvas.makeCommandBridgeFailure(error.reason, { ok: false, error });
        send(firstCommand, firstPayload, reply, change === 'over-foreign' ? correlation + '2' : correlation, port);
        if (change === 'over-late') {
          assert.equal(projected.filter(record => record.phase === 'size-refused').length, 1);
          mark();
        }
        if (change === 'over-duplicate') send(firstCommand, firstPayload, reply, correlation, port);
        assert.equal(webContents.listenerCount('console-message'), 0);
        assert.deepEqual(webContents.eventNames(), []);
        return;
      }
      if (change === 'order') send(planCommand, { requestId, docxContentPreviewRef: contentRef }, rawPlan, 'corr-plan0001-actual');
      send(firstCommand, firstPayload, first, correlation);
      if (change === 'duplicate') send(firstCommand, firstPayload, first, correlation);
      send(planCommand, { requestId: change === 'request' ? 'foreign-request' : requestId,
        docxContentPreviewRef: change === 'content-ref' ? planRef : contentRef }, rawPlan, 'corr-plan0001-actual');
      send('cmd.project.lifecycle.create', { requestId, action: change === 'create' ? 'create' : 'preview',
        docxImportPreviewRef: change === 'plan-ref' ? contentRef : planRef },
      realCanvas.makeCommandBridgeSuccess({ ok: true, target: 'new-project', requestId, preview: true,
        writeEffects: false, summary: { sceneCount: 1, revisionCount: 0, commentCount: 0, noteCount: 0 } }), 'corr-summary0001-actual');
    };
    control();
    const positiveReceipt = projected[0];
    assert.deepEqual(projected.map(row => [row.phase, row.correlations, row.distinctRefs, row.paragraphCount]), [['preview', 3, true, 5]]);
    for (const bad of ['order', 'duplicate', 'frame', 'request', 'digest', 'paragraphs', 'same-ref', 'create', 'content-ref', 'plan-ref']) {
      control(bad);
      assert.deepEqual(projected.map(row => row.phase), ['refused'], bad);
    }
    for (const order of ['over-early', 'over-late', 'over-missing']) {
      control(order);
      const packet = projected.find(row => row.phase === 'size-refused');
      assert.deepEqual(projected.map(row => row.phase), ['preview-order', 'size-refused']);
      assert.ok(isMac07FinalizedSizeRefusal(packet));
      const cases = [undefined, 'before', 'after'];
      for (const witness of cases) {
        const next = setup();
        next.observer.arm();
        if (witness === 'before') next.send('Runtime.consoleAPICalled', marker);
        next.observer.finishSizeRefusal(packet);
        if (witness === 'after') next.send('Runtime.consoleAPICalled', marker);
        next.observer.assertNoLateDuplicate();
        if (witness) {
          next.send('Runtime.consoleAPICalled', marker);
          assert.throws(() => next.observer.assertNoLateDuplicate(), /duplicate terminal/u);
        }
      }
      const accepted = [];
      pushMac07ReadTrace(accepted, positiveReceipt, '');
      pushMac07ReadTrace(accepted, packet, JSON.stringify(packet));
      assertMac07SizeRefusalScope(packet,
        { appPid: 19, terminalInputIdentitySha256: '6'.repeat(64), sceneSha256: packet.sceneSha256 },
        { invalid: false, records: projected.slice(0, 1) });
      assert.throws(() => pushMac07ReadTrace(accepted, packet, JSON.stringify(packet)));
    }
    for (const problem of ['over-expired', 'over-stale', 'over-worker', 'over-foreign', 'over-size']) {
      control(problem);
      assert.equal(projected.some(row => row.phase === 'size-refused'), false, problem);
    }
    control('over-duplicate');
    assert.deepEqual(projected.map(row => row.phase), ['preview-order', 'size-refused', 'refused']);

  });
  await test('stock transfer independently checks Git bytes before four producer pins', async () => {
    const stock = readFileSync(new URL('./packaged-app-transfer.mjs', import.meta.url), 'utf8');
    const map = stock.slice(stock.indexOf('const STOCK_UNPACKED_PRODUCER'), stock.indexOf('const STOCK_EMPTY_LOCALE_ROLES'));
    const composition = stock.slice(stock.indexOf('async function ciComposition('), stock.indexOf('async function makeSyntheticFixture('));
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const workflow = '.github/workflows/product.yml';
    const result = async (replacement, gitMatches) => {
      let verified;
      const read = role => role === workflow && replacement ? Buffer.from(replacement) : readFileSync(join(root, role));
      const fakeSource = { async file(role, mode) {
        if (role.startsWith('node_modules')) return 'licenses';
        const bytes = read(role);
        return mode ? bytes : sha256(bytes);
      } };
      const actual = runInNewContext(map + composition + '\nciComposition', {
        parseJson: bytes => JSON.parse(bytes.toString()), LIMIT: { metadata: 1 }, sha: sha256,
        git: async (_, [, role]) => role === 'HEAD:' + workflow && !gitMatches ? Buffer.from('different') : read(role.slice(5)),
        requireThat: (valid, code) => { if (!valid) throw Error(code); },
        outerComposition: async (_app, _root, _source, _rows, _pkg, _lock, _deadline, v) => { verified = v; },
        packedComposition: async () => ({}), APP: 'app',
      });
      await actual(null, root, fakeSource, new Map(), 0);
      return verified;
    };
    assert.equal(await result(null, true), true);
    assert.equal(await result('foreign valid Git bytes', true), false);
    await assert.rejects(result('drift', false), /COMPOSITION_PRODUCER_GIT/u);
  });
}

function assertDocxOwnedParagraphs(plan) {
  assert.ok(plan?.ok && plan.writeEffects === false);
  assert.equal(plan.candidateCreatePlan.entries.length, 1);
  const { doc, issue, text } = documentCodec.parseObservablePayload(plan.candidateCreatePlan.entries[0].content);
  assert.equal(issue, null);
  const document = doc || documentCodec.buildParagraphDocumentFromText(text);
  const paragraphs = document.content.map(node => {
    assert.equal(node.type, 'paragraph');
    assert.ok(node.content.every(child => child.type === 'text'));
    return node.content.map(child => child.text).join('');
  });
  assert.deepEqual(paragraphs, mac07DocxTexts);
}


function mac07ReadProtected(documents, book, projectId, documentId, root, stableDirectories = false) {
  const { manifestPath, nodes } = mac14Book(book, projectId);
  const node = nodes[documentId];
  assert.deepEqual([node?.kind, node?.present], ['scene', true]);
  assert.match(node.bindingKey, /^file:roman\/[^\r\n]+\.txt$/u);
  const wireId = node.bindingKey.slice(5);
  const scenePath = resolve(book, wireId);
  assert.ok(isWithin(book, scenePath) && relative(book, scenePath) === wireId);
  const proof = {};
  function collect(directory) {
    const id = lstatSync(directory, { bigint: true });
    assert.ok(id.isDirectory() && id.uid === BigInt(process.geteuid()) && realpathSync(directory) === directory);
    proof[relative(documents, directory)] = mac07DirectoryStamp(id);
    for (const entry of readdirSync(directory).sort()) {
      const target = join(directory, entry);
      if (lstatSync(target).isDirectory()) collect(target);
      else proof[relative(documents, target)] = markdownFile(target).proof;
    }
    if (stableDirectories) assert.deepEqual(mac07DirectoryStamp(lstatSync(directory, { bigint: true })),
      proof[relative(documents, directory)], 'protected directory changed while reading');
  }
  collect(documents);
  const continuity = mac14Continuity(root, projectId, book, wireId);
  return { proof, continuity, scenePath, manifestPath };
}

function mac07DirectoryStamp(stat) {
  return Object.fromEntries(['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'mtimeNs', 'ctimeNs']
    .map(field => [field, String(stat[field])]));
}

function mac07ObserveAuthoring() {
  const evidence = { publications: 0, saveAcks: 0, lastSaveAck: null, changes: 0, lastPublication: null, view: null };
  window.__mac07Authoring = evidence;
  window.electronAPI.onEditorSetText(({ projectId, documentId }) => {
    evidence.publications += 1;
    evidence.lastPublication = { projectId, documentId };
  });
  window.electronAPI.onSetDirty(({ state, ack }) => {
    if (ack?.kind === 'SAVED') {
      evidence.saveAcks += 1;
      evidence.lastSaveAck = { state, savedGeneration: ack.savedGeneration, latestEditGeneration: ack.latestEditGeneration };
    }
  });
  return true;
}

function mac07BindEditor() {
  const evidence = window.__mac07Authoring;
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  if (!evidence || evidence.view || !view || view.editor?.view.dom !== view) return false;
  evidence.view = view.editor.view;
  // Use the stock editor's document-update event to detect changes even if the
  // final editor JSON returns to the same content.
  view.editor.on('update', () => { evidence.changes += 1; });
  return true;
}

function mac07EditorState(readScene) {
  const mounted = readScene();
  const evidence = window.__mac07Authoring;
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror')?.editor?.view;
  if (!mounted || !evidence || !view || evidence.view !== view) return null;
  return { mounted, anchor: view.state.selection.anchor, head: view.state.selection.head,
    publications: evidence.publications, saveAcks: evidence.saveAcks, lastSaveAck: evidence.lastSaveAck,
    changes: evidence.changes, publication: evidence.lastPublication,
    savePending: document.querySelector('#status')?.ordinarySavePending != null };
}

function mac07SetupEditor(expected, stage, run) {
  const evidence = window.__mac07Authoring;
  const publication = evidence?.lastPublication;
  const publications = evidence?.publications;
  const pinned = evidence?.setupOwner;
  const views = document.querySelectorAll('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  const [view] = views;
  const editor = view?.editor;
  const rows = [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.isConnected && row.getClientRects().length);
  const [row] = rows;
  const status = document.querySelector('#status');
  const epoch = status?.ordinarySaveDocumentEpoch;
  const ready = publication?.projectId === expected.projectId && publication.documentId === expected.documentId
    && Number.isSafeInteger(publications) && publications > 0
    && Number.isSafeInteger(epoch) && epoch > 0 && status.ordinarySavePending == null
    && document.querySelector('[data-save-state]')?.textContent === 'Save: saved'
    && rows.length === 1 && row.dataset.documentId === expected.documentId
    && views.length === 1 && view.isConnected && view.getClientRects().length
    && view.matches('[contenteditable="true"]') && editor?.isDestroyed === false
    && editor.isEditable === true && editor.view.dom === view;

  if (stage === 'mount') {
    if (!ready) return false;
    if (pinned || evidence.view) throw new Error('MAC07_SETUP_ALREADY_BOUND');
    evidence.setupOwner = { publication, publications, row, view, editor, epoch, focus: {} };
    return true;
  }
  if (!ready || !pinned || pinned.publication !== publication || pinned.publications !== publications
    || pinned.row !== row || pinned.view !== view || pinned.editor !== editor || pinned.epoch !== epoch) {
    throw new Error('MAC07_SETUP_OWNER_CHANGED');
  }
  if (stage === 'focus') {
    return run(document, pinned.focus, { documentId: expected.documentId, documentEpoch: epoch });
  }
  if (document.activeElement !== view) throw new Error('MAC07_SETUP_FOCUS_LOST');
  if (stage === 'bind' && !evidence.view) return run();
  if (stage === 'read' && evidence.view === editor.view) return run();
  throw new Error('MAC07_SETUP_BINDING_INVALID');
}

async function mac07CheckSavedAuthority(protectedBook, trace) {
  const { scenePath, manifestPath } = protectedBook;
  trace?.at('wp201-read');
  const wp201 = await projectTransaction.readVerifiedProjectTransaction({ scenePath, manifestPath });
  trace?.at('wp201-scene-digest');
  assert.equal(wp201.sceneDigest, sha256(readOwnedFile(scenePath)));
  trace?.at('wp201-manifest-digest');
  assert.equal(wp201.manifestDigest, sha256(readOwnedFile(manifestPath)));
  return { transactionId: wp201.transactionId, revision: wp201.revision,
    sceneDigest: wp201.sceneDigest, manifestDigest: wp201.manifestDigest };
}

function assertMac07StoredDocument(scenePath, expectedText, expectedDocument) {
  const { issue, text, doc, version, payloadVersion } =
    documentCodec.parseObservablePayload(readOwnedFile(scenePath).toString());
  assert.deepEqual([issue, text, version, payloadVersion], [null, expectedText, 2, 2]);
  assert.deepEqual(doc, documentCodec.canonicalizeDocumentJson(expectedDocument));
}

function appendMac07WriteOrder(witness, record) {
  const phase = record?.phase;
  const keys = (...expected) => Object.keys(record).sort().join(',') === expected.sort().join(',');
  const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  const position = value => Number.isSafeInteger(value) && value >= 1 && value <= 32;
  if (!['preview-order', 'project-write-order', 'order-overflow'].includes(phase)) return false;
  if (witness.invalid) return true;
  if (phase === 'order-overflow' || witness.records.length >= 16
    || !position(record.start) || !position(record.end) || record.start >= record.end
    || witness.positions.has(record.start) || witness.positions.has(record.end) || !hex(record.sceneSha256)) {
    witness.invalid = true;
    return true;
  }
  if (phase === 'preview-order') {
    witness.invalid = !keys('phase', 'start', 'end', 'sceneSha256', 'requestSha256') || !hex(record.requestSha256)
      || witness.records.some(previous => previous.phase === phase && previous.requestSha256 === record.requestSha256);
  } else {
    const verified = record.outcome === 'verified';
    const claim = verified ? ['transactionSha256', 'revision', 'sceneDigest', 'manifestDigest'] : [];
    witness.invalid = !keys('phase', 'start', 'end', 'kind', 'sceneSha256', 'projectSha256', 'outcome', ...claim)
      || !hex(record.projectSha256) || !['ordinary-save', 'autosave', 'unknown'].includes(record.kind)
      || !['verified', 'idempotent', 'unverified'].includes(record.outcome)
      || verified && (!hex(record.transactionSha256) || !hex(record.sceneDigest) || !hex(record.manifestDigest)
        || !Number.isSafeInteger(record.revision) || record.revision < 0);
  }
  if (!witness.invalid) {
    witness.positions.add(record.start);
    witness.positions.add(record.end);
    witness.records.push(record);
  }
  return true;
}

function pushMac07ReadTrace(readTraces, trace, encoded) {
  assert.ok(readTraces.length < 2 && trace.ordinal === readTraces.length);
  if (trace.ordinal === 1) {
    assert.ok(isMac07FinalizedSizeRefusal(trace) && JSON.stringify(trace) === encoded);
  } else {
    const keys = ['correlationSha256', 'correlations', 'firstBytes', 'ordinal', 'phase',
      'readCalls', 'readOrdinal', 'receiptLine', 'receiptOrdinal', 'receipts', 'requestSha256',
      'distinctRefs', 'paragraphCount', 'paragraphSha256', 'sourceSha256', 'writeEffects'];
    assert.ok(trace.phase === 'preview' && Object.keys(trace).length === keys.length
      && keys.every(key => Object.hasOwn(trace, key)));
  }
  readTraces.push(trace);
}

function assertMac07SizeRefusalScope(trace, scope, witness) {
  assert.ok(!witness.invalid && isMac07FinalizedSizeRefusal(trace));
  assert.deepEqual([trace.producerPid, trace.sourceIdentitySha256, trace.sceneSha256],
    [scope.appPid, scope.terminalInputIdentitySha256, scope.sceneSha256]);
  const orders = witness.records.filter(order => order.phase === 'preview-order' && order.requestSha256 === trace.requestSha256);
  assert.equal(orders.length, 1, 'expected one Main order for the same finalized DOCX refusal');
  assert.deepEqual([orders[0].start, orders[0].end, orders[0].sceneSha256], [trace.previewStart, trace.previewEnd, trace.sceneSha256]);
}

function classifyMac07Write(witness, trace, subject, before, after) {
  const unknown = reason => ({ producer: 'unknown', timing: 'unknown', reason });
  if (!after || !before) return unknown('physical-unverified');
  if (['transactionId', 'revision', 'sceneDigest', 'manifestDigest'].every(key => after[key] === before[key])) {
    return unknown('wp201-unchanged');
  }
  if (witness.invalid) return unknown('order-invalid');
  const attempt = witness.records.find(record => record.phase === 'preview-order'
    && record.requestSha256 === trace?.requestSha256 && record.sceneSha256 === subject.sceneSha256);
  if (!attempt) return unknown('preview-order-missing');
  const transactionSha256 = sha256(after.transactionId);
  const candidates = witness.records.filter(record => record.phase === 'project-write-order'
    && record.outcome === 'verified' && record.transactionSha256 === transactionSha256);
  if (candidates.length !== 1) return unknown(candidates.length ? 'writer-ambiguous' : 'writer-unjoined');
  const [write] = candidates;
  if (write.sceneSha256 !== subject.sceneSha256 || write.projectSha256 !== subject.projectSha256
    || write.revision !== after.revision || write.sceneDigest !== after.sceneDigest || write.manifestDigest !== after.manifestDigest) {
    return unknown('writer-mismatch');
  }
  if (write.kind === 'unknown') return unknown('writer-unknown');
  const timing = write.end < attempt.start ? 'before-preview'
    : attempt.end < write.start ? 'after-preview'
    : attempt.start < write.start && write.end < attempt.end ? 'within-preview-bounds' : 'overlap';
  return { producer: write.kind, timing, transactionSha256, revision: write.revision,
    writeStart: write.start, writeEnd: write.end, previewStart: attempt.start, previewEnd: attempt.end };
}

async function mac07FailureWriteEvidence(comparison) {
  const unknown = () => ({ producer: 'unknown', timing: 'unknown', reason: 'physical-unverified' });
  if (!comparison) return unknown();
  const { baseline, observed, initial, documents, projectId, witness, trace } = comparison;
  try {
    const { scenePath, manifestPath, proof } = observed;
    if (scenePath !== initial.scenePath || manifestPath !== initial.manifestPath) return unknown();
    const after = await mac07CheckSavedAuthority(observed);
    const scene = relative(documents, scenePath);
    const manifest = relative(documents, manifestPath);
    const marker = markdownFile(scenePath + '.wp201-commit.json').proof;
    if (proof[scene]?.sha256 !== after.sceneDigest || proof[manifest]?.sha256 !== after.manifestDigest) return unknown();
    assert.deepEqual(marker, proof[scene + '.wp201-commit.json']);
    return classifyMac07Write(witness, trace, { sceneSha256: sha256(scenePath), projectSha256: sha256(projectId) }, baseline, after);
  } catch { return unknown(); }
}

async function clickMac07DocxImport(driver, cdp, rendererPath, frame) {
  const dialogSelector = '[role="dialog"][aria-label="Content Import"]';
  const formatSelector = 'button[data-import-surface-format="docx"]';
  function contentImportState(dialogSelector, formatSelector) {
    const modals = document.querySelectorAll('[data-import-surface-modal]');
    const dialogs = document.querySelectorAll(dialogSelector);
    if (modals.length !== 1 || dialogs.length !== 1) return 'unowned';
    const [modal] = modals;
    const [dialog] = dialogs;
    if (!modal.isConnected || !modal.contains(dialog) || dialog.getAttribute('aria-modal') !== 'true') return 'unowned';
    if (modal.hidden) return dialog.getClientRects().length ? 'unowned' : 'closed';
    const buttons = dialog.querySelectorAll(formatSelector);
    if (buttons.length !== 1) return 'unowned';
    const [button] = buttons;
    return dialog.getClientRects().length && button.isConnected && !button.disabled && button.getClientRects().length
      ? 'ready' : 'opening';
  }
  const state = timeout => driver.evaluate(
    `(${contentImportState})(${JSON.stringify(dialogSelector)}, ${JSON.stringify(formatSelector)})`, timeout);
  assert.equal(await state(), 'closed', 'expected the owned Content Import closed before DOCX shortcut');
  await markdownKey(driver.send, 'I', 'KeyI', 73, 12);
  await until(async timeout => {
    const current = await state(timeout);
    assert.ok(current === 'closed' || current === 'opening' || current === 'ready', 'unowned DOCX Content Import');
    return current === 'ready';
  }, 'stock DOCX Content Import');
  assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
  await driver.click(`[data-import-surface-modal]:not([hidden]) ${dialogSelector}[aria-modal="true"] ${formatSelector}`);
}

async function mainMac07DocxOwned() {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.argv.length, 4, 'expected one verified app bundle');
  const app = realpathSync(process.argv[3]);
  assert.ok(basename(app) === 'Yalken.app' && isWithin(realpathSync('dist'), app));
  const executable = join(app, 'Contents', 'MacOS', 'Yalken');
  const asar = join(app, 'Contents', 'Resources', 'app.asar');
  const rendererPath = join(asar, 'src', 'renderer', 'index.html');
  const preloadPath = join(asar, 'src', 'preload.bundle.cjs');
  const readGit = ref => execFileSync('git', ['--no-optional-locks', 'show', ref], { maxBuffer: 8 * 1024 * 1024 });
  const head = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const tree = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  assert.equal(head, process.env.GITHUB_SHA);
  const { extractFile } = createRequire(import.meta.url)('@electron/asar');
  for (const path of ['src/main.js', 'src/renderer/index.html', 'src/preload.bundle.cjs', 'src/renderer/editor.bundle.js']) {
    const expected = path.includes('.bundle.') ? readOwnedFile(resolve(path)) : readGit(head + ':' + path);
    assert.ok(extractFile(asar, path).equals(expected), 'packaged role differs from its admitted bytes');
  }
  const preload = extractFile(asar, 'src/preload.bundle.cjs').toString('utf8');
  const preloadLines = preload.split('\n').flatMap((line, index) =>
    /console\.info\(["']YALKEN_DOCX_REARM_V1 ["']/u.test(line) ? [index + 1] : []);
  assert.equal(preloadLines.length, 1, 'packaged rearm producer must be unique');
  const launch = { executable: markdownFile(executable).proof, asar: markdownFile(asar).proof };
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'yalken-mac07-docx-'));
  const picker = join(root, 'docx-input');
  mkdirSync(picker, { mode: 0o700 });
  const { crc32 } = createRequire(import.meta.url)('../../src/export/archive/projectArchiveExportHandler.js');
  const inputs = mac07DocxNames.map((name, index) => {
    const file = join(picker, name);
    const bytes = mac07DocxFixture(index === 1, crc32);
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
    try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    const physical = markdownFile(file).proof;
    assert.equal(physical.sha256, sha256(bytes));
    return { file, physical };
  });
  assert.deepEqual(readdirSync(picker).sort(), [...mac07DocxNames].sort());
  const owned = { root: mac07OwnedIdentity(root, true, false), directory: mac07OwnedIdentity(picker, true, true),
    files: inputs.map(({ file }) => mac07OwnedIdentity(file, false, true)) };
  const workDeadline = performance.now() + workWindowMs;
  const child = spawn(executable, ['--remote-debugging-pipe'], {
    cwd: root,
    env: { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmp, YALKEN_AUTONOMOUS_APP_PATH_ROOT: root,
      YALKEN_AUTONOMOUS_DOCX_OWNED_INPUT: JSON.stringify(owned) },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  const observer = observeMac07Rearm();
  const pipe = connectPipe(child, observer.observe);
  const cdp = (method, params, sessionId, timeout = 10000) =>
    pipe(method, params, sessionId, workTimeout(workDeadline, timeout));
  const readTraces = [];
  const writeWitness = { records: [], positions: new Set(), invalid: false };
  let diagnosticsInvalid = false;
  let pending = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (diagnosticsInvalid) return;
    pending += chunk;
    for (let split; (split = pending.indexOf('\n')) >= 0;) {
      const line = pending.slice(0, split);
      pending = pending.slice(split + 1);
      if (!line.startsWith(mac07ReadLabel)) continue;
      try {
        assert.ok(line.length < 1024);
        const encoded = line.slice(mac07ReadLabel.length);
        const trace = JSON.parse(encoded);
        if (appendMac07WriteOrder(writeWitness, trace)) continue;
        pushMac07ReadTrace(readTraces, trace, encoded);
      } catch {
        diagnosticsInvalid = true;
      }
    }
    if (pending.length > 8192) diagnosticsInvalid = true;
  });
  child.stderr.resume();
  let preserved;
  let finalDraft;
  let scope;
  let verified = false;
  let checkpoint = 'setup', previewOrdinal = null, comparison = null;
  try {
    const driver = await mac14Editor(cdp, rendererPath, 'MAC-07');
    await driver.send('Page.enable');
    const frame = await markdownTopFrame(driver, cdp, rendererPath);
    const { frameTree } = await driver.send('Page.getFrameTree');
    const securityOrigin = frameTree?.frame?.securityOrigin;
    assert.ok(typeof securityOrigin === 'string' && securityOrigin.length > 0 && securityOrigin !== 'null');
    observer.bind({ ...frame, securityOrigin, preloadLine: preloadLines[0],
      preloadUrls: [preloadPath, 'file://' + preloadPath, pathToFileURL(preloadPath).href] });
    await driver.send('Runtime.enable');
    assert.equal(await driver.evaluate('(' + mac07ObserveAuthoring + ')()'), true);
    const { projectId, documentId, created, stage10Bootstrap } = await driver.command(
      'mac07-own-book', 'cmd.project.lifecycle.create', { projectName: 'MAC07 protected DOCX preview' });
    assert.ok(created && stage10Bootstrap?.ok && projectId && documentId);
    const expectedSetup = JSON.stringify({ projectId, documentId });
    const setup = (stage, run = 'undefined', timeout) => driver.evaluate(
      '(' + mac07SetupEditor + ')(' + expectedSetup + ', ' + JSON.stringify(stage) + ', ' + run + ')', timeout);
    await until(timeout => setup('mount', undefined, timeout), 'owned MAC-07 mounted scene');
    const focus = async () => {
      await driver.evaluate("document.querySelector('#editor .tiptap.ProseMirror').editor.commands.focus('end')");
      await until(() => driver.evaluate("document.activeElement === document.querySelector('#editor .tiptap.ProseMirror')"),
        'owned MAC-07 editable view focus');
    };
    const savedText = 'Saved MAC07 protected scene';
    const savedDocument = expectedMarkdownVisibleDocument(documentCodec.buildParagraphDocumentFromText(savedText).content);
    await until(timeout => setup('focus', markdownEditFocused, timeout), 'owned MAC-07 editable view focus');
    assert.equal(await setup('bind', mac07BindEditor), true);
    const readState = '(' + mac07EditorState + ')(' + markdownVisibleScene + ')';
    const state = () => driver.evaluate(readState);
    const beforeSetupEdit = await setup('read', '() => ' + readState);
    const documentEpoch = beforeSetupEdit?.mounted.documentEpoch;
    assert.deepEqual(beforeSetupEdit?.publication, { projectId, documentId });
    await driver.send('Input.insertText', { text: savedText });
    await driver.waitSave('Save: unsaved', 'MAC-07 setup edit');
    await driver.command('mac07-setup-save', 'cmd.project.save');
    await driver.waitSave('Save: saved', 'MAC-07 setup Save');
    const documents = join(root, 'Documents');
    const book = join(documents, 'craftsman', 'MAC07 protected DOCX preview');
    preserved = () => mac07ReadProtected(documents, book, projectId, documentId, root);
    const initialProtection = preserved();
    const initialSaved = await mac07CheckSavedAuthority(initialProtection);
    scope = Object.freeze({ head, tree, asarSha256: launch.asar.sha256, executableSha256: launch.executable.sha256,
      run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, driverPid: process.pid, appPid: child.pid,
      profileSha256: sha256(JSON.stringify(owned.root)), terminalInputIdentitySha256: sha256(JSON.stringify(owned.files[1])),
      sceneSha256: sha256(initialProtection.scenePath) });
    const savedEditor = await state();
    assertMarkdownVisibleDocument(savedEditor?.mounted, savedDocument, documentId, 'Save: saved', documentEpoch);
    assert.deepEqual(savedEditor.publication, { projectId, documentId });
    assert.ok(savedEditor.changes > beforeSetupEdit.changes && savedEditor.saveAcks > beforeSetupEdit.saveAcks);
    assert.ok(Number.isSafeInteger(initialSaved.revision) && initialSaved.revision > 0 && !savedEditor.savePending);
    assert.deepEqual(savedEditor.lastSaveAck, {
      state: false, savedGeneration: initialSaved.revision, latestEditGeneration: initialSaved.revision,
    });
    assertMac07StoredDocument(initialProtection.scenePath, savedText, savedDocument);
    for (const ordinal of [0, 1]) {
      previewOrdinal = ordinal;
      comparison = null;
      checkpoint = 'preview-ingress';
      const current = await markdownTopFrame(driver, cdp, rendererPath);
      assert.deepEqual(current, frame);
      assert.deepEqual(await state(), savedEditor, 'expected the same saved editor before Preview');
      observer.arm();
      await clickMac07DocxImport(driver, cdp, rendererPath, frame);
      checkpoint = 'visible-outcome';
      await until(() => driver.evaluate(ordinal === 0
        ? "Boolean(document.querySelector('[data-docx-import-preview-modal]:not([hidden]) [data-docx-import-preview-confirm]:not(:disabled)')) && document.querySelector('[data-docx-import-preview-message]').textContent.startsWith('Ready to create a new project.')"
        : "Boolean(document.querySelector('[data-docx-import-preview-modal][hidden]')) && document.querySelector('#status').textContent.includes('Файл DOCX превышает 16 МиБ.')"),
      'MAC-07 stock visible Preview outcome');
      checkpoint = 'preview-receipt';
      const trace = await until(() => {
        if (diagnosticsInvalid) checkpoint = 'preview-main-receipt-invalid';
        assert.ok(!diagnosticsInvalid);
        return readTraces[ordinal];
      }, 'MAC-07 same owned read trace', undefined, () => { checkpoint = 'preview-main-receipt-deadline'; });
      checkpoint = 'preview-main-receipt-shape';
      assert.match(trace.requestSha256, /^[a-f0-9]{64}$/u);
      assert.equal(trace.phase, ordinal === 0 ? 'preview' : 'size-refused');
      if (ordinal === 0) {
        assert.deepEqual([trace.correlations, trace.distinctRefs, trace.sourceSha256, trace.paragraphCount, trace.paragraphSha256, trace.writeEffects],
          [3, true, mac07DocxSha, 5, sha256(mac07DocxTexts.join('\n')), false]);
      } else {
        assert.notEqual(trace.requestSha256, readTraces[0].requestSha256);
        assert.notEqual(trace.correlationSha256, readTraces[0].correlationSha256);
        assertMac07SizeRefusalScope(trace, scope, writeWitness);
      }
      checkpoint = 'preview-isolated-rearm';
      if (ordinal === 0) observer.finish(trace, ordinal);
      else observer.finishSizeRefusal(trace);
      checkpoint = 'preview-frame';
      assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
      checkpoint = 'protected-files';
      const observed = preserved();
      comparison = { observed, initial: initialProtection, documents, projectId, baseline: initialSaved, trace,
        witness: { records: [...writeWitness.records], invalid: writeWitness.invalid || diagnosticsInvalid } };
      assert.deepEqual(observed, initialProtection);
      checkpoint = 'protected-wp201';
      assert.deepEqual(await mac07CheckSavedAuthority(initialProtection), initialSaved);
      checkpoint = 'external-inputs';
      for (const { file, physical } of inputs) assert.deepEqual(markdownFile(file).proof, physical);
      checkpoint = 'saved-editor-comparison';
      assert.deepEqual(await state(), savedEditor, 'expected the same saved editor, selection, generation and publication after Preview');
      checkpoint = 'preview-cancel';
      if (ordinal === 0) await driver.click('[data-docx-import-preview-modal]:not([hidden]) button[data-docx-import-preview-cancel]');
    }
    receipt('mac07-owned-docx-preview-visible', { positive: true, over: true, noWrite: true, scope, traces: readTraces });

    checkpoint = 'eof-draft-setup';
    previewOrdinal = null;
    comparison = null;
    await focus();
    assert.deepEqual(await state(), savedEditor, 'expected the same saved editor before the separate EOF edit');
    const suffix = ' plus isolated unsaved draft';
    await driver.send('Input.insertText', { text: suffix });
    await driver.waitSave('Save: unsaved', 'MAC-07 measured edit');
    const draft = await state();
    const text = savedText + suffix;
    const doc = expectedMarkdownVisibleDocument(documentCodec.buildParagraphDocumentFromText(text).content);
    assertMarkdownVisibleDocument(draft?.mounted, doc, documentId, 'Save: unsaved', documentEpoch);
    assert.deepEqual(draft.publication, savedEditor.publication);
    assert.deepEqual([draft.publications, draft.saveAcks, draft.lastSaveAck, draft.savePending, draft.changes],
      [savedEditor.publications, savedEditor.saveAcks, savedEditor.lastSaveAck, false, savedEditor.changes + 1]);
    finalDraft = { text, doc, revision: initialSaved.revision + 1, initialProtection, initialSaved };
    verified = true;
  } catch (error) {
    try {
      let rearm = checkpoint === 'preview-isolated-rearm' ? observer.failureFor(error) : undefined;
      if (!rearm && ['preview-receipt', 'preview-main-receipt-invalid', 'preview-main-receipt-deadline',
        'preview-main-receipt-shape'].includes(checkpoint)) {
        const trace = readTraces[previewOrdinal];
        const main = diagnosticsInvalid || (trace && trace.ordinal !== previewOrdinal) ? 'invalid' : trace ? 'present' : 'absent';
        rearm = { main, ...observer.describe(main === 'present' ? trace : undefined) };
      }
      receipt('mac07-owned-docx-first-failure', { checkpoint, ordinal: previewOrdinal,
        failure: error?.code === 'ERR_ASSERTION' ? 'assertion' : 'exception',
        ...(rearm ? { rearm } : {}), write: await mac07FailureWriteEvidence(comparison) });
    } catch { /* Preserve the original failure. */ }
    throw error;
  } finally {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    child.stdio[3].end();
    const inBudget = Math.max(0, Math.min(quitWindowMs, workDeadline - performance.now()));
    const outcome = await Promise.race([exited, delay(inBudget, null, { ref: false })]);
    if (!outcome) {
      child.stdio.forEach(stream => stream?.destroy());
      child.unref();
    }
    receipt('mac07-owned-docx-eof', { outcome, alreadyExited, scope });
    if (verified) {
      assert.ok(!diagnosticsInvalid && !writeWitness.invalid && readTraces.length === 2 &&
        !pending.startsWith(mac07ReadLabel), 'unexpected late DOCX bridge receipt');
      observer.assertNoLateDuplicate();
      assert.ok(mac14EofAccepted('eof', outcome, alreadyExited, performance.now() <= workDeadline));
      const after = preserved();
      assert.deepEqual([after.scenePath, after.manifestPath],
        [finalDraft.initialProtection.scenePath, finalDraft.initialProtection.manifestPath]);
      const saved = await mac07CheckSavedAuthority(after);
      assert.equal(saved.revision, finalDraft.revision);
      assert.notEqual(saved.transactionId, finalDraft.initialSaved.transactionId);
      assert.notEqual(saved.sceneDigest, finalDraft.initialSaved.sceneDigest);
      assertMac07StoredDocument(after.scenePath, finalDraft.text, finalDraft.doc);
      for (const { file, physical } of inputs) assert.deepEqual(markdownFile(file).proof, physical);
      assert.deepEqual(markdownFile(asar).proof, launch.asar);
      assert.deepEqual(markdownFile(executable).proof, launch.executable);
      receipt('mac07-owned-docx-draft-at-eof', { saved: true, revision: saved.revision, scope });
    }
  }
}

const mac16Fixture = Object.freeze({
  projectName: 'MAC16 History Restore Undo',
  intro: 'Cafe\u0301 🧭 у моста.\n',
  insertion: 'Другой маршрут 🪶. Новая строка.\n',
  passage: 'Всё так же над водой горит маяк.\nПереправа остаётся дальше.',
  siblingText: 'Соседняя глава: берёзовый подъём 🌿.',
  noteText: 'Сноска автора о маяке ⚑ и cafe\u0301.',
  siblingNoteText: 'Независимая сноска соседней сцены.',
});
const mac16History = '[data-right-panel-history]:not([hidden]) [data-scene-history-host]';
const mac16Restore = mac16History + ' [data-scene-history-restore]';
const mac16Undo = mac16History + ' [data-scene-history-restore-undo]';
const mac16RecoveryDirectory = '.yalken/recovery';
function mac16FocusEvaluation(focus, document, owner, expected, pinMatches) {
  let ownedRefusal;
  try {
    // Capture the View that passed the stock guard, before commands.focus
    // can synchronously replace it. The guard calls this only on first focus.
    const retainView = view => {
      const { view: dom, editor } = owner;
      const wire = window.__mac16Authoring, publication = wire?.last;
      owner.sameFocus = sample => sample?.epoch === expected.documentEpoch && window.__mac16FocusOwner === owner &&
        window.__mac16FocusDocument === document && owner.view === dom && owner.editor === editor &&
        dom.editor === editor && editor.view === view && view.dom === dom && wire === window.__mac16Authoring &&
        publication && wire.last === publication && publication.documentId === expected.documentId;
    };
    const ready = focus(document, owner, expected, pinMatches ? error => { ownedRefusal = error; } : undefined,
      pinMatches ? retainView : undefined);
    // An unbound document cannot supply a readiness value, even if the stock focus call returned one.
    return pinMatches ? ready : undefined;
  } catch (error) {
    // At this site only the exact Error privately produced by the guard can arrive.
    if (error === ownedRefusal && ownedRefusal !== undefined) {
      throw error; // MAC16_OWNED_FOCUS_THROW
    }
    throw error;
  }
}

function mac16FocusRequest(owner) {
  const expression = '(' + mac16FocusEvaluation + ')(' + markdownEditFocused
    + ', document, window.__mac16FocusOwner, ' + owner + ', window.__mac16FocusDocument === document)';
  const lines = expression.split('\n');
  const line = lines.findIndex(value => value.endsWith('// MAC16_OWNED_FOCUS_THROW'));
  return { expression, site: { line, column: lines[line]?.indexOf('throw error;') } };
}

function mac16FocusRefusal(details, site, qualified) {
  if (!qualified || site.line < 0 || !Number.isSafeInteger(site.column) || site.column < 0
    || details?.lineNumber !== site.line || details?.columnNumber !== site.column
    || typeof details.scriptId !== 'string' || !details.scriptId
    || details.exception?.className !== 'Error' || details.exception.subtype !== 'error'
    || typeof details.exception.description !== 'string') return null;
  const original = 'Error: editable Markdown scene changed while waiting for focus';
  const head = details.exception.description.split('\n', 1)[0];
  const codes = ['owner-missing', 'view-disconnected', 'view-hidden', 'editor-liveness', 'editor-view',
    'row-cardinality', 'row-document', 'save-epoch', 'retained-owner'];
  const code = codes.find(value => head === original + ' [MAC16_FOCUS:' + value + ']');
  return code ? { code: 'focus-' + code, message: original + details.exception.description.slice(head.length) } : null;
}

function mac16Document(text) {
  return expectedMarkdownVisibleDocument(documentCodec.buildParagraphDocumentFromText(text).content);
}

function mac16ReadEditor() {
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  const rows = [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.isConnected && row.getClientRects().length);
  if (!view?.isConnected || !view.getClientRects().length || view.editor?.view.dom !== view || rows.length !== 1) return null;
  const { doc, selection } = view.editor.view.state;
  const offset = position => doc.textBetween(0, position, '\n').length;
  return { sceneId: rows[0].dataset.documentId, doc: view.editor.getJSON(),
    epoch: document.querySelector('#status')?.ordinarySaveDocumentEpoch || 0,
    pending: document.querySelector('#status')?.ordinarySavePending != null,
    save: document.querySelector('[data-save-state]')?.textContent,
    from: offset(selection.from), to: offset(selection.to), anchor: selection.anchor, head: selection.head,
    sameView: !window.__mac16OwnedHistoryView || window.__mac16OwnedHistoryView === view.editor.view,
    widgets: [...view.querySelectorAll('button.manuscript-note-reference')].map(button => ({
      label: button.getAttribute('aria-label'), ordinal: button.dataset.noteNumber,
      offset: offset(view.editor.view.posAtDOM(button.parentNode, Array.from(button.parentNode.childNodes).indexOf(button))),
    })),
    wire: window.__mac16Authoring ?? null,
  };
}

// Read the first widget sample from an already pinned DOM/editor pair. This
// is a snapshot of view state, independent of the Notes request observer.
function mac16ReadOwnedDecoration(sample, expected = null) {
  try {
    const owner = window.__mac16FocusOwner;
    if (!sample || !owner?.view || !owner.editor || !window.__mac16FocusDocument) return { state: 'UNAVAILABLE' };
    const dom = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
    if (window.__mac16FocusDocument !== document || dom !== owner.view || dom?.editor !== owner.editor ||
        owner.editor.view?.dom !== dom || dom.ownerDocument !== document || !dom.isConnected ||
        owner.editor.isDestroyed !== false) return { state: 'FOREIGN' };
    if (!expected) return { state: 'OWNED' };
    const state = owner.editor.view.state;
    const plugins = state?.plugins;
    if (!Array.isArray(plugins)) return { state: 'UNAVAILABLE' };
    const matching = plugins.filter(plugin => typeof plugin.spec?.key?.key === 'string' &&
      /^manuscriptNoteReferences\$(?:[1-9]\d*)?$/u.test(plugin.spec.key.key) && plugin.key === plugin.spec.key.key);
    if (matching.length !== 1) return { state: 'UNAVAILABLE' };
    const [plugin] = matching;
    const decorations = plugin.getState(state);
    if (!decorations || plugin.props.decorations(state) !== decorations || typeof decorations.find !== 'function') {
      return { state: 'UNAVAILABLE' };
    }
    const items = decorations.find();
    if (!Array.isArray(items) || items.length > 16 || items.some(item =>
      typeof item.spec?.key !== 'string' || !Number.isSafeInteger(item.from) || item.from < 0 ||
      item.from !== item.to || item.from > state.doc.content.size)) return { state: 'UNAVAILABLE' };
    const prefix = expected.noteId + ':';
    const suffix = ':1';
    const matches = items.filter(item => item.spec.key.startsWith(prefix) && item.spec.key.endsWith(suffix) &&
      state.doc.textBetween(0, item.from, '\n').length === expected.offset);
    if (matches.length > 1) return { state: 'UNAVAILABLE' };
    const noteHash = matches[0]?.spec.key.slice(prefix.length, -suffix.length) ?? null;
    if (noteHash !== null && !/^[a-f0-9]{64}$/u.test(noteHash)) return { state: 'UNAVAILABLE' };
    return { state: 'OBSERVED', count: items.length, noteHash };
  } catch {
    return { state: 'UNAVAILABLE' };
  }
}

// Only the extra evidence is enriched. The History snapshot must keep its exact
// original shape so that both cancel checks still compare the entire editor.
function mac16WithOwnedDecoration(read, expected, history = false) {
  return '(() => { const sample = ' + read +
    '; const decoration = (' + mac16ReadOwnedDecoration + ')(sample, ' + JSON.stringify(expected) +
    '); try { decoration.sameFocus = window.__mac16FocusOwner?.sameFocus?.(sample) === true; } catch { decoration.sameFocus = false; }' +
    (history ? 'return { editor: sample, decoration };' : 'if (sample) sample.ownedDecoration = decoration; return sample;') + ' })()';
}

function mac16MatchOwnedDecoration(snapshot, observedNoteHash, savedNoteHash) {
  if (snapshot?.state !== 'OBSERVED') return snapshot;
  return { ...snapshot, matchesExpected: savedNoteHash === null ? null : observedNoteHash === savedNoteHash };
}

function mac16PrepareInsertionSelection(browser, readEditor, { before, projectId, sourceText, offset, revision, steps }, ingress) {
  const { document, __mac16FocusOwner: owner, __mac16Authoring: wire } = browser;
  const { view, editor } = owner || {};
  const pm = editor?.view;
  const original = pm?.state.doc;
  const url = browser.location?.href;
  const status = document.querySelector('#status');
  const save = document.querySelector('[data-save-state]');
  const rows = () => [...document.querySelectorAll('.tree__row[data-active-document="true"][aria-current="true"]')]
    .filter(row => row.isConnected && row.getClientRects().length);
  const [row] = rows();
  const publication = wire?.last;
  const ack = wire?.ack;
  const saved = () => wire.ackCount === 0 ? wire.ack === null
    : ack?.dirty === false && ack.saved === revision && ack.latest === revision;
  const current = (saveState = 'saved', check = (_, value) => value) => {
    const active = rows();
    return check('FRAME', browser.document === document && document.defaultView === browser
      && browser.top === browser && browser.location?.href === url)
      && check('FOCUS_OWNER', browser.__mac16FocusDocument === document && browser.__mac16FocusOwner === owner)
      && check('MOUNTED_VIEW', view?.isConnected && view.ownerDocument === document && document.activeElement === view
        && view.getClientRects().length && view.getAttribute('contenteditable') === 'true'
        && document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror') === view)
      && check('LIVE_EDITOR', owner.view === view && owner.editor === editor && view.editor === editor && editor.isDestroyed === false
        && editor.view === pm && pm.dom === view && editor.isEditable && pm.composing === false)
      && check('SCENE', active.length === 1 && active[0] === row && row.dataset.documentId === before.sceneId)
      && check('STATUS_HOST', status?.isConnected && document.querySelector('#status') === status)
      && check('SAVE_EPOCH', status.ordinarySaveDocumentEpoch === before.epoch)
      && check('SAVE_PENDING', status.ordinarySavePending == null)
      && check('SAVE_INDICATOR', save?.isConnected && document.querySelector('[data-save-state]') === save)
      && check('UNSAVED', save.textContent === 'Save: ' + saveState)
      && check('WIRE_PUBLICATION', browser.__mac16Authoring === wire && wire?.last === publication
        && publication?.projectId === projectId && publication.documentId === before.sceneId)
      && check('WIRE_COUNTERS', wire.serial === before.wire?.serial && wire.updates === before.wire?.updates
        && wire.ackCount === before.wire?.ackCount)
      && check('WIRE_ACK', wire.ack === ack && saved());
  };
  const at = (position, utf16, check = (_, value) => value) => {
    const selection = pm.state.selection;
    const native = document.getSelection();
    return check('PM_CARET', selection.empty && selection.anchor === position && selection.head === position)
      && check('DOM_RANGE', native?.rangeCount === 1 && native.isCollapsed)
      && check('DOM_NODES', view.contains(native.anchorNode) && view.contains(native.focusNode))
      && check('DOM_ANCHOR', pm.posAtDOM(native.anchorNode, native.anchorOffset) === position)
      && check('DOM_FOCUS', pm.posAtDOM(native.focusNode, native.focusOffset) === position)
      && check('UTF16', pm.state.doc.textBetween(0, position, '\n').length === utf16);
  };
  if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(before.epoch) || before.epoch <= 0
    || !Number.isSafeInteger(wire?.serial) || wire.serial <= 0 || !Number.isSafeInteger(wire.updates) || wire.updates < 0
    || !Number.isSafeInteger(wire.ackCount) || wire.ackCount < 0 || !current()
    || original.firstChild?.type.name !== 'paragraph' || original.childCount < 2 || original.child(1).type.name !== 'paragraph'
    || original.textBetween(0, original.content.size, '\n') !== sourceText
    || before.from !== before.to || before.anchor !== before.head || !at(before.anchor, before.from)
    || JSON.stringify(readEditor()) !== JSON.stringify(before)) return null;

  const position = original.firstChild.nodeSize + 1;
  if (position !== 20 || !Number.isSafeInteger(offset) || offset <= 0 || offset >= sourceText.length
    || (/[\uD800-\uDBFF]/u.test(sourceText[offset - 1]) && /[\uDC00-\uDFFF]/u.test(sourceText[offset]))
    || new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(sourceText).containing(offset)?.index !== offset
    || original.textBetween(0, position, '\n').length !== offset) return null;
  if (editor.commands.focus(position, { scrollIntoView: false }) !== true) return null;

  // The stock command sets PM selection synchronously. Its queued focus reads the live view.
  const selection = pm.state.selection;
  const read = () => current() && pm.state.doc === original && pm.state.selection === selection && at(position, offset)
    ? structuredClone(readEditor()) : null;
  return new Promise(resolve => browser.requestAnimationFrame(() => {
    let initial;
    try { initial = read(); } catch { /* The mounted snapshot could not be qualified. */ }
    resolve(initial ? ingress(browser, editor, pm, view, current, at, read, initial,
      { doc: original, selection, position, offset }, steps) : null);
  }));
}

function mac16InsertionIngress(browser, editor, pm, view, current, at, read, initial, token, steps) {
  function equalJsonValues(actual, expected) {
    const actualParents = new Set();
    const expectedParents = new Set();
    const comparedObjects = new Set();

    function sameValue(left, right) {
      if (typeof left !== typeof right) return false;
      if (left === null || right === null) return left === right;
      if (typeof left === 'string' || typeof left === 'boolean') return left === right;
      if (typeof left === 'number') return Number.isFinite(left) && Object.is(left, right);
      if (typeof left !== 'object' || actualParents.has(left) || expectedParents.has(right)) return false;

      const array = Array.isArray(left);
      if (array !== Array.isArray(right)) return false;
      for (const value of [left, right]) {
        const prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) return false;
      }

      const leftFields = Object.getOwnPropertyDescriptors(left);
      const rightFields = Object.getOwnPropertyDescriptors(right);
      const keys = Reflect.ownKeys(leftFields);
      if (keys.length !== Reflect.ownKeys(rightFields).length) return false;
      if (array) {
        const length = leftFields.length.value;
        if (length !== rightFields.length.value || keys.length !== length + 1) return false;
        // A JSON array has only the length property and a data field at each index.
        for (let index = 0; index < length; index++) {
          if (!Object.hasOwn(leftFields, index)) return false;
        }
      }

      actualParents.add(left);
      expectedParents.add(right);
      comparedObjects.add(left);
      comparedObjects.add(right);
      try {
        return keys.every(key => {
          if (array && key === 'length') return true;
          if (typeof key !== 'string' || !Object.hasOwn(rightFields, key)) return false;
          const a = leftFields[key], b = rightFields[key];
          return a.enumerable && b.enumerable && Object.hasOwn(a, 'value') && Object.hasOwn(b, 'value')
            && sameValue(a.value, b.value);
        });
      } finally {
        actualParents.delete(left);
        expectedParents.delete(right);
      }
    }

    try {
      if (!sameValue(actual, expected)) return false;
      if (comparedObjects.size === 0) return true;
      // Own data descriptors establish shape. Native cloning rejects proxies and
      // exposes built-in brands even when an object has replaced its prototype.
      return structuredClone([...comparedObjects]).every(value => {
        const prototype = Object.getPrototypeOf(value);
        return prototype === (Array.isArray(value) ? Array.prototype : Object.prototype);
      });
    } catch {
      return false;
    }
  }

  const controller = new AbortController();
  const options = { capture: true, passive: false, signal: controller.signal };
  let index = 0, pending, terminal, samePage = true;
  let listening = false;
  const settle = (status, reason) => {
    if (!terminal) {
      terminal = { status, reason };
      pending?.wake();
    }
    return terminal;
  };
  const release = () => {
    if (!listening) return;
    listening = false;
    controller.abort();
    editor.off('transaction', transaction);
    editor.off('update', updated);
    editor.off('destroy', lost);
  };
  const close = (status, reason) => {
    const result = settle(status, reason);
    release();
    return result;
  };
  // An unrelated event can stop the scenario while its only native request still has an event in flight.
  const rejectUnattributed = reason => pending && !pending.event ? settle('UNKNOWN', reason) : close('UNKNOWN', reason);
  const lost = () => close('UNKNOWN', 'context');
  const moved = () => {
    samePage = false;
    if (!pending) lost();
  };
  const held = (caret, save, check = (_, value) => value) => check('PAGE', samePage) && current(save, check)
    && check('PM_DOC', pm.state.doc === caret.doc)
    && check('PM_SELECTION', pm.state.selection === caret.selection) && at(caret.position, caret.offset, check);
  const knownEvent = (event, step) => event.isTrusted === true
    && (step.kind === 'text'
      ? event.type === 'beforeinput' && event.inputType === 'insertText' && event.data === step.text
      : event.type === 'keydown' && event.key === 'Enter' && event.code === 'Enter' && event.keyCode === 13
        && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey);
  function capture(event) {
    if (!pending) {
      close('UNKNOWN', 'unarmed-event');
      return;
    }
    // Attribution also requires the isolated single sender, one armed operation, and its original DOM path.
    if (!knownEvent(event, pending.step) || !event.composedPath().includes(view)) {
      rejectUnattributed('foreign-event');
      return;
    }
    if (pending.event) {
      if (!terminal) close('UNKNOWN', 'duplicate-event');
      return;
    }
    pending.event = event;
    if (event.defaultPrevented || !event.cancelable || event.isComposing || pm.composing) {
      close('UNKNOWN', 'event-admission');
      return;
    }
    if (terminal) {
      event.preventDefault();
      return;
    }
    let valid = false;
    try { valid = held(token, index === 0 ? 'saved' : 'unsaved'); } catch { /* The owned token failed qualification. */ }
    if (!valid) {
      event.preventDefault();
      close(event.defaultPrevented ? 'REFUSED' : 'UNKNOWN', 'stale-caret');
      return;
    }
  }
  function transaction({ transaction: change, appendedTransactions }) {
    if (terminal || !change.docChanged && !appendedTransactions?.some(item => item.docChanged)) return;
    if (!pending?.event) {
      rejectUnattributed('unbound-edit');
      return;
    }
    if (pending.effect || pending.event.defaultPrevented && pending.step.kind === 'text'
      || pending.step.kind === 'enter' && pending.event.eventPhase === 0
      || change.before !== token.doc || !change.docChanged || appendedTransactions?.some(item => item.docChanged)) {
      close('UNKNOWN', 'unbound-edit');
      return;
    }
    pending.effect = { change, doc: pm.state.doc, selection: pm.state.selection };
  }
  function updated({ transaction: change }) {
    if (terminal) return;
    if (!pending?.effect || pending.effect.change !== change || pending.updated) {
      rejectUnattributed('unbound-update');
      return;
    }
    pending.updated = true;
    pending.wake();
  }
  function listen() {
    listening = true;
    browser.addEventListener('beforeinput', capture, options);
    browser.addEventListener('keydown', capture, options);
    browser.addEventListener('pagehide', lost, options);
    browser.addEventListener('hashchange', moved, options);
    browser.addEventListener('popstate', moved, options);
    editor.on('transaction', transaction);
    editor.on('update', updated);
    editor.on('destroy', lost);
  }
  return async (action, part) => {
    if (action === 'close') return close('UNKNOWN', 'closed');
    const attempt = action === 'finish' && index === part ? pending : undefined;
    const finish = result => attempt ? { ...result, observed: {
      part, event: Boolean(attempt.event), transaction: Boolean(attempt.effect), update: attempt.updated === true,
    } } : result;
    if (terminal) {
      if (action === 'finish') release();
      return finish(terminal);
    }
    if (index !== part || !steps[index]) return close('UNKNOWN', 'phase');
    if (action === 'arm' && !pending) {
      if (!held(token, index === 0 ? 'saved' : 'unsaved')) return close('REFUSED', 'stale-caret');
      const mounted = index === 0 ? read() : undefined;
      if (index === 0 && !mounted) return close('REFUSED', 'stale-caret');
      if (!listening) listen();
      const { promise, resolve: wake } = Promise.withResolvers();
      pending = { step: steps[index], promise, wake };
      return { status: 'ARMED', ...(mounted ? { initial, current: mounted } : {}) };
    }
    if (action !== 'finish' || !pending || pending.finishing) return finish(close('UNKNOWN', 'phase'));
    if (!pending.event) return finish(close('UNKNOWN', 'missing-event'));
    if (pending.step.kind === 'text' && pending.event.defaultPrevented) return finish(close('UNKNOWN', 'event-admission'));
    pending.finishing = true;
    const { step, promise } = pending;
    await promise;
    if (terminal) return finish(terminal);
    const { doc, selection } = pending.effect;
    const next = { doc, selection, position: step.position, offset: step.offset };
    const passed = [];
    let firstFalse;
    const check = (predicate, value) => {
      if (value) passed.push(predicate);
      else firstFalse = predicate;
      return value;
    };
    if (!held(next, 'unsaved', check)
      || !check('EDITOR_JSON', equalJsonValues(editor.getJSON(), step.doc))) {
      return { ...finish(close('UNKNOWN', 'edit-result')), postUpdate: { part, firstFalse, passed } };
    }
    token = next;
    pending = undefined;
    index += 1;
    return finish(index === steps.length ? close('ACCEPTED', 'complete') : { status: 'ACCEPTED' });
  };
}

const mac16InsertionReasons = ['context', 'unarmed-event', 'foreign-event', 'duplicate-event', 'event-admission',
  'stale-caret', 'unbound-edit', 'unbound-update', 'closed', 'phase', 'missing-event', 'edit-result'];

const mac16PostUpdateOrder = ['PAGE', 'FRAME', 'FOCUS_OWNER', 'MOUNTED_VIEW', 'LIVE_EDITOR', 'SCENE',
  'STATUS_HOST', 'SAVE_EPOCH', 'SAVE_PENDING', 'SAVE_INDICATOR', 'UNSAVED', 'WIRE_PUBLICATION', 'WIRE_COUNTERS',
  'WIRE_ACK', 'PM_DOC', 'PM_SELECTION', 'PM_CARET', 'DOM_RANGE', 'DOM_NODES', 'DOM_ANCHOR', 'DOM_FOCUS',
  'UTF16', 'EDITOR_JSON'];

function mac16PostUpdateWitness(value, part) {
  if (value === undefined) return { state: 'UNAVAILABLE' };
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3
    || !['part', 'firstFalse', 'passed'].every(key => Object.hasOwn(value, key)) || value.part !== part) {
    return { state: 'UNKNOWN' };
  }
  const { firstFalse, passed } = value;
  const index = mac16PostUpdateOrder.indexOf(firstFalse);
  if (index < 0 || !Array.isArray(passed) || passed.length !== index || Object.keys(passed).length !== index
    || !mac16PostUpdateOrder.slice(0, index).every((predicate, i) => Object.hasOwn(passed, i) && passed[i] === predicate)) {
    return { state: 'UNKNOWN' };
  }
  return { state: 'FIRST_FALSE', firstFalse, passed: mac16PostUpdateOrder.slice(0, index),
    remaining: index + 1 === mac16PostUpdateOrder.length ? 'NONE' : 'NOT_EVALUATED' };
}

function mac16InsertionRefusal(result, phase) {
  const status = result?.status === 'REFUSED' ? 'REFUSED' : 'UNKNOWN';
  const reason = mac16InsertionReasons.includes(result?.reason) ? result.reason : 'transport';
  return Object.assign(new Error('MAC-16 insertion ' + status + ' at ' + phase + ': ' + reason),
    { code: 'MAC16_INSERTION_' + status });
}

function mac16ObserveFinishReply({ details, type, value }, part, link) {
  if (details) {
    if (Number.isSafeInteger(details.exceptionId) && details.exceptionId >= 0
      && Number.isSafeInteger(details.lineNumber) && details.lineNumber >= 0
      && Number.isSafeInteger(details.columnNumber) && details.columnNumber >= 0
      && typeof details.text === 'string') link.reply = 'RENDERER_EXCEPTION';
    return;
  }
  if (type !== 'object' || !value || typeof value !== 'object' || Array.isArray(value)) return;
  const { status, reason, observed } = value;
  const hasPostUpdate = Object.hasOwn(value, 'postUpdate');
  if (!['REFUSED', 'UNKNOWN', 'ACCEPTED'].includes(status) || !observed || observed.part !== part
    || !Object.hasOwn(value, 'status') || !Object.hasOwn(value, 'observed')
    || Object.keys(value).length !== (Object.hasOwn(value, 'reason') ? 3 : 2) + Number(hasPostUpdate)
    || typeof observed !== 'object' || Array.isArray(observed) || Object.keys(observed).length !== 4
    || !['part', 'event', 'transaction', 'update'].every(key => Object.hasOwn(observed, key))
    || ![observed.event, observed.transaction, observed.update].every(item => typeof item === 'boolean')
    || (observed.update && !observed.transaction) || (observed.transaction && !observed.event)) return;
  if (status === 'ACCEPTED' ? !observed.update || reason !== (part === 1 ? 'complete' : undefined)
    : !mac16InsertionReasons.includes(reason)) return;
  if ((status === 'REFUSED' && (reason !== 'stale-caret' || !observed.event || observed.transaction))
    || (reason === 'missing-event' && observed.event)
    || (reason === 'edit-result' && !observed.update)) return;
  link.reply = 'RENDERER_RESULT';
  link.rendererStatus = status;
  link.rendererReason = reason ?? null;
  link.eventLinked = observed.event;
  link.transactionLinked = observed.transaction;
  link.updateLinked = observed.update;
  link.postUpdate = reason === 'edit-result' ? mac16PostUpdateWitness(value.postUpdate, part)
    : { state: hasPostUpdate ? 'UNKNOWN' : status === 'ACCEPTED' ? 'PASSED' : 'NOT_EVALUATED' };
}

function mac16FinishLink(link) {
  const { part, inputAcknowledged, reply, rendererStatus, rendererReason,
    eventLinked, transactionLinked, updateLinked, hostFrame, postUpdate = { state: 'UNAVAILABLE' } } = link;
  const lastProven = updateLinked === true ? 'RENDERER_UPDATE'
    : transactionLinked === true ? 'RENDERER_TRANSACTION'
      : eventLinked === true ? 'RENDERER_EVENT'
        : reply === 'RENDERER_RESULT' ? 'RENDERER_FINISH'
          : inputAcknowledged ? 'INPUT_TRANSPORT' : 'NONE';
  return { part, inputAcknowledged, reply, rendererStatus, rendererReason,
    eventLinked, transactionLinked, updateLinked, hostFrame, lastProven, postUpdate };
}

async function mac16InsertAtQualifiedCaret({ send }, sameFrame, frameCurrent, evidence, trace, proveSource) {
  const { before, offset, steps } = evidence;
  await sameFrame();
  if (!frameCurrent()) throw mac16InsertionRefusal(null, 'frame');
  trace.at('caret-stock-focus');
  let reply;
  try {
    reply = await send('Runtime.evaluate', {
      expression: '(' + mac16PrepareInsertionSelection + ')(window, ' + mac16ReadEditor + ', ' + JSON.stringify(evidence)
        + ', ' + mac16InsertionIngress + ')',
      awaitPromise: true, returnByValue: false,
    });
  } catch {
    throw mac16InsertionRefusal(null, 'prepare');
  }
  const { type, objectId } = reply?.result ?? {};
  if (reply?.exceptionDetails || type !== 'function' || typeof objectId !== 'string' || !objectId) {
    throw mac16InsertionRefusal(null, 'prepare');
  }
  const command = async (action, part, link) => {
    let response;
    try {
      response = await send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: 'function (action, part) { return this(action, part); }',
        arguments: [{ value: action }, { value: part }], returnByValue: true, awaitPromise: true,
      });
    } catch {
      throw mac16InsertionRefusal(null, action);
    }
    const details = response?.exceptionDetails;
    const result = details ? undefined : response?.result;
    const value = result?.value;
    if (link) {
      try { mac16ObserveFinishReply({ details, type: result?.type, value }, part, link); }
      catch { /* Evidence cannot change the reply's outcome. */ }
    }
    if (details) throw mac16InsertionRefusal(null, action);
    return value;
  };
  let completed = false;
  try {
    trace.at('caret-physical-source');
    await proveSource();
    await sameFrame();
    for (const [part, step] of steps.entries()) {
      if (!frameCurrent()) throw mac16InsertionRefusal(null, 'frame');
      trace.at('caret-input-arm-' + step.kind);
      const arm = await command('arm', part);
      if (!frameCurrent() || arm?.status !== 'ARMED') throw mac16InsertionRefusal(frameCurrent() ? arm : null, 'arm');
      if (part === 0) {
        const { initial, current } = arm;
        const expected = { ...before, from: offset, to: offset, anchor: 20, head: 20 };
        assert.deepEqual(initial, expected, 'MAC-16 exact insertion selection with unchanged authoring state');
        assert.deepEqual(current, expected, 'MAC-16 exact selection before ordinary input');
        receipt('mac16-history-caret', { expectedOffset: offset, expectedPosition: 20,
          from: current.from, to: current.to, anchor: current.anchor, head: current.head,
          sameScene: current.sceneId === before.sceneId, sameEpoch: current.epoch === before.epoch });
      }
      trace.at('caret-native-dispatch-' + step.kind);
      const link = {
        part: part === 0 ? 'TEXT' : 'ENTER', inputAcknowledged: false, reply: 'UNKNOWN', hostFrame: 'UNKNOWN',
        rendererStatus: 'UNKNOWN', rendererReason: null, eventLinked: null, transactionLinked: null, updateLinked: null,
      };
      try {
        if (step.kind === 'text') await send('Input.insertText', { text: step.text });
        else await markdownKey(send, 'Enter', 'Enter', 13);
        link.inputAcknowledged = true;
        trace.at('caret-native-accept-' + step.kind);
        const result = await command('finish', part, link);
        const current = frameCurrent();
        link.hostFrame = current === true ? 'CURRENT' : current === false ? 'INVALID' : 'UNKNOWN';
        if (!current || result?.status !== 'ACCEPTED') throw mac16InsertionRefusal(frameCurrent() ? result : null, 'finish');
      } catch (error) {
        try { trace.finishLink?.(mac16FinishLink(link)); } catch { /* Preserve the original failure. */ }
        if (['MAC16_INSERTION_REFUSED', 'MAC16_INSERTION_UNKNOWN'].includes(error?.code)) throw error;
        throw mac16InsertionRefusal(null, 'native reply');
      }
    }
    completed = true;
  } finally {
    try {
      if (!completed) await command('close', 0);
    } catch { /* The owned renderer may have exited. */ }
    try {
      await send('Runtime.releaseObject', { objectId });
    } catch (error) {
      if (completed) throw error;
    }
  }
}

function mac16ObserveAuthoring() {
  const state = { serial: 0, ackCount: 0, updates: 0, last: null, ack: null };
  window.__mac16Authoring = state;
  window.electronAPI.onEditorSetText(({ projectId, documentId, content }) => {
    state.serial += 1;
    state.last = { projectId, documentId, content };
  });
  window.electronAPI.onSetDirty(({ state: dirty, ack }) => {
    if (ack?.kind === 'SAVED') {
      state.ackCount += 1;
      state.ack = { dirty, saved: ack.savedGeneration, latest: ack.latestEditGeneration };
    }
  });
  return true;
}

function mac16BindHistoryView() {
  const view = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror');
  if (!view?.editor || window.__mac16OwnedHistoryView || !window.__mac16Authoring) return false;
  window.__mac16OwnedHistoryView = view.editor.view;
  view.editor.on('update', () => { window.__mac16Authoring.updates += 1; });
  return true;
}

function mac16ReadHistory() {
  const rail = document.querySelector('[data-right-panel-history]:not([hidden]) [data-scene-history-host]');
  if (!rail?.getClientRects().length || document.querySelector('[data-right-tab="history"]')?.getAttribute('aria-selected') !== 'true') return null;
  return { state: rail.dataset.sceneHistoryState,
    selected: [...rail.querySelectorAll('[data-scene-history-snapshot][aria-pressed="true"]')].map(button => button.dataset.sceneHistorySnapshot),
    removed: rail.querySelector('.right-rail-history-diff-block--removed')?.textContent,
    inserted: rail.querySelector('.right-rail-history-diff-block--inserted')?.textContent,
    delta: rail.querySelector('.right-rail-history-delta')?.textContent,
    undo: Boolean(rail.querySelector('[data-scene-history-restore-undo]')?.getClientRects().length),
  };
}

function mac16KnownScene(bytes, text) {
  const actual = bytes.toString('utf8');
  const doc = mac16Document(text);
  const known = [false, true].map(metaEnabled => documentCodec.composeObservablePayload({ doc, metaEnabled }));
  assert.ok(known.includes(actual), 'expected exact stock V2 bytes of the synthetic scene');
  return actual;
}

function mac16Diff(archive, current, picked) {
  assert.ok(/^recovery-snapshot-\d{13}$/u.test(picked));
  // This fixture changes the V2 length header inside the first 160 characters.
  // Both changed previews in the stock archive-to-current view span the full envelope.
  assert.equal(archive.startsWith('[meta]'), current.startsWith('[meta]'));
  return { state: 'ready', selected: [picked], removed: archive, inserted: current, delta: '+22 слов', undo: false };
}

function mac16Note(notes, id, leaf, body, text, offset, expected, trace) {
  const entries = notes.filter(note => note.id === id);
  trace?.at('note-entry-cardinality');
  assert.equal(entries.length, 1);
  const [note] = entries;
  const { manuscript } = note;
  const reference = manuscript?.reference;
  trace?.at('note-type');
  assert.ok(!note.deleted && manuscript?.kind === 'footnote');
  trace?.at('note-reference-body');
  assert.equal(documentCodec.deriveVisibleTextFromDocument(manuscript.body), body);
  trace?.at('note-reference-source');
  assert.deepEqual([reference?.sceneId, reference?.offsetUtf16, reference?.sourceTextSha256, reference?.affinity],
    [leaf, offset, sha256(text), 'after']);
  trace?.at('note-retained-values');
  if (expected) assert.deepEqual(note, { ...expected, manuscript: { ...expected.manuscript,
    reference: { ...expected.manuscript.reference, offsetUtf16: offset, sourceTextSha256: sha256(text) } } });
  return note;
}

function mac16Notes(book, projectId, allowMissing = false, trace) {
  try {
    trace?.at('notes-physical-read');
    const file = markdownFile(join(book, 'notes.craftsman.json'));
    trace?.at('notes-document-decode');
    const document = JSON.parse(file.bytes);
    trace?.at('notes-document-owner');
    assert.ok(document.projectId === projectId && Array.isArray(document.notes));
    return document;
  } catch (error) {
    if (allowMissing && error?.code === 'ENOENT') return buildEmptyNotesDocument(projectId);
    throw error;
  }
}

function mac16Scene(book, projectId, nodeId, trace) {
  trace?.at('scene-manifest-binding');
  const { nodes, manifestPath } = mac14Book(book, projectId);
  const binding = nodes[nodeId];
  trace?.at('scene-role-kind');
  assert.deepEqual([binding?.kind, binding?.present], ['scene', true]);
  trace?.at('scene-role-key');
  assert.match(binding.bindingKey, /^file:roman\/[^\r\n]+\.txt$/u);
  const leaf = binding.bindingKey.slice(5);
  const file = resolve(book, leaf);
  trace?.at('scene-role-relative');
  assert.equal(relative(book, file), leaf);
  trace?.at('scene-role-owned');
  assert.ok(isWithin(book, file));
  return { file, leaf, manifestPath };
}

function mac16SnapshotPaths(scenePath) {
  const start = '.' + basename(scenePath) + '.bak.';
  return readdirSync(dirname(scenePath)).filter(name => name.startsWith(start)).sort().map(name => {
    assert.match(name.slice(start.length), /^\d{13}$/u);
    const file = join(dirname(scenePath), name);
    return { file, id: 'recovery-snapshot-' + name.slice(start.length), ...markdownFile(file) };
  });
}

function mac16AddedSnapshot(before, scenePath, content) {
  const prior = new Map(before.map(snapshot => [snapshot.id, snapshot]));
  const after = mac16SnapshotPaths(scenePath);
  const extra = after.filter(snapshot => !prior.has(snapshot.id));
  assert.equal(extra.length, 1, 'expected exactly one newly owned History snapshot');
  assert.deepEqual(after.filter(snapshot => prior.has(snapshot.id)).map(snapshot => snapshot.proof),
    before.map(snapshot => snapshot.proof), 'existing History snapshot changed');
  assert.deepEqual(extra[0].bytes, content);
  return extra[0];
}

function mac16AssertManifest(before, after) {
  // The text change refreshes the timestamp of this fixture's existing free-edit
  // invalidation. The author manifest must otherwise match.
  const { updatedAtUtc: beforeTime, ...previous } = before.proDataInvalidation;
  const { updatedAtUtc: afterTime, ...current } = after.proDataInvalidation;
  for (const time of [beforeTime, afterTime]) {
    assert.ok(typeof time === 'string' && new Date(time).toISOString() === time);
  }
  assert.ok(afterTime >= beforeTime);
  assert.deepEqual({ ...after, proDataInvalidation: current }, { ...before, proDataInvalidation: previous });
}

function mac16AssertOwnedWrite(before, after, keyFiles, backup, documents, trace) {
  assert.deepEqual([after.scenePath, after.manifestPath, after.continuity],
    [before.scenePath, before.manifestPath, before.continuity]);
  const names = Object.keys(after.proof).filter(name => !Object.hasOwn(before.proof, name));
  const relativeBackup = relative(documents, backup.file);
  assert.equal(dirname(backup.file), dirname(before.scenePath));
  const backupParent = relative(documents, dirname(backup.file));
  assert.ok(Object.hasOwn(before.proof, backupParent) && !Object.hasOwn(before.proof[backupParent], 'sha256'));
  assert.deepEqual(names, [relativeBackup]);
  assert.deepEqual(after.proof[relativeBackup], backup.proof);
  const allowed = new Set(keyFiles.map(file => relative(documents, file)));
  const parents = new Set([...keyFiles, backup.file].map(file => relative(documents, dirname(file))));
  for (const [name, value] of Object.entries(before.proof)) {
    const next = after.proof[name];
    assert.ok(next, 'protected role disappeared');
    if (allowed.has(name)) {
      assert.ok(typeof next.sha256 === 'string');
      assert.deepEqual([next.mode, next.uid, next.gid, next.nlink], [value.mode, value.uid, value.gid, value.nlink]);
    } else if (parents.has(name) && !Object.hasOwn(value, 'sha256')) {
      const { mtimeNs: _beforeMtime, ctimeNs: _beforeCtime, ...prior } = value;
      const { mtimeNs: _afterMtime, ctimeNs: _afterCtime, ...current } = next;
      if (name === backupParent) {
        // APFS counts the new checkpoint file as one entry in this directory's nlink.
        trace?.at('version-backup-parent-link-count');
        prior.nlink = String(BigInt(prior.nlink) + 1n);
        assert.equal(current.nlink, prior.nlink);
        trace?.at('version-write-scope');
      }
      assert.deepEqual(current, prior);
    } else {
      assert.deepEqual(next, value, 'unrelated author role changed');
    }
  }
}

function mac16Confirmations(trace) {
  const messages = [
    { accept: false, message: 'Восстановить выбранный снимок? Изменение: -22 слов. Перед восстановлением будет создан новый checkpoint.' },
    { accept: true, message: 'Восстановить выбранный снимок? Изменение: -22 слов. Перед восстановлением будет создан новый checkpoint.' },
    { accept: true, message: 'Отменить последнее восстановление и вернуть текст, который был перед ним?' },
  ];
  let index = 0, active, protocolFailure;
  const finishedIds = new Set();
  return {
    observe(event) {
      try {
        if (active) return active.observe(event);
        assert.ok(!['Page.javascriptDialogOpening', 'Page.javascriptDialogClosed'].includes(event.method), 'unarmed History confirm');
      } catch (error) {
        protocolFailure ||= error;
        throw error;
      }
    },
    async answer(driver, cdp, rendererPath, frame, selected, deadline, checkOpening) {
      trace?.at('confirm-sequence');
      assert.ok(!active && messages[index], 'History confirm sequence exhausted');
      assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
      trace?.at('confirm-budget');
      const end = performance.now() + workTimeout(deadline, 10000);
      active = observeMarkdownConfirm(undefined, messages[index]);
      trace?.at('confirm-bind');
      active.bind(frame);
      trace?.at('confirm-arm');
      active.arm(end);
      trace?.at('confirm-opening-click');
      const opening = until(() => active.opening(), 'History confirm opening', workTimeout(end, 10000));
      const clicked = driver.click(selected);
      await Promise.race([opening, clicked.then(() => opening)]);
      trace?.at('confirm-opening-unchanged');
      await checkOpening?.();
      trace?.at('confirm-answer');
      const answered = driver.send('Page.handleJavaScriptDialog', active.request(), workTimeout(end, 10000));
      trace?.at('confirm-return-close');
      const [reply] = await Promise.all([
        answered, until(() => active.closed(), 'History confirm close', workTimeout(end, 10000)), clicked,
      ]);
      trace?.at('confirm-finish');
      active.finish(reply);
      trace?.at('confirm-reply-reused');
      assert.ok(!finishedIds.has(reply.id), 'History confirm reply reused');
      finishedIds.add(reply.id);
      index += 1;
      active = undefined;
      assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath), frame);
    },
    complete() {
      if (protocolFailure) throw protocolFailure;
      assert.ok(index === messages.length && !active && finishedIds.size === messages.length);
    },
  };
}

function mac16FocusFrameWitness() {
  let focusOwner, focusFrame, focusGeneration = {}, focusBlocked = false;
  const focusLoading = new Set();

  function observe({ method, sessionId, params }) {
    if (!focusOwner || focusBlocked) return;
    if (method === 'Target.detachedFromTarget' && (params?.sessionId === focusOwner.sessionId || params?.targetId === focusOwner.targetId)
      || ['Target.targetDestroyed', 'Target.targetCrashed'].includes(method) && params?.targetId === focusOwner.targetId
      || method === 'Target.attachedToTarget' && params?.targetInfo?.targetId === focusOwner.targetId
        && params.sessionId !== focusOwner.sessionId) {
      focusBlocked = true;
      return;
    }
    if (method === 'Target.targetInfoChanged' && params?.targetInfo?.targetId === focusOwner.targetId) {
      const info = params.targetInfo;
      if (info.type !== 'page' || info.attached !== true || (focusFrame && info.url !== focusFrame.url)) focusBlocked = true;
      return;
    }
    if (!['Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.frameNavigated',
      'Page.navigatedWithinDocument', 'Page.frameDetached'].includes(method)
      || (sessionId != null && sessionId !== focusOwner.sessionId)) return;
    const id = params?.frame?.id ?? params?.frameId;
    if (sessionId !== focusOwner.sessionId || typeof id !== 'string' || !id) {
      focusBlocked = true;
      return;
    }
    if (focusFrame && id !== focusFrame.frameId) {
      if (method === 'Page.frameNavigated' && !params.frame?.parentId) focusBlocked = true;
      return;
    }
    focusGeneration = {};
    if (focusFrame && ['Page.frameNavigated', 'Page.navigatedWithinDocument', 'Page.frameDetached'].includes(method)) {
      focusBlocked = true;
    } else if (method === 'Page.frameStartedLoading') {
      focusLoading.add(id);
      if (focusLoading.size > 16) focusBlocked = true;
    } else if (method === 'Page.frameStoppedLoading' || method === 'Page.frameDetached') {
      focusLoading.delete(id);
    }
  }
  return {
    begin(driver) {
      focusOwner = { sessionId: driver.sessionId, targetId: driver.targetId };
    },
    observe,
    focusToken(candidate) {
      if (!focusFrame && focusOwner && candidate?.targetId === focusOwner.targetId && candidate.sessionId === focusOwner.sessionId
        && candidate.frameId && candidate.loaderId && candidate.url) focusFrame = candidate;
      return !focusBlocked && candidate && focusFrame === candidate && !focusLoading.has(candidate.frameId) ? focusGeneration : null;
    },
    focusCurrent(candidate, token) {
      return !!token && !focusBlocked && focusFrame === candidate && focusGeneration === token
        && !focusLoading.has(candidate.frameId);
    },
  };
}

function mac16FirstFailure() {
  let phaseName = 'package', checkpoint = 'preflight', operand, finishLink, emitted = false;
  function reset(next) {
    checkpoint = next;
    operand = undefined;
    finishLink = undefined;
  }
  return {
    phase(name) { phaseName = name; reset('startup'); },
    checkpoint: reset,
    at(check) { operand = check; },
    finishLink(link) { finishLink = link; },
    test(check, value) { if (!value) operand = check; return value; },
    fail(error, code) {
      if (emitted) return;
      emitted = true;
      try {
        const failure = error?.code === 'ERR_ASSERTION' ? 'assertion' : 'exception';
        const checkpointStatusFailure = phaseName === 'warm' && checkpoint === 'checkpoint-setup'
          && operand === 'checkpoint-status' && failure === 'exception'
          && (code === 'CHECKPOINT_STATUS_DEADLINE' || code === 'CHECKPOINT_STATUS_READ_REJECTED');
        receipt('mac16-history-first-failure', { phaseName, checkpoint, failure,
          ...(operand ? { operand } : {}), ...(finishLink ? { finishLink } : {}),
          ...(checkpointStatusFailure ? { code } : {}) });
      } catch {
        // A failure in the diagnostic cannot replace the original error.
      }
    },
  };
}

function mac16FirstNotesBinding(bytes) {
  const source = bytes.toString('utf8');
  if (!Buffer.from(source).equals(bytes)) return { failure: 'notes-binding-invalid-utf8' };
  const identifier = '[A-Za-z_$][\\w$]*';
  const id = '(' + identifier + ')';
  const literal = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  class BindingError extends Error {
    constructor(reason) { super('notes-binding-' + reason); }
  }
  function one(input, pattern, stage) {
    const matches = input.matchAll(pattern);
    const first = matches.next();
    if (first.done) throw new BindingError('missing-' + stage);
    if (!matches.next().done) throw new BindingError('ambiguous-' + stage);
    return first.value;
  }
  // These emitted bodies use strings and template interpolations but no
  // slash tokens. Refuse an unfamiliar shape inside a candidate body.
  function body(start, stage) {
    const limit = Math.min(start + 16 * 1024, source.length);
    function close(at, delimiter, depth) {
      if (depth > 32) throw new BindingError('unsupported-' + stage);
      for (let i = at; i < limit; i += 1) {
        const char = source[i];
        if (char === delimiter) return i;
        if (delimiter === '}') {
          if (char === '/') break;
          if (char === '{' || char === '"' || char === "'" || char === '`') {
            i = close(i + 1, char === '{' ? '}' : char, depth + 1);
          }
        } else if (char === '\\') i += 1;
        else if (delimiter === '`' && char === '$' && source[i + 1] === '{') i = close(i + 2, '}', depth + 1);
      }
      throw new BindingError('unsupported-' + stage);
    }
    return source.slice(start, close(start, '}', 0));
  }
  const pattern = (value) => new RegExp(value, 'gu');
  function point(index) {
    const before = source.slice(0, index);
    const lines = before.split(/\r\n|[\n\r\u2028\u2029]/u);
    return { lineNumber: lines.length - 1, columnNumber: lines.at(-1).length };
  }
  try {
    const chain = one(source, pattern('async function ' + id + '\\(' + id + ',' + id +
      '\\)\\{if\\(!' + identifier + '\\|\\|!' + id + '\\|\\|!' + id +
      '\\)return;let ' + id + '=\\+\\+' + id + ',' + id + '=\\4,' + id + '=\\5,' +
      id + '=' + id + ',' + id + '=' + id + ',' + id + '=' + identifier + '\\(\\2\\),' + id + '=await ' + id +
      '\\(' + id + ',\\{projectId:\\8\\}\\);\\6!==\\7\\|\\|\\8!==\\4\\|\\|\\9!==\\5\\|\\|' +
      '\\10!==\\11\\|\\|\\12!==\\13\\|\\|' + identifier + '\\(\\14,\\3,\\15\\)&&' + id +
      '\\(\\15!=null&&\\15\\.ok&&\\15\\.projectId===\\8\\?\\15:null\\)\\}'), 'chain');
    const [, refresh, , , project, scene, request, latest, queryProject, queryScene,
      queryGeneration, generation, queryPublication, publication, , response, bridge, query] = chain;
    const bridgeSignature = one(source, pattern('async function ' + literal(bridge) + '\\(' + id + ',' + id + '=\\{\\}\\)\\{'), 'bridge');
    const bridgeStart = bridgeSignature.index + bridgeSignature[0].length;
    const bridgeCall = one(body(bridgeStart, 'bridge'),
      pattern('window\\.electronAPI\\.invokeWorkspaceQueryBridge\\(\\{queryId:' + literal(bridgeSignature[1]) +
        ',payload:' + literal(bridgeSignature[2]) + '\\}\\)'), 'bridge-call');
    const [, catalog] = one(source, pattern('[,;]\\s*' + literal(query) + '=' + id + '\\.PROJECT_NOTES(?=[,;])'), 'query-alias');
    const [, imported] = one(source, pattern('\\{WORKSPACE_QUERY_IDS:' + literal(catalog) + '(?:,[^{}]+)?\\}=' + id + '\\.default'), 'catalog-import');
    const [, module] = one(source, pattern('var ' + literal(imported) + '=' + identifier + '\\(' + id + '\\(\\)\\);'), 'catalog-module');
    const moduleStart = one(source, pattern('var ' + literal(module) + '=' + identifier + '\\(\\(' + id + ',' + id + '\\)=>\\{'), 'catalog-definition');
    const catalogBody = body(moduleStart.index + moduleStart[0].length, 'catalog-definition');
    const [, table] = one(catalogBody, pattern(literal(moduleStart[2]) + '\\.exports=Object\\.freeze\\(\\{WORKSPACE_QUERY_IDS:' + id + '[,}]'), 'catalog-export');
    const notes = one(catalogBody, pattern('var ' + literal(table) + '=Object\\.freeze\\(\\{([^{}]*)\\}\\)'), 'catalog-table');
    one(notes[1], /(?:^|,)PROJECT_NOTES:"query\.projectNotes"(?=,|$)/gu, 'project-notes');

    const callback = one(source, pattern('window\\.electronAPI\\.onSetDirty\\(' + id + '=>\\{'), 'ack-handler');
    const callbackStart = callback.index + callback[0].length;
    const callbackBody = body(callbackStart, 'ack-handler');
    const call = one(callbackBody, pattern(id + '\\|\\|' + literal(refresh) + '\\(' + literal(callback[1]) + '\\)'), 'ack-call');
    const dirty = call[1], message = callback[1];
    const guard = one(callbackBody, pattern('let ' + id + '=' + literal(message) +
      '\\.ack;if\\(\\1&&\\1\\.kind==="SAVED"\\)\\{[^{}]{0,150}\\1\\.savedGeneration===' + id + '\\)\\{'), 'saved-ack');
    if (generation !== guard[2] || new Set([project, scene, latest, generation, publication,
      request, queryProject, queryScene, queryGeneration, queryPublication, response]).size !== 11) {
      throw new BindingError('version-owner');
    }
    // Bind the publication counter to the editor's incoming text and selection guard.
    one(source, pattern('let ' + id + '=\\+\\+' + literal(publication) + ';if\\(' + identifier +
      '\\)\\{let ' + id + '=' + literal(project) + ',' + id + '=' + literal(scene) + ',' + id + '=' + literal(generation) +
      ';requestAnimationFrame\\(\\(\\)=>\\{\\1!==' + literal(publication) + '\\|\\|\\2!==' + literal(project) +
      '\\|\\|\\3!==' + literal(scene) + '\\|\\|\\4!==' + literal(generation) + '\\|\\|'), 'text-publication');
    const savedBody = body(callbackStart + guard.index + guard[0].length, 'saved-generation');
    if (guard.index + guard[0].length + savedBody.length >= call.index ||
        !pattern('(?:[;,])' + literal(dirty) + '=!1(?=[,;])').test(savedBody)) throw new BindingError('missing-clean-ack');


    // A qualified ACK and a later equal counter can rule out a missing console
    // event. Refuse aliases, resets, or extra uses of the extracted counter.
    const uses = [...source.matchAll(pattern('(?<![\\w$])' + literal(latest) + '(?![\\w$])'))];
    const initial = one(source, pattern('[,;]\\s*' + literal(latest) + '=0(?=[,;])'), 'counter-initial');
    const chainUses = uses.filter(use => use.index >= chain.index && use.index < chain.index + chain[0].length);
    const initializer = uses.find(use => use.index > initial.index && use.index < initial.index + initial[0].length);
    if (!initializer || chainUses.length !== 2 || initial.index >= chain.index) {
      throw new BindingError('counter-writes');
    }
    if (uses.length !== 3) {
      // A minified name can also occur in literal text. U+0001 cannot be part
      // of a JS identifier. Parse only, never run the source or use probe offsets.
      const required = new Set([initializer.index, ...chainUses.map(use => use.index)]);
      const refuse = () => { throw new BindingError('counter-writes'); };
      if (required.size !== 3 || bytes.length > 8 * 1024 * 1024) refuse();
      const mask = '\u0001'.repeat(latest.length);
      const extras = uses.filter(use => !required.has(use.index));
      const parts = [];
      let cursor = 0;
      for (const use of extras) {
        parts.push(source.slice(cursor, use.index), mask);
        cursor = use.index + latest.length;
      }
      parts.push(source.slice(cursor));
      try {
        new Script(source);
        new Script(parts.join(''));
      } catch {
        refuse();
      }
      // A quoted imitation of the initializer or refresh must not be used
      // as one of the three mandatory code occurrences.
      for (const index of required) {
        try {
          new Script(source.slice(0, index) + mask + source.slice(index + latest.length));
        } catch (error) {
          if (error instanceof SyntaxError) continue;
        }
        refuse();
      }
    }
    const callsite = one(chain[0], pattern(literal(bridge + '(' + query + ',{projectId:' + queryProject + '})')), 'position');
    const freshness = one(chain[0], pattern(literal(';' + request + '!==' + latest + '||' +
      queryProject + '!==' + project + '||' + queryScene + '!==' + scene + '||')), 'freshness');
    // V8 can place the sequence point on the right operand of the first comparison.
    // The renderer still has the fulfilled local there, before the comparison branches.
    const fulfilled = point(chain.index + freshness.index + 1 + request.length + 3);
    // These optional sites are resolved in the same bytes as the first call.
    // Unknown shapes must leave the existing call and await witnesses usable.
    let detail;
    try {
      const setter = chain.at(-1);
      const wrapper = one(source, pattern('function ' + literal(setter) + '\\(' + id + '\\)\\{' + id +
        '\\(' + identifier + ',\\1,' + identifier + '\\)\\}'), 'projection-wrapper');
      const apply = one(source, pattern('function ' + literal(wrapper[2]) + '\\(' + id + ',' + id + ',' + id + '\\)\\{'), 'projection');
      const start = apply.index + apply[0].length;
      const projection = body(start, 'projection');
      const dispatch = one(projection, pattern(literal(apply[1] + '.view.dispatch(' + apply[1] + '.state.tr.setMeta(') +
        id + ',' + identifier + '\\.create\\(' + literal(apply[1]) + '\\.state\\.doc,' + identifier +
        '\\)\\)\\.setMeta\\("addToHistory",!1\\)\\)$'), 'dispatch');
      one(source, pattern(literal(dispatch[1]) + '=new ' + identifier + '\\("manuscriptNoteReferences"\\)'), 'plugin-key');
      const snap = one(source, /window\.electronAPI\.onEditorSnapshotRequest\(([\w$]+)=>\{([\w$]+)\(\1\),window\.electronAPI\.sendEditorSnapshotResponse\(\1\.requestId,[\w$]+\(\1\)\)\}\)/gu, 'snapshot');
      const lifecycle = one(source, /let ([\w$]+)=([\w$]+)==="signal\.autoSave\.request"\?[\w$]+\(\):null,([\w$]+)=await window\.electronAPI\.invokeSaveLifecycleSignalBridge\(\{signalId:\2,payload:[\w$]+\}\);return \2==="signal\.autoSave\.request"&&\([\w$]+\(\),[\w$]+\(\1,\3\)\),\3\}/gu, 'autosave');
      const current = one(source, pattern('function ' + identifier + '\\(' + id + '\\)\\{return ' + id +
        '&&' + id + '==="scene"&&\\1\\.projectId===' + literal(project) + '&&\\1\\.documentId===' + literal(scene) +
        '&&\\1\\.generation===' + literal(guard[2]) + '&&\\1\\.documentEpoch===\\(\\2\\.ordinarySaveDocumentEpoch\\|\\|0\\)\\}'), 'save-view');
      detail = {
        status: current[2], documentKind: current[3],
        snapshot: point(snap.index + snap[0].indexOf('sendEditorSnapshotResponse')), snapshotArg: snap[1],
        begin: point(lifecycle.index + lifecycle[0].indexOf('invokeSaveLifecycleSignalBridge')),
        done: point(lifecycle.index + lifecycle[0].indexOf('return ')), signal: lifecycle[2], outcome: lifecycle[3],
        installed: point(start + projection.length), editor: apply[1], projection: apply[2],
        caller: point(wrapper.index + wrapper[0].indexOf('{') + 1),
        setter: point(chain.index + chain[0].lastIndexOf('&&' + setter + '(') + 2),
      };
    } catch (error) {
      if (!(error instanceof BindingError)) throw error;
    }
    return {
      hash: sha256(bytes), detail, project, scene, latest, dirty, message, generation: guard[2],
      bridgeQuery: bridgeSignature[1], bridgePayload: bridgeSignature[2],
      fulfilled: { location: fulfilled, request, queryProject, queryScene, queryGeneration, queryPublication, publication, response },
      sites: {
        ack: point(callbackStart + call.index + dirty.length + 2),
        request: point(chain.index + callsite.index),
        bridge: point(bridgeStart + bridgeCall.index + 'window.electronAPI.'.length),
      },
    };
  } catch (error) {
    if (!(error instanceof BindingError)) throw error;
    return { failure: error.message };
  }
}

function mac16FirstRendererCallReadback(marks, saved, closed, cutoff, expired, fault) {
  const unavailable = { state: fault ?? 'UNAVAILABLE' };
  if (fault || !closed || !Number.isFinite(cutoff) || ![saved.epoch, saved.ack, saved.ackCount].every(
    value => Number.isSafeInteger(value) && value > 0) || !Number.isSafeInteger(closed.counter)) return unavailable;
  if (!closed.owned || closed.epoch !== saved.epoch || closed.generation !== saved.ack ||
      marks.some(mark => !mark.owner || mark.epoch !== saved.epoch ||
      mark.generation !== saved.ack || mark.serial !== closed.serial)) return { state: 'FOREIGN' };
  const callbacks = marks.filter(mark => mark.kind === 'ack');
  if (!callbacks.length || callbacks.length !== closed.callbacks || callbacks.length < saved.ackCount ||
      callbacks.some(mark => !mark.clean || mark.saved !== saved.ack || mark.latest !== saved.ack)) return unavailable;
  let ack, ordinal = 0;
  let observedCounter = callbacks[0].counter;
  let continuousPrefix = true;
  const calls = [];
  for (const mark of marks) {
    if (mark.kind === 'ack') {
      // Counter movement between observed calls leaves an unobserved request.
      continuousPrefix &&= mark.counter === observedCounter;
      ack = mark;
      ordinal++;
      observedCounter = mark.counter;
      continue;
    }
    if (!ack || !mark.fromAck || !mark.requestOwner || mark.request !== ack.counter + 1 || mark.request !== mark.counter) {
      return { state: 'FOREIGN' };
    }
    continuousPrefix &&= mark.request === observedCounter + 1;
    calls.push({ request: mark.request, ackOrdinal: ordinal, time: mark.time, continuousPrefix });
    observedCounter = mark.counter;
  }
  const onTime = calls.filter(mark => mark.time <= cutoff);
  const first = onTime[0];
  if (callbacks.length > 1 || onTime.length > 1) return {
    state: callbacks.length > 1 ? 'AMBIGUOUS_ACK' : 'AMBIGUOUS_SEND',
    callbacks: callbacks.length, ...(first?.continuousPrefix ? { request: first.request, ackOrdinal: first.ackOrdinal } : {}),
  };
  if (first) return first.continuousPrefix
    ? { state: 'OBSERVED', callbacks: 1, request: first.request, ackOrdinal: first.ackOrdinal } : unavailable;
  if (calls.length) return { state: 'LATE', callbacks: 1 };
  // The range is independently closed with the stock monotone renderer
  // counter. Silence on the debugger pipe alone cannot prove absence.
  return expired && callbacks[0].time <= cutoff && closed.counter === callbacks[0].counter
    ? { state: 'NO_SEND', callbacks: 1 } : unavailable;
}

// The owner vector is indexed by the complete arrival order, including
// responses to earlier queries. Never zip it with a filtered response list.
function mac16NotesAwaitReadback(first, marks, fulfilled, saved, closed, cutoff, checked) {
  const unknown = check => ({ check, sample: { state: 'UNOBSERVED' } });
  if (!Number.isFinite(cutoff) || !Number.isSafeInteger(first.request) || !Number.isSafeInteger(first.ackOrdinal)) {
    return unknown('NO_TARGET');
  }
  if (!Array.isArray(closed?.fulfilledOwners) || closed.fulfilledOwners.length !== checked ||
      !closed.fulfilledOwners.every(value => typeof value === 'boolean')) return unknown('INCOMPLETE');
  const calls = marks.filter(mark => mark.kind === 'call' && mark.request === first.request);
  if (calls.length !== 1 || calls[0].time > cutoff) return unknown('CALL');
  const responses = [];
  for (const [index, mark] of fulfilled.entries()) {
    if (mark.request !== first.request) continue;
    // A target arriving during the owner read has no verified reference slot.
    if (index >= checked) return unknown('TARGET_MOVED');
    if (mark.order <= calls[0].order) return unknown('ORDER');
    responses.push({ mark, owned: closed.fulfilledOwners[index] });
  }
  if (!responses.length) return unknown(fulfilled.length ? 'OTHER_REQUEST' : 'NO_EVENT');
  const identity = { request: first.request, ackOrdinal: first.ackOrdinal };
  const result = state => ({ check: 'CHECKED', sample: { state, ...identity } });
  if (responses.some(({ mark, owned }) => !owned || !mark.owner || !mark.requestOwner ||
      mark.epoch !== saved.epoch || mark.generation !== saved.ack || mark.serial !== closed.serial)) return result('FOREIGN');
  if (responses.length !== 1) return result('AMBIGUOUS');
  const [{ mark }] = responses;
  return result(mark.time > cutoff ? 'LATE' : !mark.fresh ? 'RESOLVED_STALE'
    : mark.valid ? 'RESOLVED_FRESH' : 'RESOLVED_FRESH_INVALID');
}

// No Main producer identifier is present on set-dirty. Report the two
// renderer intervals and actual snapshot requests, never infer a disk writer.
function mac16SaveSequence({ first, marks, fulfilled, checked, extra, closed, saved, end, setup, fault }) {
  if (fault || setup !== 'BOUND' || !Number.isFinite(end) || !first.request ||
      !['OBSERVED', 'AMBIGUOUS_ACK'].includes(first.state) || first.callbacks > 2 ||
      !Array.isArray(closed?.extraOwners) || closed.extraOwners.length !== extra.length || !closed.extraOwners.every(v => v === true) ||
      extra.some(e => !e.owner || e.epoch !== saved.epoch || e.generation !== saved.ack || e.serial !== closed.serial)) return;
  const calls = marks.filter(m => m.kind === 'call');
  if (calls.length !== first.callbacks || first.ackOrdinal !== 1 || marks.length !== 2 * calls.length ||
      calls.some((m, i) => marks[2 * i].kind !== 'ack' || marks[2 * i + 1] !== m ||
        m.request !== first.request + i || m.time > end)) return;
  const seen = kind => extra.filter(e => e.kind === kind && e.time <= end);
  const snapshots = seen('snapshot');
  if (closed.snapshotCount !== snapshots.length || closed.distinctSnapshots !== snapshots.length) return;
  const manual = snapshots.filter(e => e.ordinary);
  const begin = seen('begin'), done = seen('done');
  const pair = begin.length === 1 && done.length === 1 && begin[0].order < done[0].order;
  // A command can lose ownership while its old pending marker survives.
  // If manual came first, both samples must witness the very same attempt.
  const ordinary = manual.length === 1 && manual[0].pending === true &&
    (!begin.length || manual[0].order > begin[0].order ||
      (begin.length === 1 && begin[0].pending === true && closed.sameAttempt === true));
  const other = snapshots.filter(e => !e.ordinary);
  const overlap = pair && ordinary && other.length === 1 &&
    begin[0].order < other[0].order && other[0].order < done[0].order && manual[0].order < done[0].order;
  const rows = calls.map((call, i) => {
    const target = { request: call.request, ackOrdinal: i + 1 };
    const { sample } = mac16NotesAwaitReadback(target, marks, fulfilled, saved, closed, end, checked);
    const valid = sample.state === 'RESOLVED_FRESH' || sample.state === 'RESOLVED_STALE';
    const index = valid ? fulfilled.findIndex(m => m.request === call.request) : -1;
    const response = fulfilled[index];
    const matches = seen('installed').filter(e => closed.matches?.[index]?.[extra.indexOf(e)] != null);
    const post = sample.state === 'RESOLVED_FRESH' && matches.length === 1 && matches[0].order > response.order &&
      matches[0].counter === call.request ? matches[0] : null;
    const changed = post && closed.matches[index][extra.indexOf(post)] === 'CHANGED';
    return { target, call, response, post, changed, state: sample.state };
  });
  // The physical read runs concurrently with the unchanged stock widget wait.
  // Keep hashes local until that read has authenticated V5 and both Notes.
  return (physical, savedHash) => {
    const verified = !!savedHash && physical?.authority && physical.v5 && physical.notesExact && physical.peerExact &&
      !physical.readFailed && physical.revision === saved.ack;
    return {
      snapshots: snapshots.length, ordinary: !!ordinary, overlap: overlap ? 'OBSERVED' : 'UNKNOWN',
      auto: !pair ? 'UNKNOWN' : done[0].saved ? 'SAVED' : 'OTHER',
      order: rows.length < 2 || rows.some(r => !r.response) ? 'UNKNOWN'
        : rows[0].response.order < rows[1].response.order ? 'IN_ORDER' : 'REVERSE',
      rows: rows.map(({ target, call, response, post, changed, state }) => {
        const sample = post?.decoration;
        const installed = !verified || sample?.state !== 'OBSERVED' ? 'UNOBSERVED' :
          !changed ? 'UNCHANGED' : !sample.count ? 'EMPTY' :
          sample.count === 1 && sample.noteHash === savedHash ? 'MATCH' : 'OTHER';
        const source = response?.source;
        return { ...target, settlement: state,
          dirty: typeof response?.dirty === 'boolean' ? response.dirty : null,
          duringAuto: pair ? begin[0].order < call.order && call.order < done[0].order : null,
          note: !verified || !response?.noteHash ? 'UNKNOWN' : response.noteHash === savedHash ? 'MATCH' : 'OTHER',
          source: source === 'COMMENT_SAVE_SCENE_FIRST' ? source : source !== 'AVAILABLE' ? 'UNKNOWN' :
            !verified ? 'UNVERIFIED' : response.sceneHash === physical.scene ? 'MATCH' : 'OTHER',
          installed };
      }),
    };
  };
}

// Classify only the existing response. This never selects a breakpoint.
function mac16AwaitSiteShape(locations, start) {
  if (!Array.isArray(locations)) return 'UNKNOWN';
  if (!locations.length) return 'EMPTY';
  if (isDeepStrictEqual(locations, [start])) return 'EXACT';
  const valid = point => {
    if (point?.scriptId !== start.scriptId || !Number.isSafeInteger(point.lineNumber) || point.lineNumber < 0 ||
        !Number.isSafeInteger(point.columnNumber) || point.columnNumber < 0) return false;
    const position = { scriptId: start.scriptId, lineNumber: point.lineNumber, columnNumber: point.columnNumber };
    return isDeepStrictEqual(point, position) || (['call', 'return', 'debuggerStatement'].includes(point.type) &&
      isDeepStrictEqual(point, { ...position, type: point.type }));
  };
  if (!locations.every(valid)) return 'OTHER_OR_INVALID';
  if (locations.length === 1) {
    const [point] = locations;
    return point.lineNumber === start.lineNumber && point.columnNumber === start.columnNumber
      ? 'EXACT_TYPED' : 'SINGLE_OTHER';
  }
  return locations.filter(point => isDeepStrictEqual(point, start)).length === 1 ? 'EXACT_PLUS_OTHER' : 'OTHER_OR_INVALID';
}

function mac16FirstRendererCallObserver(now = () => performance.now()) {
  const token = 'mac16-renderer-call-' + randomUUID();
  const fulfilledToken = token + '-fulfilled';
  const marks = [], fulfilled = [];
  const extraToken = token + '-lifecycle', extra = [], ready = new Set();
  let extraFault = false;
  let awaitSiteShape = 'UNKNOWN';
  let order = 0, awaitSetup = 'UNAVAILABLE', fulfilledFault = false, widgetDeadline;
  let frame, pin, binding, context, script, send, current, baseline, enabled, active, fault, cutoff, expired = false;
  const fail = (why = 'UNAVAILABLE') => { fault ??= why; };
  const atSite = (point, site) => point?.scriptId === script && point?.url === pin.url &&
    point.lineNumber === site.lineNumber && point.columnNumber === site.columnNumber;
  const object = (arg, type = 'object') => arg?.type === type && typeof arg.objectId === 'string' &&
    arg.objectId.length <= 256 && arg.objectId;
  function event({ method, sessionId, params = {} }) {
    if (!frame) return;
    if ((method === 'Target.detachedFromTarget' && (params.sessionId === frame.sessionId || params.targetId === frame.targetId)) ||
        (['Target.targetDestroyed', 'Target.targetCrashed'].includes(method) && params.targetId === frame.targetId)) fail('FOREIGN');
    const marked = method === 'Runtime.consoleAPICalled' && params.args?.[0]?.value === token;
    if (sessionId !== frame.sessionId) { if (marked) fail('FOREIGN'); return; }
    if (method === 'Runtime.executionContextCreated' && params.context?.auxData?.isDefault &&
        params.context.auxData.frameId === frame.frameId) {
      if (context || !Number.isSafeInteger(params.context.id) || !params.context.uniqueId) fail('FOREIGN');
      else context = params.context;
    }
    if (method === 'Debugger.scriptParsed' && params.url === pin.url && params.executionContextId === context?.id) {
      if (script || params.hash !== binding.hash) fail('FOREIGN');
      else script = params.scriptId;
    }
    if ((method === 'Page.frameNavigated' && params.frame?.id === frame.frameId && params.frame.loaderId !== frame.loaderId) ||
        (method === 'Page.frameDetached' && params.frameId === frame.frameId) ||
        (method === 'Runtime.executionContextDestroyed' && params.executionContextId === context?.id) ||
        method === 'Runtime.executionContextsCleared') fail('FOREIGN');
    if (method === 'Debugger.paused') fail();
    if (active && !fault && method === 'Runtime.consoleAPICalled' && params.args?.[0]?.value === extraToken) {
      try {
        const [_, tag, value, ...objects] = params.args;
        const kind = tag.value, stack = params.stackTrace?.callFrames ?? [];
        const start = stack.findIndex(p => p.scriptId === script && p.url === pin.url);
        const d = binding.detail;
        assert.ok(ready.has(kind) && params.type === 'debug' && params.executionContextId === context.id &&
          atSite(stack[start], d[kind]) && typeof value.value === 'string' && value.value.length <= 640 &&
          extra.length < 24 && objects.length === 6);
        if (kind === 'installed') assert.ok(atSite(stack[start + 1], d.caller) && atSite(stack[start + 2], d.setter));
        const proof = object(objects.pop(), 'function');
        const refs = objects.map(arg => object(arg));
        assert.ok(proof && refs.every(Boolean));
        extra.push({ ...JSON.parse(value.value), kind, proof, refs, time: now(), order: ++order });
      } catch { extraFault = true; }
      return;
    }
    if (awaitSetup === 'BOUND' && active && !fault && method === 'Runtime.consoleAPICalled' && params.args?.[0]?.value === fulfilledToken) {
      try {
        const [_, value, ...objects] = params.args;
        const stack = params.stackTrace?.callFrames ?? [];
        const at = stack.find(point => point.scriptId === script && point.url === pin.url);
        assert.ok(params.type === 'debug' && params.executionContextId === context.id &&
          atSite(at, binding.fulfilled.location) && typeof value.value === 'string' &&
          value.value.length <= 640 && fulfilled.length < 24 && objects.length === 6);
        const proof = object(objects.pop(), 'function');
        assert.ok(proof);
        const refs = objects.map(arg => object(arg));
        const mark = JSON.parse(value.value);
        assert.ok(refs.every(Boolean) && Number.isSafeInteger(mark.request) &&
          [mark.owner, mark.requestOwner, mark.fresh, mark.valid].every(value => typeof value === 'boolean'));
        fulfilled.push({ ...mark, refs, proof, time: now(), order: ++order });
      } catch { fulfilledFault = true; }
      return;
    }
    if (!active || !marked || fault) return;
    try {
      const [_, tag, value, ...objects] = params.args;
      const kind = tag.value, stack = params.stackTrace?.callFrames ?? [];
      const index = stack.findIndex(point => point.scriptId === script && point.url === pin.url);
      const ack = kind === 'ack';
      assert.ok((ack || kind === 'call') && params.type === 'debug' && params.executionContextId === context.id &&
        atSite(stack[index], binding.sites[ack ? 'ack' : 'bridge']) && typeof value.value === 'string' &&
        value.value.length <= 512 && marks.length < 24 && objects.length === (ack ? 6 : 5));
      const refs = objects.slice(0, 5).map(arg => object(arg));
      const reader = ack && object(objects[5], 'function');
      assert.ok(refs.every(Boolean) && (!ack || reader));
      const mark = JSON.parse(value.value);
      assert.ok(Number.isSafeInteger(mark.counter) && mark.counter >= 0);
      marks.push({ ...mark, kind, refs, reader, time: now(), order: ++order, fromAck:
        atSite(stack[index + 1], binding.sites.request) && atSite(stack[index + 2], binding.sites.ack) });
    } catch { fail(); }
  }
  async function arm({ driver, ownerFrame, owner, sites, sendBound, isCurrent }) {
    if (!sites?.hash) { fail(); return; }
    frame = ownerFrame; pin = owner; binding = sites; send = sendBound; current = isCurrent;
    const armDeadline = now() + 1500;
    const setup = (method, params) => send(method, params, workTimeout(armDeadline, 1000));
    try {
      assert.ok(current() && driver.targetId === frame.targetId && driver.sessionId === frame.sessionId);
      await setup('Runtime.enable');
      enabled = true;
      await setup('Debugger.enable');
      assert.ok(context && script && !fault);
      const refs = 'document,window.__mac16FocusOwner,window.__mac16FocusOwner?.editor,window.__mac16FocusOwner?.view,window.__mac16FocusOwner?.editor?.view';
      const hold = await setup('Runtime.evaluate', { contextId: context.id, expression:
        '({refs:[' + refs + '],serial:window.__mac16Authoring?.serial,callbacks:window.__mac16Authoring?.ackCount})' });
      baseline = object(hold.result);
      assert.ok(baseline && !hold.exceptionDetails);
      for (const point of Object.values(binding.sites)) {
        const start = { scriptId: script, ...point };
        const checked = await setup('Debugger.getPossibleBreakpoints', { start, end: { ...start, columnNumber: start.columnNumber + 1 } });
        assert.deepEqual(checked.locations, [{ ...start, type: 'call' }]);
      }
      const literal = JSON.stringify;
      const { project, scene, generation, latest, message, dirty, bridgeQuery, bridgePayload } = binding;
      const isOwner = project + '===' + literal(pin.project) + '&&' + scene + '===' + literal(pin.scene);
      const view = 'window.__mac16FocusOwner?.view';
      const editor = 'window.__mac16FocusOwner?.editor';
      const epoch = 'document.querySelector("#status")?.ordinarySaveDocumentEpoch';
      const serial = 'window.__mac16Authoring?.serial';
      const editorRoot = '#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror';
      const activeRow = '.tree__row[data-active-document="true"][aria-current="true"]';
      const live = '((views, rows)=>views.length===1&&views[0]===' + view +
        '&&rows.length===1&&rows[0].isConnected&&rows[0].dataset.documentId===' + literal(pin.scene) +
        ')(document.querySelectorAll(' + literal(editorRoot) + '),document.querySelectorAll(' + literal(activeRow) + '))';
      const owned = '(' + isOwner + '&&window.__mac16FocusDocument===document&&' + view +
        '?.isConnected===true&&' + view + '.editor===' + editor + '&&' + editor + '?.view?.dom===' + view +
        '&&window.__mac16Authoring?.last?.projectId===' + literal(pin.project) +
        '&&window.__mac16Authoring?.last?.documentId===' + literal(pin.scene) + '&&' + live + ')';
      const fields = 'owner:' + owned + ',epoch:' + epoch + ',generation:' + generation + ',serial:' + serial + ',counter:' + latest;
      // The final read compares remote objects in their own context. Never
      // serialize a projection, editor, transaction, or the note body.
      const reader = '(baseline,primary,replies,extras,...args)=>{' +
        'const width=baseline.refs.length, refs=args.slice(0,primary),' +
        'same=(v,i)=>v===baseline.refs[i%width],' +
        'owners=(offset,count)=>Array.from({length:count},(_,i)=>' +
        'baseline.refs.every((v,j)=>v===args[offset+i*width+j])),' +
        'checked=primary+replies*width, proof=checked+extras*width,' +
        'samples=Array.from({length:extras},(_,j)=>args[proof+replies+j]()).filter(Boolean),' +
        'ids=samples.map(v=>v.id).filter(v=>typeof v==="string"),' +
        'pair=samples.filter(v=>v.marker);' +
        'return {owned:' + owned +
        '&&baseline.refs.every((v,i)=>v===[' + refs + '][i])&&refs.every(same)' +
        '&&baseline.serial===' + serial + ',serial:' + serial + ',epoch:' + epoch + ',generation:' + generation + ',counter:' + latest +
        ',callbacks:window.__mac16Authoring?.ackCount-baseline.callbacks' +
        ',fulfilledOwners:owners(primary,replies),extraOwners:owners(checked,extras),' +
        'snapshotCount:ids.length,distinctSnapshots:new Set(ids).size,' +
        'sameAttempt:pair.length===2&&pair[0].marker===pair[1].marker&&pair[0].attempt===pair[1].attempt&&pair[0].owner===pair[1].owner,' +
        'matches:Array.from({length:replies},(_,i)=>Array.from({length:extras},(_,j)=>' +
        'args[proof+i](args[proof+replies+j])))}}';
      const saved = message + '?.ack?.kind==="SAVED"';
      const requested = bridgeQuery + '==="query.projectNotes"';
      const payload = bridgePayload + '?.projectId===' + literal(pin.project) +
        '&&Object.keys(' + bridgePayload + ').join(",")==="projectId"';
      for (const [kind, point, filter, extra, proof] of [
        ['ack', binding.sites.ack, saved, ',clean:' + message + '.state===false&&!' + dirty +
          ',saved:' + message + '.ack.savedGeneration,latest:' + message + '.ack.latestEditGeneration', ',(' + reader + ')'],
        ['call', binding.sites.bridge, requested, ',requestOwner:' + payload + ',request:' + latest, ''],
      ]) {
        const location = { scriptId: script, ...point };
        const condition = '(' + filter + '&&console.debug(' + literal(token) + ',' + literal(kind) +
          ',JSON.stringify({' + fields + extra + '}),' + refs + proof + '),false)';
        const result = await setup('Debugger.setBreakpoint', { location, condition });
        assert.deepEqual(result.actualLocation, location);
      }
      active = current() && !fault;
      if (!active || !binding.fulfilled) return;
      try {
        const { location, request, queryProject, queryScene, queryGeneration, queryPublication, publication, response } = binding.fulfilled;
        const start = { scriptId: script, ...location };
        const { locations } = await setup('Debugger.getPossibleBreakpoints', { start, end: { ...start, columnNumber: start.columnNumber + 1 } });
        awaitSiteShape = mac16AwaitSiteShape(locations, start);
        if (!isDeepStrictEqual(locations, [start])) { awaitSetup = 'NO_SITE'; return; }
        const originalOwner = queryProject + '===' + literal(pin.project) + '&&' + queryScene + '===' + literal(pin.scene);
        const fresh = request + '===' + latest + '&&' + queryProject + '===' + project + '&&' + queryScene + '===' + scene +
          '&&' + queryGeneration + '===' + generation + '&&' + queryPublication + '===' + publication;
        const valid = response + '!=null&&' + response + '.ok&&' + response + '.projectId===' + queryProject;
        const details = pin.selectedNote ? ',dirty:!!' + dirty +
          ',...((v)=>{const a=v?.manuscriptAuthoring,hex=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x)?x:null;' +
          'if(!v?.ok||v.projectId!==' + literal(pin.project) + ')return {};' +
          'const matches=Array.isArray(v.notes)&&v.notes.length===2?v.notes.filter(n=>!n?.deleted&&n?.id===' +
          literal(pin.selectedNote.id) + '&&n.manuscript?.reference?.sceneId===' + literal(pin.leaf) +
          '&&n.manuscript.reference.sourceTextSha256===' + literal(pin.textHash) +
          '&&n.manuscript.reference.offsetUtf16===' + literal(pin.selectedNote.offset) + '):[];' +
          'const noteHash=matches.length===1?hex(matches[0].contentHash):null;' +
          'if(a?.available===false&&a.reason==="COMMENT_SAVE_SCENE_FIRST")return {source:"COMMENT_SAVE_SCENE_FIRST",noteHash};' +
          'if(a?.available!==true||a.sceneId!==' + literal(pin.leaf) + '||a.projectId!==' + literal(pin.project) +
          '||a.sourceTextSha256!==' + literal(pin.textHash) + ')return {noteHash};' +
          'return {source:"AVAILABLE",sceneHash:hex(a.expectedSceneSha256),noteHash}})(' + response + ')' : '';
        const proof = '((result,view,state)=>after=>{try{return after(result,view,state)}catch{return null}})(' + response + ',' +
          editor + '.view,' + editor + '.view.state)';
        const condition = '(console.debug(' + literal(fulfilledToken) + ',JSON.stringify({' + fields +
          ',request:' + request + ',requestOwner:' + originalOwner + ',fresh:!!(' + fresh + '),valid:!!(' + valid + ')' +
          details + '}),' + refs + ',' + proof + '),false)';
        const result = await setup('Debugger.setBreakpoint', { location: start, condition });
        if (!isDeepStrictEqual(result.actualLocation, start)) {
          awaitSetup = 'REMOVE_FAILED';
          if (typeof result.breakpointId === 'string' && result.breakpointId.length) {
            await setup('Debugger.removeBreakpoint', { breakpointId: result.breakpointId });
            awaitSetup = 'MOVED';
          }
          return;
        }
        if (current() && !fault) awaitSetup = 'BOUND';
      } catch {
        if (awaitSetup !== 'REMOVE_FAILED') awaitSetup = 'SETUP_ERROR';
      }
      if (awaitSetup !== 'BOUND' || !binding.detail || !pin.selectedNote) return;
      const d = binding.detail;
      const pending = d.status + '?.ordinarySavePending';
      const command = d.status + '?.ordinarySaveCommandOwner?.id';
      // Mirror ownsOrdinarySaveAttempt at the marker and the start of auto.
      // Undefined on both sides cannot identify an overlapping command.
      const pendingHere = '(' + d.status + '===document.querySelector("#status")&&' + d.documentKind + '==="scene"&&' +
        pending + '?.projectId===' + project + '&&' + pending + '.documentId===' + scene +
        '&&' + pending + '.documentEpoch===(' + epoch + '||0)&&' + pending + '.generation===' + generation +
        '&&typeof ' + command + '==="string"&&' + command + '.length>0&&(' + pending + '.id??' +
        pending + '.commandOwnerAtMarker)===' + command + ')';
      const auto = d.signal + '==="signal.autoSave.request"';
      const snapshot = d.snapshotArg;
      // Compare IDs and pending identity inside the renderer. Only the
      // counts and equality result leave the closure.
      const markerProof = (id, marker) => '((id,marker,owner)=>{const attempt=marker?.attempt;return (...args)=>args.length?null:' +
        '({id:typeof id==="string"&&/^[a-f0-9]{16}$/.test(id)?id:null,marker,owner,attempt})})(' +
        id + ',' + marker + ',' + command + ')';
      const after = '((obj,pm,state)=>(result,view,before)=>{' +
        'if(!result||obj!==result||view!==pm)return null;' +
        'const key=state?.plugins?.find(p=>p.spec?.key?.key?.startsWith("manuscriptNoteReferences$"))?.key;' +
        'return state===before||(key&&state[key]&&state[key]===before?.[key]&&state[key].find().length)?"SAME":"CHANGED"})(' + d.projection + ',' + editor + '.view,' + editor + '.view.state)';
      const expected = literal({ noteId: pin.selectedNote.id, offset: pin.selectedNote.offset });
      for (const [kind, type, filter, extraFields, proof] of [
        ['snapshot', 'call', 'true', ',ordinary:Number.isSafeInteger(' + snapshot + '?.ordinarySaveAttempt)&&' +
          snapshot + '.ordinarySaveAttempt>0,pending:' + pendingHere + '&&' + pending + '?.attempt===' + snapshot + '?.ordinarySaveAttempt',
          markerProof(snapshot + '?.requestId', snapshot + '?.ordinarySaveAttempt?' + pending + ':null')],
        ['begin', 'call', auto, ',pending:' + pendingHere, markerProof('null', pending)],
        ['done', undefined, auto, ',saved:((x)=>x?.ok===true&&x.ack?.kind==="SAVED"&&x.ack.savedGeneration===' +
          generation + '&&x.ack.latestEditGeneration===' + generation + ')(' + d.outcome + ')'],
        ['installed', 'return', d.editor + '===' + editor, ',decoration:(' + mac16ReadOwnedDecoration +
          ')(true,' + expected + ')', after],
      ]) {
        try {
          const start = { scriptId: script, ...d[kind] };
          const { locations } = await setup('Debugger.getPossibleBreakpoints', { start, end: { ...start, columnNumber: start.columnNumber + 1 } });
          if (!isDeepStrictEqual(locations, [type ? { ...start, type } : start])) continue;
          const condition = '(' + filter + '&&console.debug(' + literal(extraToken) + ',' + literal(kind) +
            ',JSON.stringify({' + fields + extraFields + '}),' + refs + ',' + (proof || '(()=>null)') + '),false)';
          const result = await setup('Debugger.setBreakpoint', { location: start, condition });
          if (isDeepStrictEqual(result.actualLocation, start)) ready.add(kind);
          else if (result.breakpointId) await setup('Debugger.removeBreakpoint', { breakpointId: result.breakpointId });
        } catch { break; }
      }
    } catch { fail(); }
  }
  return {
    arm, event,
    get awaitSiteShape() { return fault ? 'UNKNOWN' : awaitSiteShape; },
    startWindow(value) { widgetDeadline = value; },
    deadline(value) { cutoff = value; expired = true; },
    async finish(saved) {
      const closedAt = now();
      cutoff ??= closedAt;
      let closed, checked = 0;
      try {
        const ack = marks.find(mark => mark.kind === 'ack');
        if (active && !fault && current() && ack) {
          const observed = marks.length, responses = fulfilled.length;
          const primary = marks.flatMap(mark => mark.refs);
          const data = [...fulfilled, ...extra];
          const refs = [...primary, ...data.flatMap(mark => mark.refs), ...data.map(mark => mark.proof)];
          const reply = await send('Runtime.callFunctionOn', { objectId: ack.reader, silent: true, returnByValue: true,
            functionDeclaration: 'function (...args) { return this(...args); }',
            arguments: [{ objectId: baseline }, { value: primary.length }, { value: responses }, { value: extra.length },
              ...refs.map(objectId => ({ objectId }))] }, 1000);
          if (!reply.exceptionDetails && current() && marks.length === observed) {
            closed = reply.result?.value;
            checked = responses;
          }
        }
      } catch { fail(); }
      active = false;
      if (enabled) {
        try { await send('Debugger.disable', {}, 1000); } catch { fail(); }
      }
      const sample = mac16FirstRendererCallReadback(marks, saved, closed, cutoff, expired, fault);
      const end = Math.min(widgetDeadline, closedAt);
      const { sample: notesAwait, check: awaitCheck } = awaitSetup !== 'BOUND' || fulfilledFault
        ? { sample: { state: 'UNOBSERVED' }, check: fulfilledFault ? 'INVALID_EVENT' : 'NOT_ARMED' }
        : mac16NotesAwaitReadback(sample, marks, fulfilled, saved, closed, end, checked);
      const saveSequence = mac16SaveSequence({ first: sample, marks, fulfilled, checked, extra, closed, saved, end,
        setup: awaitSetup, fault: fulfilledFault || extraFault || ready.size !== 4 });
      return { ...sample, notesAwait, awaitSetup, awaitCheck, saveSequence,
        ...(frame && script ? { frame: sha256(JSON.stringify(frame)), bundle: binding.hash } : {}) };
    },
  };
}

// These four non-pausing sites belong to one exact emitted renderer. A changed
// bundle or moved V8 location makes the query observation unavailable.
const mac16NotesBundle = 'd081fffad4f09a92eda410f90c042ed1c1c0b455916c5334ddb78c14e32c04a4';
const mac16NotesSites = [
  ['ack', 649, 2397, 'Af()'],
  ['send', 594, 31560, 'Se(fj,{projectId:t})'],
  ['reply', 594, 31581, 'e!==P4'],
  ['accept', 594, 31603, 'Jz(r!=null&&r.ok&&r.projectId===t?r:null)'],
];

function mac16NotesObserver() {
  let frame, context, script, send, pin, enabled = false, fault, active = false;
  const token = 'mac16-' + randomUUID();
  const marks = [];
  function event(message) {
    if (!frame || message.sessionId !== frame.sessionId) return;
    const p = message.params ?? {};
    if (message.method === 'Runtime.executionContextCreated') {
      const c = p.context;
      if (c?.auxData?.isDefault && c.auxData.frameId === frame.frameId) {
        if (context && context !== c.id) fault = 'FOREIGN';
        context = c.id;
      }
    }
    if (message.method === 'Debugger.scriptParsed' && p.url === pin.url && p.executionContextId === context) {
      if (script || p.hash !== mac16NotesBundle) fault = 'FOREIGN';
      else script = p.scriptId;
    }
    if ((message.method === 'Page.frameNavigated' && p.frame?.id === frame.frameId && p.frame.loaderId !== frame.loaderId) ||
        (message.method === 'Page.frameDetached' && p.frameId === frame.frameId) ||
        (message.method === 'Runtime.executionContextDestroyed' && p.executionContextId === context) ||
        (message.method === 'Runtime.executionContextsCleared' && context)) fault = 'FOREIGN';
    if (!active || message.method !== 'Runtime.consoleAPICalled' || p.args?.[0]?.value !== token) return;
    try {
      const kind = p.args[1]?.value, site = mac16NotesSites.find(s => s[0] === kind);
      const stack = p.stackTrace?.callFrames ?? [];
      const index = stack.findIndex(f => f.scriptId === script && f.url === pin.url);
      const at = stack[index], caller = stack[index + 1], raw = p.args[2]?.value;
      assert.ok(site && marks.length < 16 && p.type === 'debug' && p.executionContextId === context &&
        at?.lineNumber === site[1] && at.columnNumber === site[2] && typeof raw === 'string' && raw.length < 1024);
      const data = JSON.parse(raw);
      marks.push({ ...data, kind, fromAck: caller?.scriptId === script && caller.url === pin.url &&
        caller.lineNumber === mac16NotesSites[0][1] && caller.columnNumber === mac16NotesSites[0][2] });
    } catch { fault = 'UNAVAILABLE'; }
  }
  async function arm(driver, ownerFrame, owner, bundleHash) {
    frame = ownerFrame; pin = owner; send = driver.send;
    const armDeadline = performance.now() + 1500;
    const setup = (method, params) => send(method, params, workTimeout(armDeadline, 1000));
    try {
      assert.equal(bundleHash, mac16NotesBundle);
      const literal = JSON.stringify;
      const ownerFields = 'owner:y===' + literal(pin.project) + '&&w===' + literal(pin.scene) + ',epoch:Y?.ordinarySaveDocumentEpoch,generation:W';
      const requestFields = ',request:e,latest:P4,requestOwner:t===' + literal(pin.project) + '&&n===' + literal(pin.scene);
      const responseFields = ',ok:r?.ok===true&&r.projectId===t&&r.manuscriptAuthoring?.projectId===t&&r.manuscriptAuthoring.available===true' +
        '&&r.manuscriptAuthoring.sceneId===' + literal(pin.leaf) +
        '&&r.manuscriptAuthoring.sourceTextSha256===' + literal(pin.textHash) +
        ',sceneHash:r?.manuscriptAuthoring?.expectedSceneSha256,notes:r?.notes?.length===2' +
        '&&' + [pin.selectedNote, pin.peerNote].map(({ id, leaf, offset, body, textHash }) =>
          'r.notes.some(v=>v.id===' + literal(id) + '&&v.deleted!==true&&v.manuscript?.kind==="footnote"&&v.body===' +
          literal(body) + '&&v.manuscript.reference?.sceneId===' + literal(leaf) +
          '&&v.manuscript.reference.offsetUtf16===' + offset + '&&v.manuscript.reference.sourceTextSha256===' + literal(textHash) + ')').join('&&');
      await setup('Runtime.enable');
      enabled = true;
      await setup('Debugger.enable');
      assert.ok(context && script && !fault);
      for (const [kind, lineNumber, columnNumber] of mac16NotesSites) {
        const location = { scriptId: script, lineNumber, columnNumber };
        const fields = kind === 'ack' ? ',saved:e?.ack?.savedGeneration,latest:e?.ack?.latestEditGeneration,clean:!te&&e?.ack?.kind==="SAVED"'
          : requestFields + (kind === 'send' ? '' : responseFields);
        const condition = '(console.debug(' + literal(token) + ',' + literal(kind) + ',JSON.stringify({' + ownerFields + fields + '})),false)';
        const b = await setup('Debugger.setBreakpoint', { location, condition });
        assert.deepEqual(b.actualLocation, location);
      }
      active = true;
    } catch { fault ??= 'UNAVAILABLE'; }
  }
  function snapshot(epoch, generation) {
    return { ...mac16QueryReadback(marks, epoch, generation, fault), bundle: script ? mac16NotesBundle : null,
      frame: frame ? sha256(JSON.stringify(frame)) : null };
  }
  return { arm, event, snapshot, async finish(epoch, generation) {
    active = false;
    const observed = snapshot(epoch, generation);
    if (enabled) {
      try { await send('Debugger.disable', {}, 1000); } catch { observed.detachUnconfirmed = true; }
    }
    return observed;
  } };
}

// Executed in the same renderer read as the stock widget predicate.
function mac16WidgetOnScreen(state) {
  if (!state || state.widgets.length !== 1) return state;
  try {
    const button = document.querySelector('#editor[data-editor-surface="tiptap"] .tiptap.ProseMirror button.manuscript-note-reference');
    const box = button?.getBoundingClientRect();
    state.onScreen = Boolean(button?.isConnected && button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth);
  } catch { state.onScreen = null; }
  return state;
}

function mac16QueryReadback(marks, epoch, generation, fault) {
  const result = { state: fault ?? 'NO_ACK', epoch, generation };
  if (fault || !marks.some(m => m.kind === 'ack')) return result;
  const [ack, send, reply, accept] = marks;
  if (marks.some(m => !m.owner || m.epoch !== epoch || m.generation !== generation) ||
      ack.kind !== 'ack' || !ack.clean || ack.saved !== generation || ack.latest !== generation) return { ...result, state: 'FOREIGN' };
  if (!send) return { ...result, state: 'NO_SEND' };
  if (send.kind !== 'send' || !send.fromAck || !send.requestOwner || !Number.isSafeInteger(send.request) ||
      send.request < 1 || send.latest !== send.request) return { ...result, state: 'FOREIGN' };
  result.request = send.request;
  if (!reply) return { ...result, state: 'NO_REPLY' };
  result.reply = Number.isSafeInteger(reply.request) ? reply.request : null;
  result.sceneHash = typeof reply.sceneHash === 'string' && /^[a-f0-9]{64}$/u.test(reply.sceneHash) ? reply.sceneHash : null;
  if (reply.kind !== 'reply' || !reply.requestOwner || !reply.ok || !reply.notes) return { ...result, state: 'FOREIGN' };
  if (reply.request !== send.request || reply.latest !== send.request) return { ...result, state: 'STALE' };
  if (!accept) return { ...result, state: 'NO_ACCEPT' };
  result.accept = Number.isSafeInteger(accept.request) ? accept.request : null;
  if (marks.length !== 4 || accept.kind !== 'accept' || accept.latest !== send.request ||
      accept.request !== send.request) return { ...result, state: 'STALE' };
  return { ...result, state: accept.requestOwner && accept.ok && accept.notes && accept.sceneHash === reply.sceneHash ? 'ACCEPTED' : 'FOREIGN' };
}

// Only the final capture can compare the first owned sample with both verified
// revisions. The key hashes stay local, including when a reference is missing.
function mac16SaveSample(phase, value, observed, previous, saved) {
  const ownedDecoration = mac16MatchOwnedDecoration(value.ownedDecoration, observed, saved);
  const sample = { ...value, saveSequence: value.saveSequence?.(value.physical, saved), ownedDecoration };
  const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
  if (phase === 'mac16-post-save' && ownedDecoration?.state === 'OBSERVED' &&
      hash(previous) && hash(saved) && previous !== saved && (observed === null || hash(observed))) {
    sample.keyProof = { refs: 'VERIFIED_DISTINCT', hasKey: observed !== null, oldMatch: observed === previous };
  }
  return sample;
}

// Compare endpoints only. No inference about the interval or the source of a
// callback. The link covers the already emitted FINAL row, not any note hash.
function mac16LateDecorationProof(final, before, first, late, baseline, previous, saved, frameCurrent) {
  const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
  const state = late.editor, sample = late.decoration;
  const p = final?.physical;
  if (!frameCurrent || !p?.authority || !p.v5 || !p.peerExact || !p.notesExact || p.readFailed ||
      !valid(previous) || !valid(saved) || previous === saved || final.keyProof?.refs !== 'VERIFIED_DISTINCT' ||
      baseline.transactionId !== p.transaction || baseline.revision !== p.revision || p.revision !== final.ack ||
      baseline.sceneDigest !== p.scene || baseline.manifestDigest !== p.manifest ||
      baseline.marker !== p.marker || baseline.notes !== p.notes || p.notes !== p.afterDigest ||
      before?.ownedDecoration?.state !== 'OWNED' || first?.ownedDecoration?.state !== 'OBSERVED' ||
      final.ownedDecoration?.state !== 'OBSERVED' || sample?.state !== 'OBSERVED' ||
      ![before.ownedDecoration, first.ownedDecoration, sample].every(item => item.sameFocus === true) ||
      !Number.isSafeInteger(before.wire?.serial) || before.wire.serial < 1 ||
      !Number.isSafeInteger(before.wire.ackCount) || before.wire.ackCount < 0 || ![1, 2].includes(final.ackCount) ||
      !Number.isSafeInteger(first.wire?.ackCount) || first.wire.ackCount !== before.wire.ackCount + final.ackCount ||
      state?.wire?.ackCount !== first.wire.ackCount || ![before, first, state].every(item =>
        item?.sameView === true && item.sceneId === final.scene && item.epoch === final.epoch &&
        item.wire?.serial === before.wire.serial && item.wire.last?.projectId === final.project &&
        item.wire.last.documentId === final.scene && isDeepStrictEqual(item.doc, before.doc)) ||
      ![first, state].every(item => item.pending === false && item.save === 'Save: saved' &&
        item.wire.ack?.dirty === false && item.wire.ack.saved === final.ack && item.wire.ack.latest === final.ack)) return;
  const value = sample.noteHash;
  if (value !== null && (!valid(value) || !sample.count)) return;
  const key = value === null ? 'NO_KEY' : value === previous ? 'OLD' : value === saved ? 'NEW' : 'OTHER';
  return { key, link: sha256(JSON.stringify([final, key])) };
}

// The original Save and widget failure own the verdict. The two bounded child
// samples become one collector receipt even if only the pre-verdict sample arrives.
async function mac16ObserveSaveWindow(observed, observer, { save, widget, physical, firstFailure, emit, firstRenderer }) {
  let durable, reading;
  const readPhysical = async () => {
    try { await physical(durable); } catch { observed.physical.readFailed = true; }
  };
  try {
    if (firstRenderer) observed.awaitSiteShape = firstRenderer.awaitSiteShape ?? 'UNKNOWN';
    durable = await save();
    const verdict = widget(); // Starts the existing clock and the first renderer read.
    reading = readPhysical();
    let query;
    try { query = observer.snapshot(observed.epoch, observed.ack); } catch { query = { state: 'UNAVAILABLE' }; }
    emit('mac16-post-save-capture', { ...observed, query });
    await verdict;
  } catch (error) {
    firstFailure(error);
    throw error;
  } finally {
    if (firstRenderer) {
      try {
        const { notesAwait = { state: 'UNOBSERVED' }, awaitSetup, awaitCheck, saveSequence, ...firstRendererCall } = await firstRenderer.finish(observed);
        observed.firstRendererCall = firstRendererCall;
        observed.notesAwait = notesAwait;
        observed.awaitSetup = awaitSetup;
        observed.awaitCheck = awaitCheck;
        observed.saveSequence = saveSequence;
      } catch {
        observed.firstRendererCall = { state: 'UNAVAILABLE' };
      }
    }
    observed.notesAwait ??= { state: 'UNOBSERVED' };
    try { observed.query = await observer.finish(observed.epoch, observed.ack); }
    catch { observed.query = { state: 'UNAVAILABLE' }; }
    await (reading ?? readPhysical());
    emit('mac16-post-save', observed);
  }
}

async function mac16PostSavePhysical(out, prepared, readback, durable) {
  const { book, projectId, first, sibling, firstNote, neighborNote } = prepared;
  const { selected, neighbor, neighborBefore } = readback;
  const f = mac16Fixture, text = f.intro + f.insertion + f.passage;
  const scene = mac16Scene(book, projectId, first);
  const peer = mac16Scene(book, projectId, sibling);
  assert.deepEqual([scene, peer], [selected, neighbor]);
  const sceneFile = markdownFile(scene.file), manifestFile = markdownFile(scene.manifestPath);
  const markerFile = projectTransaction.commitPathFor(scene.file), notesFile = join(book, 'notes.craftsman.json');
  const rawMarker = markdownFile(markerFile), rawNotes = markdownFile(notesFile);
  out.scene = sceneFile.proof.sha256;
  out.manifest = manifestFile.proof.sha256;
  const manifest = JSON.parse(manifestFile.bytes);
  assert.equal(manifest.projectId, projectId);
  for (const [id, leaf] of [[first, selected.leaf], [sibling, neighbor.leaf]]) {
    const n = manifest.treeIdentity.nodes[id];
    assert.deepEqual([n?.kind, n?.present, n?.bindingKey], ['scene', true, 'file:' + leaf]);
  }
  out.marker = rawMarker.proof.sha256;
  out.notes = rawNotes.proof.sha256;
  const marker = JSON.parse(rawMarker.bytes), notes = JSON.parse(rawNotes.bytes);
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : null;
  out.transaction = digest(marker.transactionId);
  out.revision = Number.isSafeInteger(marker.revision) ? marker.revision : null;
  out.v5 = marker.schemaVersion === 'yalken.project-transaction.commit.v5' && marker.noteState?.mode === 'MANUSCRIPT_POINT_REBASE_V1';
  out.afterDigest = digest(marker.noteState?.afterDigest);
  out.peerExact = neighborBefore[0].bytes.equals(markdownFile(peer.file).bytes) &&
    neighborBefore[1].bytes.equals(markdownFile(projectTransaction.commitPathFor(peer.file)).bytes);
  if (notes.projectId === projectId && Array.isArray(notes.notes) && notes.notes.length === 2) {
    const offsetOf = id => {
      const offset = notes.notes.find(n => n.id === id)?.manuscript?.reference?.offsetUtf16;
      return Number.isSafeInteger(offset) ? offset : null;
    };
    out.noteOffset = offsetOf(firstNote.id);
    out.peerOffset = offsetOf(neighborNote.id);
    const matches = (note, leaf, body, source, offset) => {
      try { mac16Note(notes.notes, note.id, leaf, body, source, offset, note); return true; } catch { return false; }
    };
    out.notesExact = matches(firstNote, scene.leaf, f.noteText, text, 82) &&
      matches(neighborNote, peer.leaf, f.siblingNoteText, f.siblingText, 25);
  }
  const verified = await projectTransaction.readVerifiedProjectTransaction({ scenePath: scene.file, manifestPath: scene.manifestPath });
  for (const [file, role] of [[scene.file, sceneFile], [scene.manifestPath, manifestFile], [markerFile, rawMarker], [notesFile, rawNotes]]) {
    assert.deepEqual(markdownFile(file).proof, role.proof);
  }
  out.authority = verified.transactionId === durable?.transactionId && verified.revision === durable.revision &&
    verified.sceneDigest === out.scene && verified.manifestDigest === out.manifest &&
    verified.transactionId === marker.transactionId && verified.noteState?.afterDigest === out.notes;
  if (!out.authority || !out.v5 || !out.notesExact || !out.peerExact) return null;
  try {
    const projection = buildNotesReadModel(notes, { projectId });
    const [note] = projection.notes.filter(item => item.id === firstNote.id && !item.deleted);
    return digest(note?.contentHash);
  } catch {
    return null; // Optional projection identity cannot change the physical evidence.
  }
}

async function mac16HistorySession(session, phase, exercise, trace, deadline = performance.now() + workWindowMs) {
  trace.phase(phase);
  const { root, asar, executable, tmp, sealed, assertProfile } = session;
  trace.at('profile-identity');
  assertProfile();
  trace.at('package-role-pins');
  assert.deepEqual([markdownFile(asar).proof, markdownFile(executable).proof], sealed);
  trace.at('child-budget');
  workTimeout(deadline, workWindowMs);
  trace.at('child-spawn');
  const child = spawn(executable, ['--remote-debugging-pipe'], {
    cwd: root,
    env: { HOME: process.env.HOME, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: tmp, YALKEN_AUTONOMOUS_APP_PATH_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  trace.at('child-close-watch');
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  trace.at('child-output');
  child.stdout.resume();
  child.stderr.resume();
  const confirm = phase === 'warm' ? mac16Confirmations(trace) : null;
  const focusFrame = phase === 'cold' ? null : mac16FocusFrameWitness();
  trace.at('pipe-setup');
  const notesObserver = phase === 'warm' ? mac16NotesObserver() : null;
  const firstRenderer = phase === 'warm' && session.diagnostic.bundleHash !== mac16NotesBundle
    ? mac16FirstRendererCallObserver() : null;
  const pipe = connectPipe(child, focusFrame ? event => {
    notesObserver?.event(event);
    firstRenderer?.event(event);
    focusFrame.observe(event);
    confirm?.observe(event);
  } : undefined, confirm ? 3 : 1);
  const cdp = (method, params, sessionId, timeout = 10000, focusReply) =>
    pipe(method, params, sessionId, workTimeout(deadline, timeout), focusReply);
  const rendererPath = join(asar, 'src', 'renderer', 'index.html');
  let completed = false;
  try {
    trace.at('child-pid');
    assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0);
    trace.at('editor-startup');
    const driver = await mac14Editor(cdp, rendererPath, 'MAC-16', trace);
    trace.at('session-exercise');
    const result = await exercise({ driver, cdp, rendererPath, confirm, focusFrame, deadline, pid: child.pid,
      trace, mark: trace.checkpoint, notesObserver, firstRenderer, diagnostic: session.diagnostic });
    trace.at('session-confirm-sequence');
    confirm?.complete();
    completed = true;
    return { pid: child.pid, result };
  } catch (error) {
    trace.fail(error);
    throw error;
  } finally {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    trace.at('eof-input-close');
    child.stdio[3].end();
    const inBudget = Math.max(0, Math.min(quitWindowMs, deadline - performance.now()));
    trace.at('eof-await');
    const outcome = await Promise.race([exited, delay(inBudget, null, { ref: false })]);
    if (!outcome) {
      trace.at('eof-stream-cleanup');
      child.stdio.forEach(stream => stream?.destroy());
      child.unref();
    }
    trace.at('eof-receipt');
    receipt('mac16-history-eof', { phaseName: phase, pid: child.pid, outcome, alreadyExited });
    if (completed) {
      trace.at('eof-confirm-sequence');
      confirm?.complete();
      trace.at('eof-confirm-replies');
      pipe.assertConfirmReplies();
      assert.ok(mac14EofAccepted('eof', outcome, alreadyExited, performance.now() <= deadline, trace));
    }
  }
}

function mac16PreparedNoteIntent(projection, { projectId, leaf, content, text, offset, body, documentHash }) {
  const author = projection?.manuscriptAuthoring;
  assert.deepEqual([projection?.ok, projection?.state, projection?.scope, projection?.projectId, projection?.documentHash],
    [true, 'ready', 'manuscript', projectId, documentHash], 'MAC-16 fresh Notes projection');
  assert.deepEqual([author?.available, author?.projectId, author?.sceneId, author?.expectedSceneSha256, author?.sourceTextSha256],
    [true, projectId, leaf, sha256(content), sha256(text)], 'MAC-16 saved note source');
  assert.ok(typeof author.subjectId === 'string' && author.subjectId.length > 0, 'MAC-16 current authoring subject');
  const document = documentCodec.buildParagraphDocumentFromText(body);
  const manuscript = manuscriptNotes.bindManuscriptPayload({
    kind: 'footnote', body: document, sceneId: leaf, offsetUtf16: offset, sceneContent: content,
  });
  assert.equal(manuscriptNotes.validateNoteBody(document).text, body);
  const payload = {
    projectId, subjectId: author.subjectId, expectedSceneSha256: author.expectedSceneSha256,
    expectedDocumentHash: documentHash,
    manuscript: { kind: 'footnote', offsetUtf16: offset, bodyJson: JSON.stringify(document) },
  };
  return { payload, manuscript };
}

async function mac16PreparedAuthority({ scenePath, manifestPath, proof }, documents, archived, trace, stage) {
  const witness = { stage, outcome: 'refused' };
  const markerPath = projectTransaction.commitPathFor(scenePath);
  let verifierManifest;
  const fsAdapter = { ...fsPromises, async readFile(file, encoding) {
    if (file === markerPath) {
      trace.at('prepared-wp201-marker-physical-read');
      const { bytes, proof: markerProof } = markdownFile(file);
      witness.marker = markerProof;
      const text = bytes.toString('utf8');
      assert.equal(encoding, 'utf8');
      assert.ok(bytes.equals(Buffer.from(text, 'utf8')));
      assert.deepEqual(markerProof, proof[relative(documents, markerPath)]);
      trace.at('prepared-wp201-marker-binding');
      const { scenePath: scene, manifestPath: manifest, manifestDigest, transactionId, revision } = JSON.parse(text);
      assert.deepEqual([scene, manifest], [scenePath, manifestPath]);
      assert.match(manifestDigest, /^[a-f0-9]{64}$/u);
      assert.match(transactionId, /^[a-f0-9]{64}$/u);
      assert.ok(Number.isSafeInteger(revision));
      witness.markerClaim = { manifestDigest, transactionId, revision };
      trace.at('prepared-wp201-manifest-digest');
      assert.equal(manifestDigest, verifierManifest?.sha256);
      trace.at('prepared-wp201-cohort');
      return text;
    }
    if (file !== manifestPath) return fsPromises.readFile(file, encoding);
    trace.at('prepared-wp201-manifest-physical-read');
    assert.equal(encoding, 'utf8');
    assert.equal(verifierManifest, undefined, 'expected one WP201 manifest read');
    const observed = markdownFile(file);
    const text = observed.bytes.toString('utf8');
    verifierManifest = observed.proof;
    witness.verifierManifest = { ...verifierManifest, utf8Sha256: sha256(text) };
    trace.at('prepared-wp201-manifest-utf8-roundtrip');
    assert.ok(observed.bytes.equals(Buffer.from(text, 'utf8')));
    trace.at('prepared-wp201-cohort');
    return text;
  } };
  try {
    trace.at('prepared-wp201-cohort');
    const wp201 = await projectTransaction.readVerifiedProjectTransaction({ scenePath, manifestPath, fsAdapter });
    const { transactionId, revision, sceneDigest, manifestDigest } = wp201;
    const transaction = { transactionId, revision, sceneDigest, manifestDigest };
    witness.transaction = transaction;
    trace.at('prepared-wp201-scene-digest');
    assert.equal(sceneDigest, proof[relative(documents, scenePath)]?.sha256);
    assert.equal(sceneDigest, sha256(archived));
    trace.at('prepared-manifest-physical-read');
    const physical = markdownFile(manifestPath).proof;
    witness.physicalManifest = physical;
    trace.at('prepared-manifest-physical-identity');
    assert.deepEqual(physical, verifierManifest);
    assert.deepEqual(physical, proof[relative(documents, manifestPath)]);
    trace.at('prepared-wp201-manifest-digest');
    assert.equal(manifestDigest, physical.sha256);
    witness.outcome = 'matched';
    return transaction;
  } catch (error) {
    if (typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/u.test(error.code)) witness.refusal = error.code;
    throw error;
  } finally {
    if (stage) receipt('mac16-prepared-authority', witness);
  }
}

async function mac16ReadPreparedBook(root, prepared, trace, stage) {
  const { projectId, first, sibling, book, documents, firstNote, neighborNote, neighborTransaction } = prepared;
  const { intro, passage, siblingText, noteText, siblingNoteText } = mac16Fixture;
  assert.notEqual(first, sibling);
  const selected = mac16Scene(book, projectId, first, trace);
  const neighbor = mac16Scene(book, projectId, sibling, trace);
  const archived = readOwnedFile(selected.file);
  mac16KnownScene(archived, intro + passage);
  assert.notEqual(selected.file, neighbor.file);
  trace.at('prepared-neighbor-read');
  const neighborBefore = [markdownFile(neighbor.file), markdownFile(neighbor.file + '.wp201-commit.json')];
  mac16KnownScene(neighborBefore[0].bytes, siblingText);
  const marker = JSON.parse(neighborBefore[1].bytes);
  trace.at('prepared-neighbor-wp201');
  assert.deepEqual([marker.scenePath, marker.manifestPath, marker.sceneDigest, marker.transactionId, marker.revision, marker.manifestDigest],
    [neighbor.file, selected.manifestPath, sha256(neighborBefore[0].bytes),
      neighborTransaction.transactionId, neighborTransaction.revision, neighborTransaction.manifestDigest]);
  const { notes } = mac16Notes(book, projectId, false, trace);
  assert.equal(notes.length, 2);
  assert.notEqual(firstNote.id, neighborNote.id);
  mac16Note(notes, firstNote.id, selected.leaf, noteText, intro + passage, 49, firstNote, trace);
  mac16Note(notes, neighborNote.id, neighbor.leaf, siblingNoteText, siblingText, 25, neighborNote, trace);
  trace.at('prepared-inventory-physical-read');
  const protectedBook = mac07ReadProtected(documents, book, projectId, first, root, true);
  const transaction = await mac16PreparedAuthority(protectedBook, documents, archived, trace, stage);
  return { selected, neighbor, neighborBefore, archived, protectedBook, transaction };
}

function mac16AssertPreparedReadback(before, after, trace, stage, qualifyStartup) {
  // Opening the same scene may refresh the profile's continuity revision.
  const protectedRoles = ({ protectedBook, ...book }) => {
    const { proof: _proof, continuity: { revision: _revision, ...continuity }, ...roles } = protectedBook;
    return { ...book, protectedBook: { ...roles, continuity } };
  };
  trace?.at('prepared-book-source');
  assert.deepEqual(protectedRoles(after), protectedRoles(before));
  const prior = before.protectedBook.proof;
  const current = after.protectedBook.proof;
  trace?.at('prepared-book-inventory');
  let outcome = 'refused';
  try {
    if (qualifyStartup) qualifyStartup(prior, current);
    else assert.deepEqual(current, prior);
    outcome = 'matched';
  } finally {
    if (stage) {
      const added = Object.keys(current).filter(role => !Object.hasOwn(prior, role));
      const missing = Object.keys(prior).filter(role => !Object.hasOwn(current, role));
      const changed = Object.keys(prior).filter(role => Object.hasOwn(current, role) &&
        JSON.stringify(prior[role]) !== JSON.stringify(current[role]));
      const bounded = roles => ({ count: roles.length, roles: roles.slice(0, 16).map(role => role.slice(0, 128)) });
      receipt('mac16-prepared-inventory', { stage, outcome, added: bounded(added), missing: bounded(missing),
        changed: { ...bounded(changed), stamps: changed.slice(0, 16).map(role => [prior[role], current[role]]) } });
    }
  }
}

function mac16FirstStartupInventory(book, documents) {
  assert.ok(isWithin(documents, book));
  const allowed = new Set([
    'materials/Вырезки', 'materials/Заметки', 'materials/Идеи_черновики', 'materials/Исследования',
    'reference/Локации', 'reference/Персонажи', 'reference/События_таймлайн', 'reference/Термины_глоссарий',
    '.yalken', '.yalken/recovery', 'backups/revision-bridge-apply-journal',
  ].map(role => relative(documents, join(book, role))));
  let checked = false;
  return (before, after) => {
    assert.equal(checked, false, 'MAC-16 startup already qualified');
    checked = true;
    const added = Object.keys(after).filter(role => !Object.hasOwn(before, role));
    const childCounts = new Map();
    for (const role of added) {
      assert.ok(allowed.has(role) && !Object.hasOwn(after[role], 'sha256'), 'unexpected startup role: ' + role);
      const parent = dirname(role);
      assert.ok(Object.hasOwn(after, parent) && !Object.hasOwn(after[parent], 'sha256'));
      assert.deepEqual([after[role].dev, after[role].uid], [after[parent].dev, after[parent].uid]);
      childCounts.set(parent, (childCounts.get(parent) ?? 0n) + 1n);
    }
    for (const [role, prior] of Object.entries(before)) {
      assert.ok(Object.hasOwn(after, role), 'protected role disappeared: ' + role);
      const current = after[role];
      const children = childCounts.get(role);
      if (children === undefined) {
        assert.deepEqual(current, prior, 'protected role changed: ' + role);
        continue;
      }
      assert.ok(!Object.hasOwn(prior, 'sha256') && !Object.hasOwn(current, 'sha256'));
      const { mtimeNs: _beforeMtime, ctimeNs: _beforeCtime, nlink: oldLinks, ...oldIdentity } = prior;
      const { mtimeNs: _afterMtime, ctimeNs: _afterCtime, nlink: newLinks, ...newIdentity } = current;
      assert.deepEqual(newIdentity, oldIdentity, 'startup parent identity changed: ' + role);
      assert.equal(BigInt(newLinks) - BigInt(oldLinks), children, 'unexpected startup parent link count: ' + role);
    }
  };
}

async function mac16CreateSibling(driver, projectId, roman, parent, sameFrame, trace) {
  const { evaluate, send, click, readTree } = driver;
  const name = 'Соседняя сцена MAC16';
  const parentId = JSON.stringify(parent.nodeId);
  const title = JSON.stringify(name);
  await sameFrame();
  trace.at('sibling-parent-focus');
  assert.equal(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('#left-panel-project .tree__row')]
      .filter(row => row.dataset.navigatorRowId === ${parentId} && row.isConnected && row.getClientRects().length);
    if (rows.length !== 1) return false;
    rows[0].focus();
    return document.activeElement === rows[0];
  })()`), true);
  trace.at('sibling-context-menu');
  await markdownKey(send, 'F10', 'F10', 121, 8);
  const menuCommand = '[data-context-menu]:not([hidden]) button[data-command-id="cmd.project.tree.createNode"]:not(:disabled)';
  await until(() => evaluate(`Boolean(document.activeElement?.matches(${JSON.stringify(menuCommand)})
    && document.activeElement.textContent === 'Новая сцена')`), 'MAC-16 stock scene creation command');
  await sameFrame();
  await click(menuCommand);
  trace.at('sibling-name-dialog');
  await until(() => evaluate(`(() => {
    const dialog = document.querySelector('dialog[open][aria-labelledby="link-dialog-title"]');
    const input = dialog?.querySelector('#link-dialog-address');
    return dialog?.querySelector('#link-dialog-title')?.textContent === 'Название сцены'
      && input === document.activeElement && input.value === '';
  })()`), 'MAC-16 owned scene name dialog');
  await sameFrame();
  await send('Input.insertText', { text: name });
  assert.equal(await evaluate(`document.querySelector('dialog[open] #link-dialog-address') === document.activeElement
    && document.activeElement.value === ${title}`), true);
  trace.at('sibling-create-submit');
  await markdownKey(send, 'Enter', 'Enter', 13);

  // The renderer's Create handler reloads the navigator. The read-only tree query
  // can confirm ownership, but it cannot publish the new row consumed by Open.
  trace.at('sibling-visible-publication');
  const sibling = await until(() => evaluate(`(() => {
    const rows = [...document.querySelectorAll('#left-panel-project .tree__row')]
      .filter(row => row.dataset.navigatorParentNodeId === ${parentId} && row.isConnected && row.getClientRects().length
        && row.querySelector('.tree__label')?.textContent === ${title});
    return rows.length === 1 ? rows[0].dataset.navigatorRowId : null;
  })()`), 'MAC-16 visible published sibling row');
  await sameFrame();
  trace.at('sibling-tree-identity');
  assert.match(sibling, /^tree-node-[a-f0-9]{32}$/u);
  const tree = await readFreshTree(readTree, 'MAC-16 published fixture tree');
  assert.deepEqual([tree?.ok, tree?.projectId], [true, projectId]);
  const newRoman = requireTreeChild(tree.root, roman.nodeId, 'roman-root');
  const newParent = requireTreeChild(newRoman, parent.nodeId, 'chapter-folder');
  const published = requireTreeChild(newParent, sibling, 'scene');
  assert.equal(published.label, name);
  const priorIds = newParent.children.filter(child => child.nodeId !== sibling).map(child => child.nodeId);
  assert.deepEqual(priorIds, parent.children.map(child => child.nodeId));
  return sibling;
}

async function exerciseMac16History({ driver, cdp, rendererPath, confirm, focusFrame, deadline, trace, mark, pid, notesObserver, firstRenderer, diagnostic }, root, prepared, startup) {
  const { intro, insertion, passage, siblingText, noteText, siblingNoteText, projectName } = mac16Fixture;
  const archive = intro + passage;
  const current = intro + insertion + passage;
  const offset = text => text.indexOf('маяк') + 'маяк'.length;
  const siblingOffset = siblingText.indexOf(' подъём');
  trace.at('fixture-offsets');
  assert.deepEqual([offset(current), offset(archive), siblingOffset], [82, 49, 25]);
  const documents = join(root, 'Documents');
  const book = join(documents, 'craftsman', projectName);
  const { send, evaluate, click, command, readTree, waitSave } = driver;
  trace.at('frame-observer-bind');
  focusFrame.begin(driver);
  trace.at('page-enable');
  await send('Page.enable');
  trace.at('frame-initial');
  const frame = await markdownTopFrame(driver, cdp, rendererPath, trace);
  const sameFrame = async () => {
    trace.at('frame-current');
    assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath, trace), frame);
  };
  trace.at('authoring-observer');
  assert.equal(await evaluate('(' + mac16ObserveAuthoring + ')()'), true);

  let projectId, first;
  if (prepared) {
    ({ projectId, first } = prepared);
    assert.deepEqual([prepared.book, prepared.documents], [book, documents]);
  } else {
    trace.at('create-reply');
    const created = await command('mac16-own-book', 'cmd.project.lifecycle.create', { projectName });
    ({ projectId, documentId: first } = created);
    trace.at('create-fields');
    assert.ok(trace.test('create-flag', created.created) && trace.test('create-stage10', created.stage10Bootstrap?.ok)
      && trace.test('create-project', projectId) && trace.test('create-scene', first));
  }
  const editor = timeout => evaluate('(' + mac16ReadEditor + ')()', timeout);
  const history = () => evaluate('(' + mac16ReadHistory + ')()');
  const visible = (id, value, after = 0) => until(async () => {
    trace.at('visible-read');
    const state = await editor();
    if (state?.sceneId !== id) { trace.at(state == null ? 'visible-absent' : 'visible-scene'); return false; }
    if (!(state.epoch > 0)) { trace.at('visible-epoch'); return false; }
    if (state.save !== 'Save: saved') { trace.at('visible-saved-status'); return false; }
    if (!(state.wire?.serial > after)) { trace.at('visible-serial'); return false; }
    if (state.wire.last?.projectId !== projectId) { trace.at('visible-published-project'); return false; }
    if (state.wire.last.documentId !== id) { trace.at('visible-published-scene'); return false; }
    trace.at('visible-document');
    if (value !== undefined && documentCodec.deriveVisibleTextFromDocument(state.doc) !== value) return false;
    trace.at(undefined);
    return state;
  }, 'MAC-16 current published scene');
  const focusEnd = async id => {
    const state = await visible(id);
    const owner = JSON.stringify({ documentId: id, documentEpoch: state.epoch });
    const focusToken = focusFrame.focusToken(frame);
    trace.at('focus-frame');
    await sameFrame();
    trace.at('focus-pin');
    await evaluate('window.__mac16FocusOwner = {}; window.__mac16FocusDocument = document; true');
    const { expression, site } = mac16FocusRequest(owner);
    await until(async timeout => {
      trace.at('focus-evaluate');
      const current = () => focusFrame.focusCurrent(frame, focusToken);
      const focused = await evaluate(expression, timeout, { site, current, record: trace.at });
      if (!focused) trace.at(focused === false ? 'focus-not-active' : 'focus-result-unavailable');
      return focused;
    }, 'MAC-16 owned editor focus');
    return state;
  };
  const key = (name, code) => markdownKey(send, name, name, code);
  const typeText = async value => {
    for (const [index, line] of value.split('\n').entries()) {
      trace.at('input-line-break');
      if (index) await key('Enter', 13);
      trace.at('input-text');
      if (line) await send('Input.insertText', { text: line });
    }
  };
  const save = async (id, text, observation, readBefore = editor) => {
    trace.at('save-dirty-status');
    await waitSave('Save: unsaved', 'MAC-16 scoped author input');
    trace.at('save-initial-editor');
    const before = await readBefore();
    trace.at('save-reply');
    await command('mac16-setup-save', 'cmd.project.save');
    trace.at('save-saved-status');
    await waitSave('Save: saved', 'MAC-16 ordinary setup Save');
    const after = await visible(id, text);
    if (observation && before?.epoch === after.epoch && before?.sceneId === id &&
        before.wire?.last?.projectId === projectId && before.wire.last.documentId === id &&
        before.wire.serial === after.wire.serial && after.wire.ack?.dirty === false &&
        after.wire.ack.saved === after.wire.ack.latest) {
      observation.ack = after.wire.ack.saved;
      observation.ackCount = after.wire.ackCount - before.wire.ackCount;
      observation.epoch = after.epoch;
    }
    trace.at('save-pending');
    assert.equal(after.pending, false);
    trace.at('save-ack-count');
    assert.ok(after.wire.ackCount > before.wire.ackCount);
    trace.at('save-ack-agreement');
    assert.deepEqual([after.wire.ack.dirty, after.wire.ack.saved], [false, after.wire.ack.latest]);
    trace.at('save-document');
    assert.deepEqual(after.doc, mac16Document(text));
    trace.at('save-scene-role');
    const scene = mac16Scene(book, projectId, id, trace);
    trace.at('save-v2');
    mac16KnownScene(readOwnedFile(scene.file), text);
    trace.at('save-wp201');
    const durable = await mac07CheckSavedAuthority({ scenePath: scene.file, manifestPath: scene.manifestPath }, trace);
    trace.at('save-wp201-revision');
    assert.equal(durable.revision, after.wire.ack.saved);
    return durable;
  };
  const open = async id => {
    trace.at('open-prior-serial');
    const before = (await editor())?.wire.serial || 0;
    trace.at('open-reply-scene');
    assert.equal((await command('mac16-setup-open', 'cmd.project.document.open', { projectId, nodeId: id })).documentId, id);
    return visible(id, undefined, before);
  };

  if (!prepared) {
    const queryNotes = () => evaluate(`window.electronAPI.invokeWorkspaceQueryBridge(${JSON.stringify({
      queryId: 'query.projectNotes', payload: { projectId, scope: 'manuscript' },
    })})`);
    const saveWithNote = async (id, text, at, body) => {
      await open(id);
      await focusEnd(id);
      await typeText(text);
      const transaction = await save(id, text);
      const scene = mac16Scene(book, projectId, id, trace);
      const content = mac16KnownScene(readOwnedFile(scene.file), text);
      const prior = mac16Notes(book, projectId, true, trace);
      const before = await visible(id, text);
      assert.equal(before.pending, false);
      await sameFrame();
      trace.at('prepared-note-intent');
      const { payload, manuscript } = mac16PreparedNoteIntent(await queryNotes(), {
        projectId, leaf: scene.leaf, content, text, offset: at, body, documentHash: computeNotesHash(prior),
      });
      const currentEditor = await editor();
      assert.deepEqual(currentEditor, before, 'MAC-16 note source changed after query');
      await sameFrame();
      trace.at('prepared-note-create');
      const result = await command('mac16-prepared-note-created', 'cmd.project.notes.create', payload);
      assert.deepEqual([result?.ok, result?.receipt?.commandId, result?.receipt?.operation],
        [true, 'cmd.project.notes.create', 'create']);
      const noteId = result.receipt.noteId;
      assert.ok(typeof noteId === 'string' && noteId.length > 0 && !prior.notes.some(note => note.id === noteId));
      assert.deepEqual([result.note?.id, result.note?.body, result.note?.manuscript], [noteId, body, manuscript]);
      await sameFrame();
      trace.at('prepared-note-readback');
      const final = mac16Notes(book, projectId, false, trace);
      const projection = await queryNotes();
      assert.deepEqual([projection?.ok, projection?.projectId, projection?.documentHash, computeNotesHash(final)],
        [true, projectId, result.receipt.documentHash, result.receipt.documentHash]);
      const shown = projection.notes.filter(note => note.id === noteId);
      assert.equal(shown.length, 1);
      assert.deepEqual([shown[0].body, shown[0].manuscript], [body, manuscript]);
      assert.deepEqual(final.notes.filter(note => note.id !== noteId), prior.notes);
      const note = mac16Note(final.notes, noteId, scene.leaf, body, text, at, undefined, trace);
      return { note, transaction };
    };

    mark('sibling-setup');
    await visible(first);
    trace.at('tree-reply');
    const tree = await readFreshTree(readTree, 'MAC-16 owned fixture tree');
    trace.at('tree-project');
    assert.deepEqual([tree?.ok, tree?.projectId], [true, projectId]);
    trace.at('tree-roman');
    const roman = tree.root.children.find(node => node.kind === 'roman-root');
    const parent = roman?.children.find(node => node.kind === 'chapter-folder' && node.children.some(child => child.nodeId === first));
    trace.at('tree-parent');
    assert.ok(parent?.nodeId);
    const sibling = await mac16CreateSibling(driver, projectId, roman, parent, sameFrame, trace);
    assert.notEqual(sibling, first);
    const { note: neighborNote, transaction: neighborTransaction } = await saveWithNote(sibling, siblingText, siblingOffset, siblingNoteText);
    mark('selected-setup');
    const { note: firstNote, transaction } = await saveWithNote(first, archive, offset(archive), noteText);
    const fixture = { projectId, first, sibling, documents, book, firstNote, neighborNote, neighborTransaction };
    trace.at('prepared-book-readback');
    const readback = await mac16ReadPreparedBook(root, fixture, trace);
    assert.deepEqual(readback.transaction, transaction);
    return { ...fixture, readback };
  }

  mark('checkpoint-setup');
  const { firstNote, neighborNote } = prepared;
  const beforeOpen = await mac16ReadPreparedBook(root, prepared, trace, 'warm-before-open');
  mac16AssertPreparedReadback(startup.readback, beforeOpen, trace, 'warm-startup', startup.qualify);
  await open(first);
  await mac16VisibleReference(editor, first, noteText, offset(archive), trace);
  const readback = await mac16ReadPreparedBook(root, prepared, trace, 'warm-after-open');
  mac16AssertPreparedReadback(beforeOpen, readback, trace, 'warm-open');
  const { selected, neighbor, neighborBefore, archived } = readback;
  trace.at('history-tab');
  await click('[data-right-tab="history"]');
  trace.at('history-ready');
  await until(async () => (await history())?.state === 'ready', 'MAC-16 owned History');
  trace.at('checkpoint-before-inventory');
  const snapshots = mac16SnapshotPaths(selected.file);
  trace.at('checkpoint-frame');
  await sameFrame();
  trace.at('checkpoint-create-input');
  await click(mac16History + ' [data-scene-history-checkpoint]:not(:disabled)');
  trace.at('checkpoint-status');
  let checkpointStatusCode;
  try {
    await until(async () => {
      try {
        return await evaluate('document.querySelector("#status")?.textContent === "Снимок истории создан"');
      } catch (error) {
        checkpointStatusCode = 'CHECKPOINT_STATUS_READ_REJECTED';
        throw error;
      }
    }, 'MAC-16 new checkpoint status', undefined, () => { checkpointStatusCode = 'CHECKPOINT_STATUS_DEADLINE'; });
  } catch (error) {
    if (checkpointStatusCode) trace.fail(error, checkpointStatusCode);
    throw error;
  }
  trace.at('checkpoint-created-role');
  const chosen = mac16AddedSnapshot(snapshots, selected.file, archived);
  mark('current-setup');
  const initialFrame = focusFrame.focusToken(frame);
  await focusEnd(first);
  const caretSource = await mac16ReadPreparedBook(root, prepared, trace);
  assert.deepEqual(caretSource.transaction, readback.transaction, 'MAC-16 verified insertion source');
  // The retained physical note has just been rechecked at offset 49.
  let previousNoteHash;
  try { previousNoteHash = toPublicNote(firstNote)?.contentHash; } catch { /* Optional evidence only. */ }
  const beforeCaret = await visible(first, archive);
  trace.at('caret-before-end');
  assert.equal(beforeCaret.to, archive.length);
  assert.deepEqual(beforeCaret.doc, mac16Document(archive));
  assert.deepEqual(beforeCaret.widgets, [{ label: 'Сноска 1: ' + noteText, ordinal: '1', offset: offset(archive) }]);
  const caretFrame = focusFrame.focusToken(frame);
  const [line, trailing, ...extra] = insertion.split('\n');
  assert.ok(line && trailing === '' && extra.length === 0, 'MAC-16 exact native insertion pair');
  const steps = [
    { kind: 'text', text: line, position: 20 + line.length, offset: intro.length + line.length,
      doc: mac16Document(intro + line + passage) },
    { kind: 'enter', position: 22 + line.length, offset: intro.length + line.length + 1, doc: mac16Document(current) },
  ];
  const sendOwned = async (method, params) => {
    const result = await cdp(method, params, frame.sessionId, undefined, true);
    if (!result.qualifies()) throw mac16InsertionRefusal(null, 'session reply');
    return result.reply;
  };
  await mac16InsertAtQualifiedCaret({ send: sendOwned }, sameFrame, () => focusFrame.focusCurrent(frame, caretFrame), {
    before: beforeCaret, projectId, sourceText: archive, offset: intro.length, revision: caretSource.transaction.revision, steps,
  }, trace, async () => {
    const currentSource = await mac16ReadPreparedBook(root, prepared, trace);
    assert.deepEqual(currentSource, caretSource, 'MAC-16 unchanged insertion source cohort');
  });
  const observed = { ...diagnostic.binding, driverPid: process.pid, appPid: pid, project: projectId, scene: first,
    peer: prepared.sibling, note: firstNote.id, peerNote: neighborNote.id, widget: 'UNOBSERVED',
    ownedDecoration: { state: 'UNAVAILABLE', ackState: 'UNKNOWN' }, physical: {} };
  const expectedNotes = { project: projectId, scene: first, leaf: selected.leaf, textHash: sha256(current),
    url: pathToFileURL(join(dirname(rendererPath), 'editor.bundle.js')).href,
    selectedNote: { id: firstNote.id, leaf: selected.leaf, offset: 82, body: noteText, textHash: sha256(current) },
    peerNote: { id: neighborNote.id, leaf: neighbor.leaf, offset: 25, body: siblingNoteText, textHash: sha256(siblingText) } };
  await notesObserver.arm(driver, frame, expectedNotes, diagnostic.bundleHash);
  await firstRenderer?.arm({
    driver, ownerFrame: frame, owner: expectedNotes, sites: diagnostic.firstNotes,
    isCurrent: () => focusFrame.focusCurrent(frame, caretFrame),
    async sendBound(method, params, timeout) {
      const result = await cdp(method, params, frame.sessionId, timeout, true);
      if (!result.qualifies()) throw new Error('MAC-16 renderer call observation reply unbound');
      return result.reply;
    },
  });
  const stockWidgetRead = '(' + mac16WidgetOnScreen + ')((' + mac16ReadEditor + ')())';
  const withOwnedDecoration = mac16WithOwnedDecoration;
  let firstOwned, finalSample;
  let beforeOwned, sampledDecoration = false, observedNoteHash = null, savedNoteHash = null;
  const readBeforeOwned = async () => {
    const frameCurrent = focusFrame.focusCurrent(frame, caretFrame);
    const state = frameCurrent ? await evaluate(withOwnedDecoration('(' + mac16ReadEditor + ')()', null)) : await editor();
    beforeOwned = frameCurrent && focusFrame.focusCurrent(frame, caretFrame) ? state : null;
    return state;
  };
  const expectedDecoration = { noteId: firstNote.id, offset: offset(current) };
  const observedEditor = async timeout => {
    const firstPoll = !sampledDecoration;
    sampledDecoration = true;
    const frameCurrent = firstPoll && focusFrame.focusCurrent(frame, caretFrame);
    const state = await evaluate(frameCurrent ? withOwnedDecoration(stockWidgetRead, expectedDecoration) : stockWidgetRead, timeout);
    if (state) {
      const owned = state.sceneId === first && state.epoch === observed.epoch && state.wire?.last?.projectId === projectId &&
        state.wire.last.documentId === first && state.wire.ack?.saved === observed.ack && state.sameView !== false &&
        !state.pending && state.save === 'Save: saved' && documentCodec.deriveVisibleTextFromDocument(state.doc) === current;
      observed.widget = !owned ? 'FOREIGN' : state.widgets.length === 0 ? 'MISSING' :
        state.widgets.length === 1 && state.widgets[0].label === 'Сноска 1: ' + noteText &&
        state.widgets[0].ordinal === '1' && state.widgets[0].offset === 82 ? 'EXPECTED' : 'OTHER';
      observed.onScreen = typeof state.onScreen === 'boolean' ? state.onScreen : null;
      if (firstPoll) {
        const sample = state.ownedDecoration;
        const currentBinding = state.sceneId === first && state.wire?.last?.projectId === projectId &&
          state.wire.last.documentId === first && state.sameView !== false;
        if (!frameCurrent || !focusFrame.focusCurrent(frame, caretFrame) || !currentBinding ||
            beforeOwned?.ownedDecoration?.state === 'FOREIGN' || sample?.state === 'FOREIGN' ||
            (beforeOwned && (beforeOwned.sceneId !== first || beforeOwned.epoch !== state.epoch ||
              beforeOwned.wire?.last?.projectId !== projectId || beforeOwned.wire?.last?.documentId !== first ||
              beforeOwned.wire?.serial !== state.wire?.serial))) {
          observed.ownedDecoration = { state: 'FOREIGN', ackState: 'UNKNOWN' };
        } else {
          const callbacks = state.wire?.ackCount - beforeOwned?.wire?.ackCount;
          if (beforeOwned?.ownedDecoration?.state === 'OWNED' && sample?.state === 'OBSERVED' && owned &&
              Number.isSafeInteger(observed.ack) && observed.ack > 0 && state.wire.ack?.latest === observed.ack &&
              state.wire.ack.dirty === false && Number.isSafeInteger(callbacks) && callbacks >= 1 && callbacks === observed.ackCount) {
            firstOwned = state;
            observedNoteHash = sample.noteHash;
            observed.ownedDecoration = { state: 'OBSERVED', ackState: callbacks === 1 ? 'EXACT' : 'AMBIGUOUS',
              count: sample.count, frame: sha256(JSON.stringify(frame)), bundle: diagnostic.rendererSHA,
              buttons: state.widgets.length, expectedButton: observed.widget === 'EXPECTED', onScreen: observed.onScreen === true };
          }
        }
      }
    }
    return state;
  };
  await mac16ObserveSaveWindow(observed, notesObserver, {
    save: () => save(first, current, observed, readBeforeOwned),
    widget: () => mac16VisibleReference(observedEditor, first, noteText, offset(current), trace, firstRenderer),
    firstRenderer,
    async physical(durable) {
      savedNoteHash = await mac16PostSavePhysical(observed.physical, prepared, readback, durable);
    },
    firstFailure: trace.fail,
    emit(phase, value) {
      const sample = mac16SaveSample(phase, value, observedNoteHash, previousNoteHash, savedNoteHash);
      receipt(phase, sample);
      if (phase === 'mac16-post-save') finalSample = { phase, ...sample };
    },
  });
  trace.at('current-v2-read');
  const fresh = readOwnedFile(selected.file);
  trace.at('expected-diff');
  const expectedDiff = mac16Diff(mac16KnownScene(archived, archive), mac16KnownScene(fresh, current), chosen.id);
  const protection = () => mac07ReadProtected(documents, book, projectId, first, root);
  trace.at('current-protected-read');
  const before = protection();
  trace.at('current-notes-read');
  const currentNotes = mac16Notes(book, projectId, false, trace).notes;
  assert.equal(currentNotes.length, 2);
  mac16Note(currentNotes, firstNote.id, selected.leaf, noteText, current, 82, firstNote, trace);
  mac16Note(currentNotes, neighborNote.id, neighbor.leaf, siblingNoteText, siblingText, siblingOffset, neighborNote, trace);
  trace.at('current-wp201');
  const baseline = await mac16CheckRebasedAuthority(before, trace);
  trace.at('current-manifest');
  const manifest = JSON.parse(markdownFile(selected.manifestPath).bytes);
  trace.at('history-view-pin');
  assert.equal(await evaluate('(' + mac16BindHistoryView + ')()'), true);
  trace.at('diff-current-editor');
  const late = await evaluate(withOwnedDecoration('(' + mac16ReadEditor + ')()', expectedDecoration, true));
  const beforeEditor = late.editor;
  trace.at('diff-current-editor-authority');
  assert.ok(trace.test('diff-editor-view', beforeEditor.sameView) && trace.test('diff-editor-pending', !beforeEditor.pending)
    && trace.test('diff-editor-ack', beforeEditor.wire.ack.saved === baseline.revision));
  mark('diff-and-cancel');
  trace.at('diff-frame');
  await sameFrame();
  const lateProof = mac16LateDecorationProof(finalSample, beforeOwned, firstOwned, late, { ...baseline,
    marker: before.proof[relative(documents, projectTransaction.commitPathFor(selected.file))]?.sha256,
    notes: before.proof[relative(documents, join(book, 'notes.craftsman.json'))]?.sha256,
  }, previousNoteHash, savedNoteHash, focusFrame.focusCurrent(frame, initialFrame));
  trace.at('diff-select-input');
  await click(mac16History + ' [data-scene-history-snapshot="' + chosen.id + '"]');
  await until(async () => {
    trace.at('diff-selected-state');
    const observed = await history();
    return trace.test('diff-state', observed?.state === 'ready')
      && trace.test('diff-selected-count', observed.selected.length === 1)
      && trace.test('diff-selected-checkpoint', observed.selected[0] === chosen.id);
  }, 'MAC-16 selected own checkpoint');
  trace.at('diff-visible-oracle');
  assert.deepEqual(await history(), expectedDiff);
  const unchanged = async () => {
    trace.at('cancel-protected');
    assert.deepEqual(protection(), before);
    trace.at('cancel-wp201');
    assert.deepEqual(await mac16CheckRebasedAuthority(before, trace), baseline);
    trace.at('cancel-editor');
    assert.deepEqual(await editor(), beforeEditor);
  };
  await unchanged();
  trace.at('cancel-confirm');
  await confirm.answer(driver, cdp, rendererPath, frame, mac16Restore, deadline,
    () => assert.deepEqual(protection(), before));
  await unchanged();
  trace.at('cancel-diff-oracle');
  assert.deepEqual(await history(), expectedDiff);
  receipt('mac16-history-cancel', { sceneId: first, snapshotId: chosen.id, transactionId: baseline.transactionId, lateProof });

  const related = [selected.file, selected.file + '.wp201-commit.json', selected.manifestPath, join(book, 'notes.craftsman.json')];
  const checkVersion = async (text, bytes, anchor, oldTx, oldProof, oldSnapshots, backupContent, previousEditor, undo) => {
    const published = await visible(first, text, previousEditor.serial);
    trace.at('version-publication-serial');
    assert.equal(published.wire.serial, previousEditor.serial + 1);
    trace.at('version-view-saved');
    assert.ok(trace.test('version-view', published.sameView) && trace.test('version-pending', !published.pending));
    // The stock editor advances this epoch on every admitted set-text publication.
    trace.at('version-epoch');
    assert.equal(published.epoch, previousEditor.epoch + 1);
    trace.at('version-published-bytes');
    assert.equal(published.wire.last.content, bytes.toString('utf8'));
    trace.at('version-ack-count');
    assert.equal(published.wire.ackCount, beforeEditor.wire.ackCount);
    trace.at('version-note-widget');
    assert.deepEqual(await mac16VisibleReference(editor, first, noteText, anchor, trace), [{
      label: 'Сноска 1: ' + noteText, ordinal: '1', offset: anchor,
    }]);
    trace.at('version-undo-affordance');
    await until(async () => (await history())?.undo === undo, 'MAC-16 receipt-bound Undo presentation');
    trace.at('version-protected-read');
    const saved = protection();
    trace.at('version-wp201');
    const transaction = await mac16CheckRebasedAuthority(saved, trace);
    trace.at('version-transaction');
    assert.notEqual(transaction.transactionId, oldTx.transactionId);
    trace.at('version-scene-digest');
    assert.equal(transaction.sceneDigest, sha256(bytes));
    trace.at('version-scene-bytes');
    assert.deepEqual(markdownFile(selected.file).bytes, bytes);
    trace.at('version-manifest');
    mac16AssertManifest(manifest, JSON.parse(markdownFile(selected.manifestPath).bytes));
    trace.at('version-notes-read');
    const { notes } = mac16Notes(book, projectId, false, trace);
    trace.at('version-note-cardinality');
    assert.equal(notes.length, 2);
    trace.at('version-current-note');
    mac16Note(notes, firstNote.id, selected.leaf, noteText, text, anchor, firstNote, trace);
    trace.at('version-neighbor-note');
    mac16Note(notes, neighborNote.id, neighbor.leaf, siblingNoteText, siblingText, siblingOffset, neighborNote, trace);
    trace.at('version-neighbor-files');
    assert.deepEqual([markdownFile(neighbor.file), markdownFile(neighbor.file + '.wp201-commit.json')], neighborBefore);
    trace.at('version-backup');
    const backup = mac16AddedSnapshot(oldSnapshots, selected.file, backupContent);
    trace.at('version-write-scope');
    mac16AssertOwnedWrite(oldProof, saved, related, backup, documents, trace);
    return { saved, transaction, editorVersion: { serial: published.wire.serial, epoch: published.epoch } };
  };

  mark('restore');
  trace.at('restore-prior-inventory');
  let previousSnapshots = mac16SnapshotPaths(selected.file);
  trace.at('restore-confirm');
  await confirm.answer(driver, cdp, rendererPath, frame, mac16Restore, deadline,
    () => assert.deepEqual(protection(), before));
  trace.at('restore-version');
  const restored = await checkVersion(archive, archived, 49, baseline, before, previousSnapshots, fresh,
    { serial: beforeEditor.wire.serial, epoch: beforeEditor.epoch }, true);
  receipt('mac16-history-restored', { sceneId: first, snapshotId: chosen.id, revision: restored.transaction.revision,
    transactionId: restored.transaction.transactionId, noteOffsetUtf16: 49 });
  mark('undo');
  trace.at('undo-prior-inventory');
  previousSnapshots = mac16SnapshotPaths(selected.file);
  trace.at('undo-confirm');
  await confirm.answer(driver, cdp, rendererPath, frame, mac16Undo, deadline,
    () => assert.deepEqual(protection(), restored.saved));
  trace.at('undo-version');
  const undone = await checkVersion(current, fresh, 82, restored.transaction, restored.saved, previousSnapshots, archived, restored.editorVersion, false);
  trace.at('undo-original-transaction');
  assert.notEqual(undone.transaction.transactionId, baseline.transactionId);
  receipt('mac16-history-undone', { sceneId: first, revision: undone.transaction.revision,
    transactionId: undone.transaction.transactionId, noteOffsetUtf16: 82 });
  return { projectId, first, current, book, documents, selected, undone };
}

async function mac16VisibleReference(editor, sceneId, noteText, offset, trace, firstRenderer) {
  const expected = [{ label: 'Сноска 1: ' + noteText, ordinal: '1', offset }];
  return until(async () => {
    trace?.at('widget-read');
    const state = await editor();
    if (state?.sceneId !== sceneId) { trace?.at('widget-scene'); return null; }
    if (state.widgets.length === 0) { trace?.at('widget-missing'); return null; }
    trace?.at('widget-view');
    assert.ok(state.sameView !== false);
    trace?.at('widget-count');
    assert.equal(state.widgets.length, 1);
    trace?.at('widget-label-ordinal');
    assert.deepEqual([state.widgets[0].label, state.widgets[0].ordinal], [expected[0].label, expected[0].ordinal]);
    // During normal remapping the same existing widget can still show its old offset.
    trace?.at('widget-offset');
    return state.widgets[0].offset === offset ? state.widgets : null;
  }, 'MAC-16 owned footnote widget at exact UTF-16 offset', undefined,
  (_, deadline) => firstRenderer?.deadline(deadline), deadline => firstRenderer?.startWindow(deadline));
}

async function mac16CheckRebasedAuthority(protectedBook, trace) {
  trace?.at('rebased-wp201-marker');
  const marker = JSON.parse(readOwnedFile(projectTransaction.commitPathFor(protectedBook.scenePath)));
  assert.deepEqual([marker.schemaVersion, marker.noteState?.mode],
    ['yalken.project-transaction.commit.v5', 'MANUSCRIPT_POINT_REBASE_V1']);
  const verified = await mac07CheckSavedAuthority(protectedBook, trace);
  assert.equal(verified.transactionId, marker.transactionId);
  return verified;
}

function mac16ColdStartupQualifier(book, documents, before) {
  assert.ok(isWithin(documents, book));
  const role = relative(documents, join(book, mac16RecoveryDirectory));
  let used = false;
  return after => {
    assert.equal(used, false, 'MAC-16 cold startup already qualified');
    used = true;
    for (const { proof } of [before, after]) {
      assert.ok(Object.hasOwn(proof, role) && !Object.hasOwn(proof[role], 'sha256') && proof[role].nlink === '2',
        'MAC-16 cold recovery must be an existing directory');
      assert.ok(!Object.keys(proof).some(path => path.startsWith(role + '/')), 'MAC-16 cold recovery must be empty');
    }
    const raw = before.proof[role];
    const { mtimeNs, ctimeNs } = after.proof[role];
    assert.ok(BigInt(mtimeNs) >= BigInt(raw.mtimeNs) && BigInt(ctimeNs) >= BigInt(raw.ctimeNs));
    // Both stock Review recovery routines acquire and release a lock before the window opens.
    const qualified = { ...before, proof: { ...before.proof, [role]: { ...raw, mtimeNs, ctimeNs } } };
    assert.deepEqual(after, qualified, 'MAC-16 cold startup changed a protected role');
    receipt('mac16-history-cold-recovery-stamps', { role, raw, qualified: qualified.proof[role] });
    return qualified;
  };
}

async function mac16ColdHistory({ driver, cdp, rendererPath, pid, trace, mark }, root, expected, warmPid, qualifyStartup) {
  mark('automatic-cold');
  trace.at('cold-pid');
  assert.notEqual(pid, warmPid);
  trace.at('cold-frame');
  const frame = await markdownTopFrame(driver, cdp, rendererPath, trace);
  const { projectId, first, current, book, documents, undone } = expected;
  const read = () => driver.evaluate('(' + mac16ReadEditor + ')()');
  trace.at('cold-first-automatic-read');
  const firstVisible = await until(read, 'MAC-16 first automatic owned saved scene');
  trace.at('cold-first-automatic-document');
  assert.deepEqual([firstVisible.sceneId, firstVisible.save, firstVisible.doc],
    [first, 'Save: saved', mac16Document(current)]);
  trace.at('cold-first-automatic-saved');
  assert.ok(trace.test('cold-epoch', firstVisible.epoch > 0) && trace.test('cold-pending', !firstVisible.pending));
  trace.at('cold-note-widget');
  await mac16VisibleReference(read, first, mac16Fixture.noteText, 82, trace);
  trace.at('cold-tree-read');
  const tree = await readFreshTree(driver.readTree, 'MAC-16 cold owned tree');
  trace.at('cold-tree-owner');
  assert.deepEqual([tree?.ok, tree?.projectId], [true, projectId]);
  trace.at('cold-final-frame');
  assert.deepEqual(await markdownTopFrame(driver, cdp, rendererPath, trace), frame);
  trace.at('cold-protected-read');
  const closed = mac07ReadProtected(documents, book, projectId, first, root, true);
  trace.at('cold-wp201');
  assert.deepEqual(await mac16CheckRebasedAuthority(closed, trace), undone.transaction);
  trace.at('cold-protected');
  const qualified = qualifyStartup(closed);
  receipt('mac16-history-cold', { sceneId: first, transactionId: undone.transaction.transactionId, wireObserved: false });
  return qualified;
}

async function mainMac16History(trace) {
  trace.at('host-platform');
  assert.equal(process.platform, 'darwin');
  trace.at('host-architecture');
  assert.equal(process.arch, 'arm64');
  trace.at('host-actions');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  trace.at('host-runner');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  trace.at('package-arguments');
  assert.equal(process.argv.length, 4);
  trace.at('app-resolution');
  const app = realpathSync(process.argv[3]);
  trace.at('app-owned-dist');
  assert.ok(basename(app) === 'Yalken.app' && isWithin(realpathSync('dist'), app));
  const executable = join(app, 'Contents', 'MacOS', 'Yalken');
  const asar = join(app, 'Contents', 'Resources', 'app.asar');
  trace.at('git-head');
  const head = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  trace.at('github-head');
  assert.equal(head, process.env.GITHUB_SHA);
  trace.at('git-tree');
  const tree = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  trace.at('asar-reader');
  const { extractFile } = createRequire(import.meta.url)('@electron/asar');
  let bundleHash, rendererSHA, firstNotes;
  for (const path of ['src/main.js', 'src/renderer/index.html', 'src/preload.bundle.cjs', 'src/renderer/editor.bundle.js']) {
    trace.at('package-source-role');
    const expected = path.includes('.bundle.') ? readOwnedFile(resolve(path))
      : execFileSync('git', ['--no-optional-locks', 'show', head + ':' + path], { maxBuffer: 8 * 1024 * 1024 });
    trace.at('package-role-equivalence');
    assert.ok(extractFile(asar, path).equals(expected), 'MAC-16 packaged source role mismatch');
    if (path === 'src/renderer/editor.bundle.js') {
      const lines = expected.toString().split('\n');
      rendererSHA = sha256(expected);
      if (mac16NotesSites.every(([, line, col, prefix]) => lines[line]?.startsWith(prefix, col))) bundleHash = rendererSHA;
      firstNotes = mac16FirstNotesBinding(expected);
    }
  }
  trace.at('package-seal');
  const sealed = [markdownFile(asar).proof, markdownFile(executable).proof];
  trace.at('profile-parent-resolution');
  const tmp = realpathSync(tmpdir());
  trace.at('profile-create');
  const root = mkdtempSync(join(tmp, 'yalken-mac16-history-'));
  trace.at('profile-parent-role');
  const parent = lstatSync(tmp, { bigint: true });
  const role = { device: parent.dev, owner: BigInt(process.geteuid()) };
  trace.at('profile-physical-identity');
  const profileIdentity = markdownDirectoryIdentity(root, role, 'MAC-16 profile');
  const assertProfile = () => assert.equal(markdownDirectoryIdentity(root, role, 'MAC-16 profile'), profileIdentity);
  const modulePath = fileURLToPath(import.meta.url);
  let observer = null;
  try {
    if (realpathSync(process.argv[1]) === modulePath) observer = markdownFile(modulePath).proof.sha256;
  } catch { /* The collector will classify missing module identity separately. */ }
  const diagnostic = { bundleHash, rendererSHA, firstNotes,
    binding: { head, tree, asar: sealed[0].sha256, run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT, observer } };
  const session = { root, executable, asar, sealed, tmp, assertProfile, diagnostic };
  trace.at('package-receipt');
  receipt('mac16-history-package', { head, tree, asarSha256: sealed[0].sha256 });
  await runMac16History(session, trace);
}

async function runMac16History(session, trace) {
  const { root, asar, executable, sealed, assertProfile } = session;
  const warmDeadline = performance.now() + workWindowMs;
  const prep = await mac16HistorySession(session, 'prep', actor => exerciseMac16History(actor, root), trace, warmDeadline);
  trace.checkpoint('closed-prepared-book');
  trace.at('prepared-profile');
  assertProfile();
  const prepared = prep.result;
  const readback = await mac16ReadPreparedBook(root, prepared, trace, 'post-prep');
  mac16AssertPreparedReadback(prepared.readback, readback, trace, 'prep-eof');
  receipt('mac16-history-prepared', { projectId: prepared.projectId, sceneId: prepared.first, siblingId: prepared.sibling,
    noteId: prepared.firstNote.id, siblingNoteId: prepared.neighborNote.id, transactionId: readback.transaction.transactionId });
  const startup = { readback, qualify: mac16FirstStartupInventory(prepared.book, prepared.documents) };
  const warm = await mac16HistorySession(session, 'warm', actor => {
    assert.notEqual(actor.pid, prep.pid);
    return exerciseMac16History(actor, root, prepared, startup);
  }, trace, warmDeadline);
  const { first, projectId, book, documents, undone } = warm.result;
  const checkClosed = async (stage, expected) => {
    trace.at('closed-profile');
    assertProfile();
    trace.at('closed-protected-read');
    const closed = mac07ReadProtected(documents, book, projectId, first, root, true);
    trace.at('closed-protected');
    assert.deepEqual(closed, expected);
    trace.at('closed-wp201');
    assert.deepEqual(await mac16CheckRebasedAuthority(closed, trace), undone.transaction);
    trace.at('closed-package');
    assert.deepEqual([markdownFile(asar).proof, markdownFile(executable).proof], sealed);
    receipt('mac16-history-closed-readback', { stage, transactionId: undone.transaction.transactionId,
      recovery: closed.proof[relative(documents, join(book, mac16RecoveryDirectory))] });
  };
  await checkClosed('raw-warm-eof', undone.saved);
  const qualifyCold = mac16ColdStartupQualifier(book, documents, undone.saved);
  const cold = await mac16HistorySession(session, 'cold', actor => mac16ColdHistory(actor, root, warm.result, warm.pid, qualifyCold), trace);
  await checkClosed('qualified-cold-eof', cold.result);
}

async function testMac16History() {
  const { test } = await import('node:test');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  const { buildSimpleTextDiff } = await import('../../src/derived/sceneHistoryReadModel.mjs');
  const identity = await import('../../src/renderer/historyRecoveryIdentity.mjs');
  const renderer = readFileSync(new URL('../../src/renderer/editor.js', import.meta.url), 'utf8');
  const cut = (first, last) => {
    const start = renderer.indexOf(first);
    const end = renderer.indexOf(last, start);
    assert.ok(start >= 0 && end > start);
    return renderer.slice(start, end);
  };
  const handlers = cut('async function restoreSelectedSceneHistorySnapshot()', 'function beginTxtImportPreviewStatus(');
  const registration = cut("sceneHistoryHost?.addEventListener('click',", '\nif (leftSearchInput)');
  const own = { projectId: 'owned-project', nodeId: 'owned-scene', snapshotId: 'recovery-snapshot-1000000000000' };
  const port = { HISTORY_RESTORE_PREVIEW: 'preview', HISTORY_RESTORE_APPLY: 'apply', HISTORY_RESTORE_UNDO: 'undo' };

  function fixture({ accept = false, change = () => {}, dirty = false, foreignReceipt = false } = {}) {
    const calls = [], prompts = [];
    let click;
    class HostElement {
      constructor(selector, snapshotId) { this.selector = selector; this.dataset = { sceneHistorySnapshot: snapshotId }; }
      closest(selector) { return selector === this.selector ? this : null; }
    }
    const callbacks = {
      ...identity, EXTRA_COMMAND_IDS: port, Element: HostElement, HTMLElement: HostElement,
      sceneHistoryHost: { addEventListener(name, fn) { assert.equal(name, 'click'); click = fn; } },
      updateStatusText: () => {}, renderSceneHistoryState: () => {}, refreshSceneHistory: () => {},
    };
    const script = [
      'let currentProjectId = "owned-project", currentDocumentId = "owned-scene";',
      'let sceneHistoryState = { sequence: 4, selectedSnapshotId: "recovery-snapshot-1000000000000" };',
      'let sceneHistoryRestoreReceiptBinding = null;',
      'const window = { confirm: prompt };',
      handlers, registration,
      'return { status: () => sceneHistoryState.restoreState, receipt: () => sceneHistoryRestoreReceiptBinding,',
      'drift(field) { if (field === "project") currentProjectId = "foreign-project";',
      'if (field === "node") currentDocumentId = "foreign-node";',
      'if (field === "snapshot") sceneHistoryState.selectedSnapshotId = "recovery-snapshot-1000000000001";',
      'if (field === "sequence") sceneHistoryState.sequence += 1; } };',
    ].join('\n');
    let exposed, mutations = 0;
    callbacks.prompt = message => {
      prompts.push(message);
      change(exposed, 'confirm');
      return accept;
    };
    callbacks.invokePreloadUiCommandBridge = async (command, payload) => {
      calls.push({ command, payload });
      if (command === 'preview') {
        change(exposed, 'preview');
        return { ok: true, value: { previewPlan: { diff: { deltaWords: -22 } } } };
      }
      if (dirty) assert.fail('dirty cancellation attempted an author effect');
      mutations += 1;
      if (command === 'undo') return { ok: true };
      return { ok: true, value: { receipt: { projectId: own.projectId, nodeId: foreignReceipt ? 'foreign' : own.nodeId, receiptId: 'own-receipt' } } };
    };
    exposed = new Function(...Object.keys(callbacks), script)(...Object.values(callbacks));
    return { calls, prompts, exposed, mutations: () => mutations,
      async click(selector) {
        click({ target: new HostElement(selector) });
        await new Promise(resolveTick => setImmediate(resolveTick));
      },
    };
  }
  const restore = '[data-scene-history-restore]';
  const undo = '[data-scene-history-restore-undo]';
  const browserFrame = { targetId: 't', sessionId: 's', frameId: 'f', url: 'file:///inert/index.html', loaderId: 'l' };
  const restorePrompt = 'Восстановить выбранный снимок? Изменение: -22 слов. Перед восстановлением будет создан новый checkpoint.';
  const undoPrompt = 'Отменить последнее восстановление и вернуть текст, который был перед ним?';
  const opening = (message = restorePrompt, params = {}, sessionId = browserFrame.sessionId) => ({
    method: 'Page.javascriptDialogOpening', sessionId,
    params: { frameId: browserFrame.frameId, url: browserFrame.url, type: 'confirm', hasBrowserHandler: true, message, ...params },
  });
  const closed = result => ({ method: 'Page.javascriptDialogClosed', sessionId: browserFrame.sessionId,
    params: { frameId: browserFrame.frameId, result } });
  function inertPipe(observe, limit) {
    const send = new PassThrough();
    const receive = new PassThrough();
    const requests = [];
    send.on('data', bytes => requests.push(JSON.parse(bytes.toString('utf8').replace(/\0$/u, ''))));
    const child = new EventEmitter();
    child.stdio = [null, null, null, send, receive];
    const request = connectPipe(child, observe, limit);
    return { requests, request, emit: event => receive.write(JSON.stringify(event) + '\0') };
  }
  const expectDecline = () => {
    const guard = observeMarkdownConfirm(() => 0, { message: restorePrompt, accept: false });
    guard.bind(browserFrame);
    guard.arm(10);
    return guard;
  };

  await test('registered History click rejects actual prompt without applying even when a dirty draft exists in the model', async () => {
    const f = fixture({ dirty: true });
    await f.click(restore);
    assert.deepEqual(f.calls, [{ command: 'preview', payload: own }]);
    assert.deepEqual(f.prompts, [restorePrompt]);
    assert.equal(f.exposed.status(), 'idle');
    assert.equal(f.mutations(), 0);
  });

  await test('registered Restore refuses stale project after its preview reply', async () => {
    const f = fixture({ accept: true, change: (view, phase) => { if (phase === 'preview') view.drift('project'); } });
    await f.click(restore);
    assert.deepEqual([f.calls.length, f.prompts.length, f.mutations(), f.exposed.status()], [1, 0, 0, 'stale']);
  });

  await test('registered Restore refuses stale node after its preview reply', async () => {
    const f = fixture({ accept: true, change: (view, phase) => { if (phase === 'preview') view.drift('node'); } });
    await f.click(restore);
    assert.deepEqual([f.calls.length, f.prompts.length, f.mutations(), f.exposed.status()], [1, 0, 0, 'stale']);
  });

  await test('registered Restore refuses a changed selected snapshot or sequence across confirmation', async () => {
    for (const field of ['snapshot', 'sequence']) {
      const f = fixture({ accept: true, change: (view, phase) => { if (phase === 'confirm') view.drift(field); } });
      await f.click(restore);
      assert.deepEqual([f.calls.length, f.prompts.length, f.mutations(), f.exposed.status()], [1, 1, 0, 'stale']);
    }
  });

  await test('registered accepted Restore and Undo use exactly the receipt for the same project and node', async () => {
    const f = fixture({ accept: true });
    await f.click(restore);
    await f.click(undo);
    await f.click(undo);
    assert.deepEqual(f.prompts, [restorePrompt, undoPrompt]);
    assert.deepEqual(f.calls, [
      { command: 'preview', payload: own },
      { command: 'apply', payload: { ...own, previewPlan: { diff: { deltaWords: -22 } }, confirmed: true } },
      { command: 'undo', payload: { receiptId: 'own-receipt' } },
    ]);
    assert.equal(f.exposed.status(), 'undone');
    const foreign = fixture({ accept: true, foreignReceipt: true });
    await foreign.click(restore);
    await foreign.click(undo);
    assert.equal(foreign.calls.length, 2);
    assert.equal(foreign.exposed.status(), 'failed');
  });

  await test('authentic decline binds false Closed and one correlated reply', async () => {
    const guard = expectDecline();
    const pipe = inertPipe(guard.observe);
    pipe.emit(opening());
    const answer = guard.request();
    assert.deepEqual(answer, { accept: false });
    const waiting = pipe.request('Page.handleJavaScriptDialog', answer, browserFrame.sessionId);
    pipe.emit({ id: 1, sessionId: browserFrame.sessionId, result: {} });
    pipe.emit(closed(false));
    const facts = guard.finish(await waiting);
    assert.deepEqual([facts.closed.result, facts.acceptance.reply.id], [false, 1]);
    assert.throws(() => guard.request());
  });

  await test('literal History controller consumes exactly three fresh browser replies and two different prompts', async () => {
    const guard = mac16Confirmations();
    const pipe = inertPipe(guard.observe, 3);
    const page = { type: 'page', targetId: browserFrame.targetId, url: 'file:///inert/index.html?PRODUCT_PROFILE=' + profile + '&USE_TIPTAP=1' };
    const owner = { ...browserFrame, url: page.url };
    let number = 0;
    const cdp = async () => ({ targetInfo: page });
    const driver = { ...owner,
      async click() { pipe.emit(opening(number === 2 ? undoPrompt : restorePrompt, { url: owner.url })); },
      send(method, params) {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: owner.frameId, url: owner.url, loaderId: owner.loaderId } } };
        const waiting = pipe.request(method, params, owner.sessionId);
        pipe.emit({ id: ++number, sessionId: owner.sessionId, result: {} });
        pipe.emit(closed(params.accept));
        return waiting;
      },
    };
    for (const selector of [mac16Restore, mac16Restore, mac16Undo]) {
      await guard.answer(driver, cdp, '/inert/index.html', owner, selector, performance.now() + 2000);
    }
    guard.complete();
    assert.deepEqual(pipe.requests.map(item => [item.id, item.params.accept]), [[1, false], [2, true], [3, true]]);
    assert.throws(() => guard.observe(opening()), /unarmed/);
    assert.throws(() => guard.complete(), /unarmed/);
  });

  await test('foreign frame, loader, session, URL, handler and prompt fail before approval', () => {
    for (const event of [opening(restorePrompt, { frameId: 'foreign' }), opening(restorePrompt, {}, 'foreign'),
      opening(restorePrompt, { url: 'file:///foreign' }), opening(restorePrompt, { hasBrowserHandler: false }),
      opening(undoPrompt), { method: 'Page.frameNavigated', sessionId: 's',
        params: { frame: { id: 'f', loaderId: 'different', url: browserFrame.url } } }]) {
      const guard = expectDecline();
      assert.throws(() => guard.observe(event));
      assert.throws(() => guard.request());
    }
  });

  await test('missing, reused and wrong-session replies fail closed and the default still permits one answer', async () => {
    const missing = expectDecline();
    missing.observe(opening());
    assert.throws(() => missing.finish({ id: 1, sessionId: 's', result: {} }));
    const wrong = inertPipe(() => {}, 3);
    const waiting = wrong.request('Page.handleJavaScriptDialog', { accept: true }, 's');
    wrong.emit({ id: 1, sessionId: 'foreign', result: {} });
    await assert.rejects(waiting, /different renderer/);
    const duplicate = inertPipe(() => {});
    const first = duplicate.request('Page.handleJavaScriptDialog', { accept: true }, 's');
    duplicate.emit({ id: 1, sessionId: 's', result: {} });
    await first;
    assert.throws(() => duplicate.request('Page.handleJavaScriptDialog', { accept: true }, 's'), /sequence/);
    duplicate.emit({ id: 1, sessionId: 's', result: {} });
    assert.throws(() => duplicate.request.assertConfirmReplies(), /duplicate/);
    const badClose = expectDecline();
    badClose.observe(opening());
    badClose.request();
    assert.throws(() => badClose.observe(closed(true)), /unexpected/);
  });

  await test('new checkpoint is an exact single own leaf and visible raw Diff has the opposite signed restore delta', async () => {
    const archive = mac16Fixture.intro + mac16Fixture.passage;
    const fresh = mac16Fixture.intro + mac16Fixture.insertion + mac16Fixture.passage;
    for (const metaEnabled of [false, true]) {
      const wires = [archive, fresh].map(text => documentCodec.composeObservablePayload({ doc: mac16Document(text), metaEnabled }));
      assert.equal(mac16KnownScene(Buffer.from(wires[0]), archive), wires[0]);
      assert.throws(() => mac16KnownScene(Buffer.from(wires[1]), archive));
      const expected = mac16Diff(...wires, own.snapshotId);
      const actual = buildSimpleTextDiff(...wires);
      assert.deepEqual([actual.removedPreview, actual.insertedPreview, actual.deltaWords],
        [expected.removed, expected.inserted, 22]);
      assert.equal(buildSimpleTextDiff(wires[1], wires[0]).deltaWords, -22);
    }
    const source = mac16AddedSnapshot.toString();
    const bytes = Buffer.from('archive');
    const old = { id: 'old', proof: { sha256: 'old' } };
    const next = { id: own.snapshotId, bytes, proof: { sha256: 'new' } };
    const withRoster = roster => new Function('assert', 'mac16SnapshotPaths', 'return (' + source + ')')(assert, () => roster);
    assert.equal(withRoster([old, next])([old], 'scene', bytes), next);
    assert.throws(() => withRoster([next])([old], 'scene', bytes));
    assert.throws(() => withRoster([old, next, { ...next, id: 'wrong-producer' }])([old], 'scene', bytes));
  });

  await test('physical oracle allows only one known backup and the same scene-bound footnote; sibling and marker drift refuse', () => {
    const root = { dev: '1', ino: '2', mode: '16832', uid: '501', gid: '20', nlink: '5', mtimeNs: '1', ctimeNs: '1' };
    const parent = { ...root, ino: '3', nlink: '7' };
    const before = { scenePath: '/b/chapter/scene', manifestPath: '/b/project', continuity: { node: 'owned' },
      proof: { '': root, chapter: parent, 'chapter/scene': { sha256: 'a', mode: '0644', uid: 501, gid: 20, nlink: 1 },
        'chapter/sibling': { sha256: 's' }, 'chapter/sibling-marker': { sha256: 'm' },
        project: { sha256: 'ini', mode: '0644', uid: 501, gid: 20, nlink: 1 } } };
    const backup = { file: '/b/chapter/.scene.bak.1000000000000', proof: { sha256: 'backup' } };
    const projected = { ...before, proof: { ...before.proof, '': { ...root, mtimeNs: '2', ctimeNs: '2' },
      chapter: { ...parent, nlink: '8', mtimeNs: '2', ctimeNs: '2' }, 'chapter/scene': { ...before.proof['chapter/scene'], sha256: 'b' },
      'chapter/.scene.bak.1000000000000': backup.proof } };
    const check = after => mac16AssertOwnedWrite(before, after, [before.scenePath, before.manifestPath], backup, '/b');
    check(projected);
    for (const [role, values] of [['chapter/sibling', { sha256: 'different' }], ['chapter/sibling-marker', { sha256: 'different' }],
      ['chapter', { nlink: '7' }], ['chapter', { nlink: '9' }], ['chapter', { ino: '999' }], ['', { nlink: '6' }],
      ['chapter/unrelated', { sha256: 'foreign' }]]) {
      assert.throws(() => check({ ...projected, proof: { ...projected.proof, [role]: { ...projected.proof[role], ...values } } }));
    }
    const note = { id: 'owned', manuscript: { kind: 'footnote', body: documentCodec.buildParagraphDocumentFromText('note'),
      reference: { sceneId: 'scene', offsetUtf16: 4, sourceTextSha256: sha256('text'), affinity: 'after' } } };
    mac16Note([note], 'owned', 'scene', 'note', 'text', 4, note);
    const manifest = { treeIdentity: { owned: true }, proDataInvalidation: { changedSceneIds: ['scene'],
      updatedAtUtc: '2026-12-07T04:05:06.000Z' } };
    const refreshed = { ...manifest, proDataInvalidation: { ...manifest.proDataInvalidation,
      updatedAtUtc: '2026-12-07T04:06:06.000Z' } };
    mac16AssertManifest(manifest, refreshed);
    assert.throws(() => mac16AssertManifest(manifest, { ...refreshed, treeIdentity: { foreign: true } }));
    assert.throws(() => mac16AssertManifest(manifest, { ...refreshed, proDataInvalidation: {
      ...refreshed.proDataInvalidation, changedSceneIds: ['foreign'],
    } }));
    assert.throws(() => mac16Note([note], 'owned', 'foreign', 'note', 'text', 4, note));
    assert.throws(() => mac16Note([note], 'owned', 'scene', 'note', 'text', 3, note));
    assert.throws(() => mac16Note([{ ...note, manuscript: { ...note.manuscript,
      reference: { ...note.manuscript.reference, affinity: 'foreign' } } }], 'owned', 'scene', 'note', 'text', 4, note));
  });

  await test('a stock menu click opens the owned name dialog and Create publishes its row before Open', async () => {
    const source = cut('async function handleCreateNode(', 'async function handleRenameNode(');
    const parent = { nodeId: 'chapter', kind: 'chapter-folder', children: [{ nodeId: own.nodeId, kind: 'scene' }] };
    const roman = { nodeId: 'roman', kind: 'roman-root', children: [parent] };
    const siblingId = 'tree-node-' + 'a'.repeat(32);
    const name = 'Соседняя сцена MAC16';
    const newScene = { nodeId: siblingId, kind: 'scene', label: name };
    const target = { projectId: own.projectId, nodeId: parent.nodeId };
    function scenario({ refresh = true, wrongRow = false, rawMenuEnter = false } = {}) {
      const calls = [];
      let stage = 'focus', typed, creation, submitName, bookTree = roman, navigatorTree = roman;
      const stockCreate = new Function('captureNodeNameTarget', 'openNodeNameDialog', 'normalizeNodeName',
        'isNodeNameTargetCurrent', 'dispatchUiCommand', 'EXTRA_COMMAND_IDS', 'loadTree', 'return (' + source + ')')(
        node => { assert.equal(node, parent); return target; },
        ({ title }) => {
          assert.equal(title, 'Название сцены');
          calls.push('name-dialog');
          stage = 'dialog';
          return new Promise(resolve => { submitName = resolve; });
        },
        value => ({ ok: value === name }), seen => seen === target,
        async (commandId, payload) => {
          assert.equal(commandId, 'cmd.project.tree.createNode');
          assert.deepEqual(payload, { projectId: own.projectId, parentNodeId: parent.nodeId, kind: 'scene', name });
          calls.push('create');
          bookTree = { ...roman, children: [{ ...parent, children: [...parent.children, newScene] }] };
          return { ok: true };
        }, { TREE_CREATE_NODE: 'cmd.project.tree.createNode' },
        async () => {
          calls.push('renderer-load-tree');
          await Promise.resolve();
          if (refresh) navigatorTree = bookTree;
        });
      const driver = {
        evaluate: async expression => {
          if (expression.includes('rows[0].focus()')) {
            assert.equal(stage, 'focus');
            stage = 'focused';
            return true;
          }
          if (expression.includes('Новая сцена')) return stage === 'menu';
          if (expression.includes("textContent === 'Название сцены'")) return stage === 'dialog';
          if (expression.includes('document.activeElement.value ===')) return stage === 'dialog' && typed === name;
          assert.match(expression, /navigatorParentNodeId/);
          await creation;
          calls.push('visible-row');
          return navigatorTree.children[0].children.some(node => node.nodeId === siblingId)
            ? wrongRow ? 'tree-node-' + 'b'.repeat(32) : siblingId : null;
        },
        click: async selector => {
          assert.equal(selector, '[data-context-menu]:not([hidden]) button[data-command-id="cmd.project.tree.createNode"]:not(:disabled)');
          assert.equal(stage, 'menu');
          calls.push('click-scene-command');
          creation = stockCreate(parent, 'scene', 'Название сцены');
        },
        send: async (method, input) => {
          if (method === 'Input.insertText') {
            assert.equal(stage, 'dialog');
            typed = input.text;
            return;
          }
          assert.equal(method, 'Input.dispatchKeyEvent');
          if (input.type !== 'rawKeyDown') return;
          if (input.key === 'F10') {
            assert.deepEqual([stage, input.modifiers], ['focused', 8]);
            stage = 'menu';
          } else {
            assert.equal(input.key, 'Enter');
            if (stage === 'menu') calls.push('raw-menu-enter');
            else {
              assert.equal(stage, 'dialog');
              submitName(typed);
            }
          }
        },
        readTree: async () => { calls.push('canonical-tree'); return { ok: true, projectId: own.projectId, root: { children: [bookTree] } }; },
      };
      const deps = { assert, markdownKey, requireTreeChild, readFreshTree: read => read(),
        until: async (check, label) => { const result = await check(); assert.ok(result, label); return result; } };
      let createSource = String(mac16CreateSibling);
      if (rawMenuEnter) {
        // Replay the former activation with the same renderer Create and input model.
        const previousActivation = createSource.replace('await click(menuCommand);', "await markdownKey(send, 'Enter', 'Enter', 13);");
        assert.notEqual(previousActivation, createSource);
        createSource = previousActivation;
      }
      const create = new Function(...Object.keys(deps), 'return (' + createSource + ')')(...Object.values(deps));
      const run = async () => {
        const sibling = await create(driver, own.projectId, roman, parent, async () => {}, mac16FirstFailure());
        calls.push('open:' + sibling);
        return sibling;
      };
      return { run, calls };
    }
    const raw = scenario({ rawMenuEnter: true });
    await assert.rejects(raw.run, /owned scene name dialog/);
    assert.deepEqual(raw.calls, ['raw-menu-enter']);
    const createCalls = ['click-scene-command', 'name-dialog', 'create', 'renderer-load-tree', 'visible-row'];
    const retained = scenario({ refresh: false });
    await assert.rejects(retained.run, /visible published sibling row/);
    assert.deepEqual(retained.calls, createCalls);
    const published = scenario();
    assert.equal(await published.run(), siblingId);
    assert.deepEqual(published.calls, [...createCalls, 'canonical-tree', 'open:' + siblingId]);
    const foreign = scenario({ wrongRow: true });
    await assert.rejects(foreign.run, /expected one direct scene/);
    assert.deepEqual(foreign.calls, [...createCalls, 'canonical-tree']);
  });

  await test('prepared Notes intent requires its saved source, a fresh Notes hash and a valid UTF-16 anchor', () => {
    const { intro, passage, noteText: body } = mac16Fixture;
    const text = intro + passage;
    const content = documentCodec.composeObservablePayload({ doc: mac16Document(text) });
    const leaf = 'roman/Imported/01.txt';
    const projectId = own.projectId;
    const documentHash = computeNotesHash(buildEmptyNotesDocument(projectId));
    const input = { projectId, leaf, content, text, body, documentHash, offset: 49 };
    const manuscriptAuthoring = { available: true, projectId, sceneId: leaf, subjectId: 'live-authoring-subject',
      expectedSceneSha256: sha256(content), sourceTextSha256: sha256(text) };
    const projection = { ok: true, state: 'ready', scope: 'manuscript', projectId, documentHash, manuscriptAuthoring };
    const { payload, manuscript } = mac16PreparedNoteIntent(projection, input);
    assert.deepEqual(payload, { projectId, subjectId: manuscriptAuthoring.subjectId, expectedSceneSha256: sha256(content),
      expectedDocumentHash: documentHash,
      manuscript: { kind: 'footnote', offsetUtf16: 49, bodyJson: JSON.stringify(documentCodec.buildParagraphDocumentFromText(body)) } });
    assert.deepEqual(manuscript.reference, { sceneId: leaf, sourceTextSha256: sha256(text), affinity: 'after', offsetUtf16: 49 });
    for (const change of [{ projectId: 'foreign' }, { documentHash: sha256('stale') }, { scope: 'inbox' }, { state: 'corrupt' }]) {
      assert.throws(() => mac16PreparedNoteIntent({ ...projection, ...change }, input), /fresh Notes projection/);
    }
    for (const change of [{ projectId: 'foreign' }, { sceneId: 'foreign' }, { available: false },
      { expectedSceneSha256: sha256('stale source') }, { sourceTextSha256: sha256('stale text') }]) {
      assert.throws(() => mac16PreparedNoteIntent({ ...projection, manuscriptAuthoring: { ...manuscriptAuthoring, ...change } }, input),
        /saved note source/);
    }
    assert.throws(() => mac16PreparedNoteIntent({ ...projection, manuscriptAuthoring: { ...manuscriptAuthoring, subjectId: '' } }, input),
      /current authoring subject/);
    assert.throws(() => mac16PreparedNoteIntent(projection, { ...input, offset: text.indexOf('🧭') + 1 }),
      { code: 'NOTE_REFERENCE_BOUNDARY' });
  });

  await test('MAC-16 qualifies stock preparation before effects and binds the live selection through both readouts', async () => {
    const sourceText = mac16Fixture.intro + mac16Fixture.passage;
    const projectId = own.projectId, sceneId = own.nodeId;
    const revision = 9, offset = 18;

    async function run(kind) {
      const row = { isConnected: true, getClientRects: () => [1], dataset: { documentId: sceneId } };
      const status = { isConnected: true, ordinarySaveDocumentEpoch: 7 };
      const save = { isConnected: true, textContent: 'Save: saved' };
      const wire = { serial: 3, updates: 0, ackCount: 0, ack: null, last: { projectId, documentId: sceneId } };
      const node = {};
      const native = { rangeCount: 1, isCollapsed: true, anchorNode: node, focusNode: node, anchorOffset: 80, focusOffset: 80 };
      const paragraph = { type: { name: 'paragraph' }, nodeSize: 19 };
      const doc = { firstChild: paragraph, childCount: 3, child: () => paragraph, content: { size: 81 },
        textBetween: (_, position) => sourceText.slice(0, position === 20 ? offset : sourceText.length) };
      const pm = { composing: false, state: { doc }, posAtDOM: (_, value) => value };
      const at = (position, dom = true) => {
        pm.state.selection = { anchor: position, head: position, empty: true };
        if (dom) native.anchorOffset = native.focusOffset = position;
      };
      at(80);
      const frames = [], calls = [];
      const editor = { isDestroyed: false, isEditable: true, view: pm, commands: { focus(position, options) {
        calls.push([position, options]);
        if (kind === 'refused') return false;
        at(position, false);
        frames.push(() => {
          if (kind !== 'dom-mismatch') native.anchorOffset = native.focusOffset = pm.state.selection.anchor;
        });
        return true;
      } } };
      const view = { isConnected: true, editor, getClientRects: () => [1], getAttribute: () => 'true', contains: value => value === node };
      pm.dom = view;
      const document = { activeElement: view, getSelection: () => native, querySelectorAll: () => [row],
        querySelector: key => key === '#status' ? status : key === '[data-save-state]' ? save : view };
      const browser = { document, __mac16FocusDocument: document, __mac16FocusOwner: { view, editor }, __mac16Authoring: wire,
        requestAnimationFrame: callback => frames.push(callback) };
      browser.top = browser;
      document.defaultView = browser;
      view.ownerDocument = document;
      const readEditor = () => ({
        sceneId, epoch: status.ordinarySaveDocumentEpoch, save: save.textContent, doc: mac16Document(sourceText),
        pending: status.ordinarySavePending != null, sameView: true, widgets: [{ offset: 49 }],
        from: pm.state.selection.anchor === 20 ? 18 : 77, to: pm.state.selection.head === 20 ? 18 : 77,
        anchor: pm.state.selection.anchor, head: pm.state.selection.head, wire,
      });
      if (kind === 'clean-ack' || kind === 'unacked' || kind === 'unknown-ack') {
        wire.ackCount = 1;
        wire.ack = { dirty: false, saved: revision, latest: kind === 'unacked' ? revision + 1 : revision };
        if (kind === 'unknown-ack') wire.ack = null;
      }
      const before = structuredClone(readEditor());
      if (kind === 'dirty') save.textContent = 'Save: unsaved';
      if (kind === 'pending') status.ordinarySavePending = {};
      if (kind === 'ime') pm.composing = true;
      if (kind === 'foreign-frame') browser.top = {};
      if (kind === 'foreign-doc') browser.__mac16FocusDocument = {};
      if (kind === 'foreign-view') browser.__mac16FocusOwner = { view: {}, editor };
      if (kind === 'foreign-project') wire.last.projectId = 'foreign';
      if (kind === 'foreign-scene') row.dataset.documentId = 'foreign';
      if (kind === 'stale-epoch') status.ordinarySaveDocumentEpoch += 1;
      if (kind === 'republished') wire.serial += 1;
      if (kind === 'replaced-source') pm.state.doc = { ...doc, textBetween: () => 'foreign' };
      if (kind === 'initial-selection') native.focusOffset -= 1;
      const requested = kind === 'surrogate' ? sourceText.indexOf('🧭') + 1
        : kind === 'grapheme' ? sourceText.indexOf('\u0301') : kind === 'wrong-offset' ? 19 : offset;
      const pending = mac16PrepareInsertionSelection(browser, readEditor, { before, projectId, sourceText, offset: requested, revision },
        (_, __, pm, ___, current, at, read, initial, token) => () => {
          const mounted = current() && pm.state.doc === token.doc && pm.state.selection === token.selection
            && at(token.position, token.offset) ? read() : null;
          return mounted ? { initial, current: mounted } : null;
        });
      if (kind === 'frame-stale-after-command') browser.__mac16FocusDocument = {};
      if (kind === 'rollback-before-readout') at(80);
      if (kind === 'aba-before-readout') { at(80); at(20); }
      for (const callback of frames) callback();
      const handoff = await pending;
      if (kind === 'aba-at-handoff') { at(80); at(20); }
      if (kind === 'revision-at-handoff') pm.state.doc = { ...doc };
      if (kind === 'dom-at-handoff') native.focusOffset = 80;
      return { before, calls, state: readEditor(), readout: handoff?.() ?? null, original: pm.state.doc === doc };
    }

    for (const kind of ['dirty', 'pending', 'unacked', 'unknown-ack', 'ime', 'foreign-frame', 'foreign-doc', 'foreign-view',
      'foreign-project', 'foreign-scene', 'stale-epoch', 'republished', 'replaced-source', 'initial-selection',
      'surrogate', 'grapheme', 'wrong-offset']) {
      const result = await run(kind);
      assert.deepEqual(result.calls, [], kind);
      assert.equal(result.readout, null, kind);
      assert.equal(result.state.anchor, 80, kind);
    }
    for (const kind of ['refused', 'dom-mismatch', 'frame-stale-after-command', 'rollback-before-readout',
      'aba-before-readout', 'aba-at-handoff', 'revision-at-handoff', 'dom-at-handoff']) {
      const result = await run(kind);
      assert.deepEqual(result.calls, [[20, { scrollIntoView: false }]], kind);
      assert.equal(result.readout, null, kind);
    }
    for (const kind of ['warm-without-ack', 'clean-ack']) {
      const result = await run(kind);
      const expected = { ...result.before, from: 18, to: 18, anchor: 20, head: 20 };
      assert.deepEqual(result.calls, [[20, { scrollIntoView: false }]]);
      assert.deepEqual(result.readout, { initial: expected, current: expected });
      assert.equal(result.original, true);
    }
  });

  await test('MAC-16 renderer ingress consumes each owned phase once and stops on unproved input', async () => {
    const initial = { anchor: 20 };
    const steps = [
      { kind: 'text', text: 'line', position: 24, offset: 22, doc: { stage: 'text' } },
      { kind: 'enter', position: 26, offset: 23, doc: { stage: 'enter' } },
    ];
    function realm(initialSteps = steps, readJson = doc => doc) {
      const native = new Map(), subscriptions = new Map();
      const pm = { composing: false, state: { doc: { stage: 'original' }, selection: {} } };
      const token = { doc: pm.state.doc, selection: pm.state.selection, position: 20, offset: 18 };
      let position = 20, offset = 18, sameOwner = true, save = 'saved', effectCount = 0;
      const view = {};
      const browser = { addEventListener(name, fn, options) {
        assert.equal(options.capture, true);
        assert.equal(options.passive, false);
        native.set(name, fn);
        options.signal.addEventListener('abort', () => native.delete(name));
      } };
      const editor = { getJSON: () => readJson(pm.state.doc),
        on(name, fn) { subscriptions.set(name, fn); },
        off(name, fn) { assert.equal(subscriptions.get(name), fn); subscriptions.delete(name); },
      };
      const run = mac16InsertionIngress(browser, editor, pm, view, expected => sameOwner && save === expected,
        (x, y) => x === position && y === offset, () => initial, initial, token, initialSteps);
      function send(part, change, apply = true) {
        const step = initialSteps[part];
        const event = { type: part === 0 ? 'beforeinput' : 'keydown', isTrusted: true, cancelable: true, eventPhase: 1,
          inputType: 'insertText', data: 'line', key: 'Enter', code: 'Enter', keyCode: 13,
          defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, composedPath: () => [view], ...change };
        native.get(event.type)?.(event);
        if (!event.defaultPrevented && apply) {
          const transaction = { before: pm.state.doc, docChanged: true };
          pm.state = { doc: step.doc, selection: {} };
          position = step.position; offset = step.offset; save = 'unsaved'; effectCount += 1;
          event.eventPhase = 3;
          subscriptions.get('transaction')?.({ transaction });
          subscriptions.get('update')?.({ transaction });
        }
        return event;
      }
      return { run, send, pm, effects: () => effectCount, callbacks: () => native.size + subscriptions.size,
        stale() { sameOwner = false; }, lose() { native.get('pagehide')(); }, aba() { pm.state.selection = {}; },
        outsideEdit(doc) {
          const transaction = { before: pm.state.doc, docChanged: true };
          pm.state = { doc, selection: {} };
          subscriptions.get('transaction')?.({ transaction });
          subscriptions.get('update')?.({ transaction });
        } };
    }

    for (const invalid of ['late-aba', 'between', 'foreign', 'untrusted', 'mismatch', 'noncancelable',
      'composing', 'missing', 'duplicate', 'lost', 'missing-effect', 'positive']) {
      const r = realm();
      assert.equal((await r.run('arm', 0)).status, 'ARMED');
      if (invalid === 'late-aba') {
        r.aba();
        assert.equal(r.send(0).defaultPrevented, true);
        assert.equal((await r.run('finish', 0)).status, 'REFUSED');
        assert.equal(r.effects(), 0);
      } else if (['foreign', 'untrusted', 'mismatch', 'noncancelable', 'composing'].includes(invalid)) {
        const changed = { foreign: { composedPath: () => [] }, untrusted: { isTrusted: false },
          mismatch: { data: 'other' }, noncancelable: { cancelable: false }, composing: { isComposing: true } }[invalid];
        assert.equal(r.send(0, changed, false).defaultPrevented, false);
        assert.equal((await r.run('finish', 0)).status, 'UNKNOWN');
      } else if (invalid === 'missing' || invalid === 'lost') {
        if (invalid === 'lost') r.lose();
        assert.equal((await r.run('finish', 0)).status, 'UNKNOWN');
      } else if (invalid === 'duplicate') {
        r.send(0);
        r.send(0, {}, false);
        assert.equal((await r.run('finish', 0)).status, 'UNKNOWN');
      } else if (invalid === 'missing-effect') {
        r.send(0, {}, false);
        const waiting = r.run('finish', 0);
        await r.run('close', 0);
        assert.equal((await waiting).status, 'UNKNOWN');
      } else {
        r.send(0);
        assert.equal((await r.run('finish', 0)).status, 'ACCEPTED');
        assert.equal((await r.run('arm', 1)).status, 'ARMED');
        if (invalid === 'between') r.stale();
        assert.equal(r.send(1).defaultPrevented, invalid === 'between');
        assert.equal((await r.run('finish', 1)).status, invalid === 'between' ? 'REFUSED' : 'ACCEPTED');
        assert.equal(r.effects(), invalid === 'between' ? 1 : 2);
      }
      assert.equal(r.callbacks(), 0, invalid);
    }

    const expectedDoc = { type: 'paragraph', content: [{ type: 'text', text: 'е\u0308' }], attrs: { indent: 0 } };
    const reordered = { type: 'paragraph', attrs: Object.assign(Object.create(null), { indent: 0 }),
      content: [{ text: 'е\u0308', type: 'text' }] };
    const unicodeChanged = { ...reordered, content: [{ text: 'ё', type: 'text' }] };
    const invalidJson = { ...expectedDoc, attrs: { indent: undefined } };
    const withSlot = slot => ({ ...expectedDoc, attrs: { slot } });
    const boxed = withSlot(Object.setPrototypeOf(new Boolean(true), null));
    let proxyReads = 0;
    const proxied = withSlot(new Proxy({ value: 5 }, {
      get() { proxyReads++; return 6; },
    }));
    for (const [actual, expected, accepted] of [
      [reordered, expectedDoc, true],
      [unicodeChanged, expectedDoc, false],
      [invalidJson, invalidJson, false],
      [boxed, withSlot({}), false],
      [boxed, boxed, false],
      [proxied, withSlot({ value: 5 }), false],
      [withSlot({ value: 5 }), proxied, false],
      [proxied, proxied, false],
    ]) {
      let reads = 0;
      const r = realm([{ ...steps[0], doc: expected }, steps[1]], () => { reads++; return actual; });
      assert.equal((await r.run('arm', 0)).status, 'ARMED');
      r.send(0);
      const result = await r.run('finish', 0);
      assert.equal(reads, 1);
      assert.equal(result.status, accepted ? 'ACCEPTED' : 'UNKNOWN');
      if (!accepted) {
        assert.equal(result.postUpdate.firstFalse, 'EDITOR_JSON');
        assert.equal((await r.run('arm', 1)).status, 'UNKNOWN');
      }
      assert.equal(r.effects(), 1);
      await r.run('close', accepted ? 1 : 0);
      assert.equal(r.callbacks(), 0);
    }
    assert.equal(proxyReads, 0);

    for (const kind of ['text', 'enter', 'noncancelable', 'close', 'outside-edit']) {
      const r = realm();
      assert.equal((await r.run('arm', 0)).status, 'ARMED');
      const part = kind === 'enter' ? 1 : 0;
      if (part === 1) {
        r.send(0);
        assert.equal((await r.run('finish', 0)).status, 'ACCEPTED');
        assert.equal((await r.run('arm', 1)).status, 'ARMED');
      }
      r.aba();
      if (kind === 'outside-edit') r.outsideEdit({ stage: 'unrelated' });
      else assert.equal(r.send(part, { isTrusted: false }, false).defaultPrevented, false);
      assert.ok(r.callbacks() > 0);
      // The stop is already visible. The same native operation still owns its capture slot.
      assert.equal((await r.run('arm', part)).status, 'UNKNOWN');
      if (kind === 'close') {
        await r.run('close', part);
      } else {
        const cancelable = kind !== 'noncancelable';
        assert.equal(r.send(part, { cancelable }, cancelable).defaultPrevented, cancelable);
        assert.equal((await r.run('finish', part)).status, 'UNKNOWN');
      }
      assert.equal(r.effects(), part);
      if (kind === 'outside-edit') assert.deepEqual(r.pm.state.doc, { stage: 'unrelated' });
      assert.equal(r.callbacks(), 0, kind);
    }
  });

  await test('MAC-16 sends the original native pair only as each owned phase is admitted', async () => {
    const before = { sceneId: own.nodeId, from: 77, to: 77, anchor: 80, head: 80 };
    const after = { ...before, from: 18, to: 18, anchor: 20, head: 20 };
    const evidence = { before, offset: 18, steps: [{ kind: 'text', text: 'line' }, { kind: 'enter' }] };
    for (const kind of ['physical', 'unavailable', 'late-text', 'between', 'second', 'success']) {
      const native = [], cleanup = [];
      const driver = { async send(method, data) {
        if (method.startsWith('Input.')) {
          native.push([method, data]);
          return {};
        }
        if (method === 'Runtime.evaluate') return { result: { type: 'function', objectId: 'owned' } };
        assert.equal(data.objectId, 'owned');
        if (method === 'Runtime.releaseObject') {
          cleanup.push('release');
          return {};
        }
        assert.equal(method, 'Runtime.callFunctionOn');
        const [{ value: action }, { value: part }] = data.arguments;
        if (action === 'close') {
          cleanup.push('close');
          return {};
        }
        const value = action === 'arm'
          ? (part === 1 && kind === 'between' ? { status: 'REFUSED' } : { status: 'ARMED', initial: after, current: after })
          : (part === 0 && kind === 'late-text' || part === 1 && kind === 'second'
            ? { status: 'REFUSED' } : kind === 'unavailable' ? null : { status: 'ACCEPTED' });
        return { result: { value } };
      } };
      const run = () => mac16InsertAtQualifiedCaret(driver, async () => {}, () => true, evidence,
        mac16FirstFailure(), async () => { if (kind === 'physical') throw new Error('test: physical drift'); });
      if (kind === 'success') await run();
      else await assert.rejects(run, /MAC-16 insertion|physical drift/u);
      const text = ['Input.insertText', { text: 'line' }];
      const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 };
      assert.deepEqual(native, kind === 'physical' ? [] : ['second', 'success'].includes(kind)
        ? [text, ['Input.dispatchKeyEvent', { ...enter, type: 'rawKeyDown' }],
          ['Input.dispatchKeyEvent', { ...enter, type: 'keyUp' }]]
        : [text]);
      assert.deepEqual(cleanup, kind === 'success' ? ['release'] : ['close', 'release']);
    }
  });

  await test('MAC-16 preserves qualified finish facts without changing refusal or publishing success', async () => {
    const sentinel = 'PRIVATE_TEST_EXCEPTION_payload_path_stack';
    const before = { sceneId: own.nodeId, from: 77, to: 77, anchor: 80, head: 80 };
    const atCaret = { ...before, from: 18, to: 18, anchor: 20, head: 20 };
    const steps = [{ kind: 'text', text: 'line' }, { kind: 'enter' }];
    const observed = (event, transaction, update) => ({ part: 0, event, transaction, update });
    const reply = (status, reason, facts, postUpdate) => ({ result: { type: 'object',
      value: { status, reason, observed: facts, ...(postUpdate === undefined ? {} : { postUpdate }) } } });
    const accepted = reply('ACCEPTED', undefined, observed(true, true, true));
    const unavailable = {
      part: 'TEXT', inputAcknowledged: true, reply: 'UNKNOWN', hostFrame: 'CURRENT',
      rendererStatus: 'UNKNOWN', rendererReason: null, eventLinked: null, transactionLinked: null, updateLinked: null,
      lastProven: 'INPUT_TRANSPORT', postUpdate: { state: 'UNAVAILABLE' },
    };
    const rendererException = { exceptionDetails: {
      exceptionId: 1, lineNumber: 0, columnNumber: 17, text: sentinel, exception: { description: sentinel },
    } };
    const cases = [
      { name: 'missing', response: {} },
      { name: 'unavailable serialization', response: { result: { type: 'object', objectId: sentinel } } },
      { name: 'unbound reply', response: reply('ACCEPTED', undefined, { ...observed(true, true, true), part: 1 }),
        loseFrame: true, witness: { hostFrame: 'INVALID' } },
      { name: 'future status', response: reply(sentinel, 'missing-event', observed(false, false, false)),
        legacy: 'UNKNOWN at finish: missing-event' },
      { name: 'future reason', response: reply('UNKNOWN', sentinel, observed(false, false, false)) },
      { name: 'non-boolean link', response: reply('UNKNOWN', 'edit-result', observed(true, sentinel, true)),
        legacy: 'UNKNOWN at finish: edit-result' },
      { name: 'inconsistent link', response: reply('UNKNOWN', 'edit-result', observed(false, true, true)),
        legacy: 'UNKNOWN at finish: edit-result' },
      { name: 'extra payload', response: reply('UNKNOWN', 'edit-result', { ...observed(true, true, true), sentinel }),
        legacy: 'UNKNOWN at finish: edit-result' },
      { name: 'no event', response: reply('UNKNOWN', 'missing-event', observed(false, false, false)),
        legacy: 'UNKNOWN at finish: missing-event', witness: { reply: 'RENDERER_RESULT', rendererReason: 'missing-event',
          eventLinked: false, transactionLinked: false, updateLinked: false, lastProven: 'RENDERER_FINISH',
          postUpdate: { state: 'NOT_EVALUATED' } } },
      { name: 'owned refusal', response: reply('REFUSED', 'stale-caret', observed(true, false, false)),
        legacy: 'REFUSED at finish: stale-caret', witness: { reply: 'RENDERER_RESULT', rendererStatus: 'REFUSED',
          rendererReason: 'stale-caret', eventLinked: true, transactionLinked: false, updateLinked: false,
          lastProven: 'RENDERER_EVENT', postUpdate: { state: 'NOT_EVALUATED' } } },
      { name: 'edit result after linked update', response: reply('UNKNOWN', 'edit-result', observed(true, true, true)),
        legacy: 'UNKNOWN at finish: edit-result', witness: { reply: 'RENDERER_RESULT', rendererReason: 'edit-result',
          eventLinked: true, transactionLinked: true, updateLinked: true, lastProven: 'RENDERER_UPDATE' } },
      { name: 'unbound update after linked transaction', response: reply('UNKNOWN', 'unbound-update', observed(true, true, false)),
        legacy: 'UNKNOWN at finish: unbound-update', witness: { reply: 'RENDERER_RESULT', rendererReason: 'unbound-update',
          eventLinked: true, transactionLinked: true, updateLinked: false, lastProven: 'RENDERER_TRANSACTION',
          postUpdate: { state: 'NOT_EVALUATED' } } },
      { name: 'edit result without linked update', response: reply('UNKNOWN', 'edit-result', observed(true, true, false)),
        legacy: 'UNKNOWN at finish: edit-result' },
      { name: 'effect with lost host frame', response: accepted, loseFrame: true,
        witness: { reply: 'RENDERER_RESULT', rendererStatus: 'ACCEPTED', eventLinked: true,
          transactionLinked: true, updateLinked: true, hostFrame: 'INVALID', lastProven: 'RENDERER_UPDATE',
          postUpdate: { state: 'PASSED' } } },
      { name: 'reachable post-update failure',
        response: reply('UNKNOWN', 'edit-result', observed(true, true, true), { part: 0, firstFalse: 'FRAME', passed: ['PAGE'] }),
        legacy: 'UNKNOWN at finish: edit-result', witness: { reply: 'RENDERER_RESULT', rendererReason: 'edit-result',
          eventLinked: true, transactionLinked: true, updateLinked: true, lastProven: 'RENDERER_UPDATE',
          postUpdate: { state: 'FIRST_FALSE', firstFalse: 'FRAME', passed: ['PAGE'], remaining: 'NOT_EVALUATED' } } },
      { name: 'post-update evidence on a pre-update reply',
        response: reply('UNKNOWN', 'missing-event', observed(false, false, false), { part: 0, firstFalse: 'PAGE', passed: [] }),
        legacy: 'UNKNOWN at finish: missing-event', witness: { reply: 'RENDERER_RESULT', rendererReason: 'missing-event',
          eventLinked: false, transactionLinked: false, updateLinked: false, lastProven: 'RENDERER_FINISH',
          postUpdate: { state: 'UNKNOWN' } } },
      { name: 'renderer exception', response: rendererException, witness: { reply: 'RENDERER_EXCEPTION', hostFrame: 'UNKNOWN' } },
      { name: 'malformed exception', response: { exceptionDetails: { text: sentinel } }, witness: { hostFrame: 'UNKNOWN' } },
      { name: 'generic finish rejection', rejectAt: 'finish', witness: { hostFrame: 'UNKNOWN' } },
      { name: 'generic input rejection', rejectAt: 'input', legacy: 'UNKNOWN at native reply: transport',
        witness: { inputAcknowledged: false, hostFrame: 'UNKNOWN', lastProven: 'NONE' } },
      { name: 'success', response: accepted, success: true },
    ];
    for (const control of cases) {
      let frame = true;
      const observedFailures = [];
      const native = [];
      const driver = { async send(method, data) {
        if (method.startsWith('Input.')) {
          native.push(method);
          if (control.rejectAt === 'input') throw new Error(sentinel);
          return {};
        }
        if (method === 'Runtime.evaluate') return { result: { type: 'function', objectId: 'owned' } };
        if (method === 'Runtime.releaseObject') return {};
        const [{ value: action }, { value: part }] = data.arguments;
        if (action === 'close') return {};
        if (action === 'arm') return { result: { value: { status: 'ARMED', initial: atCaret, current: atCaret } } };
        if (control.rejectAt === 'finish') throw new Error(sentinel);
        if (control.loseFrame) frame = false;
        return part === 0 ? control.response
          : reply('ACCEPTED', 'complete', { part, event: true, transaction: true, update: true });
      } };
      const run = () => mac16InsertAtQualifiedCaret(driver, async () => {}, () => frame, { before, offset: 18, steps },
        { at() {}, finishLink: link => observedFailures.push(link) }, async () => {});
      if (control.success) {
        await run();
        assert.deepEqual(observedFailures, []);
        assert.deepEqual(native, ['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
        continue;
      }
      const legacy = control.legacy ?? 'UNKNOWN at finish: transport';
      await assert.rejects(run, {
        code: legacy.startsWith('REFUSED') ? 'MAC16_INSERTION_REFUSED' : 'MAC16_INSERTION_UNKNOWN',
        message: 'MAC-16 insertion ' + legacy,
      });
      assert.deepEqual(observedFailures, [{ ...unavailable, ...control.witness }], control.name);
      assert.doesNotMatch(JSON.stringify(observedFailures), new RegExp(sentinel, 'u'));
      assert.deepEqual(native, ['Input.insertText']);
    }
  });

  await test('MAC-16 post-update witness accepts only the visited prefix of the same native part', () => {
    const order = ['PAGE', 'FRAME', 'FOCUS_OWNER', 'MOUNTED_VIEW', 'LIVE_EDITOR', 'SCENE', 'STATUS_HOST',
      'SAVE_EPOCH', 'SAVE_PENDING', 'SAVE_INDICATOR', 'UNSAVED', 'WIRE_PUBLICATION', 'WIRE_COUNTERS', 'WIRE_ACK',
      'PM_DOC', 'PM_SELECTION', 'PM_CARET', 'DOM_RANGE', 'DOM_NODES', 'DOM_ANCHOR', 'DOM_FOCUS', 'UTF16', 'EDITOR_JSON'];
    for (const part of [0, 1]) {
      for (const [index, firstFalse] of order.entries()) {
        const passed = order.slice(0, index);
        assert.deepEqual(mac16PostUpdateWitness({ part, firstFalse, passed }, part), {
          state: 'FIRST_FALSE', firstFalse, passed, remaining: index + 1 === order.length ? 'NONE' : 'NOT_EVALUATED',
        });
        assert.deepEqual(mac16PostUpdateWitness({ part, firstFalse, passed }, 1 - part), { state: 'UNKNOWN' });
      }
    }
    for (const value of [
      null, { part: 0, firstFalse: 'RAW_SENTINEL', passed: [] },
      { part: 0, firstFalse: 'FRAME', passed: [] }, { part: 0, firstFalse: 'FRAME', passed: ['FRAME'] },
      { part: 0, firstFalse: 'FOCUS_OWNER', passed: ['FRAME', 'PAGE'] },
      { part: 0, firstFalse: 'PAGE', passed: [], extra: 'RAW_SENTINEL' },
      { part: 0, firstFalse: 'FRAME', passed: Array(1) },
    ]) assert.deepEqual(mac16PostUpdateWitness(value, 0), { state: 'UNKNOWN' });
    assert.deepEqual(mac16PostUpdateWitness(undefined, 0), { state: 'UNAVAILABLE' });
  });

  await test('the first startup admits empty stock directories and their exact parent stamps once', () => {
    const docs = '/documents', book = join(docs, 'craftsman', 'book');
    const parent = relative(docs, join(book, 'materials'));
    const child = join(parent, 'Вырезки');
    const scene = relative(docs, join(book, 'roman', 'scene.txt'));
    const parentStamp = { ino: '100', uid: '12', gid: '12', dev: '1', mode: '16832',
      nlink: '2', mtimeNs: '100', ctimeNs: '100' };
    const before = { [parent]: parentStamp, [scene]: { ino: '200', sha256: sha256('scene') } };
    const after = { ...before, [parent]: { ...parentStamp, nlink: '3', mtimeNs: '102', ctimeNs: '102' },
      [child]: { ...parentStamp, ino: '300' } };
    const qualify = mac16FirstStartupInventory(book, docs);
    qualify(before, after);
    assert.throws(() => qualify(before, after), /already qualified/);
    const reject = create => assert.throws(() => mac16FirstStartupInventory(book, docs)(before, create(structuredClone(after))));
    for (const change of [
      snapshot => ({ ...snapshot, [join(parent, 'unexpected')]: snapshot[child] }),
      snapshot => ({ ...snapshot, [join(child, 'unexpected.txt')]: { sha256: sha256('foreign') } }),
      snapshot => ({ ...snapshot, [child]: { ...snapshot[child], sha256: sha256('file') } }),
      snapshot => ({ ...snapshot, [child]: { ...snapshot[child], uid: '99' } }),
      snapshot => ({ ...snapshot, [scene]: { ...snapshot[scene], ino: '999' } }),
      snapshot => ({ ...snapshot, [scene]: { ...snapshot[scene], sha256: sha256('changed') } }),
      snapshot => ({ ...snapshot, [parent]: { ...snapshot[parent], ino: '999' } }),
      snapshot => ({ ...snapshot, [parent]: { ...snapshot[parent], mode: '16833' } }),
      snapshot => ({ ...snapshot, [parent]: { ...snapshot[parent], nlink: '4' } }),
    ]) reject(change);
    reject(({ [scene]: _missing, ...snapshot }) => snapshot);
    const other = relative(docs, book);
    assert.throws(() => mac16FirstStartupInventory(book, docs)(
      { ...before, [other]: parentStamp }, { ...after, [other]: { ...parentStamp, ctimeNs: '200' } }), /protected role changed/);
  });

  await test('prepared WP201 distinguishes a digest mismatch, a foreign marker and a split or unsafe physical read', async t => {
    const documents = mkdtempSync(join(realpathSync(tmpdir()), 'yalken-mac16-wp201-'));
    t.after(() => fsPromises.rm(documents, { recursive: true, force: true }));
    const manifestPath = join(documents, 'project.craftsman.json');
    const scenePath = join(documents, 'scene.txt');
    const markerPath = projectTransaction.commitPathFor(scenePath);
    const manifestContent = '{"book":"Каfé"}';
    const sceneContent = 'Сохранённая сцена';
    writeFileSync(manifestPath, manifestContent);
    await projectTransaction.commitProjectTransaction({ scenePath, sceneContent, manifestPath, manifestContent,
      expectedSceneContent: null, expectedManifestContent: manifestContent, revision: 1, publishManifest: async () => {} });
    const marker = JSON.parse(readOwnedFile(markerPath));
    const inventory = () => ({ manifestPath, scenePath, proof: Object.fromEntries([manifestPath, scenePath, markerPath]
      .map(file => [basename(file), markdownFile(file).proof])) });
    let site;
    const trace = { at: value => { site = value; } };
    const verify = (protectedBook = inventory()) => mac16PreparedAuthority(protectedBook, documents, Buffer.from(sceneContent), trace);
    assert.equal((await verify()).transactionId, marker.transactionId);
    writeFileSync(markerPath, JSON.stringify({ ...marker, manifestDigest: sha256('foreign manifest') }));
    await assert.rejects(verify);
    assert.equal(site, 'prepared-wp201-manifest-digest');
    writeFileSync(markerPath, JSON.stringify({ ...marker, scenePath: join(documents, 'foreign.txt') }));
    await assert.rejects(verify);
    assert.equal(site, 'prepared-wp201-marker-binding');
    writeFileSync(markerPath, JSON.stringify(marker));
    const before = inventory();
    const alternate = join(documents, 'same-bytes.json');
    writeFileSync(alternate, manifestContent);
    let reads = 0;
    const splitFile = file => {
      if (file === manifestPath && ++reads === 2) return markdownFile(alternate);
      return markdownFile(file);
    };
    const isolated = new Function('assert', 'markdownFile', 'fsPromises', 'projectTransaction', 'relative', 'sha256',
      'return (' + mac16PreparedAuthority + ')')(assert, splitFile, fsPromises, projectTransaction, relative, sha256);
    await assert.rejects(() => isolated(before, documents, Buffer.from(sceneContent), trace));
    assert.equal(site, 'prepared-manifest-physical-identity');
    renameSync(manifestPath, join(documents, 'held-manifest.json'));
    symlinkSync(alternate, manifestPath);
    await assert.rejects(() => verify(before), /physical path/);
    assert.equal(site, 'prepared-wp201-manifest-physical-read');
  });

  await test('History starts only after owned prep EOF and an unchanged physical readback, inside the original budget', async () => {
    const transaction = { transactionId: 'first-saved' };
    const recovery = 'book/.yalken/recovery';
    const stamp = { ino: '2', dev: '1', uid: '12', gid: '12', mode: '16832', nlink: '2', mtimeNs: '100', ctimeNs: '100' };
    const protectedBook = { proof: { scene: 'exact-scene', sibling: 'exact-neighbor', notes: 'exact-notes', [recovery]: stamp },
      continuity: { projectId: own.projectId, wireId: own.nodeId, revision: 1 } };
    const coldReadback = { ...protectedBook, proof: { ...protectedBook.proof, [recovery]: { ...stamp, mtimeNs: '102', ctimeNs: '102' } } };
    const readback = { protectedBook, transaction };
    const prepared = { readback, book: '/documents/book', documents: '/documents',
      projectId: own.projectId, first: own.nodeId, sibling: 'sibling',
      firstNote: { id: 'target-note' }, neighborNote: { id: 'sibling-note' } };
    const undone = { saved: protectedBook, transaction: { transactionId: 'undo-saved' } };
    const warmResult = { ...prepared, undone };

    const afterPrep = structuredClone(readback);
    afterPrep.protectedBook.continuity.revision++;
    mac16AssertPreparedReadback(readback, afterPrep);
    assert.throws(() => mac16AssertPreparedReadback(readback, { ...readback, transaction: { transactionId: 'foreign' } }));
    assert.throws(() => mac16AssertPreparedReadback(readback, { ...readback, protectedBook: {
      ...protectedBook, continuity: { ...protectedBook.continuity, projectId: 'foreign' },
    } }));

    function scenario({ prepExit = 0, samePid = false, foreignProfile = false, closed = afterPrep,
      warmEof = protectedBook, coldEof = coldReadback } = {}) {
      const calls = [];
      const afterEof = [warmEof, coldEof];
      const ownSession = { root: '/profile', executable: 'exe', asar: 'asar', sealed: ['ASAR', 'EXE'],
        assertProfile() { if (foreignProfile) assert.fail('foreign profile'); } };
      const deps = {
        assert, performance: { now: () => 10 }, workWindowMs,
        mac16HistorySession: async (session, phase, exercise, trace, deadline) => {
          assert.equal(session, ownSession);
          calls.push([phase, deadline]);
          const pid = phase === 'prep' || samePid ? 101 : phase === 'warm' ? 102 : 103;
          const result = await exercise({ pid });
          if (phase === 'prep') assert.ok(mac14EofAccepted('eof', { code: prepExit, signal: null }, false, true), 'prep EOF refused');
          return { pid, result };
        },
        exerciseMac16History: async (_actor, root, fixture, startup) => {
          assert.equal(root, ownSession.root);
          if (!fixture) return prepared;
          assert.equal(fixture, prepared);
          assert.equal(startup.readback, closed);
          assert.equal(typeof startup.qualify, 'function');
          return warmResult;
        },
        mac16ReadPreparedBook: async () => { calls.push(['prep-readback']); return closed; },
        mac16AssertPreparedReadback: (before, after) => mac16AssertPreparedReadback(before, after),
        mac16FirstStartupInventory, mac16ColdStartupQualifier, mac16RecoveryDirectory, relative, join,
        receipt: (name, fields) => calls.push([fields.stage || name]),
        mac07ReadProtected: () => afterEof.shift(), mac16CheckRebasedAuthority: async () => undone.transaction,
        markdownFile: path => ({ proof: path.toUpperCase() }),
        mac16ColdHistory: async (actor, root, expected, warmPid, qualifyStartup) => {
          assert.deepEqual([actor.pid, root, expected, warmPid], [103, '/profile', warmResult, 102]);
          return qualifyStartup(coldReadback);
        },
      };
      const run = new Function(...Object.keys(deps), 'return (' + runMac16History + ')')(...Object.values(deps));
      return { run: () => run(ownSession, mac16FirstFailure()), calls };
    }
    const accepted = scenario();
    await accepted.run();
    assert.deepEqual(accepted.calls, [['prep', 10 + workWindowMs], ['prep-readback'], ['mac16-history-prepared'],
      ['warm', 10 + workWindowMs], ['raw-warm-eof'], ['cold', undefined], ['qualified-cold-eof']]);
    const failedEof = scenario({ prepExit: 1 });
    await assert.rejects(failedEof.run, /prep EOF refused/);
    assert.deepEqual(failedEof.calls, [['prep', 10 + workWindowMs]]);
    for (const scenarioInput of [{ foreignProfile: true }, { closed: { ...readback, protectedBook: {
      ...protectedBook, proof: { ...protectedBook.proof, sibling: 'changed' },
    } } }]) {
      const rejected = scenario(scenarioInput);
      await assert.rejects(rejected.run);
      assert.ok(rejected.calls.every(([phase]) => phase !== 'warm'));
    }
    const reusedActor = scenario({ samePid: true });
    await assert.rejects(reusedActor.run);
    assert.equal(reusedActor.calls.at(-1)[0], 'warm');
    const earlyStamp = scenario({ warmEof: coldReadback });
    await assert.rejects(earlyStamp.run);
    assert.equal(earlyStamp.calls.at(-1)[0], 'warm');
    const lateStamp = { ...coldReadback, proof: { ...coldReadback.proof, [recovery]: { ...stamp, mtimeNs: '103', ctimeNs: '103' } } };
    const changedAfterCold = scenario({ coldEof: lateStamp });
    await assert.rejects(changedAfterCold.run);
    assert.equal(changedAfterCold.calls.at(-1)[0], 'cold');
  });

  await test('cold qualification accepts two stamps of the same empty recovery directory once', () => {
    const root = '/documents', book = join(root, 'book');
    const recovery = relative(root, join(book, mac16RecoveryDirectory));
    const stamp = { ino: '2', dev: '1', uid: '12', gid: '12', mode: '16832', nlink: '2', mtimeNs: '100', ctimeNs: '100' };
    const before = { proof: { [dirname(recovery)]: { ...stamp, ino: '1' }, [recovery]: stamp, scene: { sha256: 'saved' } } };
    const current = { ...before, proof: { ...before.proof, [recovery]: { ...stamp, mtimeNs: '103', ctimeNs: '103' } } };
    const qualify = mac16ColdStartupQualifier(book, root, before);
    assert.deepEqual(qualify(current), current);
    assert.throws(() => qualify(current), /already qualified/);
    for (const [role, values] of [[recovery, { ino: '999' }], [recovery, { dev: '2' }], [recovery, { mode: '16833' }],
      [recovery, { nlink: '3' }], [recovery, { sha256: 'file' }], [recovery, { mtimeNs: '99' }],
      [dirname(recovery), { ctimeNs: '103' }], [join(recovery, 'rtk-formatting-return-v1.lock'), { sha256: 'file' }],
      [join(recovery, 'rtk-structural-return-v1.lock'), { sha256: 'file' }], [join(recovery, 'other'), stamp],
      ['new-object', { sha256: 'foreign' }], ['scene', { sha256: 'changed' }]]) {
      const altered = { ...current, proof: { ...current.proof, [role]: { ...current.proof[role], ...values } } };
      assert.throws(() => mac16ColdStartupQualifier(book, root, before)(altered));
    }
    const { [recovery]: _missing, ...proof } = current.proof;
    assert.throws(() => mac16ColdStartupQualifier(book, root, before)({ ...current, proof }), /existing directory/);
  });

  await test('literal cold proof requires a distinct actor, first automatic owned scene and exact verified EOF/roles', async () => {
    const text = mac16Fixture.intro + mac16Fixture.insertion + mac16Fixture.passage;
    const visible = { sceneId: own.nodeId, doc: mac16Document(text), save: 'Save: saved', epoch: 1, pending: false };
    const before = { scenePath: '/s', manifestPath: '/m', proof: { neighbor: 'same' } };
    const wp201 = { transactionId: 'verified', sceneDigest: 'bound' };
    const expected = { projectId: own.projectId, first: own.nodeId, current: text, book: '/b', documents: '/d',
      undone: { saved: before, transaction: wp201 } };
    function cold(changed = {}) {
      const calls = [];
      const defaults = {
        assert, receipt: name => calls.push(name), mac16Fixture, mac16Document, mac16ReadEditor,
        until: async check => check(), mac16VisibleReference: async () => {},
        readFreshTree: async read => read(), markdownTopFrame: async () => browserFrame,
        mac07ReadProtected: () => before, mac16CheckRebasedAuthority: async () => wp201,
      };
      const deps = { ...defaults, ...changed };
      const run = new Function(...Object.keys(deps), 'return (' + mac16ColdHistory + ')')(...Object.values(deps));
      return { run, calls };
    }
    const actor = { pid: 13, mark: () => {}, trace: mac16FirstFailure(), driver: {
      evaluate: async expression => {
        assert.equal(expression, '(' + mac16ReadEditor + ')()');
        return visible;
      },
      command: () => assert.fail('cold readback cannot issue an explicit Open or Save'),
      readTree: async () => ({ ok: true, projectId: own.projectId }),
    } };
    const accept = cold();
    const qualify = observed => { assert.deepEqual(observed, before); return observed; };
    assert.equal(await accept.run(actor, '/root', expected, 12, qualify), before);
    assert.deepEqual(accept.calls, ['mac16-history-cold']);
    await assert.rejects(cold().run(actor, '/root', expected, 13, qualify));
    await assert.rejects(cold().run({ ...actor, driver: { ...actor.driver,
      evaluate: async () => ({ ...visible, sceneId: 'foreign' }) } }, '/root', expected, 12, qualify));
    await assert.rejects(cold({ mac16CheckRebasedAuthority: async () => ({ ...wp201, transactionId: 'foreign' }) })
      .run(actor, '/root', expected, 12, qualify));
    assert.ok(mac14EofAccepted('eof', { code: 0, signal: null }, false, true));
    assert.ok(!mac14EofAccepted('eof', { code: 0, signal: null }, true, true));
    assert.ok(!mac14EofAccepted('eof', null, false, true));
  });
}

export { mac16NotesObserver, mac16ObserveSaveWindow, mac16SaveSample, mac16PostSavePhysical, mac16ReadOwnedDecoration, mac16MatchOwnedDecoration,
  mac16FocusEvaluation, mac16WithOwnedDecoration, mac16LateDecorationProof,
  mac16FirstNotesBinding, mac16FirstRendererCallObserver, mac16FirstRendererCallReadback };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--mac16-history-selftest') await testMac16History();
  else if (process.argv[2] === '--mac16-history-restore-undo') {
    const trace = mac16FirstFailure();
    try {
      await mainMac16History(trace);
    } catch (error) {
      trace.fail(error);
      process.exitCode = 1;
      console.error('MAC16_HISTORY_RESTORE_UNDO_FAILED');
    }
  } else if (process.argv[2] === '--mac07-docx-owned-input') {
    try {
      await mainMac07DocxOwned();
    } catch {
      process.exitCode = 1;
      console.error('MAC07_DOCX_OWNED_INPUT_FAILED');
    }
  } else if (process.argv[2] === '--mac07-docx-owned-input-selftest=base') await testOwnedDocxBase();
  else if (process.argv[2] === '--mac07-docx-owned-input-selftest=qualified') await testOwnedDocxQualified();
  else if (process.argv[2] === '--mac14') await mainMac14();
  else if (process.argv[2] === '--mac05-markdown') await mainMarkdownPackaged();
  else if (process.argv[2] === '--mac05-markdown-selftest') await testMarkdownPackagedPredicates();
  else await main();
}
