import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { getMessageWriteCoordinator } from '../core/messageWriteCoordinator.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
import { deferForRewrite } from '../core/tuiqiao.js';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
const { BackendController } = await import('../core/backend-controller.js');
const stateKey = Symbol.for('st.tuiqiao.job-state.v1');
const original = '<content>初稿</content>';
const rewritten = '<content>改写</content>';
const a = '<status>天气</status>', b = '<details><summary>行程</summary>进山</details>';
const raw = original + b + a;
const { profile } = validateStructureProfile({ id: 'demo', name: 'demo',
  layout: '<content></content><status></status><details><summary></summary></details>' });
const flush = () => new Promise(resolve => setImmediate(resolve));

class Events extends EventEmitter {
  makeFirst(n, fn) { this.off(n, fn).prependListener(n, fn); }
  makeLast(n, fn) { this.off(n, fn).on(n, fn); }
  async emit(n, ...args) {
    for (const fn of this.listeners(n)) await fn(...args);
  }
}

function fixture(t, mode = 'apply') {
  const saved = [], warnings = [], previews = [];
  const listen = (name, fn) => {
    document.addEventListener(name, fn);
    t.after(() => document.removeEventListener(name, fn));
  };
  listen('responseLinter.confirmationRequired', e => previews.push(e.detail));
  listen('responseLinter.fixWarning', e => warnings.push(...e.detail.warnings));
  const names = 'GENERATION_STARTED GENERATION_ENDED GENERATION_STOPPED MESSAGE_SENT MESSAGE_RECEIVED MESSAGE_EDITED MESSAGE_UPDATED CHAT_CHANGED CHARACTER_MESSAGE_RENDERED MESSAGE_SWIPED MESSAGE_DELETED';
  const events = new Events();
  const row = { is_user: false, mes: raw, swipe_id: 0, swipes: [raw, '另一页'], extra: {} };
  const ctx = { eventSource: events, eventTypes: Object.fromEntries(names.split(' ').map(n => [n, n])),
    chat: [], chatId: 'demo', updateMessageBlock() {}, async saveChat() { saved.push(row.mes); } };
  globalThis.SillyTavern = { getContext: () => ctx };
  const probe = Promise.withResolvers();
  let job = { roundId: 1, done: probe.promise };
  globalThis[stateKey] = { apiVersion: 1, probe: query => {
    assert.deepEqual(query, { chatId: 'demo', messageIndex: 0, swipeId: 0 });
    return job;
  } };
  const bc = new BackendController('fixture');
  bc.initialize({ enabled: true, autoFix: true, defaultAutoFixAction: mode, repairDetailsOrder: true,
    structureProfiles: [profile], structureProfileId: profile.id });
  t.after(() => {
    bc.cleanup();
    delete globalThis[stateKey];
    delete globalThis.qqj_v3_public_bridge_v1;
  });
  const emit = events.emit.bind(events);
  const start = async () => {
    await emit('GENERATION_STARTED', 'normal', {}, false);
    ctx.chat.push(row);
    await emit('MESSAGE_RECEIVED', 0, 'normal');
    assert.equal(row.mes, raw);
    await emit('GENERATION_ENDED', 1);
    await emit('CHARACTER_MESSAGE_RENDERED', 0);
    await flush();
    assert.equal(previews.length, 0);
    assert.equal(saved.length, 0);
    assert.equal(getMessageWriteCoordinator().isOwner(ctx.chat, 'response-linter'), false);
  };
  const change = text => { row.mes = row.swipes[0] = text; };
  const finish = async status => { job = null; probe.resolve(status); await flush(); };
  return { start, ctx, bc, emit, row, saved, previews, warnings, change, finish, probe };
}

for (const action of ['apply', 'preview']) {
  test(action + ' reads the saved rewrite exactly once, even across repeated renders', async t => {
    const f = fixture(t, action);
    await f.start();
    assert.match((await f.bc.triggerManualFix('0')).reason, /推敲/);
    f.change(rewritten + b + a);
    await f.emit('MESSAGE_UPDATED', 0);
    assert.equal(f.previews.length, 0);
    await f.finish('saved');
    if (action === 'preview') {
      assert.equal(f.saved.length, 0);
      assert.equal(f.previews[0].originalContent, rewritten + b + a);
      assert.ok((await f.bc.confirmFix('0', true, f.previews[0].token)).success);
    }
    await f.emit('CHARACTER_MESSAGE_RENDERED', 0);
    await flush();
    assert.deepEqual(f.saved, [rewritten + a + b]);
    assert.deepEqual(f.row.swipes, [f.saved[0], '另一页']);
    assert.equal(f.previews.length, action === 'preview' ? 1 : 0);
    assert.ok((await f.bc.undoFix('0')).success);
    assert.equal(f.row.mes, rewritten + b + a);
  });
}

