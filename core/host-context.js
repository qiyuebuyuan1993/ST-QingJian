// Response Linter 宿主上下文访问
// 每次调用都重新取上下文，避免聊天切换、候选回复切换或流式状态读到旧引用。
// 优先使用 window.SillyTavern.getContext（TauriTavern / SillyTavern 实际暴露的宿主入口），
// 再回退到全局 getContext / window.getContext，便于测试与旧构建运行。

export function getFreshContext() {
  try {
    if (typeof window !== 'undefined' && typeof window.SillyTavern?.getContext === 'function') {
      return window.SillyTavern.getContext();
    }
  } catch {}
  try {
    if (typeof getContext === 'function') return getContext();
  } catch {}
  try {
    if (typeof window !== 'undefined' && typeof window.getContext === 'function') return window.getContext();
  } catch {}
  return null;
}

/**
 * 只接受唯一的消息标识。无 id 的楼层用索引，不能与别楼的 id 混用。
 * @param {Object|null} ctx
 * @param {string|number} messageId
 * @returns {{message: Object|null, index: number, resolvedId: string}}
 */
export function findMessage(ctx, messageId) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const wanted = String(messageId);
  let index = -1;
  for (let i = 0; i < chat.length; i++) {
    const message = chat[i];
    if (!message || String(message.id ?? i) !== wanted) continue;
    if (index >= 0) return { message: null, index: -1, resolvedId: wanted };
    index = i;
  }
  if (index < 0 && /^\d+$/.test(wanted)) {
    const candidate = Number.parseInt(wanted, 10);
    if (Number.isInteger(candidate) && candidate >= 0 && candidate < chat.length) index = candidate;
  }
  return {
    message: index >= 0 ? chat[index] : null,
    index,
    resolvedId: index >= 0 ? String(chat[index]?.id ?? index) : wanted,
  };
}

// Both the layout editor and manual repair must pick the same visible reply.
export function latestAIEntry(ctx) {
  const chat = ctx?.chat;
  if (!Array.isArray(chat)) return null;
  for (let index = chat.length - 1; index >= 0; index--) {
    const message = chat[index];
    if (message && !message.is_user && !message.is_system) return { message, index };
  }
  return null;
}

export function messageContent(message) {
  return message?.extra?.display_text ?? message?.mes ?? '';
}

// TT displays extra.display_text. Knots indexes the selected swipe or mes.
// Consult only the public bridge's status, never the user's memory contents.
export function repairTarget(scope) {
  const bridge = globalThis.qqj_v3_public_bridge_v1;
  let memoryActive = !!bridge;
  if (bridge) {
    try { memoryActive = bridge.getStatus?.()?.status !== 'disabled'; }
    catch { /* Keep protecting the source during plug-in initialization. */ }
  }
  const mode = scope === 'source' || scope === 'display' ? scope : 'auto';
  return { mode, memoryActive, displayOnly: mode === 'display' || (mode === 'auto' && memoryActive) };
}

export function repairInput(message, scope) {
  return scope === 'source' ? message.mes : messageContent(message);
}

export function messageSwipeId(message) {
  return Number.isInteger(message?.swipe_id) ? message.swipe_id : null;
}

// Exact text-field snapshots. Memory/plugin metadata is deliberately excluded.
export function snapshotMessage(message) {
  const hasSwipe = Array.isArray(message?.swipes) && Number.isInteger(message.swipe_id)
    && message.swipe_id >= 0 && message.swipe_id < message.swipes.length;
  return {
    mes: message?.mes, hasExtra: !!message?.extra,
    hasDisplay: Object.prototype.hasOwnProperty.call(message?.extra || {}, 'display_text'),
    display: message?.extra?.display_text, swipeId: message?.swipe_id,
    swipes: message?.swipes, hasSwipe,
    swipe: hasSwipe ? message.swipes[message.swipe_id] : undefined,
  };
}

export function sameMessageState(message, state) {
  return !!message && sameTextSnapshot(snapshotMessage(message), state);
}

export function sameTextSnapshot(current, state) {
  return !!state && ['mes', 'hasDisplay', 'display', 'swipeId', 'swipes', 'hasSwipe', 'swipe']
    .every(key => Object.is(current[key], state[key]));
}

export function chatIdentity(ctx) {
  try {
    const id = ctx?.getCurrentChatId?.();
    if (id != null) return id;
  } catch {}
  try { return ctx?.chatId ?? null; } catch { return null; }
}

let generationEpoch = 0;
let activeGeneration = null;
let navigationBlocked = null;
export function currentGenerationEpoch() { return generationEpoch; }
export function noteGenerationStarted() {
  generationEpoch++;
  const ctx = getFreshContext();
  activeGeneration = { chat: ctx?.chat, chatId: chatIdentity(ctx) };
}
export function noteGenerationEnded() { activeGeneration = null; }
export function noteNavigation() {
  generationEpoch++;
  activeGeneration = null;
  const ctx = getFreshContext();
  navigationBlocked = { chat: ctx?.chat, chatId: chatIdentity(ctx) };
}
export function noteFinalMessage() { navigationBlocked = null; }
export function hasValidSwipe(message) {
  return !Array.isArray(message?.swipes) || (Number.isInteger(message.swipe_id)
    && message.swipe_id >= 0 && message.swipe_id < message.swipes.length);
}
export function isAutoRepairReady(ctx, message) {
  return hasValidSwipe(message) && !isStreamingContext(ctx) &&
    !(navigationBlocked?.chat === ctx?.chat && navigationBlocked?.chatId === chatIdentity(ctx));
}
export function captureAutoTarget(ctx, message) {
  return { chat: ctx?.chat, chatId: chatIdentity(ctx), message,
    length: ctx?.chat?.length, tail: ctx?.chat?.at(-1), epoch: generationEpoch };
}
export function isCurrentAutoTarget(target, ctx = getFreshContext()) {
  return !!target && target.chat === ctx?.chat && target.chatId === chatIdentity(ctx)
    && target.epoch === generationEpoch && target.length === ctx?.chat?.length
    && target.tail === ctx?.chat?.at(-1) && target.message === target.tail;
}

// A request may wait for another writer. Pin the chat, turn and candidate
// before waiting, even if the user navigates away and back to the same text.
export function captureMessageTarget(ctx, index) {
  const message = ctx?.chat?.[index];
  if (!message) return null;
  return { boundary: captureAutoTarget(ctx, ctx.chat.at(-1)), index, message,
    id: message.id, swipe: message.swipe_id, swipes: message.swipes };
}

export function isCurrentMessageTarget(target, ctx = getFreshContext()) {
  if (!target || !isCurrentAutoTarget(target.boundary, ctx)) return false;
  const { index, message, id, swipe, swipes } = target;
  return ctx.chat[index] === message && message.id === id &&
    message.swipe_id === swipe && message.swipes === swipes && hasValidSwipe(message);
}

/**
 * 当前是否正在流式生成。宿主 getContext() 暴露 streamingProcessor；
 * 只要处理器仍存在且未标记完成，就视为流未结束，不写入消息。
 */
export function isStreamingContext(ctx) {
  if (activeGeneration?.chat && activeGeneration.chat === ctx?.chat && activeGeneration.chatId === chatIdentity(ctx)) return true;
  const processor = ctx?.streamingProcessor;
  if (!processor) return false;
  if (processor.isFinished === true || processor.isStopped === true) return false;
  return true;
}
