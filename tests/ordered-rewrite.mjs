import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { getMessageWriteCoordinator } from '../core/messageWriteCoordinator.js';
import { messageModifier } from '../core/message-modifier.js';
import { ensureRepairLifecycle } from '../core/repair-lifecycle.js';
import { migrateWriteScope } from '../core/settings-bootstrap.js';
import { detectReplyLayout, layoutOrder } from '../core/tag-layout.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
import { getDiagnostics } from '../core/diagnostics.js';

const raw = '<think>private</think><content>Very good.</content>';
const clean = '<content>Very good.</content>';
const mapped = '<content>Excellent.</content>';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// TT awaits each listener, but its streaming caller does not await ENDED.
class HostEvents extends EventEmitter {
  makeFirst(name, fn) { this.off(name, fn).prependListener(name, fn); }
  makeLast(name, fn) { this.off(name, fn).on(name, fn); }
  async emit(name, ...args) {
    for (const fn of this.listeners(name)) await fn(...args);
  }
}

function fixture(options = {}) {
  globalThis.window = globalThis;
  globalThis.document = new EventTarget();
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }) };
  const settings = { enabled: true, autoFix: true, defaultAutoFixAction: 'apply', writeScope: 'auto',
    removeLeakedReasoning: true, ...options };
  migrateWriteScope(settings);
  const events = new HostEvents();
  const eventTypes = Object.fromEntries(('GENERATION_STARTED GENERATION_AFTER_COMMANDS GENERATION_ENDED GENERATION_STOPPED MESSAGE_RECEIVED ' +
    'STREAM_TOKEN_RECEIVED CHAT_CHANGED MESSAGE_SWIPED MESSAGE_EDITED MESSAGE_SENT CHARACTER_MESSAGE_RENDERED')
    .split(' ').map(name => [name, name]));
  const ctx = { eventSource: events, eventTypes, chat: [], chatId: 'current' };
  globalThis.SillyTavern = { getContext: () => ctx };
  messageModifier.clearHistory();
  messageModifier.setEnabled(settings.enabled);
  const reply = { mes: '', is_user: false, swipes: ['', 'other'], swipe_id: 0, extra: { keep: 1 } };
  const frames = [];
  const stream = { type: 'normal', messageId: 0, isFinished: false, abortController: new AbortController(),
    async onProgressStreaming(id, text, last) {
      frames.push([text, last]);
      reply.mes = text;
      if (last) reply.swipes[0] = text;
      return id;
    },
  };
  const start = async (streaming = true) => {
    ensureRepairLifecycle(() => settings);
    await events.emit('GENERATION_STARTED', 'normal', {}, false);
    ctx.chat.push(reply);
    if (streaming) {
      ctx.streamingProcessor = stream;
      await events.emit('STREAM_TOKEN_RECEIVED', raw);
    }
  };
  return { ctx, settings, events, reply, stream, frames, start };
}

for (const streaming of [false, true]) {
  test('direct mode sorts both sets of folds in the actual reply, stream=' + streaming, async () => {
    const fold = (title, body) => '<details><summary>' + title + '</summary>' + body + '</details>';
    const a = fold('心情', '甲'), b = fold('行程', '乙'), c = fold('心情', '丙'), d = fold('行程', '丁');
    const expected = '<content>正文' + b + a + '</content>' + c + d;
    const original = '<content>正文' + a + b + '</content>' + d + c;
    const draft = detectReplyLayout(expected, { previews: true });
    const { foldKeys } = layoutOrder(draft.text, draft.folds);
    const { profile } = validateStructureProfile({ id: 'folds', name: '折叠', layout: draft.text, foldKeys });
    const { events, reply, stream, start } = fixture({ repairDetailsOrder: true, removeLeakedReasoning: false,
      structureProfiles: [profile], structureProfileId: profile.id });
    await start(streaming);
    if (streaming) {
      await stream.onProgressStreaming(0, original, false);
      assert.equal(reply.mes, original);
      stream.isFinished = true;
      await stream.onProgressStreaming(0, original, true);
      await events.emit('GENERATION_ENDED', 1);
    } else reply.mes = reply.swipes[0] = original;
    await events.emit('MESSAGE_RECEIVED', 0, 'normal');
    if (!streaming) await events.emit('GENERATION_ENDED', 1);
    assert.equal(reply.mes, expected);
    assert.deepEqual(reply.swipes, [expected, 'other']);
    assert.deepEqual(reply.extra, { keep: 1 });
    assert.equal(messageModifier.canUndo('0'), true);
  });
}

