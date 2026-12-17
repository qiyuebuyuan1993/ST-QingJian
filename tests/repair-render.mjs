import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

globalThis.document = new EventTarget();
globalThis.window = globalThis;
let ctx, modifier, log, painted;
globalThis.SillyTavern = { getContext: () => ctx };
const { MessageModifier } = await import('../core/message-modifier.js');
const fence = '```html\n<!DOCTYPE html>\n<html><style>body { margin: 0 }</style></html>\n```';
const cleaned = '<content>示例正文</content>\n' + fence;
const original = '<think>示例</think>\n' + cleaned;

beforeEach(() => {
  delete globalThis.qqj_v3_public_bridge_v1;
  log = [];
  painted = true;
  modifier = new MessageModifier();
  modifier.setEnabled(true);
  const m = { id: 'reply-A', mes: original, swipes: [original], swipe_id: 0 };
  ctx = {
    chatId: 'demo', chat: [{ is_user: true, mes: 'question' }, m],
    eventSource: new EventEmitter(), eventTypes: { MESSAGE_UPDATED: 'updated' },
    updateMessageBlock(index, message) {
      assert.equal(this, ctx);
      assert.equal(this.chat[index], message);
      assert.ok(message.mes.endsWith(fence));
      log.push(['render', index]);
      painted = false;
    },
    async finalizeMessageContent(index) {
      await Promise.resolve();
      log.push(['ready', index]);
    },
    async saveChat() { log.push(['save']); },
  };
  ctx.eventSource.on('updated', index => { log.push(['updated', index]); painted = true; });
});

test('confirmation and undo each finish the TT render and notify decorators once by chat index', async () => {
  await modifier.modifyMessage('reply-A', cleaned, 'manual', true);
  assert.deepEqual(log, []);
  assert.equal((await modifier.confirmModification('reply-A', true)).success, true);
  assert.equal(ctx.chat[1].mes, cleaned);
  assert.equal(painted, true);
  const cycle = [['render', 1], ['ready', 1], ['save'], ['updated', 1]];
  assert.deepEqual(log, cycle);
  assert.equal((await modifier.undoModification('reply-A')).success, true);
  assert.equal(ctx.chat[1].mes, original);
  assert.equal(ctx.chat[1].swipes[0], original);
  assert.equal(painted, true);
  assert.deepEqual(log, [...cycle, ...cycle]);
});

test('a cancelled preview never renders or notifies the host', async () => {
  await modifier.modifyMessage('reply-A', cleaned, 'manual', true);
  await modifier.confirmModification('reply-A', false);
  assert.equal(ctx.chat[1].mes, original);
  assert.deepEqual(log, []);
});

test('direct application supports ST event_types without TT APIs', async () => {
  delete ctx.finalizeMessageContent;
  ctx.event_types = ctx.eventTypes;
  delete ctx.eventTypes;
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, true);
  assert.deepEqual(log, [['render', 1], ['save'], ['updated', 1]]);
});

test('rollback notifies decorators for restored text only', async () => {
  ctx.saveChat = () => { throw new Error('offline'); };
  const seen = [];
  ctx.eventSource.on('updated', i => seen.push(ctx.chat[i].mes));
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, false);
  assert.deepEqual(seen, [original]);
  assert.equal(painted, true);
});

test('navigation during content preparation cannot notify or save the next chat', async () => {
  ctx.finalizeMessageContent = async () => { ctx = { ...ctx, chatId: 'other', chat: [...ctx.chat] }; };
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, false);
  assert.deepEqual(log, [['render', 1]]);
});

test('a decorator switching chats after save cannot attach undo to a reused message in the new chat', async () => {
  ctx.eventSource.once('updated', () => {
    ctx.chat = [...ctx.chat];
    ctx.chatId = 'next';
  });
  const result = await modifier.modifyMessage('reply-A', cleaned);
  assert.equal(result.success, true);
  assert.equal(modifier.canUndo('reply-A'), false);
  assert.equal((await modifier.undoModification('reply-A')).success, false);
  assert.equal(ctx.chat[1].mes, cleaned);
  assert.equal(log.filter(([operation]) => operation === 'save').length, 1);
});

