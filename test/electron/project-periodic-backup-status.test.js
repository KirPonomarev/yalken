'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { readVerifiedProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');

const statusType = 'periodic-scene-backup';
const backupWarning = 'Не удалось создать резервную копию сцены.';
const otherWarning = 'Не удалось экспортировать DOCX (E_REVIEW_DOCX_EXPORT_FAILED).';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function extract(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, end);
  return source.slice(from, to);
}

function openStatusProjection(identity, createPresentationId = randomUUID) {
  const renderer = fs.readFileSync('src/renderer/editor.js', 'utf8');
  const preload = fs.readFileSync('src/preload.js', 'utf8');
  const html = fs.readFileSync('src/renderer/index.html', 'utf8');
  const styles = fs.readFileSync('src/renderer/styles.css', 'utf8');
  const footer = extract(html, '<footer class="status-dock"', '</footer>');
  assert.match(html, /<body class="literal-stage-a">/u);
  assert.match(footer, /role="status" aria-live="polite"/u);
  assert.match(footer, /<div class="status-dock__center">\s*<span id="status"/u);
  assert.match(styles, /\.literal-stage-a\s+\.status-dock__center\s*\{\s*visibility:\s*hidden;/u);

  const statusElement = { textContent: 'Готово', style: { visibility: '' } };
  const warningStateElement = { textContent: 'Warnings: none' };
  const perfHintElement = { textContent: 'Perf: before' };
  const inspectorSnapshotElement = { textContent: 'Before' };
  let lastDispatchId;
  const context = vm.createContext({
    statusElement, window: {}, crypto: { randomUUID: createPresentationId },
    currentProjectId: identity.projectId, currentDocumentId: identity.documentId, localEditGeneration: identity.generation,
    currentPeriodicBackupPublicationId: identity.periodicBackupPublicationId || '',
    currentDocumentKind: 'scene', currentRightTab: 'inspector', localDirty: true, isTiptapMode: false,
    lastAckedGeneration: identity.generation - 1, pendingProjectSearchJump: null,
    heldCommandStatusMessage: false, initialDocumentFailureStatus: null,
    warningStateElement, perfHintElement, inspectorSnapshotElement,
    currentMode: 'WRITE', flowModeState: { active: false }, collabScopeLocal: false,
    COMMAND_BUS_ROUTE: 'command.bus', runCommand() {},
    loadTree() {}, updateSaveStateText() {}, refreshManuscriptNoteReferences() {}, refreshVisibleCommentProjection() {},
    console: { error() {} },
    mapCommandErrorToUi(error) { return { userMessage: 'Generic: ' + error.reason }; },
    ipcRenderer: {
      on(channel, callback) {
        assert.equal(channel, 'status-update');
        context.deliver = value => callback({}, value);
      },
    },
  });
  const reader = extract(preload, '  onStatusUpdate: (callback) => {', '\n  onRecoveryRestored:');
  const helpers = ['updateStatusText', 'clearPeriodicBackupStatus', 'clearProjectSearchSaveFailureStatus',
    'captureOrdinarySaveView', 'isOrdinarySaveViewCurrent', 'clearOrdinarySaveFailureStatus',
    'resetOrdinarySavePresentation', 'rememberOrdinarySaveAttempt', 'ownsOrdinarySaveAttempt',
    'presentOrdinarySaveOutcome', 'presentPeriodicBackupStatus',
    'clearAcknowledgedSaveStatuses', 'updateStatusIndicators', 'updateWarningStateText', 'updatePerfHintText', 'updateInspectorSnapshot'].map(name =>
    extract(renderer, 'function ' + name + '(', '\n}') + '\n}').join('\n');
  const subscriber = extract(renderer, '  window.electronAPI.onStatusUpdate((status) => {', '\n  window.electronAPI.onSetDirty');
  vm.runInContext('window.electronAPI = ({' + reader + '});\n' + helpers + '\n' + subscriber, context);
  context.window.electronAPI.onSetDirty = callback => { context.deliverDirty = callback; };
  vm.runInContext(extract(renderer, '  window.electronAPI.onSetDirty((message) => {', '\n}\n\nsetCurrentFontSize'), context);
  vm.runInContext(extract(renderer, 'function withEditorModeCommandPayload(', '\nasync function invokePreloadUiCommandBridge('), context);

  return {
    deliver: context.deliver,
    remember(attempt, presentationId = lastDispatchId) {
      const marker = { ordinarySaveAttempt: attempt };
      if (presentationId !== undefined) marker.ordinarySavePresentationId = presentationId;
      context.rememberOrdinarySaveAttempt(marker);
    },
    native(attempt) { context.rememberOrdinarySaveAttempt({ ordinarySaveAttempt: attempt }); },
    dispatchId: () => lastDispatchId,
    acknowledge(generation, receiptKind) {
      context.deliverDirty({ state:false, ack:{ kind:'SAVED',savedGeneration:generation,receiptKind } });
    },
    reopen() { context.resetOrdinarySavePresentation(true); },
    edit() { context.resetOrdinarySavePresentation(); context.localEditGeneration++; context.localDirty = true; },
    dispatchWhen(promise) {
      context.runCommandThroughBus = (_runner, commandId, payload) => {
        assert.equal(commandId, 'cmd.project.save');
        lastDispatchId = payload.ordinarySavePresentationId;
        return promise;
      };
      return context.dispatchUiCommand('cmd.project.save');
    },
    writeTransient(text) { context.updateStatusText(text, { visible: true, transient: true }); },
    showLocateFailure() {
      context.updateStatusText('Ошибка сохранения', { visible: true });
      statusElement.projectSearchSaveFailureStatusOwner = true;
    },
    view: () => [statusElement.textContent, statusElement.style.visibility || 'hidden'],
    footerRevision: () => statusElement.commandStatusRevision || 0,
    indicators: () => [warningStateElement.textContent, perfHintElement.textContent, inspectorSnapshotElement.textContent],
  };
}

const ordinaryIdentity = { projectId:'project-ordinary',documentId:'tree-node-'+'a'.repeat(32),generation:4 };
const ordinaryFailure = 'Ошибка сохранения. Правки не сохранены.';
function ordinaryStatus(attempt, outcome = 'failed') {
  return { type:'ordinary-scene-save',attempt,outcome,...ordinaryIdentity,
    message:outcome === 'failed' ? 'Ошибка сохранения' : 'Сохранено' };
}

test('ordinary Save reveals a current dirty failure and then an owned SAVED confirmation', () => {
  const view = openStatusProjection(ordinaryIdentity);
  view.remember(1);
  view.deliver(ordinaryStatus(1));
  assert.deepEqual(view.view(),[ordinaryFailure,'visible']);
  assert.deepEqual(view.indicators().slice(0, 2), ['Warnings: error', 'Perf: normal']);
  assert.match(view.indicators()[2], /^Dirty=true$/mu);
  view.acknowledge(3);
  view.acknowledge(4,'FLOW_BATCH_DURABLE_V2');
  assert.deepEqual(view.view(),[ordinaryFailure,'visible']);
  view.remember(2);
  view.deliver(ordinaryStatus(2,'saved'));
  assert.deepEqual(view.view(),[ordinaryFailure,'visible']);
  view.remember(3);
  view.acknowledge(4);
  assert.equal(view.view()[1],'hidden');
  view.deliver(ordinaryStatus(3,'saved'));
  assert.deepEqual(view.view(),['Сохранено','visible']);
  assert.deepEqual(view.indicators().slice(0, 2), ['Warnings: none', 'Perf: normal']);
  assert.match(view.indicators()[2], /^Dirty=false$/mu);
  view.deliver('Готово');
  assert.deepEqual(view.view(),['Готово','hidden']);
});

test('ordinary Save discards old attempts, same-ID reopen and newer generations without clearing other owners', () => {
  const view = openStatusProjection(ordinaryIdentity);
  view.remember(1);
  view.remember(2);
  view.deliver(ordinaryStatus(1));
  view.deliver({ ...ordinaryStatus(2), projectId:'foreign' });
  assert.deepEqual(view.view(),['Готово','hidden']);
  view.deliver(ordinaryStatus(2));
  assert.deepEqual(view.view(),[ordinaryFailure,'visible']);
  view.reopen();
  view.remember(2);
  view.deliver(ordinaryStatus(2));
  assert.equal(view.view()[1],'hidden');
  view.remember(3);
  view.edit();
  view.deliver(ordinaryStatus(3));
  assert.equal(view.view()[1],'hidden');
  view.remember(4);
  view.deliver(otherWarning);
  view.deliver({ ...ordinaryStatus(4),generation:5 });
  view.acknowledge(5);
  assert.deepEqual(view.view(),[otherWarning,'visible']);
});

test('ordinary Save draws one typed failure before or after a generic renderer return', async () => {
  const failure = { ok:false,error:{ reason:'PROJECT_TRANSACTION_FAILED' } };
  for (const typedFirst of [true,false]) {
    const view = openStatusProjection(ordinaryIdentity);
    let settle;
    const work = view.dispatchWhen(new Promise(resolve => { settle = resolve; }));
    view.remember(1);
    if (typedFirst) view.deliver(ordinaryStatus(1));
    settle(failure);
    assert.equal(await work,failure);
    if (!typedFirst) {
      assert.deepEqual(view.view(),['Готово','hidden']);
      view.deliver(ordinaryStatus(1));
    }
    assert.deepEqual(view.view(),[ordinaryFailure,'visible']);
  }
  const view = openStatusProjection(ordinaryIdentity);
  let settle;
  const old = view.dispatchWhen(new Promise(resolve => { settle = resolve; }));
  view.reopen();
  settle({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
  await old;
  assert.deepEqual(view.view(),['Готово','hidden']);
  await view.dispatchWhen(Promise.resolve({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } }));
  assert.deepEqual(view.view(),['Generic: FILE_SAVE_IPC_FAILED','visible']);
});

test('ordinary Save leaves a newer transient footer and its indicators intact on a late typed failure', () => {
  const view = openStatusProjection(ordinaryIdentity);
  view.deliver('Recovery completed');
  const indicators = view.indicators();
  view.remember(1);
  const replacementNotice = 'Массовая замена применена: 2';
  view.writeTransient(replacementNotice);
  view.deliver(ordinaryStatus(1));
  assert.deepEqual(view.view(), [replacementNotice, 'visible']);
  assert.deepEqual(view.indicators(), indicators);
});

test('ordinary Save leaves a newer transient footer intact on a late generic failure', async () => {
  const view = openStatusProjection(ordinaryIdentity);
  let settle;
  const work = view.dispatchWhen(new Promise(resolve => { settle = resolve; }));
  const replacementNotice = 'Массовая замена применена: 2';
  view.writeTransient(replacementNotice);
  settle({ ok: false, error: { reason: 'FILE_SAVE_IPC_FAILED' } });
  await work;
  assert.deepEqual(view.view(), [replacementNotice, 'visible']);
});

test('ordinary Save correlates both early Main failures with their registered returns and preserves newer footer text', async () => {
  for (const reason of ['SNAPSHOT_UNAVAILABLE', 'TARGET_PATH_NOT_ALLOWED']) {
    for (const newerFooter of [false, true]) {
      const view = openStatusProjection(ordinaryIdentity);
      let settle;
      const work = view.dispatchWhen(new Promise(resolve => { settle = resolve; }));
      view.remember(1);
      const replacementNotice = 'Массовая замена применена: 2';
      if (newerFooter) view.writeTransient(replacementNotice);
      const indicatorsBefore = view.indicators();
      const footerRevision = view.footerRevision();
      view.deliver({ type:'ordinary-scene-save', outcome:'failed-before-write', message:'Ошибка сохранения',
        attempt:1,projectId:ordinaryIdentity.projectId });
      const reply = { ok:false,error:{ reason } };
      settle(reply);
      assert.equal(await work, reply);
      assert.deepEqual(view.view(), [newerFooter ? replacementNotice : ordinaryFailure,'visible']);
      assert.equal(view.footerRevision(), footerRevision + (newerFooter ? 0 : 1));
      if (newerFooter) assert.deepEqual(view.indicators(), indicatorsBefore);
      else assert.deepEqual(view.indicators().slice(0, 2), ['Warnings: error','Perf: normal']);
    }
  }
  const native = openStatusProjection(ordinaryIdentity);
  native.remember(1);
  const early = { type:'ordinary-scene-save',outcome:'failed-before-write',message:'Ошибка сохранения',
    attempt:1,projectId:ordinaryIdentity.projectId };
  native.deliver(early);
  assert.deepEqual(native.view(),[ordinaryFailure,'visible']);
  native.reopen();
  native.deliver(early);
  assert.equal(native.view()[1],'hidden');
});

test('ordinary Save carries its footer ownership across current ACK cleanup without consuming another notice', () => {
  const view = openStatusProjection(ordinaryIdentity);
  view.showLocateFailure();
  view.remember(1);
  view.acknowledge(4);
  assert.deepEqual(view.view(), ['Сохранено','hidden']);
  view.deliver(ordinaryStatus(1,'saved'));
  assert.deepEqual(view.view(), ['Сохранено','visible']);

  const race = openStatusProjection(ordinaryIdentity);
  race.remember(1);
  race.deliver(ordinaryStatus(1));
  race.remember(2);
  const replacementNotice = 'Массовая замена применена: 2';
  race.writeTransient(replacementNotice);
  race.acknowledge(4);
  race.deliver(ordinaryStatus(2,'saved'));
  assert.deepEqual(race.view(), [replacementNotice,'visible']);

  const autoSave = openStatusProjection(ordinaryIdentity);
  autoSave.remember(1);
  autoSave.deliver(ordinaryStatus(1));
  autoSave.acknowledge(4);
  autoSave.deliver('Автосохранено');
  assert.deepEqual(autoSave.view(), ['Автосохранено','hidden']);
});

test('ordinary Save preserves a newer footer between the registered dispatch and snapshot marker in every terminal', async () => {
  const notice = 'Массовая замена применена: 2';
  for (const outcome of ['failed-before-write', 'failed', 'saved']) {
    const view = openStatusProjection(ordinaryIdentity);
    let settle;
    const work = view.dispatchWhen(new Promise(resolve => { settle = resolve; }));
    view.writeTransient(notice);
    const revision = view.footerRevision();
    view.remember(1);
    if (outcome === 'saved') view.acknowledge(4);
    view.deliver({ ...ordinaryStatus(1, outcome), outcome,
      ...(outcome === 'failed-before-write' ? { message:'Ошибка сохранения' } : {}) });
    settle(outcome === 'saved' ? { ok:true } : { ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
    await work;
    assert.deepEqual(view.view(), [notice,'visible']);
    assert.equal(view.footerRevision(), revision);
  }
});

test('ordinary Save keeps overlapping registered and native marker ownership distinct', async () => {
  const view = openStatusProjection(ordinaryIdentity);
  let settleFirst, settleSecond;
  const first = view.dispatchWhen(new Promise(resolve => { settleFirst = resolve; }));
  const firstId = view.dispatchId();
  const second = view.dispatchWhen(new Promise(resolve => { settleSecond = resolve; }));
  const secondId = view.dispatchId();
  assert.notEqual(firstId, secondId);
  view.remember(1, firstId);
  view.deliver(ordinaryStatus(1));
  view.remember(2, null);
  view.deliver(ordinaryStatus(2));
  view.remember(3, 'malformed-or-foreign');
  view.deliver(ordinaryStatus(3));
  assert.deepEqual(view.view(), ['Готово','hidden']);
  view.native(4);
  view.remember(5, secondId);
  view.deliver(ordinaryStatus(4));
  assert.deepEqual(view.view(), ['Готово','hidden']);
  view.deliver(ordinaryStatus(5));
  assert.deepEqual(view.view(), [ordinaryFailure,'visible']);
  settleFirst({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
  settleSecond({ ok:false,error:{ reason:'PROJECT_TRANSACTION_FAILED' } });
  await Promise.all([first,second]);
  assert.deepEqual(view.view(), [ordinaryFailure,'visible']);

  const newerNative = openStatusProjection(ordinaryIdentity);
  let settleOld;
  const old = newerNative.dispatchWhen(new Promise(resolve => { settleOld = resolve; }));
  newerNative.remember(1);
  newerNative.native(2);
  settleOld({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
  await old;
  assert.deepEqual(newerNative.view(), ['Готово','hidden']);
  newerNative.deliver(ordinaryStatus(2));
  assert.deepEqual(newerNative.view(), [ordinaryFailure,'visible']);
});

test('ordinary Save rejects an already remembered registered result while a newer dispatch awaits its marker', async () => {
  for (const outcome of ['failed-before-write', 'failed', 'saved']) {
    const view = openStatusProjection(ordinaryIdentity);
    let settleFirst, settleSecond;
    const first = view.dispatchWhen(new Promise(resolve => { settleFirst = resolve; }));
    view.remember(1);
    const second = view.dispatchWhen(new Promise(resolve => { settleSecond = resolve; }));
    const revision = view.footerRevision();
    if (outcome === 'saved') view.acknowledge(4);
    view.deliver({ ...ordinaryStatus(1), outcome, message:outcome === 'saved' ? 'Сохранено' : 'Ошибка сохранения' });
    assert.deepEqual(view.view(), ['Готово','hidden']);
    assert.equal(view.footerRevision(), revision);
    view.remember(2);
    view.acknowledge(4);
    view.deliver(ordinaryStatus(2,'saved'));
    assert.deepEqual(view.view(), ['Сохранено','visible']);
    settleFirst(outcome === 'saved' ? { ok:true } : { ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
    settleSecond({ ok:true });
    await Promise.all([first,second]);
    assert.deepEqual(view.view(), ['Сохранено','visible']);
  }
  const native = openStatusProjection(ordinaryIdentity);
  let settleRegistered;
  const registered = native.dispatchWhen(new Promise(resolve => { settleRegistered = resolve; }));
  native.native(1);
  native.deliver(ordinaryStatus(1));
  assert.deepEqual(native.view(), [ordinaryFailure,'visible']);
  settleRegistered({ ok:true });
  await registered;

  const olderNative = openStatusProjection(ordinaryIdentity);
  olderNative.native(1);
  let settleNew;
  const newer = olderNative.dispatchWhen(new Promise(resolve => { settleNew = resolve; }));
  olderNative.deliver(ordinaryStatus(1));
  assert.deepEqual(olderNative.view(), ['Готово','hidden']);
  olderNative.remember(2);
  olderNative.acknowledge(4);
  olderNative.deliver(ordinaryStatus(2,'saved'));
  assert.deepEqual(olderNative.view(), ['Сохранено','visible']);
  settleNew({ ok:true });
  await newer;

  const unbound = openStatusProjection(ordinaryIdentity);
  let settleUnbound;
  const awaitingMarker = unbound.dispatchWhen(new Promise(resolve => { settleUnbound = resolve; }));
  unbound.native(1);
  settleUnbound({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } });
  await awaitingMarker;
  assert.deepEqual(unbound.view(), ['Готово','hidden']);
  unbound.acknowledge(4);
  unbound.deliver(ordinaryStatus(1,'saved'));
  assert.deepEqual(unbound.view(), ['Сохранено','visible']);
});

test('ordinary Save carries its presentation ID through the registered file lifecycle route only', async () => {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const packets = [];
  const registry = createCommandRegistry();
  registerProjectCommands(registry, { electronAPI: { invokeUiCommandBridge: async packet => {
    packets.push(packet);
    return { ok:true };
  } } });
  const run = createCommandRunner(registry, { capability:{ defaultPlatformId:'node', defaultEntitlementTier:'free' } });
  const invoke = (commandId, payload) => runCommandThroughBus(run, commandId, payload, { route:'command.bus' });
  const id = randomUUID();
  assert.equal((await invoke('cmd.project.save', { ordinarySavePresentationId:id, unrelated:'discard' })).ok, true);
  assert.equal((await invoke('cmd.project.save', {})).ok, true);
  assert.equal((await invoke('cmd.project.open', { ordinarySavePresentationId:id })).ok, true);
  assert.deepEqual(packets.map(packet => [packet.commandId,packet.payload]), [
    ['cmd.project.save',{ ordinarySavePresentationId:id }], ['cmd.project.save',{}], ['cmd.project.open',{}],
  ]);
  const legacy = createCommandRegistry();
  const legacyCalls = [];
  registerProjectCommands(legacy, { electronAPI: { saveFile: async payload => { legacyCalls.push(payload); return { ok:true }; } } });
  const legacyRun = createCommandRunner(legacy, { capability:{ defaultPlatformId:'node', defaultEntitlementTier:'free' } });
  assert.equal((await runCommandThroughBus(legacyRun, 'cmd.project.save', { ordinarySavePresentationId:id }, { route:'command.bus' })).ok, true);
  assert.deepEqual(legacyCalls, [{ intent:'save' }]);
});

test('ordinary Save retires its own current generic error when a later Save is acknowledged', async () => {
  const view = openStatusProjection(ordinaryIdentity);
  await view.dispatchWhen(Promise.resolve({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } }));
  assert.deepEqual(view.view(), ['Generic: FILE_SAVE_IPC_FAILED','visible']);
  const retry = view.dispatchWhen(Promise.resolve({ ok:true }));
  view.remember(1);
  view.acknowledge(4);
  view.deliver(ordinaryStatus(1,'saved'));
  await retry;
  assert.deepEqual(view.view(), ['Сохранено','visible']);
});

function interleaveOrdinarySaveEvents(first, second, before = []) {
  if (!first.length || !second.length) return [[...before, ...first, ...second]];
  return [...interleaveOrdinarySaveEvents(first.slice(1), second, [...before, first[0]]),
    ...interleaveOrdinarySaveEvents(first, second.slice(1), [...before, second[0]])];
}

test('ordinary Save ownership and ACK cleanup hold across causally ordered pending saves', async t => {
  const generic = 'Generic: FILE_SAVE_IPC_FAILED';
  const bulk = 'Массовая замена применена: 2';
  const pulse = 'Сохранено. История Pulse: не удалось подтвердить запись; возможна частичная запись (E_PULSE_UNAVAILABLE).';
  const initialStatuses = [
    ['empty','Готово','hidden'], ['ordinary',ordinaryFailure,'visible'], ['generic',generic,'visible'],
    ['locate','Ошибка сохранения','visible'], ['transient',bulk,'visible'], ['held',otherWarning,'visible'],
  ];
  const modes = [
    { name:'registered then registered', a:['Ad','Am','At'], b:['Bd','Bm','Bt'], orderBefore:['Ad','Bd'] },
    { name:'registered then native', a:['Ad','Am','At'], b:['Bm','Ba','Bt'], orderBefore:['Ad','Bm'] },
    { name:'native then registered', a:['Am','Aa','At'], b:['Bd','Bm','Bt'], orderBefore:['Am','Bd'] },
  ];
  let covered = 0;
  for (const mode of modes) {
    const permutations = interleaveOrdinarySaveEvents(mode.a,mode.b);
    assert.equal(permutations.length,20);
    const orders = permutations.filter(order => order.indexOf('Am') < order.indexOf('Bm')
      && order.indexOf(mode.orderBefore[0]) < order.indexOf(mode.orderBefore[1]));
    const firstOutcomes = mode.a.includes('Aa') ? ['saved'] : ['failed-before-write','failed','saved'];
    for (const outcome of firstOutcomes) for (const order of orders) for (const initial of initialStatuses) {
      const view = openStatusProjection(ordinaryIdentity);
      let [kind,text,visibility] = initial;
      if (kind === 'ordinary') { view.native(1); view.deliver(ordinaryStatus(1)); }
      if (kind === 'generic') await view.dispatchWhen(Promise.resolve({ ok:false,error:{ reason:'FILE_SAVE_IPC_FAILED' } }));
      if (kind === 'locate') view.showLocateFailure();
      if (kind === 'held') view.deliver(otherWarning);
      if (kind === 'transient') view.writeTransient(bulk);
      const attempts = { A:2,B:3 }, commands = new Map();
      let lastMarker = '', newerRendererDispatch = false;
      const label = `${mode.name}, ${outcome}, ${initial[0]}: ${order.join(' ')}`;
      const check = () => assert.deepEqual(view.view(),[text,visibility],label);
      const ack = () => {
        view.acknowledge(4);
        if (['ordinary','generic','locate'].includes(kind)) {
          if (kind === 'locate') text = 'Сохранено';
          kind = 'empty';
          visibility = 'hidden';
        }
        check();
      };
      check();
      for (const event of order) {
        const [who,phase] = event;
        const terminal = who === 'A' ? outcome : 'saved';
        if (phase === 'd') {
          const box = {};
          box.done = view.dispatchWhen(new Promise(resolve => { box.settle = resolve; }));
          box.id = view.dispatchId();
          commands.set(who,box);
          if (who === 'B') newerRendererDispatch = true;
        } else if (phase === 'm') {
          lastMarker = who;
          if (commands.has(who)) view.remember(attempts[who],commands.get(who).id);
          else view.native(attempts[who]);
        } else if (phase === 'a') {
          ack();
        } else {
          const registered = commands.get(who);
          if (registered && terminal === 'saved') ack();
          const message = terminal === 'saved' ? (who === 'A' ? pulse : 'Сохранено') : 'Ошибка сохранения';
          // Main only emits the typed status for its latest marked attempt.
          // The newer renderer action can precede its Main marker.
          if (lastMarker === who) {
            view.deliver({ ...ordinaryStatus(attempts[who]),outcome:terminal,message });
            if (!(who === 'A' && newerRendererDispatch) && !['held','locate'].includes(kind)) {
              text = terminal === 'saved' ? message : ordinaryFailure;
              kind = terminal === 'saved' ? 'success' : 'ordinary';
              visibility = 'visible';
            }
          }
          if (registered) {
            registered.settle(terminal === 'saved' ? { ok:true } : { ok:false,error:{ reason:'PROJECT_TRANSACTION_FAILED' } });
            await registered.done;
          }
        }
        check();
      }
      assert.deepEqual([text,visibility],initial[0] === 'held' ? [otherWarning,'visible'] : ['Сохранено','visible'],label);
      covered++;
    }
  }
  assert.equal(covered,258);
  t.diagnostic(`${covered} combinations of causal order, first terminal, and initial status`);
});

async function openMainWithPeriodicBackup(t, options) {
  const mainPath = path.resolve('src/main.js');
  const source = fs.readFileSync(mainPath, 'utf8');
  assert.match(source, /setInterval\(\(\) => \{\s*createBackup\(\);\s*\}, 60000\);/u);
  const windowsFileManager = options?.fileManagerPlatform === 'win32';
  const managerPath = require.resolve('../../src/utils/fileManager');
  const backupPath = require.resolve('../../src/utils/backupManager');
  const previousBackup = require.cache[backupPath];
  if (windowsFileManager) delete require.cache[backupPath];
  const compile = Module.prototype._compile;
  let host;
  try {
    Module.prototype._compile = function (script, filename) {
      if (windowsFileManager && filename === managerPath) {
        // Exercise the Win32 permission branch while all file operations remain native.
        script = "const process = new Proxy(global.process, { get(t, k) { return k === 'platform' ? 'win32' : Reflect.get(t, k); } });\n" + script;
      }
      if (filename === mainPath) {
        assert.ok(script.endsWith(source));
        if (options?.observeSave) {
          // Observe the actual receipt before it goes out of scope, and the
          // authoring guard after asynchronous Notes I/O. Neither can be set.
          script += '\nconst observedMain = module.exports;\n';
          for (const [needle, probe] of [
            ["contents.send('set-dirty', { state, ack });",
              'observedMain.observeSaveReceipt?.(contents, ack, receipt);'],
            ["if (isDirty || autoSaveInProgress) throw new Error('COMMENT_SAVE_SCENE_FIRST');",
              'observedMain.observeNotesGate?.(isDirty, autoSaveInProgress);'],
          ]) {
            assert.equal(script.split(needle).length, 2);
            script = script.replace(needle, probe + '\n' + needle);
          }
        }
        const finalOpenRead = '    const finalNode = await resolveProjectTreeNodeIdentity(resolvedNode.nodeId, safePayload.projectId);\n    guardSource();';
        assert.equal(script.split(finalOpenRead).length, 2);
        // All of Open's I/O is complete. Its real final guard still runs after the test barrier.
        script = script.replace(finalOpenRead, finalOpenRead.replace('    guardSource();',
          '    if (beforeFinalRegisteredOpenReadForTest) await beforeFinalRegisteredOpenReadForTest();\n    guardSource();'));
        script += '\nmodule.exports.runPeriodicBackupForTest = createBackup;\n'
          + 'module.exports.runOnDiskQueueForTest = work => queueDiskOperation(work);\n'
          + 'module.exports.diskQueueForTest = () => diskQueue;\n'
          + 'let beforeFinalRegisteredOpenReadForTest;\n'
          + 'module.exports.observeFinalRegisteredOpenReadForTest = observer => { beforeFinalRegisteredOpenReadForTest = observer; };\n'
          + 'module.exports.readTreeCohortInventoryForTest = captureTreeCohortInventory;\n';
      }
      return compile.call(this, script, filename);
    };
    host = await openMain(t, options);
    const frame = { url: host.url, detached: false };
    host.window.webContents.mainFrame = frame;
    host.event = () => ({ sender: host.window.webContents, senderFrame: frame });
  } finally {
    Module.prototype._compile = compile;
    if (windowsFileManager) {
      if (previousBackup) require.cache[backupPath] = previousBackup;
      else delete require.cache[backupPath];
    }
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.equal(typeof host.main.runPeriodicBackupForTest, 'function');
  return host;
}

function readPhysical(file) {
  const info = fs.lstatSync(file, { bigint: true });
  assert.ok(info.isFile() && info.nlink === 1n, file);
  return {
    bytes: fs.readFileSync(file), ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs,
  };
}

test('periodic backup failure is visible after a durable Save and preserves the prior copy', { timeout: 30000 }, async t => {
  const host = await openMainWithPeriodicBackup(t);
  const publications = [];
  const ordinarySnapshotAttempts = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function (channel, payload) {
    if (channel === 'editor:snapshot-request' && Object.hasOwn(payload, 'ordinarySaveAttempt')) {
      ordinarySnapshotAttempts.push(payload.ordinarySaveAttempt);
    }
    if (channel === 'status-update' || (channel === 'set-dirty' && payload?.ack)) {
      publications.push({ channel, payload: structuredClone(payload) });
    }
    return send.call(this, channel, payload);
  };
  const command = async (id, payload) => {
    const reply = await host.invoke('ui:command-bridge', id, payload);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };

  const projectName = 'Synthetic Periodic Backup Status';
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName });
  assert.deepEqual([host.editor.projectId, host.editor.documentId], [projectId, documentId]);
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const binding = manifest.treeIdentity.nodes[documentId];
  assert.deepEqual([manifest.projectId, binding.kind, binding.present], [projectId, 'scene', true]);
  assert.match(binding.bindingKey, /^file:roman\/Imported\/[^/]+\.txt$/u);
  const scene = path.join(book, binding.bindingKey.slice('file:'.length));
  const marker = scene + '.wp201-commit.json';
  const backups = path.join(book, 'backups');
  const sceneName = path.basename(scene);
  const copies = () => fs.readdirSync(backups, { recursive: true }).filter(relative => {
    const name = path.basename(relative);
    return /^\d{13}_/u.test(name) && name.slice(14) === sceneName;
  }).sort();

  async function save(text) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content: text, plainText: text, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    const from = publications.length;
    await command('cmd.project.save', {});
    const pushes = publications.slice(from).filter(({ channel }) => channel === 'set-dirty');
    assert.equal(pushes.length, 1);
    assert.deepEqual([pushes[0].payload.state, pushes[0].payload.ack.kind, pushes[0].payload.ack.savedGeneration],
      [false, 'SAVED', generation]);
    const shot = await readVerifiedProjectTransaction({ manifestPath, scenePath: scene });
    assert.deepEqual([shot.revision, shot.sceneDigest, shot.manifestDigest],
      [generation, sha256(text), sha256(fs.readFileSync(manifestPath))]);
    assert.deepEqual(fs.readFileSync(scene), Buffer.from(text));
    return shot;
  }

  const textA = 'Synthetic earlier scene 🧭.';
  const textB = 'Synthetic saved scene 🪶 e\u0301.';
  await save(textA);
  assert.deepEqual(await host.main.runPeriodicBackupForTest(), { success: true });
  const oldList = copies();
  assert.equal(oldList.length, 1);
  const previous = path.join(backups, oldList[0]);
  const cohort = path.dirname(previous);
  assert.match(path.basename(cohort), /^[0-9a-f]{64}$/u);
  assert.equal(fs.realpathSync(cohort), cohort);
  assert.deepEqual(fs.readFileSync(previous), Buffer.from(textA));

  async function refuseCopy(text, { denyStatusManifest = false } = {}) {
    const stockOpen = fs.promises.open;
    const stockRead = fs.promises.readFile;
    let refused;
    let writeRefusals = 0;
    let manifestRefusals = 0;
    fs.promises.open = async function (target, ...args) {
      const handle = await stockOpen.call(this, target, ...args);
      if (typeof target === 'string' && path.dirname(target) === cohort) {
        const match = /^(\d{13})_(.+)\.[0-9a-f]{10}\.tmp$/u.exec(path.basename(target));
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (bytes, ...writeArgs) => {
          if (match?.[2] === sceneName && Buffer.from(bytes).equals(Buffer.from(text))) {
            writeRefusals += 1;
            assert.equal(fs.existsSync(path.join(cohort, match[1] + '_' + sceneName)), false);
            refused = target;
            throw Object.assign(new Error('Synthetic periodic backup write denied'), { code: 'EACCES' });
          }
          return write(bytes, ...writeArgs);
        };
      }
      return handle;
    };
    if (denyStatusManifest) {
      fs.promises.readFile = async function (target, ...args) {
        // The producer has already consumed its manifest and refused the payload.
        // Only the subsequent status binding read sees this fault.
        if (refused && target === manifestPath) {
          manifestRefusals += 1;
          throw Object.assign(new Error('Synthetic periodic backup status manifest read denied'), { code: 'EACCES' });
        }
        return stockRead.call(this, target, ...args);
      };
    }
    try {
      assert.equal(await host.main.runPeriodicBackupForTest(), undefined);
    } finally {
      fs.promises.open = stockOpen;
      if (denyStatusManifest) fs.promises.readFile = stockRead;
    }
    assert.equal(writeRefusals, 1, 'one temporary copy write was refused');
    assert.equal(fs.existsSync(refused), false);
    assert.equal(manifestRefusals, denyStatusManifest ? 1 : 0);
  }

  const snapshotFrom = ordinarySnapshotAttempts.length;
  const saved = await save(textB);
  const identity = { projectId, documentId, generation: host.editor.generation };
  const backupIdentity = { ...identity, periodicBackupPublicationId: host.editor.periodicBackupPublicationId };
  assert.ok(backupIdentity.periodicBackupPublicationId);
  const attempts = ordinarySnapshotAttempts.slice(snapshotFrom);
  assert.equal(attempts.length, 1);
  const [attempt] = attempts;
  assert.ok(Number.isSafeInteger(attempt) && attempt > 0);
  assert.deepEqual(publications.at(-1), { channel: 'status-update', payload: {
    type: 'ordinary-scene-save', outcome: 'saved', message: 'Сохранено', attempt, ...identity,
  } });
  assert.deepEqual(copies(), oldList);
  const physical = () => [scene, manifestPath, marker, previous].map(readPhysical);
  const before = physical();
  const from = publications.length;
  await refuseCopy(textB);
  assert.deepEqual(copies(), oldList);
  assert.deepEqual(physical(), before);
  assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath: scene }), saved);
  const failure = { type: statusType, outcome: 'failed', ...backupIdentity };
  assert.deepEqual(publications.slice(from), [{ channel: 'status-update', payload: failure }]);

  const renderer = openStatusProjection(backupIdentity);
  const unrelated = openStatusProjection(backupIdentity);
  renderer.deliver(failure);
  unrelated.deliver(failure);
  assert.deepEqual(renderer.view(), [backupWarning, 'visible']);
  unrelated.deliver(otherWarning);
  unrelated.deliver(failure);
  assert.deepEqual(unrelated.view(), [otherWarning, 'visible']);

  for (const laterIdentity of [
    { ...backupIdentity, projectId: 'other-book' },
    { ...backupIdentity, documentId: 'other-scene' },
    { ...backupIdentity, generation: identity.generation + 1 },
    { ...backupIdentity, periodicBackupPublicationId: randomUUID() },
  ]) {
    const later = openStatusProjection(laterIdentity);
    later.deliver(failure);
    assert.deepEqual(later.view(), ['Готово', 'hidden']);
  }

  const retryFrom = publications.length;
  assert.deepEqual(await host.main.runPeriodicBackupForTest(), { success: true });
  const written = { type: statusType, outcome: 'written', ...backupIdentity };
  assert.deepEqual(publications.slice(retryFrom), [{ channel: 'status-update', payload: written }]);
  renderer.deliver(written);
  unrelated.deliver(written);
  assert.deepEqual(renderer.view(), ['Готово', 'hidden']);
  assert.deepEqual(unrelated.view(), [otherWarning, 'visible']);
  assert.deepEqual(physical(), before);
  const newList = copies().filter(relative => !oldList.includes(relative));
  assert.equal(newList.length, 1);
  const secondCopy = path.join(backups, newList[0]);
  assert.deepEqual(fs.readFileSync(secondCopy), Buffer.from(textB));

  await t.test('a current backup failure retains the generic status if the status manifest cannot be read', async () => {
    const textC = 'Synthetic scene for the status fallback.';
    const savedC = await save(textC);
    const previousCopies = copies();
    const beforeFallback = [...physical(), readPhysical(secondCopy)];
    const fallbackFrom = publications.length;

    await refuseCopy(textC, { denyStatusManifest: true });

    assert.deepEqual(publications.slice(fallbackFrom), [{ channel: 'status-update', payload: 'Ошибка' }]);
    assert.deepEqual(copies(), previousCopies);
    assert.deepEqual([...physical(), readPhysical(secondCopy)], beforeFallback);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath: scene }), savedC);
  });
});

