'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const { createHash } = require('node:crypto');

const openMain = require(path.resolve('test/support/atlas-reader-main.cjs'));
const { createEnvelope } = require(path.resolve('src/core/ipc-envelope-v1.cjs'));
const { composeObservablePayload, buildParagraphDocumentFromText } = require(path.resolve('src/core/document-content-envelope-v1.cjs'));

function fixture(scenario) {
  const names = ['Aster', 'Beryl', 'Cato', 'Dahlia', 'Eamon', 'Fen', 'Gaia', 'Hale', 'Inez', 'Jules', 'Kato'];
  const participants = names.slice(0, scenario === 'large-sparse' ? 11 : 7)
    .map(name => ['heat-' + name.toLowerCase(), name]);
  const full = participants.map(([, name]) => name);
  let material;
  if (scenario === 'sparse') {
    material = [
      ['Aster', 'Aster', 'Beryl', 'Cato'],
      ['Dahlia', 'Eamon', 'Eamon', 'Eamon'],
      ['Fen', 'Gaia', 'Gaia', 'Aster'],
    ];
  } else if (scenario === 'large-sparse') {
    material = [...Array.from({ length: 6 }, () => ['Aster']), full, full.slice(1)];
  } else {
    material = [full, [...full, 'Aster'], [...full, 'Gaia', 'Gaia']];
  }
  const texts = material.map(words => '🧭 ' + words.join(' met ') + '.');
  return { participants, material, texts };
}

async function book(t,scenario='dense') {
  const {participants,material,texts}=fixture(scenario);
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const event = host.event();
  event.sender.mainFrame = event.senderFrame;
  const invoke = (channel, packet) => host.handlers.get(channel)(event, packet);
  async function command(id, payload) {
    const reply = await invoke('ui:command-bridge', createEnvelope('ui:command-bridge', id, payload));
    assert.equal(reply.ok, true, JSON.stringify({ id, error: reply.error }));
    return reply.value;
  }
  const query = (id, payload) => invoke('ui:workspace-query-bridge', createEnvelope('ui:workspace-query-bridge', id, payload));
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Harbour heat observations' });
  const tree = await query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true);
  function parent(node) {
    return node.children?.some(child => child.nodeId === documentId)
      ? node : (node.children || []).map(parent).find(Boolean);
  }
  const parentNodeId = parent(tree.root).nodeId;
  const ids = [documentId];
  for (const name of material.slice(1).map((_,index)=>'Harbour scene '+(index+2))) {
    const { nodeId } = await command('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    ids.push(nodeId);
  }

  const scenes = await Promise.all(ids.map(id => host.main.resolveProjectTreeNodeIdentity(id, projectId)));
  for (const [index, nodeId] of ids.entries()) {
    await command('cmd.project.document.open', { projectId, nodeId });
    const generation = host.editor.generation + 1;
    const plainText = texts[index];
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(plainText) });
    host.editor = { ...host.editor, generation, plainText, content };
    const channel = 'ui:save-lifecycle-signal-bridge';
    const dirty = await invoke(channel, createEnvelope(channel, 'signal.localDirty.set', { state: true, generation }));
    assert.equal(dirty.ok, true, JSON.stringify(dirty.error));
    await command('cmd.project.save');
    assert.equal(fs.readFileSync(scenes[index].nodePath, 'utf8').includes(plainText), true);
  }
  for (const [entityId, name] of participants) {
    await command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId, name, entityKind: 'character' });
  }
  const bytes = () => [...scenes.map(scene => scene.nodePath), scenes[0].manifestPath].map(file => fs.readFileSync(file));
  return { host, query, projectId, ids, bytes, participants, material };
}




