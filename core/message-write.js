import { getFreshContext, isCurrentMessageTarget, isStreamingContext, memoryActive, sameMessageState } from './host-context.js';
import { ownsWriteLease } from './message-write-lease.js';
import { recordDiagnostic } from './diagnostics.js';
import { writeDisplay } from './display-text.js';
import { rewriteBusy, rewriteJob } from './tuiqiao.js';

function writeSwipeDisplay(extra, state) {
  if (!extra) return;
  if (extra.display_text !== state.swipeDisplay) {
    if (state.swipeDisplay === undefined) delete extra.display_text;
    else extra.display_text = state.swipeDisplay;
  }
}

function writeReasoningFields(extra, { hasReasoning, reasoning, hasReasoningType, reasoningType }) {
  if (hasReasoning) {
    if (!Object.hasOwn(extra, 'reasoning') || extra.reasoning !== reasoning) extra.reasoning = reasoning;
  } else {
    delete extra.reasoning;
  }
  if (hasReasoningType) {
    if (!Object.hasOwn(extra, 'reasoning_type') || extra.reasoning_type !== reasoningType) extra.reasoning_type = reasoningType;
  } else {
    delete extra.reasoning_type;
  }
}

function writeMessageReasoning(message, state) {
  if (state.hasReasoning || state.hasReasoningType) {
    const extra = message.extra ??= {};
    writeReasoningFields(extra, state);
  } else if (message.extra) {
    delete message.extra.reasoning;
    delete message.extra.reasoning_type;
    if (!state.hasExtra && !Object.keys(message.extra).length) delete message.extra;
  }
}

function writeSwipeReasoning(message, state) {
  if (!state.hasSwipe || state.swipeExtraSame) return;
  const entry = message.swipe_info?.[state.swipeId];
  if (!entry || typeof entry !== 'object' || entry.extra === message.extra) return;
  const hasReasoning = state.hasSwipeInfo ? state.hasSwipeReasoning : state.hasReasoning;
  const reasoning = state.hasSwipeInfo ? state.swipeReasoning : state.reasoning;
  const hasReasoningType = state.hasSwipeInfo ? state.hasSwipeReasoningType : state.hasReasoningType;
  const reasoningType = state.hasSwipeInfo ? state.swipeReasoningType : state.reasoningType;
  if (hasReasoning || hasReasoningType) {
    const extra = entry.extra ??= {};
    writeReasoningFields(extra, { hasReasoning, reasoning, hasReasoningType, reasoningType });
  } else if (entry.extra) {
    delete entry.extra.reasoning;
    delete entry.extra.reasoning_type;
    if (!state.hasSwipeExtra && state.hasSwipeInfo && !Object.keys(entry.extra).length) delete entry.extra;
  }
}

export function reasoningStateChanged(before, after) {
  return !before || !after ||
    before.hasReasoning !== after.hasReasoning ||
    before.reasoning !== after.reasoning ||
    before.hasReasoningType !== after.hasReasoningType ||
    before.reasoningType !== after.reasoningType;
}

export function applyText(message, state) {
  // Older extensions can shallow-copy extra into several swipe records.
  // Isolate only the selected metadata before writing collected reasoning.
  const info = message.swipe_info;
  const page = state.hasSwipe && info?.[state.swipeId];
  if (Array.isArray(info) && info.length > 1 &&
      (message.extra?.reasoning !== state.reasoning || page?.extra?.reasoning !== state.swipeReasoning)) {
    const shared = extra => extra && info.some((entry, i) => i !== state.swipeId && entry?.extra === extra);
    const linked = page?.extra && page.extra === message.extra;
    if (shared(message.extra)) message.extra = { ...message.extra };
    if (shared(page?.extra)) {
      // Keep the page identity pinned by the rewrite/undo integration.
      const isolated = linked ? message.extra : { ...page.extra };
      if (info.some((entry, i) => i !== state.swipeId && entry === page)) {
        info[state.swipeId] = { ...page, extra: isolated };
      } else page.extra = isolated;
    }
  }
  if (message.mes !== state.mes) message.mes = state.mes;
  writeDisplay(message, state);
  writeMessageReasoning(message, state);
  const selected = state.hasSwipe && message.swipe_info?.[state.swipeId]?.extra;
  if (selected && selected !== message.extra) writeSwipeDisplay(selected, state);
  writeSwipeReasoning(message, state);
  if (state.hasSwipe && message.swipes[state.swipeId] !== state.swipe) message.swipes[state.swipeId] = state.swipe;
}

