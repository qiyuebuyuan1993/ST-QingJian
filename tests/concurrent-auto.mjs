import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
document.createElement = () => ({ textContent: '', get innerHTML() { return this.textContent; } });
let ctx;
globalThis.SillyTavern = { getContext: () => ctx };
const { createBackendController } = await import('../core/backend-controller.js');
const { messageModifier, MessageModifier } = await import('../core/message-modifier.js');
const { getMessageWriteCoordinator } = await import('../core/messageWriteCoordinator.js');
const controller = createBackendController('response-linter');
const eventNames = ['MESSAGE_RECEIVED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_SWIPED', 'CHARACTER_MESSAGE_RENDERED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED', 'MESSAGE_SENT', 'MESSAGE_DELETED', 'CHAT_CHANGED'];
const source = '<think>secret</think><content>original</content>';
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function setText(message, text) { message.mes = text; message.extra.display_text = text; message.swipes[message.swipe_id] = text; }
async function until(predicate) {
  for (let i = 0; i < 150; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 5)); }
  throw new Error('condition did not become true');
}
beforeEach(async () => {
  const emitter = new EventEmitter();
  emitter.makeFirst = emitter.prependListener;
  let saves = 0;
  const message = { mes: source, is_user: false, extra: { display_text: source, qianqianjie_floor: { id: 'floor' } },
    swipe_id: 0, swipes: [source, 'inactive'], swipe_info: [{ extra: { receipt: 'keep' } }] };
  ctx = { chat: [message], chatId: 'chat', extensionSettings: {},
    chatMetadata: { qianqianjie: { id: 'metadata' } },
    eventSource: emitter, eventTypes: Object.fromEntries(eventNames.map(n => [n, n])),
    updateMessageBlock: async () => {}, saveChat: async () => { saves++; }, get saves() { return saves; } };
  controller.cleanup();
  controller.updateSettings({ enabled: true, autoFix: true, removeLeakedReasoning: true, defaultAutoFixAction: 'apply' });
  await until(() => controller.getStatus().isRunning);
});
afterEach(async () => {
  await until(() => !controller.getFixStatistics().isProcessing);
  controller.updateSettings({ enabled: true, autoFix: false });
});

test('switching from preview to direct apply cannot silently commit a waiting manual request', async () => {
  const manual = { enabled: true, autoFix: false, removeLeakedReasoning: true };
  controller.updateSettings({ ...manual, defaultAutoFixAction: 'preview' });
  const gate = deferred();
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  const pending = controller.triggerManualFix('0');
  controller.updateSettings({ ...manual, defaultAutoFixAction: 'apply' });
  gate.resolve();
  await writer;
  const result = await pending;
  assert.equal(ctx.saves, 0);
  assert.equal(ctx.chat[0].mes, source);
  assert.equal(result.success, false);
  assert.equal(controller.canUndoFix('0'), false);
});

test('automatic plan is computed after the other plugin releases the shared chat lock', async () => {
  const gate = deferred();
  const external = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await until(() => controller.getFixStatistics().isProcessing);
  setText(ctx.chat[0], '<think>new thought</think><content>mapped words</content>');
  gate.resolve(); await external;
  await until(() => ctx.saves === 1);
  assert.equal(ctx.chat[0].mes, '<content>mapped words</content>');
  assert.equal(ctx.chat[0].extra.qianqianjie_floor.id, 'floor');
  assert.deepEqual(ctx.chatMetadata, { qianqianjie: { id: 'metadata' } });
});

for (const interruption of ['next user', 'generation']) {
  test(`queued automatic repair cancels after ${interruption} without changing historical text`, async () => {
    const gate = deferred();
    const external = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
    ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
    await until(() => controller.getFixStatistics().isProcessing);
    if (interruption === 'next user') ctx.chat.push({ is_user: true, mes: 'next turn' });
    else ctx.eventSource.emit('GENERATION_STARTED');
    gate.resolve(); await external;
    await until(() => !controller.getFixStatistics().isProcessing);
    assert.equal(ctx.saves, 0);
    assert.equal(ctx.chat[0].mes, source);
    assert.equal(messageModifier.canUndo('0'), false);
  });
}