function mount(query) {
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.dataset = {};
      this.children = [];
      this.attributes = new Map();
      this.listeners = {};
      this.classes = new Set();
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ''; } };
      this.classList = {
        add: (...names) => names.forEach(value => this.classes.add(value)),
        remove: (...names) => names.forEach(value => this.classes.delete(value)),
        toggle: (value, force) => {
          if (force ?? !this.classes.has(value)) this.classes.add(value);
          else this.classes.delete(value);
        },
        contains: value => this.classes.has(value) || this.className?.split(' ').includes(value) || false,
      };
    }
    get childElementCount() { return this.children.length; }
    get firstChild() { return this.children[0] || null; }
    get childNodes() { return this.children; }
    get isConnected() { return document.body.contains(this); }
    set innerHTML(value) { assert.equal(value, ''); this.replaceChildren(); }
    set textContent(value) { this.replaceChildren(); this.text = String(value); }
    get textContent() { return (this.text || '') + this.children.map(item => item.textContent).join(''); }
    appendChild(node) { node.parentElement = node.parentNode = this; this.children.push(node); return node; }
    remove() {
      const parent = this.parentElement;
      if (parent) parent.children = parent.children.filter(child => child !== this);
      this.parentElement = this.parentNode = null;
    }
    prepend(node) { this.insertBefore(node, this.children[0]); }
    insertBefore(node, next) {
      const i = this.children.indexOf(next);
      if (i < 0) return this.appendChild(node);
      node.parentNode = node.parentElement = this;
      this.children.splice(i, 0, node);
      return node;
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = child.parentNode = null;
      this.children = [];
      this.text = '';
      this.append(...nodes);
    }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    hasAttribute(key) { return this.attributes.has(key); }
    removeAttribute(key) { this.attributes.delete(key); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    matches(selector) {
      if (selector.includes(',')) return selector.split(',').some(item => this.matches(item.trim()));
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      const tagPrefix=selector.match(/^([a-z]+)(?=\[)/u);
      if (tagPrefix) return this.tagName===tagPrefix[1].toUpperCase() && this.matches(selector.slice(tagPrefix[1].length));
      if (selector.startsWith('[')) {
        const clauses = [...selector.matchAll(/\[([^\]]+)\]/g)];
        return clauses.length > 0 && clauses.every(([, clause]) => {
          const [name, rawValue] = clause.split('=');
          let value = this.getAttribute(name);
          if (name === 'tabindex') value = this.tabIndex == null ? null : String(this.tabIndex);
          if (name === 'open') value = this.open ? '' : null;
          if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            value = Object.hasOwn(this.dataset, key) ? this.dataset[key] : null;
          }
          return rawValue === undefined ? value !== null : value === rawValue.replace(/^"|"$/g, '');
        });
      }
      return selector === this.tagName.toLowerCase();
    }
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() {
      if (document.activeElement===this) return;
      document.activeElement=this;
      for (const listener of this.listeners.focus||[]) if (!listener.signal?.aborted) listener.cb({target:this});
    }
    scrollIntoView() {}
    addEventListener(type, cb, options) {
      const capture = options === true || options?.capture === true;
      (this.listeners[type] ??= []).push({ capture, cb, signal: options?.signal });
    }
    emit(type, extra = {}) {
      const event = { type, target: this, preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.cancelBubble = true; }, ...extra };
      const path = [];
      for (let node = this; node; node = node.parentElement) path.push(node);
      for (const capture of [true, false]) {
        for (const node of capture ? [...path].reverse() : path) {
          event.currentTarget = node;
          for (const listener of node.listeners[type] || []) if (listener.capture === capture && !listener.signal?.aborted) listener.cb(event);
          if (event.cancelBubble) return event;
        }
      }
      return event;
    }
  }
  const document = new Element();
  const element = tag => new Element(tag);
  const editor = element(), matrices = element(), heatmap = element(), heatmapShell = element(), nav = element(), status = element();
  const body = element('body');
  heatmapShell.appendChild(heatmap);
  body.append(editor, matrices, heatmapShell, nav, status);
  document.append(body);
  const tabs = {};
  for (const id of ['overview', 'matrices', 'heatmap']) {
    tabs[id] = nav.appendChild(element('button'));
    tabs[id].dataset.atlasSurfaceButton = id;
  }
  matrices.dataset.atlasMatricesHost = '';
  heatmap.dataset.atlasHeatmapHost = '';
  heatmapShell.dataset.atlasHeatmapShell = '';
  heatmapShell.dataset.atlasSurfaceShell = 'heatmap';
  nav.dataset.atlasSurfaceNav = '';
  Object.assign(document, { body, head: element(), documentElement: element(), activeElement: body,
    getElementById: id => ({ editor, status })[id] || null, createElement: element, createElementNS: (_, tag) => element(tag),
    createTreeWalker: () => ({ nextNode: () => null }), createRange: () => ({ setStart() {}, setEnd() {} }), hasFocus: () => true });
  const window = new Element(), frames = [], requests = [], writes = [];

  const storage = { getItem() { return null; }, setItem(...args) { writes.push(args); }, removeItem(...args) { writes.push(args); } };
  Object.assign(window, { window, self: window, document, Element, HTMLElement: Element, Node: Element,
    HTMLButtonElement: Element, HTMLInputElement: Element, HTMLSelectElement: Element, HTMLTableElement:Element, HTMLTableCellElement:Element, HTMLDetailsElement:Element, navigator: { platform: 'MacIntel', userAgent: 'test' },
    localStorage: storage, sessionStorage: storage, location: new URL('file:///index.html'),
    innerWidth: 840, innerHeight: 640, console, queueMicrotask, TextEncoder, TextDecoder, AbortController,
    URL, URLSearchParams, crypto: globalThis.crypto, performance,
    requestAnimationFrame: callback => frames.push(callback), cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {}, getComputedStyle: () => editor.style, getSelection: () => null, NodeFilter: { SHOW_TEXT: 4 } });
  document.defaultView = window;


  const ipcRenderer={
    on() {},
    removeListener() {},
    send(channel) {writes.push(channel);},
    invoke(channel,envelope) {
      const packet=structuredClone(envelope);
      if(channel!=='ui:workspace-query-bridge'){writes.push({channel,packet});return {ok:false};}
      const result=query(packet.queryId,packet.payload);
      requests.push({...packet,result});
      return result;
    },
  };
  program.runInNewContext(window);
  preload(id=>id==='electron'?{ipcRenderer,contextBridge:{exposeInMainWorld(key,api){window[key]=api;}}}:preloadRequire(id));
  writes.length=0;
  async function settle(){
    for(let attempt=0;attempt<12;attempt++){
      await new Promise(resolve=>setImmediate(resolve));
      const count=requests.length;
      await Promise.allSettled(requests.map(({result})=>result));
      await new Promise(resolve=>setImmediate(resolve));
      for(const frame of frames.splice(0))frame();
      if(requests.length===count&&!frames.length)return;
    }
    assert.fail('Heatmap did not settle');
  }
  return {matrices,heatmap,heatmapShell,document,tabs,requests,writes,editor,settle,
    enter:window.enterMatrix,edit:window.editText,ack:window.ackText,view:window.atlasView,overlay:window.fixtureOverlay};
}