test('the first closed body and final TT frame are clean before an early rewrite can read them', async () => {
  const { start, stream, frames, events, reply } = fixture({ repairSdcBoundary: true });
  await start();
  const partial = raw.replace('</content>', '');
  await stream.onProgressStreaming(0, partial, false);
  assert.equal(frames[0][0], clean.replace('</content>', ''), 'do not close an unfinished body early');
  assert.equal(await stream.onProgressStreaming(0, raw, false), 0);
  assert.deepEqual(frames[1], [clean, false]);
  stream.isFinished = true;
  await stream.onProgressStreaming(0, raw, true);
  await events.emit('GENERATION_ENDED', 1);
  assert.equal(reply.mes, clean);
  assert.deepEqual(reply.swipes, [clean, 'other']);
  assert.deepEqual(reply.extra, { keep: 1, reasoning: 'private', reasoning_type: 'parsed' });
  assert.equal(messageModifier.canUndo('0'), true);
});

test('an already filtered final frame does not leave a duplicate that hides subsequent edits', async () => {
  const { start, stream, events, reply } = fixture();
  await start();
  stream.isFinished = true;
  await stream.onProgressStreaming(0, raw, true);
  reply.extra.display_text = '\r\n' + clean + ' ';
  reply.swipe_info = [{ extra: { display_text: clean, receipt: 7 } }, { extra: { display_text: 'other' } }];
  await events.emit('GENERATION_ENDED', 1);
  assert.equal(reply.mes, clean);
  assert.deepEqual(reply.extra, { keep: 1, reasoning: 'private', reasoning_type: 'parsed' });
  assert.deepEqual(reply.swipe_info, [
    { extra: { receipt: 7, reasoning: 'private', reasoning_type: 'parsed' } },
    { extra: { display_text: 'other' } },
  ]);
  assert.equal(messageModifier.canUndo('0'), true);
  reply.mes = mapped;
  assert.equal(reply.extra.display_text ?? reply.mes, mapped);
  assert.equal(messageModifier.canUndo('0'), false);
});

test('a raw copy captured just before the last frame cannot hide the repaired body or a later TAG', async () => {
  const { start, stream, events, reply, ctx } = fixture();
  await start();
  const repaints = [];
  ctx.updateMessageBlock = (_, m) => repaints.push(m.extra.display_text ?? m.mes);
  reply.extra.display_text = raw;
  reply.swipe_info = [{ extra: { display_text: raw, receipt: 7 } }, { extra: { display_text: 'other' } }];
  stream.isFinished = true;
  await stream.onProgressStreaming(0, raw, true);
  await events.emit('GENERATION_ENDED', 1);
  await events.emit('MESSAGE_RECEIVED', 0, 'normal');
  assert.deepEqual(repaints, [clean]);
  assert.equal(reply.mes, clean);
  assert.deepEqual(reply.extra, { keep: 1, reasoning: 'private', reasoning_type: 'parsed' });
  assert.deepEqual(reply.swipe_info, [
    { extra: { receipt: 7, reasoning: 'private', reasoning_type: 'parsed' } },
    { extra: { display_text: 'other' } },
  ]);
  assert.ok(messageModifier.canUndo('0'));
  reply.mes += '<bbi_image>sky</bbi_image>';
  assert.equal(reply.extra.display_text ?? reply.mes, reply.mes);
});

for (const streaming of [false, true]) {
  test('automatic repairs preserve an independent translation without using it as the source, stream=' + streaming, async () => {
    const { events, reply, stream, start } = fixture();
    await start(streaming);
    reply.extra.display_text = '单独的译文';
    reply.swipe_info = [{ extra: { display_text: '单独的译文' } }, {}];
    if (streaming) {
      stream.isFinished = true;
      await stream.onProgressStreaming(0, raw, true);
    } else reply.mes = reply.swipes[0] = raw;
    await events.emit('MESSAGE_RECEIVED', 0, 'normal');
    await events.emit('GENERATION_ENDED', 1);
    assert.equal(reply.mes, clean);
    assert.deepEqual(reply.swipes, [clean, 'other']);
    assert.equal(reply.extra.display_text, '单独的译文');
    assert.equal(reply.swipe_info[0].extra.display_text, '单独的译文');
    assert.ok(messageModifier.canUndo('0'));
  });
}

