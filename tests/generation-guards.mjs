import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { getMessageWriteCoordinator } from '../core/messageWriteCoordinator.js';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
let ctx, events, saves;
globalThis.SillyTavern = { getContext: () => ctx };
const { createBackendController } = await import('../core/backend-controller.js');
const controller = createBackendController('response-linter');
const settings = { enabled: true, autoFix: true, defaultAutoFixAction: 'apply', removeLeakedReasoning: true };
const raw = '<think>example</think><content>text</content>';
const clean = '<content>text</content>';
const reply = () => ({ mes: raw, swipe_id: 0, swipes: [raw, raw], extra: {} });

beforeEach(() => {
  events = new EventEmitter();
  events.makeFirst = (name, fn) => events.off(name, fn).prependListener(name, fn);
  events.makeLast = (name, fn) => events.off(name, fn).on(name, fn);
  const types = ('GENERATION_STARTED GENERATION_STOPPED GENERATION_ENDED STREAM_TOKEN_RECEIVED ' +
    'MESSAGE_RECEIVED MESSAGE_EDITED MESSAGE_UPDATED CHARACTER_MESSAGE_RENDERED MESSAGE_SWIPED CHAT_CHANGED').split(' ');
  saves = 0;
  ctx = { chat: [], chatId: 'initial', eventSource: events, eventTypes: Object.fromEntries(types.map(n => [n, n])),
    saveChat: async () => { saves++; }, updateMessageBlock: async () => {} };
  controller.cleanup();
  controller.updateSettings(settings);
});

async function lateReceipt() {
  events.emit('MESSAGE_RECEIVED', 0, 'normal');
  events.emit('GENERATION_ENDED', 1);
  events.emit('CHARACTER_MESSAGE_RENDERED', 0);
  events.emit('MESSAGE_UPDATED', 0);
  await nextTurn();
  assert.equal(ctx.chat[0].mes, raw);
  assert.deepEqual(ctx.chat[0].swipes, [raw, raw]);
  assert.equal(saves, 0);
  assert.equal(controller.canUndoFix('0'), false);
}

for (const action of ['chat', 'swipe']) {
  test('late final events after a ' + action + ' change leave the new target alone and allow the next turn', async () => {
    events.emit('GENERATION_STARTED', 'normal');
    ctx.chat.push(reply());
    if (action === 'chat') {
      ctx.chat = [reply()];
      ctx.chatId = 'different';
      events.emit('CHAT_CHANGED');
    } else {
      ctx.chat[0].swipe_id = 1;
      events.emit('MESSAGE_SWIPED', 0);
    }
    await lateReceipt();
    events.emit('GENERATION_STARTED', 'normal');
    ctx.chat.push(reply());
    events.emit('MESSAGE_RECEIVED', 1, 'normal');
    events.emit('GENERATION_ENDED', 2);
    await nextTurn();
    assert.equal(ctx.chat[1].mes, clean);
    assert.equal(ctx.chat[0].mes, raw);
    assert.equal(saves, 0, 'TT saves the new reply');
  });
}

for (const action of ['stop', 'abort', 'edit']) {
  test(action + ' before receipt prevents both direct and late automatic writes', async () => {
    const abort = new AbortController();
    events.emit('GENERATION_STARTED', 'normal', { signal: abort.signal });
    ctx.chat.push({ ...reply(), mes: 'partial text' });
    if (action === 'stop') events.emit('GENERATION_STOPPED');
    if (action === 'abort') abort.abort();
    ctx.chat[0].mes = raw;
    if (action === 'edit') events.emit('MESSAGE_EDITED', 0);
    await lateReceipt();
    assert.equal((await controller.triggerManualFix('0')).success, true);
    assert.equal(ctx.chat[0].mes, clean);
    assert.equal(saves, 1);
  });
}

for (const change of ['selection', 'swipes', 'message']) {
  test('switch after a filtered final frame must not transfer its undo history: ' + change, async () => {
    events.emit('GENERATION_STARTED', 'normal');
    const message = reply();
    message.swipes[1] = clean;
    ctx.chat.push(message);
    const stream = ctx.streamingProcessor = {
      type: 'normal', messageId: 0, isFinished: false, abortController: new AbortController(),
      onProgressStreaming(index, text) { message.mes = message.swipes[0] = text; },
    };
    events.emit('STREAM_TOKEN_RECEIVED', raw);
    stream.isFinished = true;
    stream.onProgressStreaming(0, raw, true);
    assert.equal(message.mes, clean);
    if (change === 'selection') message.swipe_id = 1;
    if (change === 'swipes') message.swipes = [...message.swipes];
    if (change === 'message') ctx.chat[0] = reply();
    events.emit('GENERATION_ENDED', 1);
    events.emit('MESSAGE_RECEIVED', 0, 'normal');
    await nextTurn();
    assert.equal(ctx.chat[0].mes, change === 'message' ? raw : clean);
    assert.equal(controller.canUndoFix('0'), false);
    assert.equal(saves, 0);
  });
}