const renderer=path.resolve('src/renderer/editor.js');
const bundle=buildSync({
  stdin:{contents:fs.readFileSync(renderer,'utf8')+[
    'window.enterMatrix = (projectId, documentId) => {',
    "  window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';",
    '  if (currentProjectId !== projectId) invalidateAtlasPublications(true);',
    '  currentProjectId = projectId; currentDocumentId = documentId; currentTreeContentPublicationId = documentId + \'-publication\';',
    "  currentRightTab = 'atlas'; setCurrentAtlasSurface('matrices',{refresh:false});",
    '  return refreshActiveAtlasSurface();',
    '};',
    'window.editText=text=>{plainTextBuffer=text;editor.textContent=text;markAsModified();};',
    'window.ackText=()=>{localDirty=false;lastAckedGeneration=localEditGeneration;syncAtlasHeatmapAvailability();};',
    'window.fixtureOverlay=open=>{rightRailOverlayOpen=open;};',
    'window.atlasView=()=>({surface:currentAtlasSurface,explicit:atlasHeatmapExplicitOpen,railOpen:rightRailOverlayOpen});',
  ].join('\n'),resolveDir:path.dirname(renderer)},
  platform:'browser',target:'es2018',bundle:true,write:false,
}).outputFiles[0].text;
const program=new vm.Script(bundle,{filename:'editor.js'});
const preloadFile=path.resolve('src/preload.js');
const preload=vm.compileFunction(fs.readFileSync(preloadFile,'utf8'),['require']);
const preloadRequire=require('node:module').createRequire(preloadFile);
const MATRIX='query.atlasMatrices',HEAT='query.atlasHeatmap';
const PROJECT='heatmap-project',SCENE='tree-node-'+'a'.repeat(32);
const hashTag=tag=>createHash('sha256').update(tag).digest('hex');
const shortHash=tag=>hashTag(tag).slice(0,8);
const requestFor=(projectId)=>({projectId,explicitOpen:true,rowLimit:10,columnLimit:10,tileLimit:64,listLimit:16});