test('streaming request starts before the last frame and both TT final events deliver the mapped result', async () => {
  const { events, start, stream, ctx, reply } = fixture();
  const seen = [];
  const steps = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  await start();
  for (const event of ['MESSAGE_RECEIVED', 'GENERATION_ENDED']) {
    events.on(event, () => seen.push([reply.mes, reply.swipes[0]]));
  }
  await stream.onProgressStreaming(0, raw, false);
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', async () => {
    steps.push('requested');
    assert.equal(reply.mes, clean);
    await pending;
    await pause(20);
    reply.mes = reply.swipes[0] = mapped;
    steps.push('committed');
  });
  steps.push('last frame');
  stream.isFinished = true;
  await stream.onProgressStreaming(0, raw, true);
  const ended = events.emit('GENERATION_ENDED', 1);
  finish();
  await Promise.all([ended, events.emit('MESSAGE_RECEIVED', 0, 'normal'), writer]);
  assert.deepEqual(steps, ['requested', 'last frame', 'committed']);
  assert.deepEqual(seen, [[mapped, mapped], [mapped, mapped]]);
  assert.equal(messageModifier.canUndo('0'), false);
});

test('priority changed at generation start: clean before one scheduled request and hand off its result', async () => {
  const { ctx, events, start, reply } = fixture();
  const prompts = [];
  const reads = [];
  const rewrite = () => getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => {
    prompts.push(reply.mes);
    setTimeout(() => {
      void getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', async () => {
        await pause(25);
        reply.mes = reply.swipes[0] = mapped;
      });
    }, 0);
  });
  events.on('MESSAGE_RECEIVED', () => {});
  events.on('GENERATION_STARTED', () => events.makeFirst('MESSAGE_RECEIVED', rewrite));
  await start(false);
  events.on('MESSAGE_RECEIVED', () => reads.push(reply.swipes[0]));
  reply.mes = reply.swipes[0] = raw;
  await events.emit('MESSAGE_RECEIVED', 0, 'normal');
  await events.emit('GENERATION_ENDED', 1);
  assert.deepEqual(prompts, [clean]);
  assert.deepEqual(reads, [mapped]);
});

for (const action of ['stop', 'navigation', 'swipe', 'edit', 'disable', 'cancel signal']) {
  test('a pending rewrite releases both TT events on ' + action + ' and never cleans a later edit', async () => {
    const { ctx, settings, events, start, stream, reply } = fixture();
    await start();
    let unlock;
    const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite',
      () => new Promise(resolve => { unlock = resolve; }));
    stream.isFinished = true;
    await stream.onProgressStreaming(0, raw, true);
    const wait = Promise.all([events.emit('GENERATION_ENDED', 1), events.emit('MESSAGE_RECEIVED', 0, 'normal')]);
    const edited = '<think>user edit</think><content>Edited.</content>';
    reply.mes = reply.swipes[0] = edited;
    if (action === 'stop') await events.emit('GENERATION_STOPPED');
    if (action === 'navigation') await events.emit('CHAT_CHANGED');
    if (action === 'swipe') await events.emit('MESSAGE_SWIPED', 0);
    if (action === 'edit') await events.emit('MESSAGE_EDITED', 0);
    if (action === 'cancel signal') stream.abortController.abort();
    if (action === 'disable') {
      settings.autoFix = false;
      ensureRepairLifecycle(() => settings);
    }
    const released = await Promise.race([wait.then(() => true), pause(60).then(() => false)]);
    unlock();
    await Promise.all([wait, writer]);
    await pause(5);
    assert.equal(released, true, 'TT must not wait for a cancelled turn');
    assert.equal(reply.mes, edited);
    assert.deepEqual(reply.swipes, [edited, 'other']);
  });
}

for (const [name, option] of Object.entries({
  disabled: { enabled: false }, manual: { autoFix: false },
  preview: { defaultAutoFixAction: 'preview' }, display: { writeScope: 'display' },
})) {
  test(name + ' does not intercept streaming or change the source supplied to the rewriter', async () => {
    const { start, events, stream, reply } = fixture(option);
    const original = stream.onProgressStreaming;
    await start();
    assert.equal(stream.onProgressStreaming, original);
    await stream.onProgressStreaming(0, raw, false);
    assert.equal(reply.mes, raw);
    stream.isFinished = true;
    await stream.onProgressStreaming(0, raw, true);
    await Promise.all([events.emit('GENERATION_ENDED', 1), events.emit('MESSAGE_RECEIVED', 0, 'normal')]);
    assert.equal(reply.mes, raw);
    assert.deepEqual(reply.swipes, [raw, 'other']);
  });
}