for (const [index, type] of [[0, 'tool'], [1, 'normal']]) {
  test('an unrelated ' + type + ' receipt at index ' + index + ' cannot authorize a fallback write', async () => {
    events.emit('GENERATION_STARTED', 'normal');
    ctx.chat.push(reply());
    events.emit('MESSAGE_RECEIVED', index, type);
    events.emit('GENERATION_ENDED', 1);
    events.emit('CHARACTER_MESSAGE_RENDERED', 0);
    await nextTurn();
    assert.equal(ctx.chat[0].mes, raw);
    assert.equal(saves, 0);
  });
}

test('a synchronous edit by a later receipt listener does not trigger a second repair on settle', async () => {
  const edited = '<think>user example</think><content>subsequent text</content>';
  events.on('MESSAGE_RECEIVED', () => {
    assert.equal(ctx.chat[0].mes, clean);
    ctx.chat[0].mes = ctx.chat[0].swipes[0] = edited;
  });
  events.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(reply());
  events.emit('MESSAGE_RECEIVED', 0, 'normal');
  events.emit('GENERATION_ENDED', 1);
  events.emit('MESSAGE_UPDATED', 0);
  await nextTurn();
  assert.equal(ctx.chat[0].mes, edited);
  assert.equal(saves, 0);
  assert.equal(controller.canUndoFix('0'), false);
});

test('a timed-out handoff must not enqueue a fallback write after the deadline', async t => {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  t.after(() => { delete globalThis.qqj_v3_public_bridge_v1; });
  const notices = [];
  document.addEventListener('responseLinter.fixWarning', event => notices.push(...event.detail.warnings), { once: true });
  const coordinator = getMessageWriteCoordinator();
  events.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(reply());
  ctx.streamingProcessor = { type: 'normal', messageId: 0, isFinished: true, abortController: new AbortController() };
  const gate = Promise.withResolvers();
  const writer = coordinator.run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  events.emit('GENERATION_ENDED', 1);
  t.mock.timers.tick(120000);
  await nextTurn();
  events.emit('MESSAGE_RECEIVED', 0, 'normal');
  events.emit('CHARACTER_MESSAGE_RENDERED', 0);
  gate.resolve();
  await writer;
  await coordinator.run(ctx.chat, 'check', () => {});
  await nextTurn();
  assert.equal(notices.length, 1);
  assert.equal(saves, 0);
  assert.equal(ctx.chat[0].mes, raw);
  assert.equal(ctx.chat[0].extra.display_text, undefined);
});

test('a preview after migration from display-only cannot repaint a replacement swipe at the end of generation', async () => {
  controller.updateSettings({ ...settings, writeScope: 'display' });
  events.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(reply());
  events.emit('MESSAGE_RECEIVED', 0, 'normal');
  ctx.chat[0].swipe_id = 1;
  events.emit('GENERATION_ENDED', 1);
  events.emit('MESSAGE_UPDATED', 0);
  await nextTurn();
  assert.equal(ctx.chat[0].extra.display_text, undefined);
  assert.equal(saves, 0);
});

test('a render from another chat cannot trigger a write before its CHAT_CHANGED event arrives', async () => {
  events.emit('GENERATION_STARTED', 'normal');
  ctx.chat = [reply()];
  ctx.chatId = 'other';
  events.emit('CHARACTER_MESSAGE_RENDERED', 0);
  await nextTurn();
  events.emit('CHAT_CHANGED');
  assert.equal(ctx.chat[0].mes, raw);
  assert.equal(saves, 0);
});

test('an incompatible shared writer leaves the reply intact and releases the host on ENDED', async t => {
  const key = Symbol.for('st.message-write-coordinator.v1');
  const writer = getMessageWriteCoordinator();
  globalThis[key] = { version: 2 };
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  t.after(() => { globalThis[key] = writer; delete globalThis.qqj_v3_public_bridge_v1; });
  events.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(reply());
  ctx.streamingProcessor = { type: 'normal', messageId: 0, isFinished: true };
  events.emit('GENERATION_ENDED', 1);
  await nextTurn();
  assert.equal(ctx.chat[0].mes, raw);
  assert.equal(saves, 0);
  globalThis[key] = writer;
  delete globalThis.qqj_v3_public_bridge_v1;
  assert.equal((await controller.triggerManualFix('0')).success, true);
  assert.equal(ctx.chat[0].mes, clean);
});

for (const change of ['cleanup', 'change scope', 'enable after start']) {
  test(change + ' during generation cannot apply a new policy to the previous request', async () => {
    if (change === 'enable after start') controller.updateSettings({ ...settings, autoFix: false });
    events.emit('GENERATION_STARTED', 'normal');
    ctx.chat.push(reply());
    if (change === 'cleanup') controller.cleanup();
    else controller.updateSettings({ ...settings, writeScope: 'source' });
    await lateReceipt();
  });
}