async function openRegisteredSaveDocument(t, { relative, kind, withSibling = false, periodicBackup = false, fileManagerPlatform, observeSave = false }) {
  const options = { completeStartup: true, fileManagerPlatform, observeSave };
  const host = periodicBackup ? await openMainWithPeriodicBackup(t, options) : await openMain(t, options);
  if (!periodicBackup) t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const events = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function (channel, payload) {
    if (channel === 'editor:snapshot-request' || channel === 'status-update' ||
        (channel === 'set-dirty' && payload?.ack)) {
      events.push({ channel, payload: structuredClone(payload) });
    }
    return send.call(this, channel, payload);
  };
  const invoke = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  const command = async (id, payload) => {
    const reply = await invoke(id, payload);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  };

  const projectName = 'Synthetic Registered Save';
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const original = manifest.treeIdentity.nodes[documentId];
  const initialFile = path.join(book, original.bindingKey.slice('file:'.length));
  const scenePath = relative ? path.join(book, relative) : initialFile;
  let siblingId;
  if (scenePath !== initialFile) {
    const { createDeterministicTreeNodeId } = await import('../../src/core/projectTreeIdentity.mjs');
    const chapter = path.dirname(scenePath);
    const bindingKey = 'file:' + path.relative(book, chapter).split(path.sep).join('/');
    manifest.treeIdentity.nodes[createDeterministicTreeNodeId(projectId, bindingKey)] =
      { bindingKey, kind: 'chapter-folder', present: true };
    fs.mkdirSync(chapter, { recursive: true });
    fs.renameSync(initialFile, scenePath);
    if (withSibling) {
      const siblingPath = path.join(chapter, 'scene-0002.txt');
      const siblingKey = 'file:' + path.relative(book, siblingPath).split(path.sep).join('/');
      siblingId = createDeterministicTreeNodeId(projectId, siblingKey);
      manifest.treeIdentity.nodes[siblingId] = { bindingKey: siblingKey, kind: 'scene', present: true };
      fs.writeFileSync(siblingPath, 'Synthetic saved sibling.');
    }
  }
  if (scenePath !== initialFile || original.kind !== kind) {
    manifest.treeIdentity.nodes[documentId] = {
      ...original, bindingKey: 'file:' + path.relative(book, scenePath).split(path.sep).join('/'), kind,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  }
  const opened = await command('cmd.project.lifecycle.open', { projectId });
  assert.deepEqual([opened.opened, opened.projectId, opened.documentId], [true, projectId, documentId]);
  assert.deepEqual([host.editor.projectId, host.editor.documentId], [projectId, documentId]);
  events.length = 0;

  async function edit(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const accepted = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    return generation;
  }
  return { host, events, command, invoke, edit, projectId, documentId, siblingId, scenePath, manifestPath };
}

test('Library Open and ordinary Save use the registered document kind at either path', { timeout: 30000 }, async t => {
  const cases = [
    { name: 'scene outside Imported', relative: 'roman/chapter-01/scene-0001.txt', kind: 'scene' },
    { name: 'stock Imported scene', kind: 'scene' },
    { name: 'registered chapter file inside Imported', kind: 'chapter-file' },
  ];
  for (const control of cases) {
    await t.test(control.name, async st => {
      const fixture = await openRegisteredSaveDocument(st, control);
      const { host, projectId, documentId, manifestPath, scenePath, events } = fixture;
      const openedKind = host.editor.kind;
      const content = 'Synthetic registered document save 🧭 e\u0301.';
      const generation = await fixture.edit(content);
      const presentationId = randomUUID();
      await fixture.command('cmd.project.save', { ordinarySavePresentationId: presentationId });
      const wp201 = await readVerifiedProjectTransaction({ manifestPath, scenePath });
      assert.deepEqual([wp201.revision, wp201.sceneDigest, wp201.manifestDigest],
        [generation, sha256(content), sha256(fs.readFileSync(manifestPath))]);
      assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(content));
      const acks = events.filter(row => row.channel === 'set-dirty');
      assert.deepEqual(acks.map(row => [row.payload.state, row.payload.ack.kind, row.payload.ack.savedGeneration]),
        [[false, 'SAVED', generation]]);
      const requests = events.filter(row => row.channel === 'editor:snapshot-request' && 'ordinarySaveAttempt' in row.payload);
      const outcomes = events.filter(row => row.channel === 'status-update' && row.payload?.type === 'ordinary-scene-save');
      const count = control.kind === 'scene' ? 1 : 0;
      assert.deepEqual([openedKind, requests.length, outcomes.length], [control.kind, count, count]);
      if (count) {
        const [request] = requests;
        const [outcome] = outcomes;
        assert.ok(Number.isSafeInteger(request.payload.ordinarySaveAttempt));
        assert.equal(request.payload.ordinarySavePresentationId, presentationId);
        assert.deepEqual(
          [outcome.payload.attempt, outcome.payload.outcome, outcome.payload.projectId, outcome.payload.documentId, outcome.payload.generation],
          [request.payload.ordinarySaveAttempt, 'saved', projectId, documentId, generation]);
        assert.ok(events.indexOf(request) < events.indexOf(acks[0]) && events.indexOf(acks[0]) < events.indexOf(outcome));
      }
    });
  }
});