function readRequests(view,id){return view.requests.filter(packet=>packet.queryId===id);}
function open(view){
  const button=view.matrices.querySelector('[data-atlas-heatmap-open]');
  assert.ok(button&&!button.disabled);
  button.focus();
  button.emit('click');
}
function close(view){
  const button=view.heatmap.querySelector('[data-atlas-heatmap-close]');
  assert.ok(button&&!button.disabled);
  button.focus();
  button.emit('click');
}
function list(view){return view.heatmap.querySelector('[data-atlas-heatmap-text-list]');}
function listRows(view){return view.heatmap.querySelectorAll('[data-atlas-heatmap-text-row]');}
function gridCells(view){return view.heatmap.querySelectorAll('[data-atlas-heatmap-tile]');}
function status(view){return view.heatmap.dataset.atlasHeatmapStatus;}
function matrix(projectId){
  return {ok:true,atlasMatrices:{projectId,state:'ready',summary:{matrixHash:'matrix',sceneCount:1},sourceScope:{kind:'BOOK'},listParity:{relationRows:[],entitySceneRows:[]}}};
}

function expectedRows(f){
  return f.material.flatMap((words,index)=>f.participants.map(([id,name])=>{
    const count=words.filter(word=>word===name).length;
    return {entityId:id,entityName:name,sceneId:f.ids[index],observationCount:count,evidenceAnchorCount:count};
  }));
}

test('live Main density and sparse fallback remain independent of grid size',async t=>{
  for(const name of ['dense','sparse']) await t.test(name,async st=>{
    const f=await book(st,name);
    const before=f.bytes(), expected=expectedRows(f);
    const view=mount(f.query);
    await view.enter(f.projectId,f.ids[0]);
    assert.equal(readRequests(view,HEAT).length,0);
    open(view);
    await view.settle();
    assert.equal(status(view),'ready');
    const req=readRequests(view,HEAT);
    assert.equal(req.length,1);
    assert.deepEqual(req[0].payload,requestFor(f.projectId));
    const packet=(await req[0].result).atlasHeatmap;
    assert.equal(packet.summary.renderedTileCount,21);
    assert.equal(packet.summary.omittedTileCount,0);
    const byId=new Map(expected.map(row=>[row.entityId+'|'+row.sceneId,row.observationCount]));
    for(const tile of packet.tilePacket.tiles){
      assert.equal(tile.observationCount,byId.get(tile.entityId+'|'+tile.sceneId));
      assert.equal(tile.evidenceAnchorIds.length,tile.observationCount);
    }
    assert.equal(packet.tilePacket.tiles.filter(tile=>tile.observationCount===0).length,name==='dense'?0:13);
    const received=expected.filter(row=>row.observationCount>0)
      .sort((a,b)=>f.ids.indexOf(a.sceneId)-f.ids.indexOf(b.sceneId)||b.observationCount-a.observationCount||a.entityName.localeCompare(b.entityName,'en'))
      .slice(0,16);
    const fields=row=>[row.entityId,row.sceneId,row.observationCount,row.evidenceAnchorCount];
    assert.deepEqual(packet.degradedVisualFallback.map(fields),received.map(fields));
    assert.deepEqual(gridCells(view).map(cell=>cell.textContent),packet.tilePacket.tiles.map(tile=>String(tile.observationCount)));
    assert.equal(listRows(view).length,name==='dense'?16:8);
    assert.match(view.heatmap.textContent,new RegExp('Доступно '+received.length+' полученных строк','u'));
    assert.match(view.heatmap.textContent,/Общее число строк не передаётся/u);
    assert.doesNotMatch(view.heatmap.textContent,/additional rows clipped by matrix budget/u);
    for(const [index,row] of packet.degradedVisualFallback.entries()){
      const node=listRows(view)[index];
      assert.ok(node.textContent.includes(row.entityName)&&node.textContent.includes(row.sceneTitle));
      assert.match(node.textContent,new RegExp('Наблюдений '+row.observationCount+' · якорей '+row.evidenceAnchorCount,'u'));
    }
    const last=listRows(view).at(-1);
    assert.equal(last.getAttribute('role'),'listitem');
    last.focus();
    last.emit('keydown',{key:'Enter'});
    last.emit('click');
    assert.equal(readRequests(view,HEAT).length,1);
    assert.equal(view.requests.filter(packet=>packet.queryId==='query.atlasRelationDossier').length,0);
    close(view);
    await view.settle();
    assert.equal(view.view().surface,'matrices');
    assert.equal(readRequests(view,HEAT).length,1);
    assert.deepEqual(view.writes,[]);
    assert.deepEqual(f.bytes(),before);
  });
});

