import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { messageModifier } from '../core/message-modifier.js';
import { getMessageWriteCoordinator } from '../core/messageWriteCoordinator.js';
import { BINDING_KEY, syncProfileFeatures, setProfileFlags } from '../core/profile-binding.js';
import { createBlankProfile } from '../core/structure-profiles.js';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
const { BackendController } = await import('../core/backend-controller.js');

const raw = '<think>第一段</think>\r\n<content>甲  \r\n乙</content>\r\n<thinking>第二段</thinking>';
const body = '<content>甲  \r\n乙</content>';
const trimLines = text => text.replace(/[^\S\r\n]+$/gm, '');
const merged = '原生\n\n第一段\n\n第二段';
const turn = () => new Promise(resolve => setImmediate(resolve));

class Host extends EventEmitter {
  makeFirst(type, fn) { this.off(type, fn).prependListener(type, fn); }
  makeLast(type, fn) { this.off(type, fn).on(type, fn); }
  async emit(type, ...args) {
    for (const fn of this.listeners(type)) await fn(...args);
  }
}

async function setup(t, { type = 'normal', render = trimLines, asyncFrame = true, initial = '', boundCleanup } = {}) {
  const events = new Host();
  const types = ('GENERATION_STARTED GENERATION_ENDED GENERATION_STOPPED STREAM_TOKEN_RECEIVED ' +
    'MESSAGE_RECEIVED MESSAGE_UPDATED MESSAGE_EDITED MESSAGE_SWIPED MESSAGE_SENT MESSAGE_DELETED ' +
    'CHAT_CHANGED CHARACTER_MESSAGE_RENDERED').split(' ');
  const saved = [], refreshed = [];
  const extra = { reasoning: '原生', reasoning_type: 'model', reasoning_duration: 44 };
  const other = { extra: { reasoning: '旁页' } };
  const row = { mes: initial, extra, swipes: ['其他', initial], swipe_id: 1,
    swipe_info: [structuredClone(other), { extra: structuredClone(extra) }] };
  const ctx = { chatId: 'qa', chat: [{ is_user: true, mes: '问' }], eventSource: events,
    eventTypes: Object.fromEntries(types.map(n => [n, n])),
    updateMessageBlock() {}, updateReasoningUI(i) { refreshed.push(i); },
    saveChat() { saved.push(structuredClone(row)); } };
  globalThis.SillyTavern = { getContext: () => ctx };
  const controller = new BackendController();
  const settings = { enabled: true, autoFix: true, defaultAutoFixAction: 'apply',
    removeLeakedReasoning: true, repairSdcBoundary: false, repairDetailsOrder: false };
  if (boundCleanup !== undefined) {
    settings.structureProfiles = ['default', 'bound'].map(id => createBlankProfile({ id, name: id }));
    settings.structureProfileId = 'default';
    settings.removeLeakedReasoning = !boundCleanup;
    syncProfileFeatures(settings);
    setProfileFlags(settings, 'bound', { removeLeakedReasoning: boundCleanup });
    ctx.chatMetadata = { [BINDING_KEY]: 'bound' };
    ctx.saveMetadata = () => assert.fail('streaming must never write chat bindings');
  }
  controller.initialize(settings);
  t.after(() => {
    controller.cleanup();
    messageModifier.clearHistory();
    delete globalThis.qqj_v3_public_bridge_v1;
  });
  if (type === 'continue') ctx.chat.push(row);
  await events.emit('GENERATION_STARTED', type);
  if (type !== 'continue') ctx.chat.push(row);
  const stream = ctx.streamingProcessor = {
    messageId: 1, type, isFinished: false, abortController: new AbortController(),
    onProgressStreaming(i, text) {
      const write = () => {
        row.mes = row.swipes[1] = render(text);
        row.swipe_info[1].extra = structuredClone(row.extra);
        return i;
      };
      return asyncFrame ? Promise.resolve().then(write) : write();
    },
  };
  const original = stream.onProgressStreaming;
  await events.emit('STREAM_TOKEN_RECEIVED', raw);
  const frame = (source, final = true) => {
    stream.isFinished = final;
    return stream.onProgressStreaming(1, source, final);
  };
  async function end(first = 'GENERATION_ENDED') {
    const receipt = () => events.emit('MESSAGE_RECEIVED', 1, type);
    if (first === 'MESSAGE_RECEIVED') await receipt();
    await events.emit('GENERATION_ENDED', 2);
    if (first === 'GENERATION_ENDED') await receipt();
    ctx.streamingProcessor = null;
    await turn();
    assert.equal(stream.onProgressStreaming, original);
  }
  function check(text, reason = merged) {
    assert.equal(row.mes, text);
    assert.equal(row.swipes[1], text);
    assert.equal(row.swipes[0], '其他');
    assert.deepEqual(row.swipe_info[0], other);
    assert.deepEqual(row.extra, { reasoning: reason, reasoning_type: 'model', reasoning_duration: 44 });
    assert.deepEqual(row.swipe_info[1].extra, row.extra);
  }
  return { ctx, controller, events, frame, end, check, row, saved, refreshed, stream };
}