const registeredSceneOutsideImported = { relative: 'roman/chapter-01/scene-0001.txt', kind: 'scene' };

function holdNextSnapshot(host) {
  const contents = host.window.webContents, send = contents.send;
  let arrived, captured = false;
  const request = new Promise(resolve => { arrived = resolve; });
  contents.send = function (channel, payload) {
    if (!captured && channel === 'editor:snapshot-request') {
      captured = true;
      arrived(payload);
      return;
    }
    return send.call(this, channel, payload);
  };
  return {
    request,
    deliver(payload, snapshot) {
      return host.listeners.get('editor:snapshot-response')(host.event(), {
        requestId: payload.requestId, snapshot: structuredClone(snapshot),
      });
    },
    restore() { contents.send = send; },
  };
}

function backupBarrier() {
  let mark, release;
  const arrived = new Promise(resolve => { mark = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { arrived, release, async pause() { mark(); await wait; } };
}

test('periodic backup protects existing metadata at native publication and rollback', { timeout: 30000 }, async t => {
  const cases = [
    { name: 'restores the original to backup history', cancel: true },
    { name: 'holds the original when a foreign target appears before rollback', cancel: true, collision: 'before-restore' },
    { name: 'never replaces a foreign target arriving at native rollback', cancel: true, collision: 'restore' },
    { name: 'never replaces a foreign target arriving at native publication', collision: 'publish' },
    { name: 'publishes one new copy after an uncontested replacement', success: true },
    { name: 'holds the original when exclusive publication and recovery are unavailable', unsupported: true },
    { name: 'refuses a substituted recovery source without consuming either file', unknownSource: true },
  ];
  for (const control of cases) await t.test(control.name, async st => {
    const fixture = await openRegisteredSaveDocument(st, {
      ...registeredSceneOutsideImported, periodicBackup: true, fileManagerPlatform: 'win32',
    });
    const { host, events, command, manifestPath, scenePath, projectId, documentId } = fixture;
    const run = () => host.main.runPeriodicBackupForTest();
    const content = 'Prior useful backup 🧭 é.';
    await fixture.edit(content);
    await command('cmd.project.save', {});
    assert.deepEqual(await run(), { success: true });

    const root = path.dirname(manifestPath);
    const readHistory = async () => (await host.main.readTreeCohortInventoryForTest(root)).inventory
      .filter(row => ['backupMetadata', 'backupSnapshot'].includes(row.role));
    const history = await readHistory();
    assert.deepEqual(history.map(row => row.role), ['backupMetadata', 'backupSnapshot']);
    const metadata = path.join(root, history[0].relativePath);
    const priorCopy = path.join(root, history[1].relativePath);
    const cohort = path.dirname(metadata);
    const original = readPhysical(metadata);
    const originalMode = fs.statSync(metadata).mode;
    assert.deepEqual(JSON.parse(original.bytes), { originalPath: scenePath, baseName: path.basename(scenePath) });
    assert.equal(Buffer.from(history[1].contentBase64, 'base64').toString('utf8'), content);
    const physicalPaths = [scenePath, manifestPath, scenePath + '.wp201-commit.json', priorCopy];
    const physical = physicalPaths.map(readPhysical);
    const wp201 = await readVerifiedProjectTransaction({ manifestPath, scenePath });

    let barrier, opened;
    if (control.cancel) {
      barrier = backupBarrier();
      host.main.observeFinalRegisteredOpenReadForTest(barrier.pause);
      opened = command('cmd.project.document.open', { projectId, nodeId: documentId });
      try {
        await Promise.race([barrier.arrived, opened.then(() => assert.fail('registered Open missed its final read'))]);
      } finally {
        host.main.observeFinalRegisteredOpenReadForTest(null);
      }
    }
    const nextText = 'Draft from the publication under test.';
    const snapshot = { ...host.editor, content: nextText, plainText: nextText };
    assert.ok(snapshot.periodicBackupPublicationId);
    const fromStatus = events.length;
    const stockRename = fs.promises.rename, stockLink = fs.promises.link, stockUnlink = fs.promises.unlink;
    let stagedPath, heldOriginal, foreign, retainedOriginal, substitutedOriginal;
    const attempts = [];
    function placeForeign() {
      fs.writeFileSync(metadata, '{"originalPath":"foreign","baseName":"foreign.txt"}', { flag: 'wx' });
      foreign = readPhysical(metadata);
    }
    async function afterMoveAside() {
      assert.equal(fs.existsSync(metadata), false);
      assert.equal(readPhysical(heldOriginal).ino, original.ino);
      assert.deepEqual(readPhysical(heldOriginal).bytes, original.bytes);
      const stages = fs.readdirSync(cohort).filter(name => /^meta\.json\.[a-f0-9]{10}\.tmp$/u.test(name));
      assert.equal(stages.length, 1);
      stagedPath = path.join(cohort, stages[0]);
      if (control.collision === 'before-restore') placeForeign();
      if (barrier) {
        barrier.release();
        assert.equal((await opened).ok, true);
        assert.deepEqual([host.editor.projectId, host.editor.documentId], [projectId, documentId]);
        assert.notEqual(host.editor.periodicBackupPublicationId, snapshot.periodicBackupPublicationId);
      }
    }
    function atDestination(source, destination) {
      if (destination !== metadata) return;
      const phase = source === stagedPath ? 'publish' : source === heldOriginal ? 'restore' : '';
      assert.ok(phase, 'only a known source may reach the final metadata name');
      attempts.push(phase);
      if (control.collision === phase) placeForeign();
      if (control.unsupported) throw Object.assign(new Error('Exclusive link unavailable'), { code: 'ENOTSUP' });
      if (control.unknownSource && phase === 'publish') {
        retainedOriginal = path.join(host.root, 'held-original-backup-metadata');
        fs.renameSync(heldOriginal, retainedOriginal);
        fs.writeFileSync(heldOriginal, 'Foreign recovery source.', { flag: 'wx' });
        substitutedOriginal = readPhysical(heldOriginal);
        throw Object.assign(new Error('Publication refused with a substituted recovery source'), { code: 'EIO' });
      }
    }
    const rename = st.mock.method(fs.promises, 'rename', async function (from, to) {
      if (to === metadata && from.endsWith('.tmp') && !heldOriginal) {
        throw Object.assign(new Error('Synthetic first rename failure'), { code: 'EACCES' });
      }
      atDestination(from, to);
      const result = await stockRename.call(this, from, to);
      if (from === metadata && to.endsWith('.old')) {
        heldOriginal = to;
        await afterMoveAside();
      }
      return result;
    });
    const link = st.mock.method(fs.promises, 'link', async function (from, to) {
      atDestination(from, to);
      const result = await stockLink.call(this, from, to);
      if (from === metadata && to.endsWith('.old')) heldOriginal = to;
      return result;
    });
    const unlink = st.mock.method(fs.promises, 'unlink', async function (target) {
      const result = await stockUnlink.call(this, target);
      if (target === metadata && heldOriginal) await afterMoveAside();
      return result;
    });
    const observer = holdNextSnapshot(host);
    let outcome;
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing guarded request'))]);
      await observer.deliver(request, snapshot);
      outcome = await operation;
    } finally {
      observer.restore();
      rename.mock.restore();
      link.mock.restore();
      unlink.mock.restore();
      barrier?.release();
      await opened;
    }

    assert.ok(heldOriginal);
    assert.deepEqual(physicalPaths.map(readPhysical), physical);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), wp201);
    if (control.collision) assert.deepEqual(readPhysical(metadata), foreign, 'native collision must preserve the foreign inode and bytes');
    const status = events.slice(fromStatus).filter(row => row.payload?.type === statusType).map(row => row.payload.outcome);
    const expected = [priorCopy];
    if (control.success) {
      assert.deepEqual(attempts, ['publish']);
      assert.deepEqual(outcome, { success: true });
      const current = await readHistory();
      const written = current.filter(row => row.role === 'backupSnapshot' && row.relativePath !== history[1].relativePath);
      assert.equal(written.length, 1);
      assert.equal(Buffer.from(written[0].contentBase64, 'base64').toString('utf8'), nextText);
      assert.deepEqual(current.filter(row => !written.includes(row)), history);
      assert.deepEqual(status, ['written']);
      expected.push(metadata, path.join(root, written[0].relativePath));
    } else if (control.unknownSource) {
      assert.deepEqual(attempts, ['publish']);
      assert.equal(outcome, undefined);
      assert.deepEqual(status, ['failed']);
      assert.deepEqual(readPhysical(heldOriginal), substitutedOriginal);
      assert.equal(readPhysical(retainedOriginal).ino, original.ino);
      assert.deepEqual(readPhysical(retainedOriginal).bytes, original.bytes);
      assert.deepEqual(readPhysical(stagedPath).bytes, original.bytes);
      expected.push(heldOriginal, stagedPath);
    } else if (control.collision || control.unsupported) {
      assert.equal(fs.existsSync(heldOriginal), true);
      assert.equal(readPhysical(heldOriginal).ino, original.ino);
      assert.deepEqual(readPhysical(heldOriginal).bytes, original.bytes);
      assert.deepEqual(readPhysical(stagedPath).bytes, original.bytes);
      expected.push(heldOriginal, stagedPath);
      if (control.collision) {
        expected.push(metadata);
        await assert.rejects(readHistory, { code: 'E_TREE_BACKUP_OWNER_INVALID' });
      }
      if (control.collision === 'publish' || control.unsupported) {
        assert.deepEqual(attempts, ['publish', 'restore']);
        assert.equal(outcome, undefined);
        assert.deepEqual(status, ['failed']);
      }
      if (control.collision === 'restore') assert.deepEqual(attempts, ['restore']);
    } else {
      assert.deepEqual(attempts, ['restore']);
      assert.deepEqual(await readHistory(), history, 'ordinary backup history must still see the previous metadata and copy');
      assert.equal(readPhysical(metadata).ino, original.ino);
      assert.deepEqual(readPhysical(metadata).bytes, original.bytes);
      assert.equal(fs.statSync(metadata).mode, originalMode);
      expected.push(metadata);
    }
    if (control.cancel) {
      assert.deepEqual(outcome, { success: false, code: 'E_BACKUP_AUTHORING_TARGET_STALE' });
      assert.deepEqual(status, []);
    }
    assert.deepEqual(fs.readdirSync(cohort).sort(), expected.map(file => path.basename(file)).sort());
  });
});