test('a profile-specific closer is stripped in the first complete body and restores the original processor', async () => {
  const id = 'custom';
  const { start, stream, events, reply } = fixture({
    structureProfileId: id, structureProfiles: [{ id, name: id, body: { open: '<content>', close: '</content>' },
      time: { mode: 'sdc' }, reasoning: { blocks: ['konatan_planning~'], tagsOnly: [] } }],
  });
  const original = stream.onProgressStreaming;
  await start();
  const leaked = 'private</konatan_planning~>' + clean;
  await stream.onProgressStreaming(0, leaked, false);
  assert.equal(reply.mes, clean);
  stream.isFinished = true;
  await stream.onProgressStreaming(0, leaked, true);
  assert.equal(stream.onProgressStreaming, original);
  await events.emit('GENERATION_ENDED', 1);
  assert.equal(reply.mes, clean);
});

test('timeout warns once, unblocks both notifications and ignores a late queue callback', async t => {
  const { start, events, stream, reply, ctx } = fixture();
  await start();
  const warnings = [];
  document.addEventListener('responseLinter.fixWarning', e => warnings.push(...e.detail.warnings));
  let unlock;
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite',
    () => new Promise(resolve => { unlock = resolve; }));
  stream.isFinished = true;
  await stream.onProgressStreaming(0, raw, true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const both = Promise.all([events.emit('GENERATION_ENDED', 1), events.emit('MESSAGE_RECEIVED', 0, 'normal')]);
  t.mock.timers.tick(120000);
  await both;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /词汇映射/);
  reply.mes = reply.swipes[0] = raw;
  unlock();
  await writer;
  await getMessageWriteCoordinator().run(ctx.chat, 'test', () => {});
  assert.equal(reply.mes, raw);
});

test('an unrelated listener changing the text without a rewrite lease is not a second repair request', async () => {
  const { events, start, reply } = fixture();
  const edited = '<think>unrelated edit</think>' + mapped;
  events.on('MESSAGE_RECEIVED', () => { reply.mes = reply.swipes[0] = edited; });
  await start(false);
  reply.mes = reply.swipes[0] = raw;
  await events.emit('MESSAGE_RECEIVED', 0, 'normal');
  await events.emit('GENERATION_ENDED', 1);
  assert.equal(reply.mes, edited);
});

for (const priority of ['first', 'last']) {
  test('late writer registered ' + priority + ' on a generation without a new user message', async () => {
    const { ctx, events, reply, settings } = fixture();
    reply.mes = reply.swipes[0] = '<content>';
    ctx.chat.push(reply);
    ensureRepairLifecycle(() => settings);
    const prompts = [];
    let done;
    const complete = new Promise(resolve => { done = resolve; });
    const writer = () => {
      prompts.push(reply.mes);
      setTimeout(() => {
        void getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', async () => {
          await pause(20);
          reply.mes = reply.swipes[0] = mapped;
          done();
        });
      }, 0);
    };
    events.on('GENERATION_STARTED', () => {
      if (priority === 'first') events.makeFirst('MESSAGE_RECEIVED', writer);
      else events.makeLast('MESSAGE_RECEIVED', writer);
    });
    await events.emit('GENERATION_STARTED', 'continue', {}, false);
    await events.emit('GENERATION_AFTER_COMMANDS', 'continue', {}, false);
    reply.mes = reply.swipes[0] = raw;
    await events.emit('MESSAGE_RECEIVED', 0, 'continue');
    const atDelivery = reply.mes;
    await complete;
    await events.emit('GENERATION_ENDED', 1);
    assert.deepEqual(prompts, [clean]);
    assert.equal(atDelivery, mapped);
  });
}

async function completedTurn() {
  const turn = fixture();
  const { start, events, reply } = turn;
  await start(false);
  reply.mes = reply.swipes[0] = raw;
  await events.emit('MESSAGE_RECEIVED', 0, 'normal');
  await events.emit('GENERATION_ENDED', 1);
  assert.equal(reply.mes, clean);
  return turn;
}

test('the next generation lets the previous memory write finish without owning the chat', async () => {
  const { ctx, events, reply } = await completedTurn();
  const seen = [];
  let busy = true;
  globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = target => {
    seen.push([target.chat === ctx.chat, target.message === reply, target.messageId, busy]);
    return busy ? 'writing' : '';
  };
  const next = events.emit('GENERATION_STARTED', 'normal', {}, false);
  await getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => { busy = false; });
  await next;
  assert.deepEqual(seen, [[true, true, 0, true], [true, true, 0, false]]);
  assert.equal(reply.mes, clean);
  await events.emit('GENERATION_STOPPED');
});