test('an external update during rendering is replayed instead of silently marked processed', async () => {
  const entered = deferred(), gate = deferred();
  let render = 0;
  ctx.updateMessageBlock = async () => { if (++render === 1) { entered.resolve(); await gate.promise; } };
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await entered.promise;
  setText(ctx.chat[0], '<think>later thought</think><content>external</content>');
  ctx.eventSource.emit('MESSAGE_UPDATED', 0);
  gate.resolve();
  await until(() => ctx.saves === 1);
  assert.equal(ctx.chat[0].mes, '<content>external</content>');
  assert.equal(messageModifier.getModificationHistory('0').length, 1);
});

test('the next real change immediately after a clean reply is processed', async () => {
  setText(ctx.chat[0], '<content>clean</content>');
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await until(() => !controller.getFixStatistics().isProcessing && controller.getStatus().messageHandler.processedCount > 0);
  setText(ctx.chat[0], '<think>new</think><content>edited</content>');
  ctx.eventSource.emit('MESSAGE_UPDATED', 0);
  await until(() => ctx.saves === 1);
  assert.equal(ctx.chat[0].mes, '<content>edited</content>');
});

test('600 notifications for one candidate waiting on the writer yield one repair and one save', async () => {
  const gate = deferred();
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  for (let i = 0; i < 200; i++) {
    ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
    ctx.eventSource.emit('CHARACTER_MESSAGE_RENDERED', 0);
    ctx.eventSource.emit('MESSAGE_UPDATED', 0);
  }
  await Promise.resolve();
  const waiting = controller.getFixStatistics().queueLength;
  setText(ctx.chat[0], '<think>private</think><content>mapped</content>');
  gate.resolve();
  await writer;
  await until(() => !controller.getFixStatistics().isProcessing);
  assert.equal(waiting, 1);
  assert.equal(ctx.chat[0].mes, '<content>mapped</content>');
  assert.equal(ctx.saves, 1);
  assert.equal(controller.getFixHistory('0').length, 1);
});

test('an explicit user edit while waiting cancels automatic repair, including the following repaint', async () => {
  const gate = deferred();
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  const edited = '<think>example</think><content>user edit</content>';
  setText(ctx.chat[0], edited);
  ctx.eventSource.emit('MESSAGE_EDITED', 0);
  ctx.eventSource.emit('MESSAGE_UPDATED', 0);
  gate.resolve();
  await writer;
  await until(() => !controller.getFixStatistics().isProcessing);
  assert.equal(ctx.saves, 0);
  assert.equal(ctx.chat[0].mes, edited);
  assert.equal(controller.canUndoFix('0'), false);
});

test('manual expected text comparison preserves whitespace changes', async () => {
  const modifier = new MessageModifier(); modifier.setEnabled(true);
  setText(ctx.chat[0], ' original ');
  const result = await modifier.modifyMessage('0', 'replacement', 'manual', false, 'original');
  assert.equal(result.success, false);
  assert.equal(ctx.chat[0].mes, ' original ');
  assert.equal(ctx.saves, 0);
});

test('next user during awaited render keeps already visible text stable and does not claim success', async () => {
  const entered = deferred(), gate = deferred();
  let calls = 0;
  ctx.updateMessageBlock = async () => { if (++calls === 1) { entered.resolve(); await gate.promise; } };
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await entered.promise;
  ctx.chat.push({ is_user: true, mes: 'next user' });
  ctx.chat[0].extra.qqj_v3_recall_receipt = { added: true };
  gate.resolve();
  await until(() => !controller.getFixStatistics().isProcessing);
  assert.equal(ctx.saves, 0);
  assert.equal(ctx.chat[0].mes, '<content>original</content>');
  assert.equal(messageModifier.canUndo('0'), false);
  assert.deepEqual(ctx.chat[0].extra.qqj_v3_recall_receipt, { added: true });
});