test('a decorator failure cannot roll back saved text', async () => {
  ctx.eventSource.on('updated', () => { throw new Error('decorator error'); });
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, true);
  assert.equal(ctx.chat[1].mes, cleaned);
  assert.equal(log.filter(([kind]) => kind === 'updated').length, 1);
});

function memory(status, busy = '') {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status }), getStudioRewriteBlocker: () => busy };
}

for (const state of ['not-ready', 'busy', 'error']) {
  test('Knots ' + state + ' prevents edits on confirmation without falling back to display', async () => {
    const msg = ctx.chat[1];
    msg.extra = { qianqianjie_floor: { id: 'retain' } };
    const initial = structuredClone(msg);
    await modifier.modifyMessage('reply-A', cleaned, 'manual', true);
    memory(state === 'not-ready' ? state : 'ready', state === 'busy' ? 'working' : '');
    if (state === 'error') globalThis.qqj_v3_public_bridge_v1.getStudioRewriteBlocker = () => { throw Error('not available'); };
    const result = await modifier.confirmModification('reply-A', true);
    assert.equal(result.success, false);
    assert.match(result.metadata.reason, /千千结.*原文未改/);
    assert.deepEqual(log, []);
    assert.deepEqual(msg, initial);
    memory('ready');
    assert.ok((await modifier.modifyMessage('reply-A', cleaned)).success);
    assert.equal(msg.mes, cleaned);
    assert.equal(msg.swipes[0], cleaned);
    assert.deepEqual(msg.extra, initial.extra);
    memory('ready', 'working');
    assert.equal((await modifier.undoModification('reply-A')).success, false);
    assert.equal(msg.mes, cleaned);
    memory('disabled');
    assert.ok((await modifier.undoModification('reply-A')).success);
    assert.deepEqual(msg, initial);
  });
}

test('explicit source repair respects a busy Knots target, then reads raw text once idle', async () => {
  ctx.chat[1].extra = { display_text: cleaned };
  memory('ready', 'working');
  const apply = () => modifier.modifyMessage('reply-A', cleaned, 'manual', false, original);
  assert.equal((await apply()).success, false);
  assert.deepEqual(log, []);
  memory('ready');
  assert.equal((await apply()).success, true);
  assert.equal(ctx.chat[1].mes, cleaned);
  assert.equal(ctx.chat[1].swipes[0], cleaned);
});

test('legacy options cannot create a display copy, even without swipes', async () => {
  const msg = ctx.chat[1];
  delete msg.swipes;
  delete msg.swipe_id;
  assert.equal((await modifier.modifyMessage('reply-A', cleaned, 'manual', false, original, { writeScope: 'display' })).success, true);
  assert.equal(msg.mes, cleaned);
  assert.equal(msg.extra?.display_text, undefined);
  assert.equal((await modifier.undoModification('reply-A')).success, true);
  assert.equal(msg.mes, original);
  assert.ok(!msg.extra);
});

test('a repair refuses to erase a whole reply', async () => {
  memory('ready');
  assert.equal((await modifier.modifyMessage('reply-A', '')).success, false);
  assert.deepEqual(log, []);
});

test('a concurrent edit makes the undo control unavailable as well as preventing an overwrite', async () => {
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, true);
  assert.equal(modifier.canUndo('reply-A'), true);
  ctx.chat[1].mes = 'a later edit';
  assert.equal(modifier.canUndo('reply-A'), false);
  assert.equal((await modifier.undoModification('reply-A')).success, false);
  assert.equal(ctx.chat[1].mes, 'a later edit');
});

test('a source save failure keeps a concurrent Knots floor anchor, raw text and both swipes', async () => {
  memory('ready');
  const msg = ctx.chat[1];
  msg.swipes.push('alternate');
  msg.extra = {};
  ctx.saveChat = async () => {
    msg.extra.qianqianjie_floor = { id: 'new anchor' };
    throw new Error('offline');
  };
  assert.equal((await modifier.modifyMessage('reply-A', cleaned)).success, false);
  assert.equal(msg.mes, original);
  assert.deepEqual(msg.swipes, [original, 'alternate']);
  assert.deepEqual(msg.extra, { qianqianjie_floor: { id: 'new anchor' } });
  assert.equal(painted, true);
});
