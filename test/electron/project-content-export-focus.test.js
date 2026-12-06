'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const sourceBetween = (source, from, to) => {
  const beginning = source.indexOf(from);
  assert.ok(beginning >= 0 && source.indexOf(from, beginning + from.length) < 0, 'unique production source seam');
  const end = source.indexOf(to, beginning + from.length);
  assert.ok(end > beginning, 'production source boundary');
  return source.slice(beginning, end);
};
const commandId = 'cmd.project.exportSelectedScenesTxtV1';
const packet = { commandId, payload: { source: 'menu', preview: true } };
const fixture = {"sceneId": "tree-node-79875784645818583edd436b83c02ea8", "text": "Café 🧭 · Сцена A", "selection": [19, 19, 19, 19]};

test('Content Export focuses its selected format', async t => {
  const renderer = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  const markup = fs.readFileSync(path.resolve('src/renderer/index.html'), 'utf8');
  const markupModal = sourceBetween(markup, '<div class="modal" data-export-surface-modal hidden>',
    '<div class="modal" data-selected-scenes-txt-export-modal hidden>');
  const dialogAttributes = /<div[^>]*role="([^"]+)" aria-modal="([^"]+)" aria-label="([^"]+)">/u.exec(markupModal);
  assert.ok(dialogAttributes, 'stock modal dialog declarations');
  const formatValues = [...markupModal.matchAll(/<button[^>]*data-export-surface-format="([^"]+)"[^>]*>/gu)]
    .map(match => match[1]);
  assert.equal(new Set(formatValues).size, formatValues.length);
  assert.match(markupModal, /<button[^>]*data-export-surface-close[^>]*>Cancel<\/button>/u);

  let active;
  class Element {
    constructor(tagName, parentElement = null, attributes = {}) {
      this.tagName = tagName;
      this.parentElement = parentElement;
      this.attributes = attributes;
      this.dataset = attributes['data-export-surface-format']
        ? { exportSurfaceFormat: attributes['data-export-surface-format'] } : {};
      this.children = [];
      this.isConnected = true;
      this.hidden = false;
      this.disabled = false;
      this.inert = false;
      this.isContentEditable = attributes.role === 'textbox';
      this.tabIndex = tagName === 'BUTTON' ? 0 : -1;
      parentElement?.children.push(this);
    }

    contains(node) { return node === this || !!node?.parentElement && this.contains(node.parentElement); }
    getAttribute(name) { return this.attributes[name] ?? null; }

    matches(selector) {
      if (selector === '[inert]') return this.inert;
      if (selector === '[hidden]') return this.hidden;
      if (selector === '.modal:not([hidden])') return this.attributes.class === 'modal' && !this.hidden;
      if (selector === 'button') return this.tagName === 'BUTTON';
      if (selector === '[data-export-surface-format]' || selector === 'button[data-export-surface-format]') {
        return this.tagName === 'BUTTON' && Boolean(this.dataset.exportSurfaceFormat);
      }
      const format = /^button\[data-export-surface-format="([^"]+)"\]$/u.exec(selector);
      return Boolean(format && this.tagName === 'BUTTON' && this.dataset.exportSurfaceFormat === format[1]);
    }

    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(part => part.trim());
      return this.children.flatMap(child => [
        ...(selectors.some(part => child.matches(part)) ? [child] : []),
        ...child.querySelectorAll(selector),
      ]);
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    getClientRects() { return this.closest('[hidden]') ? [] : [{}]; }
    focus() {
      if (!this.disabled && !this.closest('[inert]') && this.getClientRects().length) active = this;
    }
  }

  const body = new Element('BODY');
  const workspace = new Element('DIV', body);
  const sceneEditor = new Element('DIV', workspace, { role: 'textbox', 'aria-label': 'Текст сцены' });
  const modal = new Element('DIV', body, { class: 'modal' });
  const [, role, ariaModal, name] = dialogAttributes;
  const dialog = new Element('DIV', modal, { role, 'aria-modal': ariaModal, 'aria-label': name });
  const formats = formatValues.map(value => new Element('BUTTON', dialog, { 'data-export-surface-format': value }));
  const cancel = new Element('BUTTON', dialog, { 'data-export-surface-close': '' });
  const laterSelector = new Element('DIV', body, { class: 'modal' });
  modal.hidden = laterSelector.hidden = true;
  const document = {
    body,
    hasFocus: () => true,
    querySelector: selector => body.querySelector(selector),
    querySelectorAll: selector => body.querySelectorAll(selector),
    get activeElement() { return active; },
  };
  const [from, to, anchor, head] = fixture.selection;
  const state = { doc: { textContent: fixture.text }, selection: { from, to, anchor, head } };
  const editorView = { dom: sceneEditor, state };
  const status = { textContent: '' };
  const effects = [];
  const context = vm.createContext({
    document, HTMLElement: Element, editor: sceneEditor, primaryTiptapEditor: { view: editorView, isEditable: true },
    isTiptapMode: true, currentMode: 'write', currentProjectId: 'fixture-project', currentDocumentId: fixture.sceneId,
    currentDocumentKind: 'scene', atlasPublicationEpoch: 0, currentTreeContentPublicationId: 'fixture-publication',
    currentLeftTab: 'roman', currentRightTab: '', fullEnvironmentComposing: false, legacyCompositionActive: false,
    flowModeState: { active: false }, isLinkDialogOpen: () => false, activeNumberingDialog: null,
    editorPanel: { classList: { contains: value => value === 'active' } },
    exportSurfaceModal: modal, exportSurfaceStatus: status, exportSurfaceDetail: { textContent: '' },
    exportSurfaceFormatButtons: formats, exportSurfaceCloseButtons: [cancel],
    selectedScenesTxtExportModal: laterSelector, importSurfaceModal: null, docxImportPreviewModal: null,
    COMMAND_IDS: {
      PROJECT_EXPORT_DOCX_MIN: 'cmd.project.export.docxMin',
      PROJECT_EXPORT_PDF_V1: 'cmd.project.exportPdfV1',
      PROJECT_EXPORT_FULL_ARCHIVE_V1: 'cmd.project.exportFullArchiveV1',
      PROJECT_EXPORT_MARKDOWN_V1: 'cmd.project.exportMarkdownV1',
    },
    EXTRA_COMMAND_IDS: {
      PROJECT_EXPORT_SELECTED_SCENES_TXT: commandId,
      PROJECT_EXPORT_CURRENT_SCENE_TXT: 'cmd.project.exportCurrentSceneTxtV1',
      PROJECT_EXPORT_ALL_SCENES_TXT: 'cmd.project.exportAllScenesTxtV1',
    },
    BLACK_BOX_EXPORT_MANUAL_CORE_COMMAND_ID: 'cmd.project.blackBox.exportManualCoreCapsuleKitV1',
    dispatchUiCommand(id) { effects.push(['command', id]); },
    invokePreloadUiCommandBridge(id) { effects.push(['bridge-command', id]); },
    invokeWorkspaceQueryBridge(id) { effects.push(['query', id]); },
    openSelectedScenesTxtExportFlow() { effects.push(['open-selector']); },
    openExportPreviewModal() { effects.push(['open-preview']); },
    window: { electronAPI: {} },
  });
  vm.runInContext([
    sourceBetween(renderer, 'function openSimpleModal(', 'function filterCommandPaletteEntries('),
    sourceBetween(renderer, 'function normalizeSurfaceCommandId(', 'function getExportBridgeValue('),
    sourceBetween(renderer, 'function captureDocxImportInvoker(', 'function cancelDocxImportPreviewFromControl('),
  ].join('\n'), context);
  const handler = '(' + '{' + sourceBetween(renderer, "      openExportSurface: (commandId = '')", '      insertAddCard: ') + '}' + ')';
  const runtimeHandlers = vm.runInContext(handler, context);
  const bridgeBytes = fs.readFileSync(path.resolve('src/renderer/tiptap/runtimeBridge.js'));
  const { createTiptapRuntimeBridge } = await import('data:text/javascript;base64,' + bridgeBytes.toString('base64'));
  const bridge = createTiptapRuntimeBridge({ editor: editorView, runtimeHandlers });

  sceneEditor.focus();
  assert.equal(document.activeElement, sceneEditor, 'connected saved editor owns initial focus');
  assert.equal(modal.hidden, true, 'export chooser is closed before delivery');
  const originalSelection = { ...state.selection };
  const received = bridge.handleRuntimeCommand(packet);
  assert.deepEqual([received.handled, received.commandId, received.result?.performed], [true, commandId, true]);
  assert.deepEqual(document.querySelectorAll('.modal:not([hidden])'), [modal], 'opens only the stock format chooser');
  assert.deepEqual([dialog.getAttribute('aria-label'), dialog.getAttribute('role'), dialog.getAttribute('aria-modal')],
    ['Content Export', 'dialog', 'true']);
  assert.match(status.textContent, /^TXT Selected Scenes selected\. /u);
  const selectedFormat = dialog.querySelectorAll('button[data-export-surface-format="txt-selected"]');
  assert.equal(selectedFormat.length, 1, 'unique requested format');
  const [target] = selectedFormat;
  assert.ok(target.isConnected && !target.disabled && target.getClientRects().length, 'requested format is usable');
  assert.equal(context.currentDocumentId, fixture.sceneId);
  assert.equal(editorView.dom, sceneEditor);
  assert.equal(editorView.state, state);
  assert.deepEqual(state.selection, originalSelection);
  assert.equal(state.doc.textContent, fixture.text);
  assert.equal(laterSelector.hidden, true);
  assert.deepEqual(effects, [], 'no export, workspace scope, preview or dispatch during open');
  t.diagnostic('CONTENT_EXPORT_PREREQUISITES_OK: owned modal and format, unchanged scene and selection, downstream calls 0');
  assert.equal(document.activeElement === target, true, 'CONTENT_EXPORT_INITIAL_FOCUS: format chooser must focus TXT Selected Scenes');
});