export function rollbackText(message, before, after) {
  if (message.swipe_id !== after.swipeId) return;
  const ownsDisplay = Object.hasOwn(message.extra || {}, 'display_text') === after.hasDisplay &&
    message.extra?.display_text === after.display;
  const ownsReasoning = Object.hasOwn(message.extra || {}, 'reasoning') === after.hasReasoning &&
    message.extra?.reasoning === after.reasoning &&
    Object.hasOwn(message.extra || {}, 'reasoning_type') === after.hasReasoningType &&
    message.extra?.reasoning_type === after.reasoningType;
  if (after.mes !== before.mes && message.mes === after.mes) message.mes = before.mes;
  if (message.mes === before.mes && ownsDisplay) writeDisplay(message, before);
  if (message.mes === before.mes && ownsReasoning) writeMessageReasoning(message, before);
  const swipeEntry = after.hasSwipe ? message.swipe_info?.[after.swipeId] : null;
  const extra = swipeEntry?.extra;
  if (extra && extra !== message.extra && message.mes === before.mes && extra.display_text === after.swipeDisplay) {
    writeSwipeDisplay(extra, before);
  }
  if (after.hasSwipeInfo && !after.swipeExtraSame && swipeEntry && swipeEntry.extra !== message.extra) {
    const ownsSwipeReasoning = Object.hasOwn(swipeEntry.extra || {}, 'reasoning') === after.hasSwipeReasoning &&
      swipeEntry.extra?.reasoning === after.swipeReasoning &&
      Object.hasOwn(swipeEntry.extra || {}, 'reasoning_type') === after.hasSwipeReasoningType &&
      swipeEntry.extra?.reasoning_type === after.swipeReasoningType;
    if (message.mes === before.mes && ownsSwipeReasoning) writeSwipeReasoning(message, before);
  }
  if (after.hasSwipe && after.swipe !== before.swipe && message.swipes === after.swipes &&
      message.swipes[after.swipeId] === after.swipe) message.swipes[after.swipeId] = before.swipe;
}

let hostModule;
function hostExports() {
  return hostModule ??= import('../../../../../script.js').catch(() => null);
}

let reasoningModule;
function reasoningExports() {
  return reasoningModule ??= import('../../../../../scripts/reasoning.js')
    .catch(() => import('/scripts/reasoning.js'))
    .catch(() => null);
}

export async function refreshReasoningUI(index) {
  const ctx = getFreshContext();
  const fn = typeof ctx?.updateReasoningUI === 'function' ? ctx.updateReasoningUI.bind(ctx)
    : typeof globalThis.updateReasoningUI === 'function' ? globalThis.updateReasoningUI
    : (ctx?.eventSource || globalThis.eventSource) ? (await reasoningExports())?.updateReasoningUI : null;
  if (typeof fn === 'function') await fn(Number(index));
}

async function render({ index, message }, current, { reasoningChanged = false } = {}) {
  const ctx = getFreshContext();
  const host = typeof ctx.updateMessageBlock === 'function' ? ctx :
    typeof globalThis.updateMessageBlock === 'function' ? globalThis : await hostExports();
  if (!current()) return;
  await host.updateMessageBlock(index, message, { rerenderMessage: true });
  // TT prepares the contents asynchronously after replacing .mes_text.
  const ready = typeof ctx.finalizeMessageContent === 'function' ? ctx :
    typeof globalThis.finalizeMessageContent === 'function' ? globalThis :
    (ctx.eventSource || globalThis.eventSource) ? await hostExports() : null;
  if (current()) await ready?.finalizeMessageContent?.(index);
  if (reasoningChanged && current()) {
    await refreshReasoningUI(index).catch(() => {});
  }
}

function notifyDecorators(index) {
  const ctx = getFreshContext();
  const source = ctx?.eventSource ?? globalThis.eventSource;
  const event = ctx?.eventTypes?.MESSAGE_UPDATED ?? ctx?.event_types?.MESSAGE_UPDATED ?? globalThis.event_types?.MESSAGE_UPDATED;
  if (!event || typeof source?.emit !== 'function') return false;
  const warn = error => console.warn('[ST-QingJian] 消息已刷新，美化插件处理更新失败', error);
  try {
    // A decorator can request the same chat lease. Never await it here.
    Promise.resolve(source.emit(event, index)).catch(warn);
    return true;
  } catch (error) { warn(error); return false; }
}