test('periodic metadata link failures retire only unpublished owned staging', { timeout: 30000 }, async t => {
  const cases = [
    { name: 'unsupported first metadata link leaves prior history readable', fault: 'unsupported', clean: true, readable: true },
    { name: 'a first metadata collision preserves the occupied recovery name', fault: 'collision', clean: true },
    { name: 'a refused first metadata link preserves a substituted stage', fault: 'substituted' },
    { name: 'an unknown first metadata link retains both original names and the stage', fault: 'unknown' },
    { name: 'a refused metadata replacement restores readable prior history', fault: 'unsupported', replacement: true, clean: true, readable: true },
    { name: 'an unknown metadata replacement retains staging after restoring the old name', fault: 'unknown', replacement: true },
    { name: 'an incomplete post-link cleanup retains both new names and the original metadata', fault: 'unlink', replacement: true },
  ];
  for (const control of cases) await t.test(control.name, async st => {
    const fixture = await openRegisteredSaveDocument(st, { ...registeredSceneOutsideImported, periodicBackup: true });
    const { host, events, command, manifestPath, scenePath } = fixture;
    const run = () => host.main.runPeriodicBackupForTest();
    const previousText = 'Saved source for a useful earlier backup.';
    await fixture.edit(previousText);
    await command('cmd.project.save', {});
    assert.deepEqual(await run(), { success: true });

    const root = path.dirname(manifestPath);
    const readHistory = async () => (await host.main.readTreeCohortInventoryForTest(root)).inventory
      .filter(row => ['backupMetadata', 'backupSnapshot'].includes(row.role));
    const before = await readHistory();
    assert.deepEqual(before.map(row => row.role), ['backupMetadata', 'backupSnapshot']);
    const metadata = path.join(root, before[0].relativePath);
    const priorCopy = path.join(root, before[1].relativePath);
    const cohort = path.dirname(metadata);
    const original = readPhysical(metadata);
    assert.deepEqual(JSON.parse(original.bytes), { originalPath: scenePath, baseName: path.basename(scenePath) });
    assert.equal(Buffer.from(before[1].contentBase64, 'base64').toString('utf8'), previousText);
    const protectedPaths = [scenePath, manifestPath, scenePath + '.wp201-commit.json', priorCopy];
    const physical = protectedPaths.map(readPhysical);
    const saved = await readVerifiedProjectTransaction({ manifestPath, scenePath });
    const beforeStatus = events.length;

    const stockLink = fs.promises.link, stockUnlink = fs.promises.unlink;
    const attempts = [];
    let attempt, displaced, foreign;
    const fault = st.mock.method(fs.promises, 'link', async function (from, to) {
      if (from === metadata && path.dirname(to) === cohort && to.endsWith('.old')) {
        attempts.push('move');
        const stages = fs.readdirSync(cohort).filter(leaf => /^meta\.json\.[a-f0-9]{10}\.tmp$/u.test(leaf));
        assert.equal(stages.length, 1);
        const stage = path.join(cohort, stages[0]);
        attempt = { stage, staged: readPhysical(stage), old: to };
        assert.deepEqual(attempt.staged.bytes, original.bytes);
        assert.equal(fs.existsSync(to), false);
        if (control.replacement) return stockLink.call(this, from, to);
        if (control.fault === 'collision') {
          fs.writeFileSync(to, 'Foreign recovery target.', { flag: 'wx' });
          foreign = readPhysical(to);
          return stockLink.call(this, from, to);
        }
        if (control.fault === 'substituted') {
          displaced = path.join(host.root, 'held-original-metadata-stage');
          fs.renameSync(stage, displaced);
          fs.writeFileSync(stage, 'Foreign metadata stage.', { flag: 'wx' });
          foreign = readPhysical(stage);
        }
        if (control.fault === 'unknown') {
          await stockLink.call(this, from, to);
          throw Object.assign(new Error('Synthetic unknown original-link outcome'), { code: 'EIO' });
        }
        throw Object.assign(new Error('Synthetic unsupported original link'), { code: 'ENOTSUP' });
      }
      if (from === attempt?.stage && to === metadata) {
        attempts.push('publish');
        assert.equal(control.replacement, true);
        assert.equal(fs.existsSync(metadata), false);
        assert.equal(readPhysical(attempt.old).ino, original.ino);
        if (control.fault === 'unlink') return stockLink.call(this, from, to);
        const code = control.fault === 'unknown' ? 'EIO' : 'ENOTSUP';
        throw Object.assign(new Error('Synthetic metadata replacement refusal'), { code });
      }
      if (from === attempt?.old && to === metadata) attempts.push('restore');
      assert.ok(path.dirname(to) !== cohort || to === metadata, 'metadata refusal cannot reach a new backup body');
      return stockLink.call(this, from, to);
    });
    const unlink = st.mock.method(fs.promises, 'unlink', async function (target) {
      if (target === attempt?.stage && control.fault === 'unlink') {
        throw Object.assign(new Error('Synthetic refused unlink after native link'), { code: 'EIO' });
      }
      return stockUnlink.call(this, target);
    });
    const observer = holdNextSnapshot(host);
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing metadata snapshot request'))]);
      const content = 'Different bytes for the backup whose metadata update is refused.';
      await observer.deliver(request, { ...host.editor, content, plainText: content });
      assert.equal(await operation, undefined);
    } finally { observer.restore(); fault.mock.restore(); unlink.mock.restore(); }
    assert.ok(attempt);
    assert.deepEqual(attempts, control.replacement ? ['move', 'publish', 'restore'] : ['move']);
    assert.deepEqual(protectedPaths.map(readPhysical), physical);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);
    assert.deepEqual(events.slice(beforeStatus).filter(event => event.payload?.type === statusType).map(event => event.payload.outcome), ['failed']);

    if (control.readable) assert.deepEqual(await readHistory(), before);
    assert.equal(fs.existsSync(attempt.stage), !control.clean);
    if (control.fault === 'unlink') {
      for (const file of [metadata, attempt.stage]) {
        const stat = fs.lstatSync(file, { bigint: true });
        assert.deepEqual([stat.ino, stat.nlink], [attempt.staged.ino, 2n]);
        assert.deepEqual(fs.readFileSync(file), attempt.staged.bytes);
      }
      assert.equal(readPhysical(attempt.old).ino, original.ino);
      assert.deepEqual(readPhysical(attempt.old).bytes, original.bytes);
      await assert.rejects(readHistory, { code: 'E_TREE_COHORT_PATH_UNSAFE' });
    } else if (control.fault === 'unknown' && !control.replacement) {
      for (const file of [metadata, attempt.old]) {
        const stat = fs.lstatSync(file, { bigint: true });
        assert.deepEqual([stat.ino, stat.nlink], [original.ino, 2n]);
        assert.deepEqual(fs.readFileSync(file), original.bytes);
      }
      assert.deepEqual(readPhysical(attempt.stage), attempt.staged);
      await assert.rejects(readHistory, { code: 'E_TREE_COHORT_PATH_UNSAFE' });
    } else {
      assert.equal(readPhysical(metadata).ino, original.ino);
      assert.deepEqual(readPhysical(metadata).bytes, original.bytes);
      if (control.fault === 'collision') assert.deepEqual(readPhysical(attempt.old), foreign);
      else assert.equal(fs.existsSync(attempt.old), false);
      if (control.fault === 'substituted') {
        assert.deepEqual(readPhysical(attempt.stage), foreign);
        assert.equal(readPhysical(displaced).ino, attempt.staged.ino);
        assert.deepEqual(readPhysical(displaced).bytes, attempt.staged.bytes);
      }
      if (control.fault === 'unknown') assert.deepEqual(readPhysical(attempt.stage), attempt.staged);
      if (!control.readable) await assert.rejects(readHistory, { code: 'E_TREE_BACKUP_OWNER_INVALID' });
    }
  });
});

