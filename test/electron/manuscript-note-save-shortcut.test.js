'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = relative => fs.readFileSync(path.join(__dirname, '../..', relative), 'utf8');
function section(text, start, end) {
  const first = text.indexOf(start);
  const last = end ? text.indexOf(end, first + start.length) : text.length;
  assert.ok(first >= 0 && last > first, start);
  return text.slice(first, last);
}

const bodyEditorSource = source('src/renderer/tiptap/manuscriptNotes.mjs');
const rendererSource = source('src/renderer/editor.js');
const breakSource = source('src/renderer/tiptap/documentBreaks.mjs');

const sourceText = 'Сноска INT 07/08 — שלום.';
const documentWith = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const typedBreak = wordBreakType => ({ type: 'hardBreak', attrs: { wordBreakType } });
const clone = value => JSON.parse(JSON.stringify(value));

class Element {
  children = [];
  listeners = new Map();
  append(...children) { this.children.push(...children); }
  setAttribute() {}
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  querySelectorAll() { return []; }
  contains(target) { return this === target || this.children.some(child => child.contains(target)); }
}

class Editor {
  constructor(options) {
    this.options = options;
    this.content = clone(options.content);
    this.isEditable = true;
    this.state = { doc: this.content, plugins: [] };
    this.view = { updateState: () => {} };
    this.commands = { setContent: next => {
      this.content = clone(next);
      this.state.doc = this.content;
    } };
  }
  on() {}
  setEditable(value) { this.isEditable = value; }
  getJSON() { return this.content; }
}

// The adapter exercises the shipped editor options and host listener in DOM
// event order. Packaged Chromium and physical Notes persistence are separate.
function fixture(kind) {
  let editor;
  const saved = [];
  const host = new Element();
  const note = { id: 'my-note', manuscript: { kind: 'footnote', body: documentWith(sourceText) } };
  const save = () => saved.push(clone(editor.getJSON()));
  const context = vm.createContext({
    host, note, saved, save, document: { createElement: () => new Element() },
    Editor: class extends Editor { constructor(options) { super(options); editor = this; } },
    manuscriptBodyExtensions: () => [],
    readManuscriptBodyDocument: instance => instance.getJSON(),
    EditorState: { create: state => state },
    bodyEditors: new WeakMap(),
    manuscriptBodyHost: null,
    manuscriptBodyIdentity: '',
    manuscriptBodyEditor: null,
    manuscriptKindSelect: null,
    manuscriptDrafts: new Map(),
    notesDetailBody: null,
    notesDetailMeta: null,
    currentProjectId: 'my-book',
    saveSelectedNote: save,
    HardBreak: { extend: config => config },
  });
  vm.runInContext([
    section(bodyEditorSource, 'function createManuscriptBodyEditor('),
    section(rendererSource, 'function renderManuscriptNoteBody(', 'function openDocumentStories('),
    section(breakSource, 'const DocumentBreaks = HardBreak.extend('),
    'globalThis.breakExtension = DocumentBreaks;',
  ].join('\n'), context);
  if (kind === 'footnote') {
    context.renderManuscriptNoteBody(note);
  } else {
    context.createManuscriptBodyEditor(host, { profile: kind === 'comment' ? 'comment' : 'manuscript', onSave: save });
    editor.commands.setContent(note.manuscript.body);
  }
  return { editor, host: context.manuscriptBodyHost || host, saved, breaks: context.breakExtension };
}

function keyEvent(overrides = {}) {
  return {
    key: 'Enter', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false,
    isComposing: false, repeat: false, defaultPrevented: false, propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...overrides,
  };
}

function breaksFor(fixture, body) {
  const paragraph = { type: { name: 'paragraph' } };
  const position = { parent: paragraph, sameParent: other => paragraph === other.parent };
  const context = {
    name: 'hardBreak',
    editor: { commands: { setWordBreak: kind => commands.setWordBreak(kind)({
      state: { selection: { $from: position, $to: position } },
      commands: { insertContent: node => { body.content[0].content.push(clone(node)); return true; } },
    }) } },
  };
  const commands = fixture.breaks.addCommands.call(context);
  return fixture.breaks.addKeyboardShortcuts.call(context);
}