function projection(projectId,count,{tag='sample',zero=false,empty=false}={}){
  const rows=Array.from({length:Math.max(count,1)},(_,index)=>({entityId:tag+'-'+index,name:'Name '+index,rowIndex:index}));
  const columns=[{sceneId:'scene',sceneTitle:'Harbour',columnIndex:0}];
  const tiles=rows.map((row,index)=>({entityId:row.entityId,sceneId:'scene',rowIndex:index,columnIndex:0,observationCount:zero?0:index+1,
    evidenceAnchorIds:zero?[]:['anchor-'+index],ariaLabel:row.name+' in Harbour: '+(zero?0:index+1),intensityBand:zero?'none':'low'}));
  const fallback=rows.slice(0,count).map((row,index)=>({entityId:row.entityId,entityName:row.name,sceneId:'scene',sceneTitle:'Harbour',
    observationCount:index+1,evidenceAnchorCount:1,visibleInHeatmap:true}));
  return {ok:true,atlasHeatmap:{projectId,state:empty?'empty':'ready',summary:{heatmapHash:hashTag(tag),matrixHash:hashTag('matrix-'+tag),renderedTileCount:empty?0:tiles.length,
    omittedTileCount:empty?0:3,maxObservationCount:count,entityCount:empty?0:rows.length,sceneCount:empty?0:1},tilePacket:{rows:empty?[]:rows,columns:empty?[]:columns,tiles:empty?[]:tiles},
    degradedVisualFallback:fallback,legend:{bands:[{band:'none',label:'zero'}]},viewportBudgetProof:{tileLimit:64,renderedTileCount:empty?0:tiles.length,totalTileCount:empty?0:tiles.length+3,clippingHonest:!empty}}};
}

test('text-list limits report the delivered denominator without a fabricated total',async t=>{
  for(const count of [0,1,12,13,16])await t.test(count+' delivered',async()=>{
    const view=mount((query,payload)=>query===MATRIX?matrix(payload.projectId):projection(payload.projectId,count,{empty:count===0}));
    await view.enter(PROJECT,SCENE);
    open(view);
    await view.settle();
    assert.equal(listRows(view).length,count);
    assert.match(view.heatmap.textContent,new RegExp('Доступно '+count+' полученных строк','u'));
    assert.match(view.heatmap.textContent,/лимит запроса 16/u);
    assert.match(view.heatmap.textContent,/Общее число строк не передаётся/u);
    assert.equal(readRequests(view,HEAT).length,1);
    assert.deepEqual(view.writes,[]);
  });
});

test('same labels remain distinguishable and actual counters are represented without synthesizing references',async()=>{
  const data=projection(PROJECT,13);
  const a=data.atlasHeatmap.degradedVisualFallback[0], b=data.atlasHeatmap.degradedVisualFallback[12];
  a.entityName='Name from the exceptionally long northern coast with a repeated full visible label';
  b.entityName=a.entityName;b.sceneTitle=a.sceneTitle;b.observationCount=a.observationCount;
  b.evidenceAnchorCount=0;b.visibleInHeatmap=false;
  data.atlasHeatmap.degradedVisualFallback[11].evidenceAnchorCount=-1;
  const view=mount((query,payload)=>query===MATRIX?matrix(payload.projectId):data);
  await view.enter(PROJECT,SCENE);
  open(view);
  await view.settle();
  const items=listRows(view);
  const title = item => item.querySelector('.right-rail-atlas-matrix-list-row__main').textContent;
  assert.notEqual(title(items[0]),title(items[12]));
  assert.notEqual(items[0].getAttribute('aria-label'),items[12].getAttribute('aria-label'));
  assert.ok(items[0].textContent.includes(a.entityName)&&items[12].textContent.includes(a.entityName));
  assert.match(items[12].textContent,/вне показанной таблицы/u);
  assert.match(items[12].textContent,/якорей 0/u);
  assert.match(items[11].textContent,/нет данных/u);
  assert.equal(items[12].querySelectorAll('button').length,0);
  assert.equal(readRequests(view,HEAT).length,1);
  assert.deepEqual(view.writes,[]);
});