test('periodic backup accepts only the current publication of the same registered scene', { timeout: 30000 }, async t => {
  const fixture = await openRegisteredSaveDocument(t, { ...registeredSceneOutsideImported, periodicBackup: true });
  const { host, events, command, manifestPath, scenePath, projectId, documentId } = fixture;
  const run = () => host.main.runPeriodicBackupForTest();
  await fixture.edit('Prior useful backup.');
  await command('cmd.project.save', {});
  assert.deepEqual(await run(), { success: true });
  const saveText = 'Saved scene while the editor receives an intentionally empty draft.';
  await fixture.edit(saveText);
  await command('cmd.project.save', {});
  const saved = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  const backups = path.join(path.dirname(manifestPath), 'backups');
  const backupFiles = () => fs.readdirSync(backups, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort();
  const sceneName = path.basename(scenePath);
  const copies = () => backupFiles().filter(file => /^\d{13}_/u.test(path.basename(file)) && path.basename(file).slice(14) === sceneName);
  const old = copies();
  assert.equal(old.length, 1);
  assert.deepEqual(fs.readFileSync(old[0]), Buffer.from('Prior useful backup.'));

  const renderer = fs.readFileSync('src/renderer/editor.js', 'utf8');
  const snapshotView = vm.createContext({ currentPeriodicBackupPublicationId: '', clearPeriodicBackupStatus() {},
    currentProjectId: projectId, currentDocumentId: documentId, currentTreeContentPublicationId: '',
    composeDocumentContent: () => '', getPlainText: () => '', getActiveBookProfile: () => null,
    getSelectionOffsets: () => ({ start: 0, end: 0 }), isTiptapMode: false,
    wordCommentDraft: false, wordCommentBusy: false, manuscriptDrafts: new Map(), notesMutationPending: false,
    storyDrafts: new Map(), storyMutationPending: false,
  });
  vm.runInContext(['acceptPeriodicBackupPublication', 'composeEditorSnapshot']
    .map(name => extract(renderer, 'function ' + name + '(', '\n}') + '\n}').join('\n'), snapshotView);
  const acceptedRendererPublication = payload => {
    snapshotView.payload = payload;
    snapshotView.parsed = { issue: false };
    snapshotView.localEditGeneration = payload.generation;
    vm.runInContext(extract(renderer, '    acceptPeriodicBackupPublication(parsed.issue', '\n    updateWordCount();'), snapshotView);
    assert.equal(Object.hasOwn(snapshotView.composeEditorSnapshot(), 'periodicBackupPublicationId'), false);
    // The request only chooses the snapshot route. Its extra identity is never echoed.
    return snapshotView.composeEditorSnapshot({ periodicBackupSnapshot: true, periodicBackupPublicationId: 'foreign request' });
  };
  const openScene = async () => {
    const result = await command('cmd.project.document.open', { projectId, nodeId: documentId });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([host.editor.projectId, host.editor.documentId, host.editor.content], [projectId, documentId, saveText]);
    return acceptedRendererPublication(host.editor);
  };
  const a = await openScene();
  const b = await openScene();
  assert.deepEqual([a.projectId, a.documentId, a.generation, a.content], [b.projectId, b.documentId, b.generation, b.content]);
  const protectedPaths = [scenePath, manifestPath, scenePath + '.wp201-commit.json', ...backupFiles()];
  const before = protectedPaths.map(readPhysical);
  const eventStart = events.length;
  const held = holdNextSnapshot(host);
  try {
    const stale = run();
    const request = await Promise.race([held.request, stale.then(() => assert.fail('missing periodic snapshot request after Open B'))]);
    assert.equal(request.periodicBackupSnapshot, true);
    assert.equal(Object.hasOwn(request, 'periodicBackupPublicationId'), false);
    await held.deliver(request, a);
    const result = await stale;
    assert.deepEqual(copies(), old, 'a late reply from Open A cannot create an empty backup for Open B');
    assert.equal(result?.success, false);
    await held.deliver(request, b);
    assert.deepEqual(backupFiles(), protectedPaths.slice(3));
    assert.deepEqual(protectedPaths.map(readPhysical), before);
    assert.equal(events.slice(eventStart).some(event => event.channel === 'status-update'), false);
  } finally { held.restore(); }

  assert.notEqual(a.periodicBackupPublicationId, b.periodicBackupPublicationId);
  const good = holdNextSnapshot(host);
  try {
    const pending = run();
    const request = await Promise.race([good.request, pending.then(() => assert.fail('missing fresh periodic snapshot request'))]);
    await good.deliver(request, b);
    assert.deepEqual(await pending, { success: true });
    await good.deliver(request, b);
  } finally { good.restore(); }
  const written = copies().filter(file => !old.includes(file));
  assert.equal(written.length, 1);
  assert.equal(sha256(fs.readFileSync(written[0])), sha256(Buffer.alloc(0)));
  assert.deepEqual([scenePath, manifestPath, scenePath + '.wp201-commit.json', ...old].map(readPhysical),
    [...before.slice(0, 3), before[protectedPaths.indexOf(old[0])]]);
  assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);
  assert.deepEqual(events.slice(eventStart).filter(event => event.payload?.type === statusType).map(event => event.payload),
    [{ type: statusType, outcome: 'written', projectId, documentId, generation: b.generation,
      periodicBackupPublicationId: b.periodicBackupPublicationId }]);

  const currentCopies = copies();
  const guardInput = () => ({ ...host.editor, content: 'Draft from the publication about to close.',
    plainText: 'Draft from the publication about to close.' });
  const keepFiles = () => {
    const files = [scenePath, manifestPath, scenePath + '.wp201-commit.json', ...backupFiles()];
    const states = files.map(readPhysical);
    return () => {
      assert.deepEqual([scenePath, manifestPath, scenePath + '.wp201-commit.json', ...backupFiles()], files);
      assert.deepEqual(files.map(readPhysical), states);
    };
  };
  const holdOpen = async () => {
    const barrier = backupBarrier();
    host.main.observeFinalRegisteredOpenReadForTest(barrier.pause);
    const opened = openScene();
    try { await Promise.race([barrier.arrived, opened.then(() => assert.fail('registered Open missed its final read'))]); }
    finally { host.main.observeFinalRegisteredOpenReadForTest(null); }
    return () => { barrier.release(); return opened; };
  };
  const refuseDuring = async (reached, release, finishOpen, onRequest = () => {}) => {
    const unchanged = keepFiles();
    const from = events.length;
    const observer = holdNextSnapshot(host);
    const snapshot = guardInput();
    const operation = run();
    try {
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing guarded request'))]);
      onRequest();
      await observer.deliver(request, snapshot);
      await Promise.race([reached(), operation.then(() => assert.fail('backup did not reach the held boundary'))]);
      const next = await finishOpen();
      assert.notEqual(next.periodicBackupPublicationId, snapshot.periodicBackupPublicationId);
    } finally { release(); observer.restore(); }
    assert.deepEqual(await operation, { success: false, code: 'E_BACKUP_AUTHORING_TARGET_STALE' });
    unchanged();
    assert.equal(events.slice(from).some(event => event.payload?.type === statusType), false);
  };

  await t.test('refuses before leaving the disk queue after a same-scene Open', async () => {
    const finishOpen = await holdOpen();
    const barrier = backupBarrier();
    const blocker = host.main.runOnDiskQueueForTest(barrier.pause);
    await barrier.arrived;
    const queueBefore = host.main.diskQueueForTest();
    try {
      await refuseDuring(async () => {
        const deadline = Date.now() + 2000;
        while (host.main.diskQueueForTest() === queueBefore) {
          assert.ok(Date.now() < deadline, 'backup was never queued behind its blocker');
          await new Promise(resolve => setImmediate(resolve));
        }
      }, barrier.release, finishOpen);
    } finally { barrier.release(); await blocker; await finishOpen(); }
  });

  await t.test('refuses at the directory boundary after a same-scene Open during location resolution', async st => {
    const finishOpen = await holdOpen();
    st.diagnostic('registered Open reached its final guard');
    const { LOCATION_FILENAME } = require('../../src/core/project-location-v1.cjs');
    const location = path.join(path.dirname(manifestPath), LOCATION_FILENAME);
    const stockLstat = fs.promises.lstat;
    const barrier = backupBarrier();
    let armed = false, paused = false;
    const reached = st.mock.method(fs.promises, 'lstat', async function (target, ...args) {
      if (armed && target === location && !paused) {
        paused = true;
        await barrier.pause();
      }
      return stockLstat.call(this, target, ...args);
    });
    try { await refuseDuring(() => barrier.arrived, barrier.release, finishOpen, () => { armed = true; }); }
    finally { barrier.release(); reached.mock.restore(); await finishOpen(); }
    assert.ok(paused);
  });

  let retainedForeignStage;
  for (const foreign of [false, true]) await t.test(foreign
    ? 'a substituted fresh stage is held for recovery'
    : 'a stale fresh-target operation removes only its owned staging', async st => {
    const finishOpen = await holdOpen();
    const cohort = path.dirname(old[0]);
    const beforeCopies = currentCopies.map(readPhysical);
    const fromStatus = events.length;
    const stockOpen = fs.promises.open;
    let stagedPath, requestedPath;
    const fault = st.mock.method(fs.promises, 'open', async function (target, flags, ...args) {
      const handle = await stockOpen.call(this, target, flags, ...args);
      const name = path.basename(target).replace(/\.[a-f0-9]{10}\.tmp$/u, '');
      if (flags !== 'wx' || path.dirname(target) !== cohort || name.slice(14) !== sceneName) return handle;
      assert.equal(stagedPath, undefined, 'one staged body for this operation');
      stagedPath = target;
      requestedPath = path.join(cohort, name);
      const write = handle.writeFile;
      handle.writeFile = async function (...payload) {
        await write.apply(this, payload);
        if (foreign) {
          fs.renameSync(stagedPath, path.join(host.root, 'retained-original-stage'));
          fs.writeFileSync(stagedPath, 'Foreign staging stays intact.', { flag: 'wx' });
          retainedForeignStage = { path: stagedPath, physical: readPhysical(stagedPath) };
        }
        await finishOpen();
      };
      return handle;
    });
    const observer = holdNextSnapshot(host);
    const snapshot = guardInput();
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing fresh target request'))]);
      await observer.deliver(request, snapshot);
      assert.deepEqual(await operation, { success: false, code: 'E_BACKUP_AUTHORING_TARGET_STALE' });
    } finally { observer.restore(); fault.mock.restore(); await finishOpen(); }
    assert.ok(stagedPath);
    assert.equal(fs.existsSync(stagedPath), foreign);
    if (foreign) assert.deepEqual(readPhysical(stagedPath), retainedForeignStage.physical);
    assert.equal(fs.existsSync(requestedPath), false);
    assert.deepEqual(copies(), currentCopies);
    assert.deepEqual(currentCopies.map(readPhysical), beforeCopies);
    assert.equal(events.slice(fromStatus).some(event => event.payload?.type === statusType), false);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);
  });

  await t.test('a body accepted before Open is retained without stale rotation or success', async st => {
    const finishOpen = await holdOpen();
    const cohort = path.dirname(old[0]);
    for (let i = 0; i < 50 - currentCopies.length; i++) {
      fs.writeFileSync(path.join(cohort, `${1700000000000 + i}_${sceneName}`), 'Retained synthetic checkpoint.', { flag: 'wx' });
    }
    const before = copies(), originalCopies = before.map(readPhysical);
    assert.equal(before.length, 50);
    const from = events.length;
    const stockLink = fs.promises.link;
    let accepted;
    const fault = st.mock.method(fs.promises, 'link', async function (source, target) {
      const result = await stockLink.call(this, source, target);
      if (path.dirname(target) === cohort && path.basename(target).slice(14) === sceneName && source.endsWith('.tmp')) {
        assert.equal(accepted, undefined);
        accepted = target;
        await finishOpen();
      }
      return result;
    });
    const observer = holdNextSnapshot(host);
    const snapshot = guardInput();
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing accepted body request'))]);
      await observer.deliver(request, snapshot);
      assert.deepEqual(await operation, { success: false, code: 'E_BACKUP_AUTHORING_TARGET_STALE' });
    } finally { observer.restore(); fault.mock.restore(); await finishOpen(); }
    assert.ok(accepted);
    assert.deepEqual(fs.readFileSync(accepted), Buffer.from(snapshot.content));
    assert.deepEqual(copies(), [...before, accepted].sort());
    assert.deepEqual(before.map(readPhysical), originalCopies);
    assert.equal(events.slice(from).some(event => event.payload?.type === statusType), false);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);

    const current = holdNextSnapshot(host);
    try {
      const operation = run();
      const request = await Promise.race([current.request, operation.then(() => assert.fail('missing current rotation request'))]);
      await current.deliver(request, { ...guardInput(), content: 'Current publication after the stale rotation was refused.' });
      assert.deepEqual(await operation, { success: true });
    } finally { current.restore(); }
    assert.equal(copies().length, 50);
    assert.deepEqual(copies().filter(file => file !== copies().at(-1)), [...before.slice(2), accepted].sort());
    assert.deepEqual(readPhysical(retainedForeignStage.path), retainedForeignStage.physical);
  });

  await t.test('a body already occupying the next backup name remains untouched', async st => {
    const before = copies(), physical = before.map(readPhysical);
    const beforeStatus = events.length;
    const stockLstat = fs.promises.lstat;
    let foreign;
    const fault = st.mock.method(fs.promises, 'lstat', async function (target, options) {
      if (options?.bigint && path.dirname(target) === path.dirname(before[0]) && path.basename(target).slice(14) === sceneName && !foreign) {
        fs.writeFileSync(target, 'Foreign body before the first identity read.', { flag: 'wx' });
        foreign = { target, physical: readPhysical(target) };
      }
      return stockLstat.call(this, target, options);
    });
    const observer = holdNextSnapshot(host);
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing occupied target request'))]);
      await observer.deliver(request, { ...guardInput(), content: 'Different bytes for an already occupied name.' });
      assert.equal(await operation, undefined);
    } finally { observer.restore(); fault.mock.restore(); }
    assert.ok(foreign);
    assert.deepEqual(readPhysical(foreign.target), foreign.physical);
    assert.deepEqual(copies(), [...before, foreign.target].sort());
    assert.deepEqual(before.map(readPhysical), physical);
    assert.deepEqual(events.slice(beforeStatus).filter(event => event.payload?.type === statusType).map(event => event.payload.outcome), ['failed']);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);
  });
});

test('a refused fresh periodic backup preserves its prior history', { timeout: 30000 }, async t => {
  const cases = [
    { name: 'fresh backup body refuses a native collision without rotating history', collision: true },
    { name: 'an unavailable native link leaves readable history', unavailable: true },
    { name: 'a substituted stage is retained after a definite collision', collision: true, substituted: true },
    { name: 'an ambiguous native response preserves both names of the published inode', ambiguous: true },
  ];
  for (const control of cases) await t.test(control.name, async st => {
    const fixture = await openRegisteredSaveDocument(st, { ...registeredSceneOutsideImported, periodicBackup: true });
    const { host, events, command, manifestPath, scenePath } = fixture;
    const run = () => host.main.runPeriodicBackupForTest();
    const previousText = 'Saved source for a useful earlier backup.';
    await fixture.edit(previousText);
    await command('cmd.project.save', {});
    assert.deepEqual(await run(), { success: true });

    const root = path.dirname(manifestPath);
    const readHistory = async () => (await host.main.readTreeCohortInventoryForTest(root)).inventory
      .filter(row => ['backupMetadata', 'backupSnapshot'].includes(row.role));
    const baseline = await readHistory();
    assert.deepEqual(baseline.map(row => row.role), ['backupMetadata', 'backupSnapshot']);
    const oldSnapshot = baseline[1];
    const cohort = path.dirname(path.join(root, oldSnapshot.relativePath));
    const sceneName = path.basename(scenePath);
    for (let i = 0; i < 49; i++) {
      fs.writeFileSync(path.join(cohort, `${1700000000000 + i}_${sceneName}`), 'Retained synthetic checkpoint.', { flag: 'wx' });
    }
    const before = await readHistory();
    assert.equal(before.length, 51);
    assert.ok(before.some(row => row.relativePath === oldSnapshot.relativePath && row.contentBase64 === oldSnapshot.contentBase64));
    assert.equal(Buffer.from(oldSnapshot.contentBase64, 'base64').toString('utf8'), previousText);
    const protectedPaths = [scenePath, manifestPath, scenePath + '.wp201-commit.json',
      ...before.filter(row => row.role === 'backupSnapshot').map(row => path.join(root, row.relativePath))];
    const physical = protectedPaths.map(readPhysical);
    const saved = await readVerifiedProjectTransaction({ manifestPath, scenePath });
    const beforeStatus = events.length;

    const stockLink = fs.promises.link;
    const nextText = 'Different bytes for the exclusive backup body.';
    let attempt, displaced, substituted;
    const fault = st.mock.method(fs.promises, 'link', async function (source, target) {
      if (path.dirname(target) !== cohort || path.basename(target).slice(14) !== sceneName || !source.endsWith('.tmp')) {
        return stockLink.call(this, source, target);
      }
      assert.equal(attempt, undefined, 'only one fresh native submission is permitted');
      assert.equal(fs.existsSync(target), false);
      attempt = { source, target, stage: readPhysical(source) };
      assert.equal(attempt.stage.bytes.toString('utf8'), nextText);
      if (control.unavailable) throw Object.assign(new Error('Synthetic unsupported native link'), { code: 'ENOTSUP' });
      if (control.substituted) {
        displaced = path.join(host.root, 'held-original-backup-stage');
        fs.renameSync(source, displaced);
        fs.writeFileSync(source, 'Foreign staging inode.', { flag: 'wx' });
        substituted = readPhysical(source);
      }
      if (control.collision) {
        fs.writeFileSync(target, 'Foreign body at the native destination.', { flag: 'wx' });
        attempt.foreign = readPhysical(target);
      }
      await stockLink.call(this, source, target);
      assert.ok(control.ambiguous, 'only the ambiguous control may reach native success');
      throw Object.assign(new Error('Synthetic unknown outcome after native link'), { code: 'EIO' });
    });
    const observer = holdNextSnapshot(host);
    try {
      const operation = run();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing fresh snapshot request'))]);
      await observer.deliver(request, { ...host.editor, content: nextText, plainText: nextText });
      assert.equal(await operation, undefined);
    } finally { observer.restore(); fault.mock.restore(); }
    assert.ok(attempt);
    assert.deepEqual(protectedPaths.map(readPhysical), physical);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), saved);
    assert.deepEqual(events.slice(beforeStatus).filter(event => event.payload?.type === statusType).map(event => event.payload.outcome), ['failed']);
    if (control.collision) assert.deepEqual(readPhysical(attempt.target), attempt.foreign);

    if (control.substituted) {
      assert.deepEqual(readPhysical(attempt.source), substituted);
      assert.equal(readPhysical(displaced).ino, attempt.stage.ino);
      assert.deepEqual(readPhysical(displaced).bytes, attempt.stage.bytes);
      await assert.rejects(readHistory, { code: 'E_TREE_BACKUP_OWNER_INVALID' });
    } else if (control.ambiguous) {
      for (const file of [attempt.source, attempt.target]) {
        const stat = fs.lstatSync(file, { bigint: true });
        assert.deepEqual([stat.ino, stat.nlink], [attempt.stage.ino, 2n]);
        assert.deepEqual(fs.readFileSync(file), attempt.stage.bytes);
      }
      await assert.rejects(readHistory, { code: 'E_TREE_COHORT_PATH_UNSAFE' });
    } else {
      const after = await readHistory();
      const foreignPath = path.relative(root, attempt.target).split(path.sep).join('/');
      assert.deepEqual(after.filter(row => row.relativePath !== foreignPath), before);
      assert.equal(fs.existsSync(attempt.source), false);
      assert.equal(fs.existsSync(attempt.target), Boolean(control.collision));
      assert.equal(after.some(row => row.relativePath === foreignPath), Boolean(control.collision));
    }
  });
});