function blockedByMemory({ boundary, index, message }) {
  const unavailable = '千千结尚未就绪，原文未改。请稍后重试。';
  try {
    const bridge = globalThis.qqj_v3_public_bridge_v1;
    if (!bridge) return;
    const status = bridge.getStatus?.()?.status;
    if (status === 'disabled') return;
    if (status && status !== 'ready') return unavailable;
    const busy = bridge.getStudioRewriteBlocker?.({ chat: boundary.chat, messageId: index, message });
    if (busy) return '千千结正在核对记忆，原文未改。请稍后重试。';
  } catch { return unavailable; }
}

// Manual, confirmed, fallback and undo writes share one checked transition.
// New replies use applyText synchronously and leave rendering/saving to TT.
export async function saveChange({ target, messageId, before, after, bodyRepair }, lease, activeWrites, allowed) {
  const { index, message, boundary, swipe } = target;
  const { chat, chatId } = boundary;
  const detail = { messageId, chat, chatId, message };
  if (bodyRepair) detail.bodyRepair = true;
  const sourceChanged = before.mes !== after.mes || before.swipe !== after.swipe;
  const reasoningChanged = reasoningStateChanged(before, after);
  const current = () => {
    const ctx = getFreshContext();
    return isCurrentMessageTarget(target, ctx) && !isStreamingContext(ctx) &&
      !message.is_user && !message.is_system && ownsWriteLease(lease, chat);
  };
  const check = state => {
    if (!current() || !sameMessageState(message, state)) {
      throw Object.assign(new Error('消息、候选回复或生成状态已变化，本次修复未完成'), { conflict: true });
    }
    // A setting can change while TT is rendering. Once the save has begun
    // the host owns persistence and we can no longer cancel the operation.
    if (!saveStarted && !allowed()) {
      throw Object.assign(new Error('设置已变化，本次修复已取消'), { conflict: true });
    }
    if (!saveStarted) {
      const job = rewriteJob(getFreshContext(), index);
      // Only the live rewrite that requested these insertions can yield to
      // this write. Manual edits, previews and undo keep the usual guard.
      if (bodyRepair ? !bodyRepair(job) : !!job) {
        throw Object.assign(new Error(rewriteBusy), { conflict: true });
      }
    }
  };

  let wrote = false, saveStarted = false, success = false, restored = false;
  activeWrites.add(message);
  recordDiagnostic('write.started', { swipeId: swipe, owner: 'response-linter' });
  try {
    check(before);
    document.dispatchEvent(new CustomEvent('responseLinter.messageWriteStarted', { detail }));
    const blocked = sourceChanged && blockedByMemory(target);
    if (blocked) return { success: false, metadata: { reason: blocked } };
    check(before);
    wrote = true;
    applyText(message, after);
    await render(target, current, { reasoningChanged });
    check(after);
    const ctx = getFreshContext();
    const save = ctx.saveChat || ctx.saveChatConditional;
    if (typeof save !== 'function') throw new Error('聊天保存接口不可用');
    saveStarted = true;
    const receipt = await save.call(ctx);
    if (receipt === false || receipt?.ok === false || receipt?.success === false) {
      throw new Error('宿主未保存聊天');
    }
    check(after);
    success = true;
    return { success: true };
  } catch (error) {
    // Once another turn or candidate is visible, don't rewind a source that
    // memory may already have read. Otherwise restore only fields we still own.
    const rollbackSkipped = wrote && !current();
    if (wrote && !rollbackSkipped) {
      rollbackText(message, before, after);
      try {
        if (current()) await render(target, current, { reasoningChanged });
        restored = current() && sameMessageState(message, before);
      } catch { /* A second render failure must not be reported as a saved edit. */ }
    }
    return { success: false, metadata: {
      reason: rollbackSkipped ? '已进入新轮次或切换消息，保存状态未确认，本次修复未完成'
        : error.conflict ? error.message : '消息修改或保存失败',
      error: error.message, conflict: error.conflict === true, rollbackSkipped, saveStarted,
    } };
  } finally {
    activeWrites.delete(message);
    document.dispatchEvent(new CustomEvent('responseLinter.messageWriteFinished', {
      detail: { ...detail, success, committedState: success ? after : null, restoredState: restored ? before : null },
    }));
    const notified = (success || restored) && current() && sameMessageState(message, success ? after : before)
      && notifyDecorators(index);
    recordDiagnostic('write.finished', { swipeId: swipe, success, owner: 'response-linter', notified,
      sourceChanged, memoryActive: memoryActive() });
  }
}
