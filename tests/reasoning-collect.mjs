import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

globalThis.document = new EventTarget();
globalThis.window = globalThis;
let ctx;
globalThis.SillyTavern = { getContext: () => ctx };

const { BackendController } = await import('../core/backend-controller.js');
const { messageModifier } = await import('../core/message-modifier.js');

const baseSettings = {
  enabled: true,
  autoFix: false,
  defaultAutoFixAction: 'apply',
  removeLeakedReasoning: true,
  repairSdcBoundary: false,
  repairDetailsOrder: false,
};

let controller;
let reasoningRefreshes;
let saves;

function makeMessage(mes, extra, swipeInfo) {
  const msg = { id: 'm-1', mes, swipes: [mes, '其他候选'], swipe_id: 0 };
  if (extra !== undefined) msg.extra = extra;
  if (swipeInfo !== undefined) msg.swipe_info = swipeInfo;
  return msg;
}

beforeEach(() => {
  delete globalThis.qqj_v3_public_bridge_v1;
  reasoningRefreshes = [];
  saves = 0;
  const eventSource = new EventEmitter();
  eventSource.makeFirst = eventSource.prependListener;
  eventSource.makeLast = eventSource.on;
  ctx = {
    chatId: 'reasoning-collect-chat',
    chat: [],
    eventSource,
    eventTypes: {
      GENERATION_STARTED: 'GENERATION_STARTED',
      GENERATION_ENDED: 'GENERATION_ENDED',
      GENERATION_STOPPED: 'GENERATION_STOPPED',
      STREAM_TOKEN_RECEIVED: 'STREAM_TOKEN_RECEIVED',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
      MESSAGE_UPDATED: 'MESSAGE_UPDATED',
      MESSAGE_EDITED: 'MESSAGE_EDITED',
      MESSAGE_SWIPED: 'MESSAGE_SWIPED',
      MESSAGE_SENT: 'MESSAGE_SENT',
      MESSAGE_DELETED: 'MESSAGE_DELETED',
      CHAT_CHANGED: 'CHAT_CHANGED',
    },
    updateMessageBlock() {},
    updateReasoningUI(index) { reasoningRefreshes.push(index); },
    async saveChat() { saves++; },
  };
  controller = new BackendController();
  controller.initialize(baseSettings);
});

test('multiple think blocks are collected into extra.reasoning, synced to active swipe, refreshed and cleanly undone', async () => {
  const raw = '<think>第一段</think>\n<content>正文前半</content>\n<thinking>第二段</thinking>\n正文后半';
  const msg = makeMessage(raw, undefined, [{ send_date: 't0' }, { send_date: 't1', extra: { reasoning: '候选2思考' } }]);
  ctx.chat = [msg];

  const result = await controller.triggerManualFix('m-1');
  assert.equal(result.success, true);
  assert.equal(msg.mes, '<content>正文前半</content>\n正文后半');
  assert.equal(msg.swipes[0], msg.mes);
  assert.deepEqual(msg.extra, { reasoning: '第一段\n\n第二段', reasoning_type: 'parsed' });
  assert.deepEqual(msg.swipe_info[0].extra, { reasoning: '第一段\n\n第二段', reasoning_type: 'parsed' });
  assert.deepEqual(msg.swipe_info[1].extra, { reasoning: '候选2思考' });
  assert.deepEqual(reasoningRefreshes, [0]);
  assert.equal(saves, 1);

  const undone = await controller.undoFix('m-1');
  assert.equal(undone.success, true);
  assert.equal(msg.mes, raw);
  assert.equal(msg.swipes[0], raw);
  assert.equal(msg.extra, undefined);
  assert.equal(msg.swipe_info[0].extra, undefined);
  assert.deepEqual(msg.swipe_info[1].extra, { reasoning: '候选2思考' });
  assert.deepEqual(reasoningRefreshes, [0, 0]);
  assert.equal(saves, 2);
});

test('existing native reasoning and metadata are preserved and appended rather than overwritten', async () => {
  const raw = '<think>追加一</think>\n<content>正文</content>\n<thinking>追加二</thinking>';
  const msg = makeMessage(
    raw,
    { reasoning: '原生推理内容', reasoning_type: 'model', reasoning_duration: 4200, custom: 'keep' },
    [
      { extra: { reasoning: '原生推理内容', reasoning_type: 'model', reasoning_duration: 4200 } },
      { extra: { reasoning: '另一候选' } },
    ],
  );
  ctx.chat = [msg];

  const result = await controller.triggerManualFix('m-1');
  assert.equal(result.success, true);
  assert.equal(msg.mes, '<content>正文</content>');
  assert.equal(msg.extra.reasoning, '原生推理内容\n\n追加一\n\n追加二');
  assert.equal(msg.extra.reasoning_type, 'model');
  assert.equal(msg.extra.reasoning_duration, 4200);
  assert.equal(msg.extra.custom, 'keep');
  assert.equal(msg.swipe_info[0].extra.reasoning, '原生推理内容\n\n追加一\n\n追加二');
  assert.equal(msg.swipe_info[0].extra.reasoning_type, 'model');

  const undone = await controller.undoFix('m-1');
  assert.equal(undone.success, true);
  assert.equal(msg.extra.reasoning, '原生推理内容');
  assert.equal(msg.extra.reasoning_type, 'model');
  assert.equal(msg.extra.reasoning_duration, 4200);
  assert.equal(msg.swipe_info[0].extra.reasoning, '原生推理内容');
});