test('periodic backup follows the accepted registered scene Rename', { timeout: 30000 }, async t => {
  const { host, events, command, edit, projectId, documentId, scenePath, manifestPath } =
    await openRegisteredSaveDocument(t, { ...registeredSceneOutsideImported, periodicBackup: true });
  const savedText = 'Saved scene retained after Rename.';
  await edit(savedText);
  await command('cmd.project.save', {});
  const prior = { ...host.editor };
  const renamed = await command('cmd.project.tree.renameNode', { projectId, nodeId: documentId,
    name: 'Renamed backup scene', expectedTreeRevision: 0 });
  assert.equal(renamed.nodeId, documentId);
  const binding = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).treeIdentity.nodes[documentId];
  const nextPath = path.join(path.dirname(manifestPath), binding.bindingKey.slice('file:'.length));
  assert.notEqual(nextPath, scenePath);
  assert.equal(fs.existsSync(scenePath), false);
  const current = { ...host.editor };
  assert.equal(current.treePublication, true);
  assert.deepEqual([prior.projectId, prior.documentId, prior.generation], [current.projectId, current.documentId, current.generation]);
  assert.ok(current.periodicBackupPublicationId);
  assert.notEqual(prior.periodicBackupPublicationId, current.periodicBackupPublicationId);
  const committed = await readVerifiedProjectTransaction({ manifestPath, scenePath: nextPath });
  const physical = [nextPath, manifestPath, nextPath + '.wp201-commit.json'].map(readPhysical);
  const draft = 'Retain the content from the accepted Rename.';
  const backups = path.join(path.dirname(manifestPath), 'backups');
  const files = () => fs.readdirSync(backups, { recursive: true }).sort();
  const before = files(), from = events.length;
  for (const [image, expected] of [[prior, { success: false, code: 'E_BACKUP_AUTHORING_TARGET_STALE' }], [current, { success: true }]]) {
    const observer = holdNextSnapshot(host);
    try {
      const operation = host.main.runPeriodicBackupForTest();
      const request = await Promise.race([observer.request, operation.then(() => assert.fail('missing post-Rename backup request'))]);
      await observer.deliver(request, { ...image, content: draft, plainText: draft });
      assert.deepEqual(await operation, expected);
    } finally { observer.restore(); }
    if (image === prior) assert.deepEqual(files(), before);
  }
  const added = files().filter(relative => /^\d{13}_/u.test(path.basename(relative)) && !before.includes(relative));
  assert.equal(added.length, 1);
  assert.equal(path.basename(added[0]).slice(14), path.basename(nextPath));
  assert.deepEqual(fs.readFileSync(path.join(backups, added[0])), Buffer.from(draft));
  assert.deepEqual([nextPath, manifestPath, nextPath + '.wp201-commit.json'].map(readPhysical), physical);
  assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath: nextPath }), committed);
  assert.deepEqual(events.slice(from).filter(event => event.payload?.type === statusType).map(event => event.payload),
    [{ type: statusType, outcome: 'written', projectId, documentId, generation: current.generation,
      periodicBackupPublicationId: current.periodicBackupPublicationId }]);
});

function holdFirstSaveSnapshot(host) {
  const contents = host.window.webContents;
  const send = contents.send;
  let received, held = false;
  const request = new Promise(resolve => { received = resolve; });
  contents.send = function (channel, payload) {
    if (!held && channel === 'editor:snapshot-request' && 'ordinarySaveAttempt' in payload) {
      held = true;
      received(payload);
      return;
    }
    return send.call(this, channel, payload);
  };
  return {
    request,
    deliver(payload, snapshot = host.editor) {
      return host.listeners.get('editor:snapshot-response')(host.event(), { requestId: payload.requestId, snapshot });
    },
    restore() { contents.send = send; },
  };
}

test('registered scene Save refuses a foreign snapshot and a superseded receiver', { timeout: 30000 }, async t => {
  for (const control of ['foreign document', 'receiver replaced while awaiting snapshot', 'registry kind changes while awaiting snapshot']) {
    await t.test(control, async st => {
      const fixture = await openRegisteredSaveDocument(st, registeredSceneOutsideImported);
      const { host, events, manifestPath, scenePath, documentId } = fixture;
      const content = 'Synthetic retained editor draft.';
      const generation = await fixture.edit(content);
      const before = [scenePath, manifestPath].map(readPhysical);
      const savedReceiver = host.window.webContents;
      const held = holdFirstSaveSnapshot(host);
      try {
        const save = fixture.invoke('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
        const request = await held.request;
        const submitted = { ...host.editor };
        if (control === 'foreign document') {
          submitted.documentId = 'tree-node-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        } else if (control === 'receiver replaced while awaiting snapshot') {
          host.window.webContents = { ...savedReceiver, id: savedReceiver.id + 1 };
        } else {
          const newManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          newManifest.treeIdentity.nodes[documentId].kind = 'chapter-file';
          fs.writeFileSync(manifestPath, JSON.stringify(newManifest, null, 2));
          before[1] = readPhysical(manifestPath);
        }
        await held.deliver(request, submitted);
        const result = await save;
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.value?.error?.reason, control === 'foreign document'
          ? 'REGISTERED_SCENE_SNAPSHOT_MISMATCH' : 'AUTHORING_TARGET_CHANGED_DURING_CAPTURE', JSON.stringify(result));
      } finally {
        host.window.webContents = savedReceiver;
        held.restore();
      }
      assert.deepEqual([scenePath, manifestPath].map(readPhysical), before);
      assert.equal(fs.existsSync(scenePath + '.wp201-commit.json'), false);
      assert.equal(fs.existsSync(manifestPath + '.wp201-transaction.json'), false);
      assert.deepEqual([host.editor.content, host.editor.generation], [content, generation]);
      assert.equal(events.some(row => row.channel === 'set-dirty' || row.payload?.type === 'ordinary-scene-save'), false);
    });
  }
});

test('registered scene Save suppresses a late snapshot from an older attempt on the same document', { timeout: 30000 }, async t => {
  const fixture = await openRegisteredSaveDocument(t, registeredSceneOutsideImported);
  const { host, events, manifestPath, scenePath } = fixture;
  const content = 'Synthetic exact-generation retry.';
  const generation = await fixture.edit(content);
  const held = holdFirstSaveSnapshot(host);
  try {
    const earlier = fixture.invoke('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
    const first = await held.request;
    await fixture.command('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
    const paths = [scenePath, manifestPath, scenePath + '.wp201-commit.json'];
    const committed = paths.map(readPhysical);
    await held.deliver(first);
    const late = await earlier;
    assert.equal(late.ok, false, JSON.stringify(late));
    assert.deepEqual(paths.map(readPhysical), committed);
    const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath });
    assert.deepEqual([receipt.revision, receipt.sceneDigest], [generation, sha256(content)]);
    const outcomes = events.filter(row => row.payload?.type === 'ordinary-scene-save');
    const acks = events.filter(row => row.channel === 'set-dirty');
    assert.equal(outcomes.length, 1);
    assert.ok(outcomes[0].payload.attempt > first.ordinarySaveAttempt);
    assert.equal(outcomes[0].payload.generation, generation);
    assert.equal(acks.length, 1);
    assert.equal(acks[0].payload.ack.savedGeneration, generation);
  } finally {
    held.restore();
  }
});

test('registered scene Save retains a committed revision when the receiver changes before ACK', { timeout: 30000 }, async t => {
  const fixture = await openRegisteredSaveDocument(t, registeredSceneOutsideImported);
  const { host, events, manifestPath, scenePath } = fixture;
  const content = 'Synthetic initial durable scene revision.';
  const generation = await fixture.edit(content);
  const marker = scenePath + '.wp201-commit.json';
  const receiver = host.window.webContents;
  const rename = fs.promises.rename;
  let changedReceiver = 0;
  fs.promises.rename = async function (from, to, ...args) {
    await rename.call(this, from, to, ...args);
    if (to === marker) {
      host.window.webContents = { ...receiver, id: receiver.id + 1 };
      changedReceiver++;
    }
  };
  try {
    const result = await fixture.invoke('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.value?.error?.reason, 'SUBJECT_CHANGED_DURING_SAVE', JSON.stringify(result));
  } finally {
    fs.promises.rename = rename;
    host.window.webContents = receiver;
  }
  assert.equal(changedReceiver, 1);
  const committed = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([committed.revision, committed.sceneDigest], [generation, sha256(content)]);
  assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(content));
  assert.equal(fs.existsSync(manifestPath + '.wp201-transaction.json'), false);
  assert.equal(events.some(row => row.channel === 'set-dirty' || row.payload?.type === 'ordinary-scene-save'), false);
});

test('registered scene Save discards an unknown position only for verified unchanged content', { timeout: 30000 }, async t => {
  for (const control of ['unchanged scene', 'registered sibling', 'changed draft', 'changed book profile',
    'pending journal', 'late byte-equal scene substitution']) {
    await t.test(control, async st => {
      const fixture = await openRegisteredSaveDocument(st, { ...registeredSceneOutsideImported, withSibling: true });
      const { host, events, manifestPath, scenePath, projectId, documentId, siblingId } = fixture;
      assert.match(siblingId, /^tree-node-[a-f0-9]{32}$/u);
      const markerPath = scenePath + '.wp201-commit.json', journalPath = manifestPath + '.wp201-transaction.json';
      const settingsPath = path.join(host.root, 'userData', 'settings.json');
      const content = 'Synthetic established scene 🧭 and saved caret.';
      host.editor = { ...host.editor, selectionRange: { start: 5, end: 9 } };
      await fixture.edit(content);
      await fixture.command('cmd.project.save', {});
      const prior = await readVerifiedProjectTransaction({ manifestPath, scenePath });
      const beforeManifest = readPhysical(manifestPath), beforeMarker = readPhysical(markerPath);
      assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).sessionSelectionWitnessV1.documentId, documentId);
      if (control === 'pending journal') fs.writeFileSync(journalPath, 'Synthetic unresolved prior journal bytes.');

      events.length = 0;
      if (control === 'changed book profile') {
        const { createDefaultBookProfile } = await import('../../src/core/bookProfile.mjs');
        host.editor = { ...host.editor, bookProfile: createDefaultBookProfile({ marginTopMm: 25 }) };
      }
      host.editor = { ...host.editor, documentId: control === 'registered sibling' ? siblingId : 'tree-node-' + '0'.repeat(32),
        selectionRange: { start: 14, end: 18 } };
      const draft = control === 'changed draft' ? content + ' Uncommitted text.' : content;
      const generation = await fixture.edit(draft);
      const beforeSettings = readPhysical(settingsPath);
      const open = fs.promises.open;
      let heldScene = readPhysical(scenePath), substitutions = 0;
      if (control === 'late byte-equal scene substitution') {
        fs.promises.open = async function (file, ...args) {
          if (typeof file === 'string' && file.startsWith(journalPath + '.p2-') && !substitutions) {
            const replacement = scenePath + '.synthetic-sibling';
            const old = heldScene;
            fs.writeFileSync(replacement, content, { flag: 'wx' });
            fs.renameSync(replacement, scenePath);
            heldScene = readPhysical(scenePath);
            assert.notDeepEqual(heldScene, old);
            substitutions++;
          }
          return open.call(this, file, ...args);
        };
      }
      const presentationId = randomUUID();
      let result;
      try { result = await fixture.invoke('cmd.project.save', { ordinarySavePresentationId: presentationId }); }
      finally { fs.promises.open = open; }

      const acknowledgements = events.filter(row => row.channel === 'set-dirty' && row.payload.ack?.kind === 'SAVED');
      const saved = events.filter(row => row.payload?.type === 'ordinary-scene-save' && row.payload.outcome === 'saved');
      assert.deepEqual(readPhysical(manifestPath), beforeManifest);
      assert.deepEqual(readPhysical(scenePath), heldScene);
      assert.equal(fs.readFileSync(path.join(path.dirname(scenePath), 'scene-0002.txt'), 'utf8'), 'Synthetic saved sibling.');
      if (control === 'unchanged scene') {
        assert.equal(result.ok, true, JSON.stringify(result));
        const next = await readVerifiedProjectTransaction({ manifestPath, scenePath });
        assert.deepEqual([next.revision, next.sceneDigest, next.manifestDigest], [generation, prior.sceneDigest, prior.manifestDigest]);
        assert.notEqual(next.transactionId, prior.transactionId);
        assert.deepEqual(acknowledgements.map(row => row.payload.ack.savedGeneration), [generation]);
        const requests = events.filter(row => row.channel === 'editor:snapshot-request' && row.payload.ordinarySavePresentationId === presentationId);
        assert.equal(requests.length, 1);
        assert.deepEqual(saved.map(({ payload }) => [payload.attempt, payload.projectId, payload.documentId, payload.generation]),
          [[requests[0].payload.ordinarySaveAttempt, projectId, documentId, generation]]);
        assert.ok(events.indexOf(requests[0]) < events.indexOf(acknowledgements[0])
          && events.indexOf(acknowledgements[0]) < events.indexOf(saved[0]));
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        assert.equal(settings.sessionSelectionWitnessV1, undefined);
        assert.deepEqual(settings.sessionContinuityV1.selectionRange, { start: 0, end: 0 });
      } else {
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.deepEqual(acknowledgements, []);
        assert.deepEqual(saved, []);
        assert.deepEqual(readPhysical(markerPath), beforeMarker);
        assert.deepEqual(readPhysical(settingsPath), beforeSettings);
        assert.deepEqual([host.editor.content, host.editor.generation], [draft, generation]);
      }
      if (control === 'pending journal') assert.equal(fs.readFileSync(journalPath, 'utf8'), 'Synthetic unresolved prior journal bytes.');
      else assert.equal(fs.existsSync(journalPath), false);
      assert.equal(substitutions, control === 'late byte-equal scene substitution' ? 1 : 0);
    });
  }
});