test('closed and cross-book requests cannot publish stale heatmap headers, counts or rows',async()=>{
  const a=PROJECT+'-a', b=PROJECT+'-b';
  const deferred=Promise.withResolvers();
  let first=true;
  const view=mount((query,payload)=>{
    if(query===MATRIX)return matrix(payload.projectId);
    if(payload.projectId===b)return deferred.promise;
    if(first){first=false;return projection(a,13,{tag:'old-book'});}
    return projection(a,1,{tag:'fresh-a'});
  });
  await view.enter(a,SCENE);
  open(view);
  await view.settle();
  assert.equal(listRows(view).length,13);
  assert.match(view.heatmap.textContent,new RegExp(shortHash('old-book'),'u'));
  close(view);
  await view.settle();
  await view.enter(b,SCENE.replace(/a$/,'b'));
  open(view);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(status(view),'loading');
  assert.equal(listRows(view).length,0);
  assert.equal(gridCells(view).length,0);
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('old-book'),'u'));
  const metrics=view.heatmap.querySelectorAll('.right-rail-atlas-overview-metric');
  assert.ok(metrics.every(item=>item.querySelector('strong')?.textContent!=='13'));
  close(view); // The in-flight B result stays pending until the new A is selected.
  await view.enter(a,SCENE);
  open(view);
  await new Promise(resolve=>setImmediate(resolve));
  deferred.resolve(projection(b,8,{tag:'obsolete-b'}));
  await view.settle();
  assert.equal(status(view),'ready');
  assert.equal(listRows(view).length,1);
  assert.match(view.heatmap.textContent,new RegExp(shortHash('fresh-a'),'u'));
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('obsolete-b'),'u'));
  assert.deepEqual(readRequests(view,HEAT).map(packet=>packet.payload.projectId),[a,b,a]);
  assert.deepEqual(view.writes,[]);
});

test('a late read after an edit ends loading, preserves the draft and allows an explicit new snapshot',async()=>{
  const pending=Promise.withResolvers();
  let count=0;
  const view=mount((query,payload)=>{
    if(query===MATRIX)return matrix(payload.projectId);
    return ++count===1?pending.promise:projection(payload.projectId,1,{tag:'new-read'});
  });
  await view.enter(PROJECT,SCENE);
  open(view);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(status(view),'loading');
  view.edit('unsaved draft');
  pending.resolve(projection(PROJECT,13,{tag:'discarded'}));
  await view.settle();
  assert.notEqual(status(view),'loading');
  assert.equal(listRows(view).length,0);
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('discarded'),'u'));
  assert.equal(view.editor.textContent,'unsaved draft');
  assert.ok(view.writes.every(write=>write.packet?.signalId==='signal.localDirty.set'));
  assert.equal(count,1);
  const retry=view.heatmap.querySelector('[data-atlas-heatmap-retry]');
  assert.equal(retry.disabled,true);
  retry.emit('click');
  assert.equal(count,1);
  view.ack(); // Model save acknowledgement; real draft preservation is exercised separately in Electron.
  assert.equal(retry.disabled,false);
  assert.equal(count,1);
  retry.emit('click');
  await view.settle();
  assert.equal(status(view),'ready');
  assert.equal(listRows(view).length,1);
  assert.match(view.heatmap.textContent,new RegExp(shortHash('new-read'),'u'));
});

test('a rejected heatmap read is recoverable by an explicit retry',async()=>{
  let count=0;
  const view=mount((query,payload)=>{
    if(query===MATRIX)return matrix(payload.projectId);
    if(++count===1)return Promise.reject(Error('synthetic unavailable query'));
    return projection(payload.projectId,1,{tag:'recovered'});
  });
  await view.enter(PROJECT,SCENE);
  open(view);
  await view.settle();
  assert.equal(status(view),'unavailable');
  assert.equal(listRows(view).length,0);
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('recovered'),'u'));
  const retry=view.heatmap.querySelector('[data-atlas-heatmap-retry]');
  assert.ok(retry&&!retry.disabled);
  retry.emit('click');
  await view.settle();
  assert.equal(status(view),'ready');
  assert.match(view.heatmap.textContent,new RegExp(shortHash('recovered'),'u'));
  assert.equal(count,2);
  assert.deepEqual(view.writes,[]);
});