test('save failure rolls back both body text and collected reasoning cleanly', async () => {
  const raw = '<think>待回滚思考</think>\n<content>正文</content>';
  const msg = makeMessage(raw, { keep: 1 }, [{ extra: { keep: 1 } }, {}]);
  ctx.chat = [msg];
  ctx.saveChat = async () => { throw new Error('disk full'); };

  const result = await controller.triggerManualFix('m-1');
  assert.equal(result.success, false);
  assert.equal(msg.mes, raw);
  assert.deepEqual(msg.extra, { keep: 1 });
  assert.deepEqual(msg.swipe_info[0].extra, { keep: 1 });
  assert.deepEqual(reasoningRefreshes, [0, 0]);
});

test('preview mode exposes collectedReasoning and only writes reasoning after confirmation', async () => {
  controller.updateSettings({ ...baseSettings, defaultAutoFixAction: 'preview' });
  const raw = '<think>预览思考一</think>\n<content>正文</content>\n<think>预览思考二</think>';
  const msg = makeMessage(raw);
  ctx.chat = [msg];

  let detail = null;
  const listener = event => { detail = event.detail; };
  document.addEventListener('responseLinter.confirmationRequired', listener);
  try {
    const first = await controller.triggerManualFix('m-1');
    assert.equal(first.success, false);
    assert.deepEqual(detail?.collectedReasoning, ['预览思考一', '预览思考二']);
    assert.equal(msg.extra, undefined);
    assert.equal(reasoningRefreshes.length, 0);

    await controller.confirmFix('m-1', false, detail.token);
    assert.equal(msg.mes, raw);
    assert.equal(msg.extra, undefined);

    await controller.triggerManualFix('m-1');
    const confirmed = await controller.confirmFix('m-1', true, detail.token);
    assert.equal(confirmed.success, true);
    assert.equal(msg.mes, '<content>正文</content>');
    assert.deepEqual(msg.extra, { reasoning: '预览思考一\n\n预览思考二', reasoning_type: 'parsed' });
    assert.deepEqual(reasoningRefreshes, [0]);
  } finally {
    document.removeEventListener('responseLinter.confirmationRequired', listener);
  }
});

test('streaming direct apply collects multiple think blocks on final frame and refreshes reasoning UI once', async () => {
  controller.updateSettings({ ...baseSettings, autoFix: true, defaultAutoFixAction: 'apply' });
  const raw = '<think>流式思考一</think>\n<content>流式正文</content>\n<thinking>流式思考二</thinking>';
  const msg = makeMessage('', { reasoning: '原生流式思考', reasoning_type: 'model' }, [{ extra: { reasoning: '原生流式思考', reasoning_type: 'model' } }, {}]);
  ctx.chat = [{ is_user: true, mes: 'hi' }];
  ctx.eventSource.emit('GENERATION_STARTED', 'normal');
  ctx.chat.push(msg);
  ctx.streamingProcessor = {
    messageId: 1,
    type: 'normal',
    isFinished: false,
    isStopped: false,
    onProgressStreaming(id, text) {
      ctx.chat[id].mes = text;
      ctx.chat[id].swipes[0] = text;
    },
  };

  ctx.eventSource.emit('STREAM_TOKEN_RECEIVED');
  // Intermediate frame strips leaked reasoning visually without mutating extra.reasoning yet.
  ctx.streamingProcessor.onProgressStreaming(1, '<think>流式思考一</think>\n<content>流式', false);
  assert.equal(msg.mes, '<content>流式');
  assert.equal(msg.extra.reasoning, '原生流式思考');

  ctx.streamingProcessor.isFinished = true;
  ctx.streamingProcessor.onProgressStreaming(1, raw, true);
  ctx.eventSource.emit('GENERATION_ENDED');
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(msg.mes, '<content>流式正文</content>');
  assert.equal(msg.extra.reasoning, '原生流式思考\n\n流式思考一\n\n流式思考二');
  assert.equal(msg.extra.reasoning_type, 'model');
  assert.equal(msg.swipe_info[0].extra.reasoning, '原生流式思考\n\n流式思考一\n\n流式思考二');
  assert.deepEqual(reasoningRefreshes, [1]);
  assert.equal(messageModifier.canUndo('m-1'), true);

  ctx.streamingProcessor = null;
  const undone = await controller.undoFix('m-1');
  assert.equal(undone.success, true);
  assert.equal(msg.mes, raw);
  assert.equal(msg.extra.reasoning, '原生流式思考');
  assert.equal(msg.swipe_info[0].extra.reasoning, '原生流式思考');
});

test('deduplication prevents appending identical reasoning already stored on the message', async () => {
  const raw = '<think>重复思考</think>\n<content>正文</content>';
  const msg = makeMessage(raw, { reasoning: '重复思考', reasoning_type: 'model' });
  ctx.chat = [msg];

  const result = await controller.triggerManualFix('m-1');
  assert.equal(result.success, true);
  assert.equal(msg.mes, '<content>正文</content>');
  assert.equal(msg.extra.reasoning, '重复思考');
  assert.equal(msg.extra.reasoning_type, 'model');
  assert.deepEqual(reasoningRefreshes, []);
});
