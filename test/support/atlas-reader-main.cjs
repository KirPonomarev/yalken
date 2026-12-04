'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadModule(relativePath) {
  const fileUrl = pathToFileURL(path.join(process.cwd(), relativePath)).href;
  return import(fileUrl);
}

async function selectedKnowledgeActualMain(t) {
  const Module = require('node:module'), os = require('node:os');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));
  const documents = path.join(root, 'Documents'), userData = path.join(root, 'userData');
  fs.mkdirSync(path.join(documents, 'craftsman'), { recursive: true }); fs.mkdirSync(userData);
  const h = { root, documents, handlers: new Map(), listeners: new Map(), url: '', editor: { content: '', generation: 0 } };
  const options = arguments[1];
  const startup = options && Object.hasOwn(options, 'completeStartup') && options.completeStartup === true
    ? { events: [], receiveCount: 0 } : null;
  let finishStartup;
  if (startup) {
    startup.ready = new Promise(resolve => { finishStartup = resolve; });
    h.startup = startup;
  }
  function Window() {
    h.window = this; this.isDestroyed = () => false; this.on = () => {};
    this.webContents = { id: 713, session: {}, isDestroyed: () => false, on() {}, setWindowOpenHandler() {},
      getURL: () => h.url, setZoomFactor() {}, send(channel, payload) {
        if (startup && channel === 'editor:set-text' && startup.receiveCount === 0) {
          startup.events.push({ channel, payload: structuredClone(payload) });
        }
        if (channel === 'editor:set-text') h.editor = { ...payload, generation: h.editor.generation };
        if (startup && channel === 'editor:set-text') startup.receiveCount++;
        if (finishStartup && channel === 'set-dirty') {
          startup.events.push({ channel, payload: structuredClone(payload) });
          if (startup.receiveCount > 0) {
            finishStartup();
            finishStartup = null;
          }
        }
        if (channel === 'editor:snapshot-request') queueMicrotask(() => h.listeners.get('editor:snapshot-response')(
          h.event(), { requestId: payload.requestId, snapshot: h.editor }));
      } };
    this.loadFile = (file, { query }) => { const url = pathToFileURL(file);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      if (startup) {
        h.url = url.toString();
        const loaded = Promise.resolve();
        loaded.then(() => startup.events.push({ channel: 'load-file-fulfilled' }));
        return loaded;
      }
      h.url = url.href; return new Promise(() => {}); };
  }
  Window.getAllWindows = () => [h.window]; Window.getFocusedWindow = () => h.window;
  const electron = { app: { isPackaged: true, whenReady: () => new Promise(() => {}), on() {}, setPath() {},
    getPath: key => key === 'documents' ? documents : key === 'userData' ? userData : root,
    quit() {}, exit() {}, setName() {}, requestSingleInstanceLock: () => true }, BrowserWindow: Window,
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true }), showSaveDialog: async () => ({ canceled: true }) },
    ipcMain: { on: (id, fn) => h.listeners.set(id, fn), handle: (id, fn) => h.handlers.set(id, fn) },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} } } } };
  h.dialog = electron.dialog;
  const mainPath = path.resolve('src/main.js'), managerPath = path.resolve('src/utils/fileManager.js'), load = Module._load;
  delete require.cache[managerPath];
  try {
    Module._load = function(id, ...args) { return id === 'electron' ? electron : load.call(this, id, ...args); };
    const compiled = new Module(mainPath, module); compiled.filename = mainPath; compiled.paths = Module._nodeModulePaths(path.dirname(mainPath));
    compiled._compile("const process = new Proxy(global.process,{get(t,k){return k==='platform'?'darwin':Reflect.get(t,k)}});\n"
      + fs.readFileSync(mainPath, 'utf8'), mainPath);
    h.main = compiled.exports; h.main.createWindow();
    const manager = require(managerPath), previous = manager.getDocumentsPath;
    manager.getDocumentsPath = () => path.join(documents, 'craftsman');
    t.after(() => { manager.getDocumentsPath = previous; delete require.cache[managerPath]; });
  } finally { Module._load = load; }
  const envelope = require('../../src/core/ipc-envelope-v1.cjs');
  h.event = () => ({ sender: h.window.webContents, senderFrame: { url: h.url } });
  h.invoke = (channel, id, payload) => h.handlers.get(channel)({ sender: h.window.webContents, senderFrame: { url: h.url } }, envelope.createEnvelope(channel, id, payload));
  t.diagnostic('ACTUAL_MAIN_SYNTHETIC_ROOT ' + root);
  return h;
}

module.exports = selectedKnowledgeActualMain;