test('closing a ready heatmap restores the Matrix tab without taking a newer focus',async()=>{
  let matrixReads=0;
  let held=null;
  const view=mount((query,payload)=>{
    if(query===HEAT)return projection(payload.projectId,1);
    matrixReads++;
    if(held && matrixReads===3)return held.promise;
    return matrix(payload.projectId);
  });
  await view.enter(PROJECT,SCENE);
  open(view);
  await view.settle();
  close(view);
  await view.settle();
  assert.equal(view.view().surface,'matrices');
  assert.equal(view.document.activeElement,view.tabs.matrices);

  open(view);
  await view.settle();
  held=Promise.withResolvers();
  close(view);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(matrixReads,3);
  view.tabs.overview.focus();
  view.tabs.overview.emit('focusin');
  held.resolve(matrix(PROJECT));
  await view.settle();
  assert.equal(view.document.activeElement,view.tabs.overview);
  assert.equal(view.view().explicit,false);
  assert.equal(readRequests(view,HEAT).length,2);
  assert.deepEqual(view.writes,[]);
});


test('a real clipped sparse heatmap retains text rows outside the visible table',async t=>{
  const f=await book(t,'large-sparse');
  const expected=expectedRows(f);
  const bytes=f.bytes();
  const view=mount(f.query);
  await view.enter(f.projectId,f.ids[0]);
  open(view);
  await view.settle();
  const packet=(await readRequests(view,HEAT)[0].result).atlasHeatmap;
  assert.equal(packet.viewportBudgetProof.totalTileCount,88);
  assert.equal(packet.summary.renderedTileCount,60);
  assert.equal(packet.summary.omittedTileCount,28);
  assert.equal(packet.tilePacket.tiles.filter(tile=>tile.observationCount===0).length,54);
  assert.equal(packet.degradedVisualFallback.length,16);
  assert.equal(packet.degradedVisualFallback.filter(row=>!row.visibleInHeatmap).length,10);
  const visibleEntities=new Set(packet.tilePacket.rows.map(row=>row.entityId));
  const delivered=expected.filter(row=>row.observationCount>0&&visibleEntities.has(row.entityId))
    .sort((a,b)=>f.ids.indexOf(a.sceneId)-f.ids.indexOf(b.sceneId)||b.observationCount-a.observationCount||a.entityName.localeCompare(b.entityName,'en'))
    .slice(0,16);
  assert.deepEqual(packet.degradedVisualFallback.map(row=>[row.entityId,row.sceneId,row.observationCount]),delivered.map(row=>[row.entityId,row.sceneId,row.observationCount]));
  const last=listRows(view).at(-1);
  assert.match(last.textContent,/вне показанной таблицы/u);
  assert.match(view.heatmap.textContent,/Доступно 16 полученных строк/u);
  assert.match(view.heatmap.textContent,/Общее число строк не передаётся/u);
  assert.equal(gridCells(view).length,60);
  assert.equal(readRequests(view,HEAT).length,1);
  assert.deepEqual(f.bytes(),bytes);
  assert.deepEqual(view.writes,[]);
});

test('both earlier A and B reads remain obsolete after closing and reopening the last A',async()=>{
  const a=PROJECT+'-a', b=PROJECT+'-b';
  const deferred=[Promise.withResolvers(),Promise.withResolvers()];
  let count=0;
  const view=mount((query,payload)=>{
    if(query===MATRIX)return matrix(payload.projectId);
    const index=count++;
    return index<2?deferred[index].promise:projection(a,1,{tag:'last-a'});
  });
  await view.enter(a,SCENE);
  open(view);
  await new Promise(resolve=>setImmediate(resolve));
  close(view);
  await view.enter(b,SCENE.replace(/a$/,'b'));
  open(view);
  await new Promise(resolve=>setImmediate(resolve));
  close(view);
  await view.enter(a,SCENE);
  open(view);
  deferred[1].resolve(projection(b,8,{tag:'wrong-b'}));
  deferred[0].resolve(projection(a,13,{tag:'wrong-a'}));
  await view.settle();
  assert.equal(count,3);
  assert.equal(status(view),'ready');
  assert.equal(listRows(view).length,1);
  assert.match(view.heatmap.textContent,new RegExp(shortHash('last-a'),'u'));
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('wrong-a')+'|'+shortHash('wrong-b'),'u'));
  assert.deepEqual(view.writes,[]);
});