test('turning automatic repair off while waiting cancels its queued write', async () => {
  const gate = deferred();
  const external = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await until(() => controller.getFixStatistics().isProcessing);
  controller.updateSettings({ enabled: true, autoFix: false, removeLeakedReasoning: true });
  gate.resolve(); await external;
  await until(() => !controller.getFixStatistics().isProcessing);
  assert.equal(ctx.saves, 0);
  assert.equal(ctx.chat[0].mes, source);
});

test('preview and undo reject a different chat array even if the same message object is reused', async () => {
  const modifier = new MessageModifier(); modifier.setEnabled(true);
  await modifier.modifyMessage('0', 'previewed', 'manual', true);
  ctx.chat = [...ctx.chat];
  assert.equal((await modifier.confirmModification('0', true)).success, false);
  assert.equal(ctx.saves, 0);
  assert.equal((await modifier.modifyMessage('0', 'committed')).success, true);
  ctx.chat = [...ctx.chat];
  assert.equal((await modifier.undoModification('0')).success, false);
  assert.equal(ctx.chat[0].mes, 'committed');
});

test('decorator update after undo does not trigger another automatic write for a custom message id', async () => {
  ctx.chat[0].id = 'custom-ai';
  const updates = [];
  ctx.eventSource.on('MESSAGE_UPDATED', index => updates.push(index));
  const result = await messageModifier.modifyMessage('custom-ai', '<content>original</content>');
  assert.equal(result.success, true);
  assert.equal((await messageModifier.undoModification('custom-ai')).success, true);
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.deepEqual(updates, [0, 0]);
  assert.equal(ctx.saves, 2);
  assert.equal(ctx.chat[0].mes, source);
});

test('a restored manual repair does not cause an automatic retry after a rejected save', async () => {
  let attempts = 0;
  ctx.saveChat = async () => { attempts++; throw new Error('offline'); };
  const result = await messageModifier.modifyMessage('0', '<content>original</content>');
  assert.equal(result.success, false);
  await new Promise(resolve => setTimeout(resolve, 240));
  assert.equal(attempts, 1);
  assert.equal(ctx.chat[0].mes, source);
});

test('a late automatic repair under idle Knots writes the current source and candidate once', async t => {
  const notices = [];
  const onNotice = event => notices.push(...event.detail.warnings);
  document.addEventListener('responseLinter.fixWarning', onNotice);
  t.after(() => document.removeEventListener('responseLinter.fixWarning', onNotice));
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  t.after(() => { delete globalThis.qqj_v3_public_bridge_v1; });
  const events = [];
  ctx.eventSource.on('MESSAGE_UPDATED', index => events.push(index));
  ctx.eventSource.emit('MESSAGE_RECEIVED', 0);
  await until(() => ctx.saves === 1 && events.length === 1);
  await new Promise(resolve => setTimeout(resolve, 235));
  assert.equal(ctx.chat[0].mes, clean);
  assert.deepEqual(ctx.chat[0].swipes, [clean, 'inactive']);
  assert.equal(ctx.chat[0].extra.display_text, undefined);
  assert.deepEqual(ctx.chat[0].extra.qianqianjie_floor, { id: 'floor' });
  assert.deepEqual(events, [0]);
  assert.deepEqual(notices, []);
  assert.equal(ctx.saves, 1);
});

test('manual preview describes the source target and edits only on confirmation with idle Knots', async t => {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  t.after(() => { delete globalThis.qqj_v3_public_bridge_v1; });
  controller.updateSettings({ enabled: true, autoFix: false, removeLeakedReasoning: true, defaultAutoFixAction: 'preview' });
  let detail;
  document.addEventListener('responseLinter.confirmationRequired', event => { detail = event.detail; }, { once: true });
  const pending = await controller.triggerManualFix('0');
  assert.equal(pending.metadata.requiresConfirmation, true);
  assert.equal(detail.target.mode, 'source');
  assert.equal(detail.originalContent, source);
  assert.equal(ctx.saves, 0);
  assert.equal((await controller.confirmFix('0', true, detail.token)).success, true);
  assert.equal(ctx.chat[0].mes, detail.newContent);
  assert.equal(ctx.chat[0].swipes[0], detail.newContent);
  assert.equal(ctx.chat[0].extra.display_text, undefined);
  assert.equal(ctx.saves, 1);
});

