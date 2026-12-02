'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const editor = readFileSync(join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const commandId = 'cmd.project.importFullArchiveV1';
const cancelLabel = 'Отмена';
const restoreLabel = 'Восстановить в библиотеку';
const copyLabel = 'Создать копию';

function editorSection(start, end) {
  const first = editor.indexOf(start);
  const last = editor.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, 'Missing editor section: ' + start);
  return editor.slice(first, last);
}

const route = [
  editorSection('function getProjectArchiveImportBridgeValue(', '\nasync function handleMarkdownImportUiPath('),
  editorSection('function openSimpleModal(', '\nfunction filterCommandPaletteEntries('),
  editorSection('function closeImportSurfaceModal(', '\nfunction setExportSurfaceStatus('),
].join('\n');

function archiveHarness(flags, { hiddenTrigger = false, pendingPreview } = {}) {
  const calls = [];
  let libraryRefreshes = 0;
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.style = {};
      this.attributes = {};
    }
    append(...children) {
      for (const child of children) child.parent = this;
      this.children.push(...children);
    }
    get isConnected() { return this.tag === 'body' || !!this.parent?.isConnected; }
    getClientRects() {
      return this.isConnected && !this.hidden && (!this.parent || this.parent.getClientRects().length) ? [{}] : [];
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    remove() {
      this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    focus() { if (this.getClientRects().length) document.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
  }
  const body = new Element('body');
  const importSurfaceModal = new Element('div');
  const trigger = new Element('button');
  const fallback = new Element('div');
  body.append(importSurfaceModal, fallback);
  (hiddenTrigger ? importSurfaceModal : body).append(trigger);
  const document = { body, activeElement: trigger, createElement: tag => new Element(tag) };
  const context = vm.createContext({
    document, editor: fallback, HTMLElement: Element, importSurfaceModal, crypto: webcrypto,
    currentProjectId: 'book-a', currentDocumentId: 'scene-a', localEditGeneration: 3,
    isLinkDialogOpen: () => false, activeNumberingDialog: null,
    focusEditorSurface: () => fallback.focus(),
    COMMAND_IDS: { PROJECT_IMPORT_FULL_ARCHIVE_V1: commandId },
    window: { confirm: () => true },
    updateStatusText() {},
    invokePreloadUiCommandBridge: async (id, payload) => {
      calls.push({ id, payload: JSON.parse(JSON.stringify(payload)) });
      if (!payload.confirmed) {
        if (pendingPreview) await pendingPreview;
        return { ok: true, value: { preview: true, archiveManifest: { projectName: '<Synthetic Archive>' }, ...flags } };
      }
      return { ok: true, value: { imported: true, mode: payload.mode } };
    },
    refreshProjectLibraryModal: async () => { libraryRefreshes++; },
  });
  vm.runInContext(route, context);
  const start = () => vm.runInContext("runImportSurfaceFormat('archive')", context);
  const present = async () => {
    const done = start();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1, 'preview must await an explicit mode choice before invoking a confirmed import');
    assert.equal(calls[0].id, commandId);
    assert.equal(importSurfaceModal.hidden, true);
    const dialogs = body.children.filter(child => child.tag === 'dialog');
    assert.equal(dialogs.length, 1);
    const [dialog] = dialogs;
    assert.equal(dialog.open, true);
    const actions = dialog.children.find(child => child.className === 'modal__actions');
    const buttons = actions.children;
    assert.equal(document.activeElement, buttons.find(button => button.textContent === cancelLabel));
    assert.ok(dialog.children.some(child => child.id === dialog.attributes['aria-labelledby']));
    assert.ok(dialog.children.some(child => child.id === dialog.attributes['aria-describedby']));
    return { done, dialog, labels: buttons.map(button => button.textContent), click: label => buttons.find(button => button.textContent === label).click() };
  };
  return { calls, context, document, trigger, fallback, present, start,
    refreshes: () => libraryRefreshes };
}

for (const [label, mode] of [[restoreLabel, 'restore'], [copyLabel, 'copy']]) {
  test('archive preview with both modes dispatches only the selected ' + mode, async () => {
    const h = archiveHarness({ restoreAvailable: true, copyAvailable: true });
    const d = await h.present();
    assert.deepEqual(d.labels, [cancelLabel, restoreLabel, copyLabel]);
    const description = d.dialog.children.find(child => child.id === d.dialog.attributes['aria-describedby']);
    assert.ok(description.children.some(child => child.textContent.includes('<Synthetic Archive>')));
    assert.ok(description.children.some(child => /в библиотеку/.test(child.textContent)));
    assert.ok(description.children.some(child => /другом профиле/.test(child.textContent)));
    assert.ok(description.children.some(child => /новый ID/.test(child.textContent)));
    d.click(label);
    d.click(label);
    await d.done;
    assert.deepEqual(h.calls, [
      { id: commandId, payload: { requestId: h.calls[0].payload.requestId } },
      { id: commandId, payload: {
        requestId: h.calls[0].payload.requestId,
        confirmed: true,
        mode,
        openAfterImport: mode === 'copy',
        ...(mode === 'restore' ? { restoreToLibrary: true } : {}),
      } },
    ]);
    assert.equal(h.refreshes(), 1);
    assert.equal(h.document.activeElement, h.trigger);
    assert.equal(d.dialog.isConnected, false);
  });
}