const memoryWaits = () => getDiagnostics().records.filter(row => row.event === 'memory.wait');

test('a slow memory writer can finish after the first second without holding up the rest of the three seconds', async t => {
  const { events } = await completedTurn();
  let writing = true;
  globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => writing ? 'busy' : '';
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const next = events.emit('GENERATION_STARTED', 'normal', {}, false);
  let released = false;
  next.then(() => { released = true; });
  t.mock.timers.tick(2600);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, false);
  writing = false;
  t.mock.timers.tick(100);
  await next;
  assert.equal(memoryWaits().at(-1).reason, 'released');
  await events.emit('GENERATION_STOPPED');
});

test('a stuck memory check releases generation at three seconds and never changes the prior message', async t => {
  const { events, reply } = await completedTurn();
  let checks = 0;
  globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => { checks++; return 'busy'; };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const next = events.emit('GENERATION_STARTED', 'normal', {}, false);
  assert.equal(checks, 1);
  let released = false;
  next.then(() => { released = true; });
  t.mock.timers.tick(2999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, false, 'a slow previous commit can still be in progress');
  t.mock.timers.tick(1);
  await next;
  assert.equal(memoryWaits().at(-1).reason, 'limit');
  assert.equal(memoryWaits().at(-1).durationMs, 3000);
  const done = checks;
  t.mock.timers.tick(1000);
  assert.equal(checks, done);
  assert.equal(reply.mes, clean);
  await events.emit('GENERATION_STOPPED');
});

test('a throttled timer resuming past the deadline never queries the memory bridge again', async t => {
  const { events } = await completedTurn();
  let time = 0;
  let checks = 0;
  const bridge = globalThis.qqj_v3_public_bridge_v1;
  bridge.getStudioRewriteBlocker = () => ++checks === 1 ? 'busy' : '';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => time);
  const next = events.emit('GENERATION_STARTED', 'normal', {}, false);
  time = 4200;
  t.mock.timers.tick(25);
  await next;
  assert.equal(checks, 1);
  assert.equal(memoryWaits().at(-1).reason, 'limit');
  await events.emit('GENERATION_STOPPED');
});

