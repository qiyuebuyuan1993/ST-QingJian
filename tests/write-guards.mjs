import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { attachHostEvents } from './helpers/host-events.mjs';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
let ctx, saves;
globalThis.SillyTavern = { getContext: () => ctx };
const { createBackendController } = await import('../core/backend-controller.js');
const { getMessageWriteCoordinator } = await import('../core/messageWriteCoordinator.js');
const controller = createBackendController('response-linter');
const settings = { enabled: true, autoFix: false, removeLeakedReasoning: true, defaultAutoFixAction: 'apply' };
const reply = text => {
  const mes = '<think>draft</think><content>' + text + '</content>';
  return { mes, swipe_id: 0, swipes: [mes, 'another swipe'] };
};

beforeEach(() => {
  saves = 0;
  ctx = { chatId: 'chat-a', chat: [reply('original')], saveChat: async () => { saves++; } };
  attachHostEvents(ctx);
  controller.cleanup();
  controller.updateSettings(settings);
});

for (const [label, first, last] of [
  ['duplicate IDs', 'shared', 'shared'],
  ['an ID matching a later reply’s fallback index', 1, undefined],
]) {
  test('manual repair refuses ambiguous messages with ' + label, async () => {
    ctx.chat[0].id = first;
    ctx.chat.push({ ...reply('latest'), id: last });
    const before = structuredClone(ctx.chat);
    const result = await controller.triggerManualFix(controller.getLatestAIMessage().id);
    assert.equal(result.success, false);
    assert.deepEqual(ctx.chat, before);
    assert.equal(saves, 0);
  });
}

async function preview() {
  controller.updateSettings({ ...settings, defaultAutoFixAction: 'preview' });
  let token;
  document.addEventListener('responseLinter.confirmationRequired',
    event => { token = event.detail.token; }, { once: true });
  await controller.triggerManualFix('0');
  assert.equal(controller.isPreviewCurrent(token), true);
  return token;
}

test('disabling repair during preview confirmation rendering cancels the unsaved change', async () => {
  const before = structuredClone(ctx.chat);
  const token = await preview();
  ctx.updateMessageBlock = async () => {
    await Promise.resolve();
    controller.updateSettings({ ...settings, enabled: false });
  };
  const result = await controller.confirmFix('0', true, token);
  assert.equal(result.success, false);
  assert.equal(saves, 0);
  assert.deepEqual(ctx.chat, before);
  assert.equal(controller.canUndoFix('0'), false);
});

test('an explicit save refusal rolls back undo and keeps it available for retry', async () => {
  assert.equal((await controller.triggerManualFix('0')).success, true);
  const repaired = structuredClone(ctx.chat);
  ctx.saveChat = async () => false;
  const result = await controller.undoFix('0');
  assert.equal(result.success, false);
  assert.deepEqual(ctx.chat, repaired);
  assert.equal(controller.canUndoFix('0'), true);
  ctx.saveChat = async () => {};
  assert.equal((await controller.undoFix('0')).success, true);
  assert.deepEqual(ctx.chat, [reply('original')]);
});

test('a decorator reusing the saved object under another ID cannot inherit undo', async () => {
  const message = ctx.chat[0];
  message.id = 'first';
  ctx.eventSource.once('MESSAGE_UPDATED', () => { message.id = 'replacement'; });
  assert.equal((await controller.triggerManualFix('first')).success, true);
  assert.equal(controller.canUndoFix('replacement'), false);
  assert.equal((await controller.undoFix('replacement')).success, false);
  assert.equal(message.mes, '<content>original</content>');
  assert.equal(saves, 1);
});

test('an undo requested during generation cannot run later when the chat writer unlocks', async () => {
  assert.equal((await controller.triggerManualFix('0')).success, true);
  ctx.streamingProcessor = { isFinished: false };
  const available = controller.canUndoFix('0');
  const gate = Promise.withResolvers();
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  const undo = controller.undoFix('0');
  ctx.streamingProcessor.isFinished = true;
  gate.resolve();
  await writer;
  assert.equal((await undo).success, false);
  assert.equal(available, false);
  assert.equal(saves, 1);
  assert.equal(controller.canUndoFix('0'), true);
  controller.updateSettings({ ...settings, enabled: false });
  assert.equal(controller.canUndoFix('0'), false);
});

test('a failing chat ID getter still respects the host chatId when confirming a preview', async () => {
  ctx.getCurrentChatId = () => { throw new Error('chat transitioning'); };
  const token = await preview();
  ctx.chatId = 'chat-b';
  assert.equal((await controller.confirmFix('0', true, token)).success, false);
  assert.equal(saves, 0);
  assert.deepEqual(ctx.chat, [reply('original')]);
});

test('a replaced settings root can disable manual edits and require preview immediately', async () => {
  ctx.extensionSettings = { 'response-linter': { ...settings, enabled: false } };
  assert.equal((await controller.triggerManualFix('0')).success, false);
  ctx.extensionSettings['response-linter'] = { ...settings, defaultAutoFixAction: 'preview' };
  const result = await controller.triggerManualFix('0');
  assert.equal(result.metadata?.requiresConfirmation, true);
  assert.equal(saves, 0);
  ctx.extensionSettings['response-linter'].enabled = false;
  assert.equal((await controller.confirmFix('0', true)).success, false);
  assert.deepEqual(ctx.chat, [reply('original')]);
});

test('a host change to display-only while queued never saves the source plan', async () => {
  const policy = { ...settings, writeScope: 'source' };
  ctx.extensionSettings = { 'response-linter': policy };
  controller.updateSettings(policy);
  const gate = Promise.withResolvers();
  const writer = getMessageWriteCoordinator().run(ctx.chat, 'veridis-rewrite', () => gate.promise);
  const pending = controller.triggerManualFix('0');
  policy.writeScope = 'display';
  gate.resolve();
  await writer;
  assert.equal((await pending).success, false);
  assert.equal(saves, 0);
  assert.deepEqual(ctx.chat, [reply('original')]);
});