for (const boundCleanup of [true, false]) {
  test('stream collection follows the bound switch even when the default is opposite: ' + boundCleanup, async t => {
    const { frame, end, check, controller } = await setup(t, { boundCleanup });
    assert.equal(controller.isRunning, boundCleanup);
    await frame(raw);
    await end();
    if (boundCleanup) check(trimLines(body));
    else check(trimLines(raw), '原生');
  });
}

for (const first of ['GENERATION_ENDED', 'MESSAGE_RECEIVED']) {
  test('line-end cleanup preserves both reasoning blocks through ' + first + ', undo keeps host whitespace', async t => {
    const { frame, row, end, check, controller, saved, refreshed } = await setup(t, { asyncFrame: first === 'GENERATION_ENDED' });
    await frame('<think>暂定</think>\n<content>开始', false);
    assert.equal(row.extra.reasoning, '原生');
    assert.equal(await frame(raw), 1);
    await end(first);
    check(trimLines(body));
    assert.deepEqual(refreshed, [1]);
    assert.equal(saved.length, 0);
    assert.equal(controller.canUndoFix(1), true);
    assert.equal((await controller.undoFix(1)).success, true);
    check(trimLines(raw), '原生');
    assert.equal(saved.length, 1);
  });
}

test('a host regex transform keeps collected reasoning without undoing unrelated prose', async t => {
  const { frame, end, check, controller } = await setup(t, { render: s => s.replace('甲', '改写') });
  await frame(raw);
  await end();
  check(body.replace('甲', '改写'));
  assert.equal(controller.canUndoFix(1), false);
});

test('a reasoning-only continuation still collects when the filtered body is unchanged', async t => {
  const { frame, end, check } = await setup(t, { type: 'continue', initial: trimLines(body) });
  await frame(raw);
  await end();
  check(trimLines(body));
});

for (const stop of ['GENERATION_STOPPED', 'abort', 'no-final']) {
  test('last rendered cumulative frame survives ' + stop + ' without completing or rewriting partial prose', async t => {
    const { events, frame, row, stream, check, controller, saved } = await setup(t);
    await frame('<think>暂定</think>\n正文', false);
    await frame(raw, false);
    assert.equal(row.extra.reasoning, '原生');
    if (stop === 'abort') stream.abortController.abort();
    if (stop === 'no-final') stream.isFinished = true;
    await events.emit(stop === 'GENERATION_STOPPED' ? stop : 'GENERATION_ENDED');
    await turn();
    check(trimLines(body));
    assert.equal(controller.canUndoFix(1), false);
    assert.equal(saved.length, 0);
  });
}

test('a coordinated rewrite keeps collected reasoning but cannot be undone by the linter', async t => {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  const { frame, end, check, ctx, row, controller } = await setup(t);
  let unlock;
  const pending = new Promise(resolve => { unlock = resolve; });
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', async () => {
    await pending;
    row.mes = row.swipes[1] = '改写后的正文';
  });
  await frame(raw);
  const done = end();
  unlock();
  await Promise.all([writer, done]);
  check('改写后的正文');
  assert.equal(controller.canUndoFix(1), false);
});

for (const change of ['swipe', 'chat', 'edit', 'replace', 'different-text']) {
  test('never transfers a filtered frame after ' + change, async t => {
    const { row, events, ctx, frame, end, controller } = await setup(t);
    await frame(raw);
    if (change === 'edit' || change === 'different-text') row.mes = row.swipes[1] = '其他文字';
    if (change === 'edit') await events.emit('MESSAGE_EDITED', 1);
    if (change === 'swipe') { row.swipe_id = 0; await events.emit('MESSAGE_SWIPED', 1); }
    if (change === 'chat') { ctx.chatId = 'another'; await events.emit('CHAT_CHANGED'); }
    if (change === 'replace') ctx.chat[1] = structuredClone(row);
    await end();
    assert.equal(ctx.chat[1].extra.reasoning, '原生');
    assert.equal(row.swipe_info[0].extra.reasoning, '旁页');
    assert.equal(controller.canUndoFix(1), false);
  });
}

test('a later unfiltered cumulative frame supersedes a partially filtered frame', async t => {
  const { frame, end, check } = await setup(t);
  await frame(raw, false);
  await frame('最终正文');
  await end();
  check('最终正文', '原生');
});

test('the same host regex output on consecutive renders still belongs to the final frame', async t => {
  const { frame, end, check } = await setup(t, { render: s => s.replace('甲', '改写') });
  await frame(raw.replace('第一段', '暂定'), false);
  await frame(raw);
  await end();
  check(body.replace('甲', '改写'));
});