// The fixture uses a real project, IPC handlers, ProseMirror transactions and
// the renderer's own refresh. Only the transport and view are headless.
const noteText = 'Chapter '.padEnd(49, 'a') + ' selected.';
const insertBeforeNote = 'Inserted '.padEnd(33, 'b');
const peerText = 'Neighbor '.padEnd(25, 'c') + ' unchanged.';
const { AsyncLocalStorage } = require('node:async_hooks');
const { composeObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');
const { createEnvelope, validateIpcEnvelope, withTimeoutBudget } = require('../../src/core/ipc-envelope-v1.cjs');

async function registeredNotePair(t) {
  const fixture = await openRegisteredSaveDocument(t, { kind: 'scene', periodicBackup: true, observeSave: true });
  const { host, projectId, documentId, manifestPath, command } = fixture;
  const query = (id, payload) => host.invoke('ui:workspace-query-bridge', id, { projectId, ...payload });
  const tree = await query('query.projectTree', { tab: 'roman' });
  const chapter = tree.root.children.find(n => n.kind === 'roman-root').children
    .find(n => n.kind === 'chapter-folder' && n.children.some(child => child.nodeId === documentId));
  const { nodeId: sibling } = await command('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Neighbor with a footnote',
  });
  const book = path.dirname(manifestPath), notesPath = path.join(book, 'notes.craftsman.json');
  const manifest = JSON.parse(readPhysical(manifestPath).bytes);
  const sceneFor = id => path.join(book, manifest.treeIdentity.nodes[id].bindingKey.slice('file:'.length));
  const leaf = file => path.relative(book, file).split(path.sep).join('/');
  // Adding a sibling can renumber the physical files. Bind both by their registered IDs.
  const peer = sceneFor(sibling), scenePath = sceneFor(documentId);
  assert.notEqual(peer, scenePath);
  for (const id of [sibling, documentId]) {
    const node = manifest.treeIdentity.nodes[id];
    assert.deepEqual([node.present, node.kind, node.bindingKey], [true, 'scene', 'file:' + leaf(sceneFor(id))]);
    readPhysical(sceneFor(id));
  }
  const asDoc = text => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  async function prepare(nodeId, text, offsetUtf16) {
    await command('cmd.project.document.open', { projectId, nodeId });
    assert.equal(host.editor.documentId, nodeId);
    const content = composeObservablePayload({ doc: asDoc(text) });
    const generation = await fixture.edit(content);
    host.editor.plainText = text;
    await command('cmd.project.save', {});
    const file = sceneFor(nodeId);
    const marker = await readVerifiedProjectTransaction({ manifestPath, scenePath: file });
    assert.deepEqual([marker.revision, marker.sceneDigest], [generation, sha256(content)]);
    const projection = await query('query.projectNotes');
    const source = projection.manuscriptAuthoring;
    assert.equal(source.available, true, source.reason);
    assert.deepEqual([source.sceneId, source.expectedSceneSha256], [leaf(file), marker.sceneDigest]);
    const created = await command('cmd.project.notes.create', {
      projectId, subjectId: source.subjectId, expectedSceneSha256: source.expectedSceneSha256,
      expectedDocumentHash: projection.documentHash,
      manuscript: { kind: 'footnote', offsetUtf16, bodyJson: JSON.stringify(asDoc('Footnote ' + offsetUtf16)) },
    });
    assert.equal(created.receipt.noteId, created.note.id);
    return created.note.id;
  }
  const peerId = await prepare(sibling, peerText, 25);
  const selected = await prepare(documentId, noteText, 49);
  const neighbor = [peer, commitPathFor(peer)], kept = neighbor.map(readPhysical);
  const readNotes = () => JSON.parse(readPhysical(notesPath).bytes);
  const prior = readNotes();
  assert.equal(prior.notes.length, 2);
  assert.notEqual(selected, peerId);
  const files = [manifestPath, scenePath, commitPathFor(scenePath), notesPath, ...neighbor];
  const physical = () => files.map(readPhysical);
  const { toPublicNote, computeNotesHash } = await import('../../src/core/notesStorage.mjs');
  function notesAt(text, offset) {
    const expected = structuredClone(prior);
    const ref = expected.notes.find(n => n.id === selected).manuscript.reference;
    assert.deepEqual([ref.sceneId, ref.offsetUtf16, ref.sourceTextSha256], [leaf(scenePath), 49, sha256(noteText)]);
    const other = expected.notes.find(n => n.id === peerId).manuscript.reference;
    assert.deepEqual([other.sceneId, other.offsetUtf16, other.sourceTextSha256], [leaf(peer), 25, sha256(peerText)]);
    ref.offsetUtf16 = offset;
    ref.sourceTextSha256 = sha256(text);
    assert.deepEqual(readNotes(), expected);
    assert.deepEqual(neighbor.map(readPhysical), kept);
    return { selected: toPublicNote(expected.notes.find(n => n.id === selected)), hash: computeNotesHash(expected) };
  }
  async function verify(image, offset) {
    assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);
    const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath });
    const marker = JSON.parse(readPhysical(commitPathFor(scenePath)).bytes);
    assert.deepEqual(readPhysical(scenePath).bytes, Buffer.from(image.content));
    assert.deepEqual([marker.scenePath, marker.manifestPath, receipt.revision, receipt.transactionId, receipt.sceneDigest, receipt.manifestDigest],
      [scenePath, manifestPath, image.generation, marker.transactionId, sha256(image.content), sha256(readPhysical(manifestPath).bytes)]);
    if (offset === 82) {
      assert.equal(marker.schemaVersion, 'yalken.project-transaction.commit.v5');
      assert.equal(marker.noteState.mode, 'MANUSCRIPT_POINT_REBASE_V1');
      assert.equal(marker.noteState.afterDigest, sha256(readPhysical(notesPath).bytes));
    }
    const note = notesAt(image.plainText, offset);
    return { ...note, receipt, disk: physical() };
  }
  const before = await verify(host.editor, 49);
  return { ...fixture, scenePath, before, verify, physical, peer, sibling, notesPath, leaf: leaf(scenePath), asDoc };
}

async function noteSubscriber(pair, actor) {
  const { host, projectId, documentId } = pair;
  const [{ Editor }, { default: StarterKit }, { ManuscriptNoteReferences, applyManuscriptNoteProjection },
    { positionForTextOffset }, { checkpointCommentEditIntents }] = await Promise.all([
    import('@tiptap/core'), import('@tiptap/starter-kit'), import('../../src/renderer/tiptap/manuscriptNotes.mjs'),
    import('../../src/renderer/tiptap/textCoordinates.mjs'), import('../../src/renderer/tiptap/documentCommentEditIntents.mjs'),
  ]);
  const editorSource = fs.readFileSync('src/renderer/editor.js', 'utf8');
  const tiptap = fs.readFileSync('src/renderer/tiptap/index.js', 'utf8');
  const preload = fs.readFileSync('src/preload.js', 'utf8');
  const registry = require('../../src/shared/workspaceQueryRegistry.cjs');
  const call = (src, prefix) => extract(src, prefix, '\n}') + '\n}';
  const plugin = ManuscriptNoteReferences.config.addProseMirrorPlugins().at(0);
  const transactions = [], queries = [], dirty = [], ids = new Set();
  const owner = host.window.webContents, frame = owner.mainFrame;
  const noop = () => {};
  let onDirty, timer;
  const context = vm.createContext({
    ...registry, createEnvelope, withTimeoutBudget, positionForTextOffset, checkpointCommentEditIntents,
    currentProjectId: projectId, currentDocumentId: documentId, isTiptapMode: true, manuscriptProjectionRequest: 0,
    editorTextPublicationSequence: 1, currentDocumentKind: 'scene', pendingManuscriptSaveQuery: null,
    localEditGeneration: host.editor.generation, lastAckedGeneration: host.editor.generation,
    currentPeriodicBackupPublicationId: host.editor.periodicBackupPublicationId, localDirty: false, statusElement: null,
    autoSaveTimerId: null, currentRightTab: 'inspector', flowModeState: { active: false },
    centralSheetStripPendingStructuralInput: false, centralSheetStripLargePayloadFastPathActive: false,
    currentIpcSession: null, notifyFormattingStateChange: noop, notesWorkspace: null, mainContent: null,
    loadTree: noop, updateSaveStateText: noop, refreshVisibleCommentProjection: noop, updateInspectorSnapshot: noop,
    updateStatusText: noop, scheduleIncrementalInputDomSync: noop, scheduleDeferredHotpathRender: noop,
    scheduleDeferredPaginationRefresh: noop, scheduleCentralSheetStripProofRefresh: noop, nowMs: Date.now,
    updatePerfHintText: noop, syncVisibleAuthoringSurfacesSurface: noop, scheduleWordCountRefresh: noop,
    recordWriterRuntimeBudget: noop, getTiptapPlainText: () => editor.getText({ blockSeparator: '\n' }),
    window: { setTimeout(callback) { timer = callback; return callback; } },
    clearTimeout(callback) { if (callback === timer) timer = null; },
    ipcRenderer: {
      on(channel, callback) { assert.equal(channel, 'set-dirty'); onDirty = callback; },
      invoke(channel, envelope) {
        assert.equal(host.window.webContents, owner);
        assert.equal(owner.mainFrame, frame);
        assert.ok(!frame.detached && !ids.has(envelope.correlationId));
        ids.add(envelope.correlationId);
        const wire = structuredClone(envelope);
        assert.ok(validateIpcEnvelope(wire, channel).ok);
        const invoke = () => host.handlers.get(channel)(host.event(), wire);
        if (channel === 'ui:save-lifecycle-signal-bridge') {
          if (wire.signalId === 'signal.localDirty.set') {
            const result = invoke();
            dirty.push({ payload: wire.payload, result });
            return result;
          }
          assert.equal(wire.signalId, 'signal.autoSave.request');
          return invoke();
        }
        assert.equal(channel, 'ui:workspace-query-bridge');
        assert.equal(wire.queryId, 'query.projectNotes');
        assert.deepEqual(wire.payload, { projectId });
        const row = actor.getStore();
        assert.equal(row.correlationId, undefined);
        row.correlationId = wire.correlationId;
        queries.push(row);
        row.ready.resolve(invoke());
        return row.answer.promise;
      },
    },
    applyManuscriptNoteProjection(instance, value, position) {
      const row = actor.getStore();
      assert.equal(instance, editor);
      assert.equal(instance.view, row.view);
      assert.equal(value, row.result);
      row.applied++;
      return applyManuscriptNoteProjection(instance, value, position);
    },
  });
  vm.runInContext([
    extract(preload, 'const WORKSPACE_QUERY_BRIDGE_CHANNEL =', 'const EDITOR_PASTE_FOCUS_STATE_CHANNEL ='),
    extract(preload, 'const QUERY_BRIDGE_TIMEOUT_MS =', '\n'),
    'window.electronAPI = ({', extract(preload, '  invokeWorkspaceQueryBridge: (request)', '  setTheme:'),
    extract(preload, '  onSetDirty: (callback)', '\n});'), '});',
    extract(editorSource, 'const AUTO_SAVE_DELAY =', '\n'),
    extract(editorSource, 'const NOTES_WORKSPACE_QUERY_ID =', '\n'),
    extract(editorSource, 'async function invokeWorkspaceQueryBridge(', 'function resolveSceneFromImportResult('),
    extract(editorSource, 'function captureManuscriptSaveOwner(', 'async function createManuscriptNote('),
    ...['handleTiptapDocumentUpdate', 'markAsModified', 'scheduleAutoSave', 'syncPlainTextBufferFromEditorDom',
      'hideNotesWorkspace', 'clearPeriodicBackupStatus', 'clearAcknowledgedSaveStatuses', 'clearProjectSearchSaveFailureStatus',
      'clearOrdinarySaveFailureStatus', 'resetOrdinarySavePresentation'].map(name => call(editorSource, 'function ' + name + '(')),
    ...['getDocumentPositionForTextOffset', 'checkpointTiptapCommentEditIntents', 'setTiptapManuscriptNoteProjection']
      .map(name => call(tiptap, 'function ' + name + '(')),
    'const options = { onDocumentUpdate: handleTiptapDocumentUpdate };',
    'this.update = ({' + extract(tiptap, '    onUpdate: () => {', '    onSelectionUpdate:') + '}).onUpdate;',
    extract(editorSource, '  window.electronAPI.onSetDirty((message) => {', '\n}\n\nsetCurrentFontSize'),
  ].join('\n'), context);
  const editor = new Editor({ element: null, content: pair.asDoc(noteText), extensions: [StarterKit], onUpdate: context.update });
  // Supply only view storage. Tiptap still dispatches transactions, emits
  // onUpdate and runs the normal Bold command. Nothing is mounted.
  const view = { state: editor.state, dispatch: editor.view.dispatch, isDestroyed: false,
    updateState(next) { this.state = next; } };
  editor.editorView = view;
  editor.registerPlugin(plugin);
  context.primaryTiptapEditor = context.currentEditorInstance = editor;
  editor.on('transaction', ({ transaction, appendedTransactions }) => {
    for (const tr of [transaction, ...appendedTransactions]) {
      const meta = tr.getMeta(plugin);
      if (meta === undefined) continue;
      assert.equal(plugin.getState(editor.state), meta);
      assert.equal(tr.getMeta('addToHistory'), false);
      transactions.push({ row: actor.getStore(), meta, state: editor.state });
    }
  });
  const image = () => ({ ...host.editor, content: composeObservablePayload({ doc: editor.getJSON() }),
    plainText: context.getTiptapPlainText(), generation: context.localEditGeneration });
  assert.equal(image().content, host.editor.content);
  host.main.observeNotesGate = (dirty, busy) => {
    const row = actor.getStore();
    if (row?.answer) {
      assert.equal(row.gate, undefined);
      row.gate = { dirty, busy };
    }
  };
  const refresh = context.refreshManuscriptNoteReferences;
  const followUps = [];
  const sample = push => ({ view, generation: context.localEditGeneration, document: context.currentDocumentId,
    push, ready: Promise.withResolvers(), answer: Promise.withResolvers(), applied: 0 });
  context.refreshManuscriptNoteReferences = new Proxy(refresh, { apply(fn, receiver, args) {
    // Observe an independently initiated follow-up without invoking it from the test.
    const row = args[1] ? sample(null) : actor.getStore();
    if (args[1]) followUps.push(row);
    assert.equal(row.done, undefined);
    row.done = actor.run(row, () => Reflect.apply(fn, receiver, args));
    row.request = context.manuscriptProjectionRequest;
    return row.done;
  } });
  function widgets() {
    return plugin.getState(editor.state).find().map(item => [item.from, item.spec.key]);
  }
  function checkKey(note, offset) {
    assert.deepEqual(widgets(), [[positionForTextOffset(editor.state.doc, offset), note.id + ':' + note.contentHash + ':1']]);
  }
  async function begin(push) {
    const row = sample(push);
    const count = queries.length, serial = context.manuscriptProjectionRequest;
    actor.run(row, () => push ? onDirty({}, structuredClone(push)) : context.hideNotesWorkspace());
    assert.equal(row.request, serial + 1);
    row.result = await Promise.race([row.ready.promise, row.done]);
    assert.ok(row.result, 'refresh ended without Notes');
    assert.equal(queries.length, count + 1);
    assert.ok(row.result.ok && row.result.projectId === projectId);
    return row;
  }
  async function release(row) {
    const prior = transactions.length, previous = editor.state;
    assert.equal(row.released, undefined);
    row.released = true;
    row.answer.resolve(row.result);
    await row.done;
    const added = transactions.slice(prior);
    assert.equal(added.length, row.applied);
    for (const item of added) {
      assert.equal(item.row, row);
      assert.notEqual(item.state, previous);
      assert.equal(item.state, editor.state);
    }
    return added.length;
  }
  async function edit(kind) {
    const old = image(), serial = context.manuscriptProjectionRequest, count = dirty.length;
    const applied = transactions.length;
    if (kind === 'bold') {
      assert.ok(editor.commands.setTextSelection({ from: 2, to: 5 }));
      assert.ok(editor.commands.toggleBold());
      assert.ok(editor.isActive('bold'));
    } else {
      view.dispatch(editor.state.tr.insertText(insertBeforeNote, 1));
    }
    assert.equal(transactions.length, applied);
    assert.equal(context.manuscriptProjectionRequest, serial);
    assert.equal(dirty.length, count + 1);
    assert.equal((await dirty.at(-1).result).ok, true);
    const next = image();
    assert.equal(next.generation, old.generation + 1);
    assert.deepEqual(dirty.at(-1).payload, { state: true, generation: next.generation });
    assert.ok(context.localDirty && timer);
    assert.notEqual(next.content, old.content);
    assert.equal(next.plainText, kind === 'bold' ? old.plainText : insertBeforeNote + old.plainText);
    host.editor = next;
    return next;
  }
  // Deliver the renderer's scheduled callback, not Main's independent 15 s interval.
  let completion;
  context.invokeSaveLifecycleSignalBridge = new Proxy(context.invokeSaveLifecycleSignalBridge, {
    apply(fn, receiver, args) {
      const result = Reflect.apply(fn, receiver, args);
      if (args[0] === 'signal.autoSave.request') {
        assert.equal(completion, undefined);
        completion = result;
      }
      return result;
    },
  });
  async function auto() {
    assert.equal(typeof timer, 'function');
    assert.equal(context.autoSaveTimerId, timer);
    timer();
    assert.ok(completion);
    const result = await completion;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(context.autoSaveTimerId, null);
    return result;
  }
  return { context, image, edit, checkKey, widgets, begin, release, queries, transactions, auto, followUps };
}