test('an abort inside the busy check releases the host once with no new timer', async t => {
  const { events } = await completedTurn();
  const controller = new AbortController();
  let checks = 0;
  globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => {
    if (++checks === 2) controller.abort();
    return 'busy';
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const count = memoryWaits().length;
  const next = events.emit('GENERATION_STARTED', 'normal', { signal: controller.signal }, false);
  t.mock.timers.tick(25);
  await next;
  t.mock.timers.tick(4000);
  assert.equal(checks, 2);
  assert.equal(memoryWaits().length, count + 1);
  assert.equal(memoryWaits().at(-1).reason, 'cancelled');
  await events.emit('GENERATION_STOPPED');
});

for (const action of ['disable', 'navigation', 'abort', 'edit', 'swipe', 'stop']) {
  test('an interrupted memory wait releases the next generation immediately on ' + action, async t => {
    const { events, reply, settings } = await completedTurn();
    const abort = new AbortController();
    let checks = 0;
    globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => { checks++; return 'writing'; };
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const next = events.emit('GENERATION_STARTED', 'normal', { signal: abort.signal }, false);
    assert.equal(checks, 1);
    if (action === 'swipe') await events.emit('MESSAGE_SWIPED', 0);
    if (action === 'stop') await events.emit('GENERATION_STOPPED');
    if (action === 'disable') { settings.autoFix = false; ensureRepairLifecycle(() => settings); }
    if (action === 'navigation') await events.emit('CHAT_CHANGED');
    if (action === 'abort') abort.abort();
    if (action === 'edit') { reply.mes = 'Edited'; await events.emit('MESSAGE_EDITED', 0); }
    await next;
    const count = memoryWaits().length;
    assert.equal(memoryWaits().at(-1).reason, 'cancelled');
    t.mock.timers.tick(3500);
    assert.equal(memoryWaits().length, count);
    assert.equal(checks, 1);
    assert.equal(reply.mes, action === 'edit' ? 'Edited' : clean);
    await events.emit('GENERATION_STOPPED');
  });
}

for (const reason of ['idle', 'no_probe', 'probe_error', 'not_ready', 'disabled', 'no_bridge']) {
  test('memory check immediately reports ' + reason + ' without exposing private text', async t => {
    const { events } = await completedTurn();
    const bridge = globalThis.qqj_v3_public_bridge_v1;
    if (reason === 'no_bridge') delete globalThis.qqj_v3_public_bridge_v1;
    if (reason === 'idle') bridge.getStudioRewriteBlocker = () => '';
    if (reason === 'probe_error') bridge.getStudioRewriteBlocker = () => { throw new Error('private-probe-detail'); };
    if (reason === 'disabled' || reason === 'not_ready') bridge.getStatus = () => ({ status: reason.replace('_', '-') });
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const count = memoryWaits().length;
    await events.emit('GENERATION_STARTED', 'normal', {}, false);
    const rows = memoryWaits();
    assert.equal(rows.length, count + 1);
    assert.equal(rows.at(-1).reason, reason);
    assert.doesNotMatch(JSON.stringify(rows.at(-1)), /private|Very good/);
    await events.emit('GENERATION_STOPPED');
  });
}

for (const reason of ['no_probe', 'not_ready', 'probe_error', 'cancelled']) {
  test('a memory check interrupted by ' + reason + ' is not reported as a completed write', async t => {
    const { events, ctx } = await completedTurn();
    const bridge = globalThis.qqj_v3_public_bridge_v1;
    bridge.getStudioRewriteBlocker = () => 'private-busy-reason';
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const next = events.emit('GENERATION_STARTED', 'normal', {}, false);
    t.mock.timers.tick(1350);
    if (reason === 'no_probe') bridge.getStudioRewriteBlocker = () => undefined;
    if (reason === 'not_ready') bridge.getStatus = () => ({ status: 'not-ready' });
    if (reason === 'probe_error') bridge.getStatus = () => { throw new Error('private-failure'); };
    if (reason === 'cancelled') ctx.chatId = 'another';
    t.mock.timers.tick(100);
    await next;
    const row = memoryWaits().at(-1);
    assert.equal(row.reason, reason);
    assert.doesNotMatch(JSON.stringify(row), /private|Very good/);
    await events.emit('GENERATION_STOPPED');
  });
}

test('no pause for disabled memory, an unavailable bridge or an unrelated previous reply', async t => {
  const { events, ctx, reply } = await completedTurn();
  let reads = 0;
  globalThis.qqj_v3_public_bridge_v1 = {
    getStatus: () => ({ status: 'disabled' }),
    getStudioRewriteBlocker() { reads++; return 'busy'; },
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await events.emit('GENERATION_STARTED', 'normal', {}, false);
  await events.emit('GENERATION_STOPPED');
  globalThis.qqj_v3_public_bridge_v1.getStatus = () => ({ status: 'ready' });
  ctx.chat[0] = { ...reply };
  await events.emit('GENERATION_STARTED', 'normal', {}, false);
  await events.emit('GENERATION_STOPPED');
  assert.equal(reads, 0);
});

test('an immediate rewrite can finish between lease checks, the next turn protects the final candidate', async () => {
  const { events, reply, start } = fixture();
  events.on('MESSAGE_RECEIVED', () => { reply.mes = reply.swipes[0] = mapped; });
  await start(false);
  reply.mes = reply.swipes[0] = raw;
  await events.emit('MESSAGE_RECEIVED', 0, 'normal');
  await events.emit('GENERATION_ENDED', 1);
  const observed = [];
  globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = ({ message }) => {
    observed.push(message.mes);
    return '';
  };
  await events.emit('GENERATION_STARTED', 'normal', {}, false);
  assert.deepEqual(observed, [mapped]);
  await events.emit('GENERATION_STOPPED');
});

for (const mode of ['missing', 'throwing', 'changed chat', 'changed candidate']) {
  test('do not hold up the next turn for a ' + mode + ' memory target', async t => {
    const { ctx, events, reply } = await completedTurn();
    let checks = 0;
    if (mode !== 'missing') globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => {
      checks++;
      if (mode === 'throwing') throw new Error('bridge not ready');
      return 'busy';
    };
    if (mode === 'changed chat') ctx.chatId = 'elsewhere';
    if (mode === 'changed candidate') reply.mes = reply.swipes[0] = 'Edited by user';
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    await events.emit('GENERATION_STARTED', 'normal', {}, false);
    assert.equal(checks, mode === 'throwing' ? 1 : 0);
    await events.emit('GENERATION_STOPPED');
  });
}
