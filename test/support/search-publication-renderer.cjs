'use strict';

const { setMaxListeners } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const renderer = path.resolve(__dirname, '../../src/renderer/editor.js');
const preload = path.resolve(__dirname, '../../src/preload.js');
const preloadRequire = createRequire(preload);

// Export existing controllers and observations from a test build of the whole
// renderer. The production registration and its callback execute unchanged.
const testExports = `
export {
  activateProjectSearchResult, refreshProjectSearchResults, applyLeftTab,
  setPlainText, markAsModified, setSelectionRange, composeEditorSnapshot,
  pendingProjectSearchJump, updateStatusText, clearProjectSearchSaveFailureStatus,
  loadTree, projectSearchState, getProjectSearchResultById,
};`;
const bundle = buildSync({
  stdin: {
    contents: readFileSync(renderer, 'utf8') + '\n' + testExports,
    resolveDir: path.dirname(renderer),
    sourcefile: 'editor.js',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'searchRenderer',
  target: 'es2018',
}).outputFiles[0].text;
const editorProgram = new vm.Script(bundle, { filename: 'editor.js' });
const preloadProgram = vm.compileFunction(readFileSync(preload, 'utf8'), ['require']);

class Element extends EventTarget {
  constructor() {
    super();
    this.children = [];
    this.attributes = new Map();
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, on) { if (on ?? !classes.has(name)) classes.add(name); else classes.delete(name); },
    };
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } };
    this.value = '';
  }
  get childNodes() { return this.children; }
  set innerHTML(value) { if (value === '') this.children = []; }
  set textContent(value) { this.children = value ? [{ textContent: value }] : []; }
  get textContent() { return this.children.map(node => node.textContent).join(''); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  contains(node) { return this === node || this.children.some(child => child === node || child.contains?.(node)); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  closest() { return null; }
  matches() { return false; }
  querySelector(selector) {
    for (const child of this.children) {
      if (selector.startsWith('.') && child.classList?.contains(selector.slice(1))) return child;
      const nested = child.querySelector?.(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }; }
}

function* textNodes(node) {
  if (!node.children) yield node;
  else for (const child of node.children) yield* textNodes(child);
}

function mountRenderer({ ipc, crypto, onFocus, onRange, onStatus, requestFrame, cancelFrame, mountMainContent = false }) {
  const document = new Element();
  const editor = new Element();
  const mainContent = mountMainContent ? new Element() : null;
  const status = new Element();
  const input = new Element();
  input.value = 'alpha';
  document.head = new Element();
  document.body = new Element();
  document.documentElement = new Element();
  if (mainContent) document.body.appendChild(mainContent);
  (mainContent || document.body).appendChild(editor);
  document.activeElement = document.body;
  Object.defineProperty(editor, 'isConnected', { get: () => document.body.contains(editor) });
  document.createElement = () => new Element();
  document.createElementNS = document.createElement;
  document.getElementById = id => ({ editor, status })[id] ?? null;
  document.querySelector = selector => {
    if (selector === '[data-left-search-input]') return input;
    if (selector === '.main-content') return mainContent;
    return null;
  };
  document.hasFocus = () => true;
  document.createTreeWalker = node => {
    const iterator = textNodes(node);
    return { nextNode: () => iterator.next().value || null };
  };
  const position = (node, offset) => {
    if (node === editor) return 0;
    let length = 0;
    for (const leaf of textNodes(editor)) {
      if (leaf === node) return length + offset;
      length += leaf.textContent.length;
    }
    throw new Error('Range is outside the active editor');
  };
  document.createRange = () => ({
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
    toString() { return editor.textContent.slice(position(this.startContainer, this.startOffset), position(this.endContainer, this.endOffset)); },
  });
  let range;
  const selection = {
    get rangeCount() { return range ? 1 : 0; }, getRangeAt() { return range; },
    removeAllRanges() { range = null; },
    addRange(value) {
      range = value;
      onRange(position(value.startContainer, value.startOffset), position(value.endContainer, value.endOffset), value.toString());
    },
  };
  editor.focus = () => {
    document.activeElement = editor;
    onFocus();
  };
  let message = '';
  Object.defineProperty(status, 'textContent', {
    get() { return message; }, set(value) { message = value; onStatus(value); },
  });
  const window = new EventTarget();
  setMaxListeners(0, window);
  const storage = { getItem() { return null; }, setItem() {}, removeItem() {} };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, Node: Element,
    NodeFilter: { SHOW_TEXT: 4 }, navigator: { userAgent: 'test', platform: 'MacIntel' },
    location: new URL('file:///index.html'), localStorage: storage, sessionStorage: storage,
    console, TextEncoder, TextDecoder, URL, URLSearchParams, crypto, performance,
    requestAnimationFrame: requestFrame, cancelAnimationFrame: cancelFrame,
    setTimeout: () => 1, clearTimeout() {}, getComputedStyle: () => editor.style,
    getSelection: () => selection });
  document.defaultView = window;
  preloadProgram(id => id === 'electron' ? {
    ipcRenderer: ipc, contextBridge: { exposeInMainWorld(key, api) { window[key] = api; } },
  } : preloadRequire(id));
  editorProgram.runInNewContext(window);
  return {
    renderer: window.searchRenderer,
    status,
    ...(mainContent ? {
      setScrollOffsets(main, manuscript) {
        mainContent.scrollTop = main;
        editor.scrollTop = manuscript;
      },
      readPresentation() {
        return { mainScrollTop: mainContent.scrollTop, editorScrollTop: editor.scrollTop,
          editorFocused: document.activeElement === editor };
      },
    } : {}),
  };
}

module.exports = { mountRenderer };