function expectNoteReply(row, pair, image, verified) {
  const { result, gate } = row;
  assert.equal(row.document, pair.documentId);
  assert.equal(row.generation, image.generation);
  assert.equal(result.documentHash, verified.hash);
  assert.equal(result.notes.length, 2);
  assert.deepEqual(result.notes.find(n => n.id === verified.selected.id), verified.selected);
  assert.ok(gate);
  const source = result.manuscriptAuthoring;
  if (gate.dirty || gate.busy) {
    assert.equal(source.available, false);
    assert.equal(source.reason, 'COMMENT_SAVE_SCENE_FIRST');
  } else {
    assert.deepEqual([source.available, source.projectId, source.sceneId, source.expectedSceneSha256, source.sourceTextSha256],
      [true, pair.projectId, pair.leaf, sha256(image.content), sha256(image.plainText)]);
  }
}

async function currentSave(pair, client, position) {
  const { events, command, host } = pair;
  const from = events.length;
  await command('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
  const image = client.image();
  const after = await pair.verify(image, position);
  const pushes = events.slice(from).filter(r => r.channel === 'set-dirty');
  assert.equal(pushes.length, 1);
  const push = pushes[0].payload;
  assert.deepEqual([push.state, push.ack.kind, push.ack.savedGeneration], [false, 'SAVED', image.generation]);
  const row = await client.begin(push);
  expectNoteReply(row, pair, image, after);
  assert.deepEqual(row.gate, { dirty: false, busy: false });
  assert.equal(await client.release(row), 1);
  client.checkKey(after.selected, position);
  assert.equal(host.editor.generation, image.generation);
  assert.deepEqual(pair.physical(), after.disk);
  return after;
}

test('registered Save rejects an already resolved Notes answer after a new edit', { timeout: 30000 }, async t => {
  for (const kind of ['bold', 'insert', 'superseded', 'other scene']) {
    await t.test(kind, async st => {
      const pair = await registeredNotePair(st);
      const client = await noteSubscriber(pair, new AsyncLocalStorage());
      const { host, events, command, projectId, sibling, before } = pair;
      const initial = await client.begin();
      assert.equal(await client.release(initial), 1);
      client.checkKey(before.selected, 49);
      const from = events.length;
      await command('cmd.project.save', { ordinarySavePresentationId: randomUUID() });
      const pushes = events.slice(from).filter(e => e.channel === 'set-dirty');
      assert.equal(pushes.length, 1);
      const saved = client.image();
      const held = await client.begin(pushes[0].payload);
      expectNoteReply(held, pair, saved, before);
      assert.deepEqual(held.gate, { dirty: false, busy: false });
      assert.deepEqual(pair.physical(), before.disk);
      if (kind === 'other scene') {
        await command('cmd.project.document.open', { projectId, nodeId: sibling });
        assert.equal(host.editor.documentId, sibling);
        client.context.currentDocumentId = host.editor.documentId;
        assert.equal(await client.release(held), 0);
        return;
      }
      const edited = await client.edit(kind === 'insert' ? 'insert' : 'bold');
      const position = kind === 'insert' ? 82 : 49;
      client.checkKey(before.selected, position);
      const mapped = client.widgets();
      assert.equal(client.context.manuscriptProjectionRequest, held.request);
      assert.equal(edited.generation, held.generation + 1);
      const newer = kind === 'superseded' ? await client.begin() : null;
      const count = await client.release(held);
      st.diagnostic(JSON.stringify({ kind, priorGeneration: held.generation, generation: edited.generation,
        sameText: saved.plainText === edited.plainText, request: held.request, latest: client.context.manuscriptProjectionRequest,
        mapped: mapped.length, dispatched: count, remaining: client.widgets().length }));
      assert.equal(count, 0, 'obsolete Notes reply dispatched a reference transaction');
      assert.deepEqual(client.widgets(), mapped);
      assert.deepEqual(pair.physical(), before.disk);
      if (newer) {
        assert.deepEqual(newer.gate, { dirty: true, busy: false });
        assert.equal(newer.result.manuscriptAuthoring.reason, 'COMMENT_SAVE_SCENE_FIRST');
        assert.equal(await client.release(newer), 1);
        assert.deepEqual(client.widgets(), []);
      }
      await currentSave(pair, client, position);
    });
  }
});

async function concurrentNoteSaves(t, capture, order, finishAt) {
  const pair = await registeredNotePair(t);
  const { host, scenePath, manifestPath, events, documentId, projectId, notesPath } = pair;
  const actor = new AsyncLocalStorage(), client = await noteSubscriber(pair, actor);
  const initial = await client.begin();
  assert.equal(await client.release(initial), 1);
  client.checkKey(pair.before.selected, 49);
  const image = await client.edit('insert');
  client.checkKey(pair.before.selected, 82);
  const priorQueries = client.queries.length;
  const contents = host.window.webContents, send = contents.send;
  const settings = path.join(host.root, 'userData', 'settings.json');
  const marker = commitPathFor(scenePath), wal = journalPathFor(manifestPath);
  const tracks = new Map(), pending = new Map(), writes = [], pushes = [], queue = [];
  const first = backupBarrier(), outstanding = host.main.runOnDiskQueueForTest(first.pause);
  await first.arrived;
  const rename = fs.promises.rename;
  const hook = t.mock.method(fs.promises, 'rename', async function (from, to, ...args) {
    const record = actor.getStore();
    if (to === settings && record?.settings) await record.settings.pause();
    const result = await rename.call(this, from, to, ...args);
    if ([scenePath, notesPath, marker, wal].includes(to)) writes.push({ to, record, ...readPhysical(to) });
    return result;
  });
  contents.send = function (channel, payload) {
    if (channel === 'editor:snapshot-request') {
      const row = actor.getStore();
      assert.equal(row.request, undefined);
      assert.ok(payload.requestId && !pending.has(payload.requestId));
      assert.equal(Object.hasOwn(payload, 'ordinarySaveAttempt'), row.kind === 'ordinary');
      row.request = structuredClone(payload);
      row.image = structuredClone(client.image());
      pending.set(payload.requestId, row);
      row.captured.resolve();
      return;
    }
    if (channel === 'set-dirty' && payload?.ack) {
      pushes.push({ record: actor.getStore(), value: structuredClone(payload), ack: payload.ack });
    }
    return send.call(this, channel, payload);
  };
  host.main.observeSaveReceipt = (receiver, ack, receipt) => {
    const row = actor.getStore();
    if (row?.captured && ack) row.receipts.push({ receiver, ack, receipt });
  };
  const names = { O: 'ordinary', A: 'auto' };
  const launch = async key => {
    const record = { kind: names[key], captured: Promise.withResolvers(), receipts: [], settings: backupBarrier() };
    tracks.set(key, record);
    record.done = actor.run(record, () => key === 'A' ? client.auto()
      : pair.invoke('cmd.project.save', { ordinarySavePresentationId: randomUUID() }));
    await Promise.race([record.captured.promise, record.done.then(() => assert.fail('missing dirty snapshot'))]);
    assert.deepEqual(record.image, image);
  };
  function deliver(requestId) {
    const record = pending.get(requestId);
    assert.ok(record, 'unbound or repeated response');
    pending.delete(requestId);
    host.listeners.get('editor:snapshot-response')(host.event(), { requestId, snapshot: record.image });
  }
  async function enqueue(record) {
    const before = host.main.diskQueueForTest();
    deliver(record.request.requestId);
    const deadline = Date.now() + 2000;
    while (host.main.diskQueueForTest() === before) {
      assert.ok(Date.now() < deadline, 'snapshot not queued');
      await new Promise(resolve => setImmediate(resolve));
    }
    queue.push(record);
  }
  const start = events.length;
  try {
    for (const key of capture) await launch(key);
    const [one, two] = [...order].map(k => tracks.get(k));
    assert.equal(pending.size, 2);
    assert.throws(() => deliver('unbound'), /unbound/);
    await enqueue(one);
    assert.throws(() => deliver(one.request.requestId), /repeated/);
    assert.equal(writes.length, 0);
    first.release();
    await Promise.race([one.settings.arrived, one.done.then(() => assert.fail('first settings not queued'))]);
    // Ordinary settings precede its push. Auto settings follow it.
    assert.equal(pushes.length, one.kind === 'auto' ? 1 : 0);
    const firstDisk = pair.physical();
    await enqueue(two);
    assert.equal(pending.size, 0);
    assert.deepEqual(queue, [one, two]);
    one.settings.release();
    assert.ok((await one.done).ok);
    await Promise.race([two.settings.arrived, two.done.then(() => assert.fail('second settings not queued'))]);
    assert.equal(pushes.length, two.kind === 'auto' ? 2 : 1);
    const finish = async () => {
      two.settings.release();
      assert.ok((await two.done).ok);
      await host.main.diskQueueForTest();
    };
    if (finishAt === 'before query') await finish();
    const verified = await pair.verify(image, 82);
    assert.deepEqual(verified.disk, firstDisk);
    for (const target of [wal, scenePath, notesPath, marker]) {
      const selected = writes.filter(w => w.to === target);
      assert.equal(selected.length, 1);
      assert.equal(selected[0].record, one);
      if (target !== wal) assert.deepEqual(selected[0].bytes, readPhysical(target).bytes);
    }
    assert.equal(pushes.length, 2);
    for (const [i, record] of queue.entries()) {
      const push = pushes[i];
      assert.equal(record.receipts.length, 1);
      const [{ receiver, ack, receipt }] = record.receipts;
      assert.equal(receiver, contents);
      assert.equal(push.record, record);
      assert.equal(push.ack, ack);
      assert.deepEqual([push.value.state, ack.kind, ack.savedGeneration, ack.latestEditGeneration],
        [false, 'SAVED', image.generation, image.generation]);
      assert.deepEqual([receipt.success, receipt.projectTransaction, receipt.transactionId, receipt.revision,
        receipt.sceneDigest, receipt.manifestDigest, receipt.idempotent], [true, true, verified.receipt.transactionId,
        image.generation, sha256(image.content), verified.receipt.manifestDigest, i === 1]);
    }
    assert.notEqual(pair.before.selected.contentHash, verified.selected.contentHash);
    const busyFirst = finishAt === 'between queries, busy first';
    const mixed = busyFirst || finishAt === 'between queries, ready first';
    const earlier = await client.begin(pushes[0].value);
    expectNoteReply(earlier, pair, image, verified);
    assert.deepEqual(earlier.gate, { dirty: false, busy: finishAt !== 'before query' });
    client.checkKey(pair.before.selected, 82);
    if (busyFirst) {
      await client.release(earlier);
      // A mapped position alone cannot authenticate the key after a text rebase.
      t.diagnostic(JSON.stringify({ mappedKeyChanged: true, firstDispatch: earlier.applied,
        afterFirst: client.widgets().length, queriesBeforeCompletion: client.queries.length - priorQueries }));
      assert.equal(client.queries.length - priorQueries, 1);
      if (client.widgets().length) client.checkKey(verified.selected, 82);
    }
    if (mixed) await finish();
    const latest = await client.begin(pushes[1].value);
    expectNoteReply(latest, pair, image, verified);
    assert.deepEqual(latest.gate, { dirty: false, busy: !mixed && finishAt !== 'before query' });
    const rows = [earlier, latest];
    assert.equal(latest.request, earlier.request + (busyFirst ? 2 : 1));
    assert.notEqual(latest.correlationId, earlier.correlationId);
    assert.equal(client.queries.length - priorQueries, busyFirst ? 3 : 2);
    if (finishAt === 'before reply') await finish();
    if (!busyFirst) client.checkKey(pair.before.selected, 82);
    assert.equal(await client.release(latest), finishAt === 'before reply' ? 0 : 1);
    if (mixed) client.checkKey(verified.selected, 82);
    if (!busyFirst) assert.equal(await client.release(earlier), 0);
    if (mixed) client.checkKey(verified.selected, 82);
    const atReply = client.widgets().length;
    if (finishAt === 'after reply') await finish();
    const auto = await tracks.get('A').done;
    assert.deepEqual(auto.ack, pushes.find(p => p.record === tracks.get('A')).value.ack);
    const expectedFollowUps = mixed ? Number(busyFirst) : Number(finishAt !== 'before query');
    assert.equal(client.followUps.length, expectedFollowUps);
    for (const row of client.followUps) {
      assert.equal(row.request, (busyFirst ? earlier : latest).request + 1);
      row.result = await Promise.race([row.ready.promise, row.done]);
      expectNoteReply(row, pair, image, verified);
      assert.deepEqual(row.gate, { dirty: false, busy: false });
      assert.equal(await client.release(row), busyFirst ? 0 : 1);
      client.checkKey(verified.selected, 82);
      rows.push(row);
    }
    assert.equal(client.queries.length - priorQueries, 2 + expectedFollowUps);
    const statuses = events.slice(start).filter(row => row.payload?.type === 'ordinary-scene-save');
    assert.equal(statuses.length, 1);
    const outcome = statuses[0].payload;
    assert.deepEqual([outcome.attempt, outcome.outcome, outcome.projectId, outcome.documentId, outcome.generation],
      [tracks.get('O').request.ordinarySaveAttempt, 'saved', projectId, documentId, image.generation]);
    assert.deepEqual(await pair.verify(image, 82), verified);
    assert.equal(client.context.localDirty, false);
    assert.equal(client.context.localEditGeneration, image.generation);
    t.diagnostic(JSON.stringify({ capture, order, finishAt, pushes: pushes.length, reused: two.receipts[0].receipt.idempotent,
      generation: image.generation, markerWrites: writes.filter(x => x.to === marker).length,
      queries: rows.map(r => [r.request, r.gate, r.result.manuscriptAuthoring.reason ?? 'available', r.applied]),
      atReply, afterSignal: client.widgets().length }));
    client.checkKey(verified.selected, 82);
  } finally {
    first.release();
    for (const record of tracks.values()) record.settings.release();
    await Promise.allSettled([outstanding, ...Array.from(tracks.values(), r => r.done)]);
    hook.mock.restore();
    contents.send = send;
  }
}

test('registered Notes distinguish Save and AutoSave publication from their acknowledgements', { timeout: 45000 }, async t => {
  await t.test('clean AutoSave returns a receipt without another push', async st => {
    const pair = await registeredNotePair(st);
    const client = await noteSubscriber(pair, new AsyncLocalStorage());
    const next = await client.edit('insert');
    const written = await currentSave(pair, client, 82);
    const from = pair.events.length;
    const auto = await client.auto();
    assert.deepEqual([auto.ok, auto.ack.kind, auto.ack.savedGeneration], [true, 'SAVED', next.generation]);
    assert.equal(pair.events.slice(from).filter(r => ['editor:snapshot-request', 'set-dirty'].includes(r.channel)).length, 0);
    assert.equal(client.queries.length, 1);
    assert.deepEqual(pair.physical(), written.disk);
  });
  for (const [capture, order, finishAt = 'before query'] of [
    ['OA', 'OA'], ['OA', 'AO'], ['AO', 'OA'], ['AO', 'AO'],
    ['OA', 'OA', 'after reply'], ['OA', 'OA', 'before reply'],
    ['OA', 'OA', 'between queries, busy first'], ['OA', 'OA', 'between queries, ready first'],
  ]) {
    await t.test('capture ' + capture + ', queue ' + order + ', finish AutoSave ' + finishAt,
      st => concurrentNoteSaves(st, capture, order, finishAt));
  }
});