test('host drops the stream before ENDED and skips RECEIVED', async t => {
  const { frame, end, ctx, check } = await setup(t);
  await frame(raw);
  ctx.streamingProcessor = null;
  await end('no-receipt');
  check(trimLines(body));
});

test('the idle notification can be the only terminal signal', async t => {
  const { frame, ctx, check, events } = await setup(t);
  await events.emit('GENERATION_STOPPED');
  const row = ctx.chat.pop();
  const gate = Promise.withResolvers();
  ctx.waitForGenerationIdle = () => gate.promise;
  await events.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(row);
  await events.emit('STREAM_TOKEN_RECEIVED', raw);
  await frame(raw, false);
  ctx.streamingProcessor = null;
  gate.resolve();
  await turn();
  check(trimLines(body));
});

for (const edit of [false, true]) {
  test('a busy write queue after ENDED rechecks the same candidate, edit=' + edit, async t => {
    const { frame, end, ctx, check, row, saved } = await setup(t);
    const gate = Promise.withResolvers();
    const queue = getMessageWriteCoordinator();
    const writer = queue.run(ctx.chat, 'another', () => gate.promise);
    await frame(raw);
    await end();
    assert.equal(row.extra.reasoning, '原生');
    if (edit) row.mes = row.swipes[1] = '后来手改';
    gate.resolve();
    await writer;
    await queue.run(ctx.chat, 'test', () => {});
    check(edit ? '后来手改' : trimLines(body), edit ? '原生' : merged);
    assert.equal(saved.length, edit ? 0 : 1);
  });
}

test('an unreadable pre-existing reasoning format keeps the source intact', async t => {
  const { frame, end, row } = await setup(t);
  row.extra.reasoning = { opaque: true };
  await frame(raw);
  await end();
  assert.equal(row.mes, trimLines(raw));
  assert.deepEqual(row.extra.reasoning, { opaque: true });
});

test('a host rejecting a manual save in a structured receipt rolls back body and reasoning', async t => {
  const { controller, ctx, events, row } = await setup(t);
  await events.emit('GENERATION_STOPPED');
  ctx.streamingProcessor = null;
  row.mes = row.swipes[1] = raw;
  const before = structuredClone(row);
  for (const rejected of [{ ok: false }, { success: false }]) {
    ctx.saveChat = async () => rejected;
    assert.equal((await controller.triggerManualFix(1)).success, false);
    assert.deepEqual(row, before);
  }
});

test('manual collection isolates aliased swipe metadata and keeps adjacent reasoning on undo', async t => {
  const { controller, ctx, events, row } = await setup(t);
  await events.emit('GENERATION_STOPPED');
  ctx.streamingProcessor = null;
  row.mes = row.swipes[1] = raw;
  row.swipe_info[0].extra = row.swipe_info[1].extra;
  const selected = row.swipe_info[1];
  assert.equal((await controller.triggerManualFix(1)).success, true);
  assert.equal(row.swipe_info[1], selected);
  assert.equal(row.swipe_info[0].extra.reasoning, '原生');
  assert.equal(row.swipe_info[1].extra.reasoning, merged);
  assert.equal((await controller.undoFix(1)).success, true);
  assert.equal(row.swipe_info[0].extra.reasoning, '原生');
  assert.equal(row.swipe_info[1].extra.reasoning, '原生');
});

test('manual collection never replaces the selected candidate with another page', async t => {
  const { controller, ctx, events, row, saved } = await setup(t);
  await events.emit('GENERATION_STOPPED');
  ctx.streamingProcessor = null;
  row.mes = row.swipes[0] = raw;
  row.swipes[1] = '还在切换';
  const before = structuredClone(row);
  assert.equal((await controller.triggerManualFix(1)).success, false);
  assert.deepEqual(row, before);
  assert.equal(saved.length, 0);
});

test('a failed renderer cannot contribute reasoning from a rejected continuation', async t => {
  const { frame, end, check } = await setup(t, { type: 'continue', initial: body,
    render() { throw new Error('rejected render'); } });
  await assert.rejects(frame(raw), /rejected render/);
  await end();
  check(body, '原生');
});

test('a different processor at the same index cannot claim the last filtered frame', async t => {
  const { frame, end, ctx, check } = await setup(t);
  await frame(raw);
  ctx.streamingProcessor = { ...ctx.streamingProcessor };
  await end();
  check(trimLines(body), '原生');
});

test('deduplicate the native final reasoning and repeated terminal events', async t => {
  const { row, frame, events, end, check, refreshed } = await setup(t);
  await frame(raw);
  row.extra.reasoning += '\n\n第一段';
  row.swipe_info[1].extra = structuredClone(row.extra);
  await end();
  await events.emit('GENERATION_ENDED', 2);
  await events.emit('MESSAGE_RECEIVED', 1, 'normal');
  await events.emit('CHARACTER_MESSAGE_RENDERED', 1);
  await turn();
  check(trimLines(body));
  assert.deepEqual(refreshed, [1]);
});