function dispatch(f, event, viewOverrides = {}, allowPageKeymap = true) {
  const view = { editable: f.editor.isEditable, composing: false, ...viewOverrides };
  event.target ||= f.editor.options.element;
  const insideBody = f.editor.options.element.contains(event.target);
  const before = insideBody && f.editor.options.editorProps.handleDOMEvents?.keydown?.(view, event) === true;
  if (insideBody && !before && !event.defaultPrevented && !event.isComposing && !view.composing
    && view.editable && allowPageKeymap && event.key === 'Enter' && event.metaKey && !event.ctrlKey && !event.altKey) {
    const key = event.shiftKey ? 'Mod-Shift-Enter' : 'Mod-Enter';
    if (breaksFor(f, f.editor.content)[key]()) event.preventDefault();
  }
  if (!event.propagationStopped) f.host.listeners.get('keydown')(event);
  return before;
}

test('the stock note editor consumes one ⌘Enter before Page Break and saves the exact body', () => {
  const f = fixture('footnote');
  const event = keyEvent();
  assert.equal(dispatch(f, event), true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.propagationStopped, true);
  assert.deepEqual(f.saved, [documentWith(sourceText)]);
  assert.deepEqual(f.editor.getJSON(), documentWith(sourceText));
});

test('the scoped shortcut retains existing authored typed breaks', () => {
  const f = fixture('footnote');
  const before = documentWith(sourceText);
  before.content[0].content.push(typedBreak('page'), { type: 'text', text: 'Продолжение' });
  f.editor.commands.setContent(before);
  assert.equal(dispatch(f, keyEvent()), true);
  assert.deepEqual(f.saved, [before]);
});

test('a repeated body keydown is consumed without a second Save or a page break', () => {
  const f = fixture('footnote');
  assert.equal(dispatch(f, keyEvent()), true);
  const repeated = keyEvent({ repeat: true });
  assert.equal(dispatch(f, repeated), true);
  assert.equal(repeated.defaultPrevented, true);
  assert.equal(repeated.propagationStopped, true);
  assert.deepEqual(f.saved, [documentWith(sourceText)]);
  assert.deepEqual(f.editor.getJSON(), documentWith(sourceText));
});

test('the same chord on a neighboring note toolbar control keeps the host Save', () => {
  const f = fixture('footnote');
  const toolbar = f.host.children.find(element => element.className === 'manuscript-note-toolbar');
  assert.ok(toolbar?.children[0]);
  const event = keyEvent({ target: toolbar.children[0] });
  assert.equal(dispatch(f, event), false);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(f.saved, [documentWith(sourceText)]);
});

test('the main keymap still inserts a typed page break without a note Save', () => {
  const f = fixture('story');
  const body = documentWith('Страница один');
  assert.match(source('src/renderer/tiptap/index.js'), /\n\s*DocumentBreaks,\s*\n/u);
  assert.equal(breaksFor(f, body)['Mod-Enter'](), true);
  assert.deepEqual(body.content[0].content, [{ type: 'text', text: 'Страница один' }, typedBreak('page')]);
  assert.deepEqual(f.saved, []);
});

test('the default comment and story callers keep their former handlers', () => {
  const comment = fixture('comment');
  assert.equal(comment.editor.options.editorProps.handleDOMEvents, undefined);
  assert.equal(dispatch(comment, keyEvent(), {}, false), false);
  assert.deepEqual(comment.saved, [documentWith(sourceText)]);

  const story = fixture('story');
  assert.equal(story.editor.options.editorProps.handleDOMEvents, undefined);
  assert.equal(dispatch(story, keyEvent()), false);
  const withBreak = documentWith(sourceText);
  withBreak.content[0].content.push(typedBreak('page'));
  assert.deepEqual(story.saved, [withBreak]);
});

test('the note does not steal IME input or save from a non-editable view', () => {
  for (const [event, view] of [[keyEvent({ isComposing: true }), {}], [keyEvent(), { composing: true }]]) {
    const f = fixture('footnote');
    assert.equal(dispatch(f, event, view), false);
    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(f.saved, []);
  }
  const f = fixture('footnote');
  f.editor.setEditable(false);
  assert.equal(dispatch(f, keyEvent()), true);
  assert.deepEqual(f.saved, []);
  assert.deepEqual(f.editor.getJSON(), documentWith(sourceText));
});

test('the note-specific handler leaves other modifiers and already handled events alone', () => {
  for (const overrides of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: false }, { key: 'Escape' }]) {
    const f = fixture('footnote');
    const event = keyEvent(overrides);
    const handler = f.editor.options.editorProps.handleDOMEvents.keydown;
    assert.equal(handler({ editable: true, composing: false }, event), false);
    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(f.saved, []);
  }
  const f = fixture('footnote');
  assert.equal(dispatch(f, keyEvent({ defaultPrevented: true })), false);
  assert.deepEqual(f.saved, []);
});