test('archive offers only the operations explicitly exposed by the preview', async () => {
  for (const [flags, offered] of [
    [{ collision: true, restoreAvailable: false, copyAvailable: true }, [copyLabel]],
    [{ collision: true, restoreAvailable: true, copyAvailable: true }, [copyLabel]],
    [{ restoreAvailable: true, copyAvailable: false }, [restoreLabel]],
    [{ restoreAvailable: 1, copyAvailable: 'true' }, []],
  ]) {
    const h = archiveHarness(flags);
    const d = await h.present();
    assert.deepEqual(d.labels, [cancelLabel, ...offered]);
    d.click(cancelLabel);
    await d.done;
    assert.equal(h.calls.length, 1);
  }
});

test('archive explains unavailable Restore alongside Copy in its existing description', async () => {
  const reason = 'archive_restore_integrity_required';
  const copy = 'В этом профиле не удалось подтвердить историю книги из архива.';
  for (const [collision, restoreUnavailableReason, expected] of [
    [false, reason, true], [true, reason, false], [false, 'unrecognized', false],
  ]) {
    const h = archiveHarness({ collision, restoreAvailable: false, copyAvailable: true, restoreUnavailableReason });
    const d = await h.present();
    const description = d.dialog.children.find(child => child.id === d.dialog.attributes['aria-describedby']);
    assert.equal(description.children.some(child => child.textContent === copy), expected);
    assert.deepEqual(d.labels, [cancelLabel, copyLabel]);
    d.click(cancelLabel);
    await d.done;
    assert.equal(h.calls.length, 1);
    assert.equal(h.refreshes(), 0);
    assert.equal(h.document.activeElement, h.trigger);
  }
});

test('archive cancel button, native Escape and close keep preview read-only and restore visible focus', async () => {
  for (const method of ['button', 'escape', 'close']) {
    const h = archiveHarness({ restoreAvailable: true, copyAvailable: true }, { hiddenTrigger: method === 'escape' });
    const d = await h.present();
    if (method === 'button') d.click(cancelLabel);
    if (method === 'close') d.dialog.close();
    if (method === 'escape') {
      for (const key of ['Tab', 'Escape']) {
        const keydown = new Event('keydown', { cancelable: true, bubbles: true });
        keydown.key = key;
        d.dialog.dispatchEvent(keydown);
        assert.equal(keydown.cancelBubble, true);
        assert.equal(keydown.defaultPrevented, false);
      }
      const cancel = new Event('cancel', { cancelable: true });
      d.dialog.dispatchEvent(cancel);
      assert.equal(cancel.defaultPrevented, true);
    }
    await d.done;
    assert.equal(h.calls.length, 1);
    assert.equal(h.refreshes(), 0);
    assert.equal(d.dialog.isConnected, false);
    assert.equal(h.document.activeElement, method === 'escape' ? h.fallback : h.trigger);
  }
});

test('archive import rejects a stale selection and duplicate activation', async () => {
  const h = archiveHarness({ restoreAvailable: true, copyAvailable: true });
  const d = await h.present();
  await h.start();
  assert.equal(h.calls.length, 1);
  h.context.currentDocumentId = 'scene-b';
  d.click(copyLabel);
  await d.done;
  assert.equal(h.calls.length, 1);
  assert.equal(h.refreshes(), 0);
  assert.equal(d.dialog.isConnected, false);
});

test('an archive preview arriving after the document changes never opens the choice', async () => {
  let releasePreview;
  const pendingPreview = new Promise(resolve => { releasePreview = resolve; });
  const h = archiveHarness({ restoreAvailable: true, copyAvailable: true }, { pendingPreview });
  const done = h.start();
  h.context.currentProjectId = 'book-b';
  releasePreview();
  await done;
  assert.equal(h.calls.length, 1);
  assert.equal(h.document.body.children.some(child => child.tag === 'dialog'), false);
});

test('document publication dismisses an open archive choice without taking focus or importing', async () => {
  const h = archiveHarness({ restoreAvailable: true, copyAvailable: true });
  const d = await h.present();
  h.fallback.focus();
  vm.runInContext('invalidateProjectArchiveImport()', h.context);
  await d.done;
  assert.equal(h.calls.length, 1);
  assert.equal(h.document.activeElement, h.fallback);
  assert.equal(d.dialog.isConnected, false);
});