test('the numeric grid has one roving tab stop and distinguishes zero from an unreturned cell',async()=>{
  const data=projection(PROJECT,1);
  const state=data.atlasHeatmap;
  state.tilePacket.rows=[{entityId:'row-0',name:'Nora',rowIndex:0},{entityId:'row-1',name:'Nora',rowIndex:1}];
  state.tilePacket.columns=[{sceneId:'scene-0',sceneTitle:'Harbour',columnIndex:0},{sceneId:'scene-1',sceneTitle:'Harbour',columnIndex:1},{sceneId:'scene-2',sceneTitle:'Tide',columnIndex:2}];
  state.tilePacket.tiles=[2,0,1,1,3].map((observationCount,index)=>({
    rowIndex:Math.floor(index/3),columnIndex:index%3,observationCount,intensityBand:observationCount===0?'none':'low',
    ariaLabel:'Nora: '+observationCount+' observations',evidenceAnchorIds:[],
  }));
  state.summary.renderedTileCount=5;
  state.summary.omittedTileCount=1;
  const view=mount((query,payload)=>query===MATRIX?matrix(payload.projectId):data);
  await view.enter(PROJECT,SCENE);
  open(view);
  await view.settle();
  const cells=gridCells(view);
  assert.equal(cells.length,6);
  assert.deepEqual(cells.map(cell=>cell.textContent),['2','0','1','1','3','·']);
  assert.match(cells[1].getAttribute('aria-label'),/0 observations/u);
  assert.match(cells[5].getAttribute('aria-label'),/ячейка не передана/u);
  assert.equal(cells.filter(cell=>cell.tabIndex===0).length,1);
  assert.equal(cells[0].tabIndex,0);
  cells[0].focus();
  function press(key,expected,ctrlKey=false){
    view.document.activeElement.emit('keydown',{key,ctrlKey});
    assert.equal(view.document.activeElement,cells[expected]);
    assert.deepEqual(cells.filter(cell=>cell.tabIndex===0),[cells[expected]]);
  }
  press('ArrowRight',1);
  press('End',2);
  press('ArrowRight',2);
  press('ArrowDown',5);
  press('Home',3);
  press('End',5,true);
  press('Home',0,true);
  press('ArrowUp',0);
  view.document.activeElement.emit('keydown',{key:'Enter'});
  view.document.activeElement.emit('keydown',{key:' '});
  assert.equal(readRequests(view,HEAT).length,1);
  assert.equal(view.view().surface,'heatmap');
  view.document.activeElement.emit('keydown',{key:'Escape'});
  await view.settle();
  assert.equal(view.view().surface,'matrices');
  assert.equal(view.document.activeElement,view.tabs.matrices);
  assert.deepEqual(view.writes,[]);
});


test('a current transport returning another book or an invalid ready hash cannot publish a map',async()=>{
  let count=0;
  const view=mount((query,payload)=>{
    if(query===MATRIX)return matrix(payload.projectId);
    count++;
    if(count===1)return projection('other-book',16,{tag:'other-book'});
    const result=projection(payload.projectId,1,{tag:'correct-book'});
    if(count===2)result.atlasHeatmap.summary.heatmapHash='invalid';
    return result;
  });
  await view.enter(PROJECT,SCENE);
  open(view);
  await view.settle();
  assert.equal(status(view),'unavailable');
  assert.equal(listRows(view).length,0);
  assert.doesNotMatch(view.heatmap.textContent,new RegExp(shortHash('other-book'),'u'));
  view.heatmap.querySelector('[data-atlas-heatmap-retry]').emit('click');
  await view.settle();
  assert.equal(status(view),'unavailable');
  assert.equal(listRows(view).length,0);
  view.heatmap.querySelector('[data-atlas-heatmap-retry]').emit('click');
  await view.settle();
  assert.equal(status(view),'ready');
  assert.equal(listRows(view).length,1);
  assert.equal(count,3);
  assert.deepEqual(view.writes,[]);
});


test('Escape inside an open overlay returns to Matrix before the outer rail can close',async()=>{
  const view=mount((query,payload)=>query===MATRIX?matrix(payload.projectId):projection(payload.projectId,16));
  await view.enter(PROJECT,SCENE);
  view.overlay(true); // The VM models the narrow overlay; its capture listeners are the production listeners.
  open(view);
  await view.settle();
  const last=listRows(view).at(-1);
  last.focus();
  last.emit('keydown',{key:'Escape'});
  await view.settle();
  assert.equal(view.view().surface,'matrices');
  assert.equal(view.view().explicit,false);
  assert.equal(view.view().railOpen,true);
  assert.equal(view.document.activeElement,view.tabs.matrices);
  view.tabs.matrices.emit('keydown',{key:'Escape'});
  await view.settle();
  assert.equal(view.view().surface,'matrices');
  assert.equal(view.view().railOpen,false);
  assert.equal(readRequests(view,HEAT).length,1);
  assert.deepEqual(view.writes,[]);
});
