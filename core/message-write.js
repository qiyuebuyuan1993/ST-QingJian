import { getFreshContext, isCurrentMessageTarget, isStreamingContext, repairTarget, sameMessageState } from './host-context.js';
import { ownsWriteLease } from './message-write-lease.js';
import { recordDiagnostic } from './diagnostics.js';

// These are the only fields owned by a repair. Keep memory metadata, unrelated
// display fields, other swipes and their swipe_info intact.
function setDisplay(message, state) {
  if (state.hasDisplay) {
    message.extra ??= {};
    if (!Object.hasOwn(message.extra, 'display_text') || message.extra.display_text !== state.display) {
      message.extra.display_text = state.display;
    }
  } else if (message.extra) {
    delete message.extra.display_text;
    if (!state.hasExtra && !Object.keys(message.extra).length) delete message.extra;
  }
}

export function applyText(message, state) {
  if (message.mes !== state.mes) message.mes = state.mes;
  setDisplay(message, state);
  if (state.hasSwipe && message.swipes[state.swipeId] !== state.swipe) message.swipes[state.swipeId] = state.swipe;
}

export function rollbackText(message, before, after) {
  if (message.swipe_id !== after.swipeId) return;
  if (after.mes !== before.mes && message.mes === after.mes) message.mes = before.mes;
  if (Object.hasOwn(message.extra || {}, 'display_text') === after.hasDisplay &&
      message.extra?.display_text === after.display) setDisplay(message, before);
  if (after.hasSwipe && after.swipe !== before.swipe && message.swipes === after.swipes &&
      message.swipes[after.swipeId] === after.swipe) message.swipes[after.swipeId] = before.swipe;
}

let hostModule;
function hostExports() {
  return hostModule ??= import('../../../../../script.js').catch(() => null);
}

async function render({ index, message }, current) {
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

function blockedByMemory({ boundary, index, message }, scope) {
  if (!repairTarget(scope.mode).memoryActive) return;
  if (scope.mode === 'auto') return '千千结刚刚启用，请重新预览。原文未修改。';
  const busy = globalThis.qqj_v3_public_bridge_v1?.getStudioRewriteBlocker?.({
    chat: boundary.chat, messageId: index, message,
  });
  if (busy) return '千千结正在核对记忆，请稍后再改原文，或选择只改显示。';
}

// Manual, confirmed, fallback and undo writes share one checked transition.
// New replies use applyText synchronously and leave rendering/saving to TT.
export async function saveChange({ target, messageId, before, after, scope }, lease, activeWrites, allowed) {
  const { index, message, boundary, swipe } = target;
  const { chat, chatId } = boundary;
  const detail = { messageId, chat, chatId, message };
  const displayOnly = before.mes === after.mes && before.swipe === after.swipe;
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
  };

  let wrote = false, saveStarted = false, success = false, restored = false;
  activeWrites.add(message);
  recordDiagnostic('write.started', { swipeId: swipe, owner: 'response-linter' });
  try {
    check(before);
    document.dispatchEvent(new CustomEvent('responseLinter.messageWriteStarted', { detail }));
    const blocked = !displayOnly && blockedByMemory(target, scope);
    if (blocked) return { success: false, metadata: { reason: blocked } };
    check(before);
    wrote = true;
    applyText(message, after);
    await render(target, current);
    check(after);
    const ctx = getFreshContext();
    const save = ctx.saveChat || ctx.saveChatConditional;
    if (typeof save !== 'function') throw new Error('聊天保存接口不可用');
    saveStarted = true;
    if (await save.call(ctx) === false) throw new Error('宿主未保存聊天');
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
        if (current()) await render(target, current);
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
      displayOnly, memoryActive: scope.memoryActive });
  }
}