test('a verified attachment can join the same rewrite without losing the order', async t => {
  const f = fixture(t);
  await f.start();
  const body = '<content>改写<picture><size>长</size></picture></content>';
  f.change(body + b + a);
  await f.emit('MESSAGE_EDITED', 0);
  await f.emit('MESSAGE_UPDATED', 0);
  assert.deepEqual(f.saved, []);
  await f.finish('saved');
  assert.deepEqual(f.saved, [body + a + b]);
});

for (const reason of ['not_written', 'changed', 'unknown', 'cancelled', 'replaced', 'rejected']) {
  test('receipt ' + reason + ' only permits a known unchanged draft', async t => {
    const f = fixture(t);
    await f.start();
    if (reason === 'replaced') globalThis[stateKey] = { apiVersion: 1, probe: () => null };
    if (reason === 'changed') f.change(rewritten + b + a);
    if (reason === 'rejected') f.probe.reject(Error('fixture'));
    await f.finish(reason === 'changed' ? 'not_written' : reason === 'replaced' ? 'saved' : reason);
    await f.emit('MESSAGE_UPDATED', 0);
    await flush();
    assert.deepEqual(f.saved, reason === 'not_written' ? [original + a + b] : []);
    assert.equal(f.warnings.length, ['unknown', 'replaced', 'rejected'].includes(reason) ? 1 : 0);
  });
}

for (const event of ['GENERATION_STOPPED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'CHAT_CHANGED', 'MESSAGE_SENT', 'MESSAGE_EDITED', 'settings']) {
  test(event + ' cancels pending work even when a late save arrives on the same array', async t => {
    const f = fixture(t);
    await f.start();
    f.change('<content>手改</content>' + b + a);
    if (event === 'MESSAGE_SENT') f.ctx.chat.push({ is_user: true, mes: '下一轮' });
    if (event === 'settings') f.bc.stop();
    else await f.emit(event, event === 'MESSAGE_SENT' ? 1 : 0);
    await f.emit('MESSAGE_UPDATED', 0);
    await f.finish('saved');
    await f.emit('CHARACTER_MESSAGE_RENDERED', 0);
    await flush();
    assert.deepEqual(f.saved, []);
    assert.equal(f.row.mes, '<content>手改</content>' + b + a);
  });
}

test('a preview opened before a manual rewrite cannot be confirmed over that rewrite', async t => {
  const f = fixture(t, 'preview');
  const api = globalThis[stateKey];
  delete globalThis[stateKey];
  f.ctx.chat.push(f.row);
  const pending = await f.bc.triggerManualFix('0');
  assert.ok(pending.metadata.requiresConfirmation);
  globalThis[stateKey] = api;
  const result = await f.bc.confirmFix('0', true, f.previews[0].token);
  assert.match(result.metadata.reason, /推敲/);
  assert.deepEqual(f.saved, []);
});

test('warning deadline never authorizes a write or a second callback', async t => {
  const f = fixture(t);
  f.ctx.chat.push(f.row);
  const calls = [];
  assert.ok(deferForRewrite(f.ctx, 0, null, proceed => calls.push(proceed), 3));
  await new Promise(resolve => setTimeout(resolve, 15));
  await f.finish('saved');
  assert.deepEqual(calls, [false]);
  assert.match(f.warnings[0], /推敲/);
});

test('after rewrite the memory scan runs outside the lease, and changing text during it cancels confirmation', async t => {
  const f = fixture(t, 'preview');
  await f.start();
  let busy = true;
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }),
    getStudioRewriteBlocker: () => busy ? 'scanning' : '' };
  f.change(rewritten + b + a);
  await f.finish('saved');
  assert.equal(f.previews.length, 0);
  assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
  busy = false;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.previews.length, 1);
  busy = true;
  const confirmation = f.bc.confirmFix('0', true, f.previews[0].token);
  await flush();
  assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
  f.change(raw);
  busy = false;
  assert.equal((await confirmation).success, false);
  assert.deepEqual(f.saved, []);
});