const clean = '<content>original</content>';
function expectIncoming(t, override = {}) {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  t.after(() => { delete globalThis.qqj_v3_public_bridge_v1; });
  const reads = [];
  const read = () => {
    const turn = ctx.chat.at(-1);
    reads.push([turn.mes, turn.swipes?.[turn.swipe_id] ?? turn.mes]);
  };
  // Rebind to a host where a memory reader was already registered.
  const host = new EventEmitter();
  host.makeFirst = host.prependListener;
  host.on('MESSAGE_RECEIVED', read);
  host.on('GENERATION_ENDED', read);
  ctx.eventSource = host;
  controller.updateSettings({ enabled: true, autoFix: true, removeLeakedReasoning: true,
    defaultAutoFixAction: 'apply', writeScope: 'auto', ...override });
  return { reads, emit: host.emit.bind(host) };
}

test('new reply is repaired before the first memory read and remains undoable after TT fills swipe metadata', async t => {
  const { reads, emit } = expectIncoming(t);
  emit('GENERATION_STARTED', 'normal');
  ctx.chat.push({ is_user: true, mes: 'request' });
  emit('MESSAGE_SENT', 1);
  const reply = { mes: source, extra: { keep: true } };
  ctx.chat.push(reply);
  emit('MESSAGE_RECEIVED', 2, 'normal');
  assert.deepEqual(reply, {
    mes: clean,
    extra: { keep: true, reasoning: 'secret', reasoning_type: 'parsed' },
    swipe_id: 0,
    swipes: [clean],
  });
  reply.swipes[reply.swipe_id] = reply.mes;
  reply.swipe_info = [{ extra: { ...reply.extra } }];
  emit('GENERATION_ENDED', 3);
  assert.deepEqual(reads, [[clean, clean], [clean, clean]]);
  assert.equal(messageModifier.canUndo('2'), true);
  assert.equal(ctx.saves, 0);
  assert.equal((await messageModifier.undoModification('2')).success, true);
  assert.equal(reply.mes, source);
  assert.deepEqual(reply.swipes, [source]);
  assert.deepEqual(reply.extra, { keep: true });
  assert.deepEqual(reply.swipe_info[0].extra, { keep: true });
});

test('streaming ENDED without await is early enough for both consumers and repaints exactly once', async t => {
  const { reads, emit } = expectIncoming(t);
  const updates = [];
  ctx.updateMessageBlock = (index, reply) => updates.push([index, reply.mes]);
  emit('GENERATION_STARTED', 'normal');
  const reply = { mes: source, swipe_id: 0, swipes: [source], extra: { display_text: source } };
  ctx.chat.push(reply);
  ctx.streamingProcessor = { isFinished: true, messageId: 1, type: 'normal' };
  emit('GENERATION_ENDED', 2);
  emit('MESSAGE_RECEIVED', 1, 'normal');
  assert.equal(Object.hasOwn(reply.extra, 'display_text'), false);
  assert.equal(reply.extra.display_text ?? reply.mes, clean);
  assert.deepEqual(reads, [[clean, clean], [clean, clean]]);
  assert.deepEqual(updates, [[1, clean]]);
  assert.equal(messageModifier.getModificationHistory('1').length, 1);
  assert.equal(ctx.saves, 0);
});

for (const type of ['swipe', 'continue', 'regenerate']) {
  test('incoming ' + type + ' leaves alternate candidates and metadata intact', async t => {
    const { reads, emit } = expectIncoming(t);
    const reply = ctx.chat[0];
    reply.mes = 'previous';
    if (type === 'swipe') reply.swipe_id = 2;
    emit('GENERATION_STARTED', type);
    if (type === 'regenerate') {
      ctx.chat.pop(); emit('MESSAGE_DELETED', 0);
      ctx.chat.push({ mes: source });
    } else {
      reply.mes = source;
      if (type === 'swipe') reply.swipes.length++;
    }
    emit('MESSAGE_RECEIVED', 0, type === 'continue' ? 'appendFinal' : type);
    emit('GENERATION_ENDED', 1);
    assert.deepEqual(reads, [[clean, clean], [clean, clean]]);
    assert.equal(reply.swipes[1], 'inactive');
    assert.equal(reply.swipe_info[0].extra.receipt, 'keep');
  });
}

for (const [label, options] of Object.entries({
  preview: { defaultAutoFixAction: 'preview' }, display: { writeScope: 'display' }, manual: { autoFix: false },
  disabled: { enabled: false }, 'no rules': { removeLeakedReasoning: false },
})) {
  test('incoming protects user choice: ' + label, async t => {
    const { reads, emit } = expectIncoming(t, options);
    emit('GENERATION_STARTED', 'normal');
    ctx.chat.push({ mes: source });
    emit('MESSAGE_RECEIVED', 1, 'normal');
    emit('GENERATION_ENDED', 2);
    assert.deepEqual(reads, [[source, source], [source, source]]);
  });
}

for (const busy of [false, true]) {
  test('a missed receipt retries once after the shared writer, Knots busy: ' + busy, async t => {
    const { emit } = expectIncoming(t);
    const notices = [];
    const onNotice = event => notices.push(...event.detail.warnings);
    document.addEventListener('responseLinter.fixWarning', onNotice);
    t.after(() => document.removeEventListener('responseLinter.fixWarning', onNotice));
    globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => busy ? 'busy' : '';
    emit('GENERATION_STARTED', 'normal');
    const reply = { mes: source, swipe_id: 0, swipes: [source, 'other'] };
    ctx.chat.push(reply);
    const gate = deferred();
    const external = getMessageWriteCoordinator().run(ctx.chat, 'veridis-save', () => gate.promise);
    emit('MESSAGE_RECEIVED', 1, 'normal');
    emit('GENERATION_ENDED', 2);
    assert.equal(reply.mes, source);
    gate.resolve();
    await external;
    await until(() => busy ? notices.length : ctx.saves === 1);
    assert.equal(reply.mes, busy ? source : clean);
    assert.deepEqual(reply.swipes, [reply.mes, 'other']);
    assert.equal(reply.extra?.display_text, undefined);
    assert.equal(ctx.saves, busy ? 0 : 1);
    assert.equal(notices.length, busy ? 1 : 0);
    if (busy) assert.match(notices[0], /千千结.*原文未改/);
    assert.equal(ctx.chat[0].mes, source);
  });
}

for (const variant of ['partial','stopped','wrong chat','old event','aborted','wrong stream','system','tool']) {
  test('a missed pre-index window never queues a delayed incoming write: ' + variant, async t => {
    const { emit } = expectIncoming(t);
    emit('GENERATION_STARTED', 'normal');
    const reply = { mes: source, is_system: variant === 'system' };
    ctx.chat.push(reply);
    if (variant === 'wrong chat') ctx.chatId = 'different';
    if (['partial','stopped','wrong stream','aborted'].includes(variant)) {
      ctx.streamingProcessor = { messageId: variant === 'wrong stream' ? 0 : 1, isFinished: variant !== 'partial',
        isStopped: variant === 'stopped', abortController: { signal: { aborted: variant === 'aborted' } } };
    }
    emit('MESSAGE_RECEIVED', variant === 'old event' ? 0 : 1, variant === 'tool' ? 'tool' : 'normal');
    emit('GENERATION_ENDED', 2);
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(reply.mes, source);
    assert.equal(ctx.chat[0].mes, source);
  });
}
