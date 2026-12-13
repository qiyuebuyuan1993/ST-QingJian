import { getFreshContext, chatIdentity, hasValidSwipe, sameMessageState,
  captureMessageTarget, isCurrentMessageTarget } from './host-context.js';
import { hasEnabledFeature, streamingReasoningFilter, transformContent } from './repair-service.js';
import { getMessageWriteCoordinator } from './messageWriteCoordinator.js';
import { withMessageWriteLease } from './message-write-lease.js';
import { recordDiagnostic } from './diagnostics.js';

const newTurn = [undefined, null, '', 'normal', 'generation', 'regenerate'];
const continuation = ['continue', 'append', 'appendFinal', 'swipe'];
const replyTypes = [...newTurn, ...continuation];

export function directRepair(settings) {
  return settings?.enabled === true && settings.autoFix === true && settings.defaultAutoFixAction === 'apply'
    && settings.writeScope !== 'display' && hasEnabledFeature(settings);
}

export function incomingTarget(entry, ctx, index, type) {
  if (!entry || entry.cancel.signal.aborted || entry.signal?.aborted || !Array.isArray(ctx?.chat) || entry.chat !== ctx.chat ||
      entry.chatId !== chatIdentity(ctx) || index !== ctx.chat.length - 1) return null;
  const message = ctx.chat[index];
  if (!message || message.is_user || message.is_system || typeof message.mes !== 'string' ||
      !hasValidSwipe(message) || !replyTypes.includes(type)) return null;
  if (entry.frameTarget && !isCurrentMessageTarget(entry.frameTarget, ctx)) return null;
  // TT initializes a missing first swipe after non-streaming receipt.
  const target = entry.target ?? entry.receipt;
  if (target && (target.index !== index || target.message !== message || !replyTypes.includes(target.type) ||
      (target.swipe ?? 0) !== (message.swipe_id ?? 0) ||
      (target.swipes && target.swipes !== message.swipes))) return null;
  if (continuation.includes(entry.type)) {
    if (index !== entry.length - 1 || message !== entry.message || message.swipe_id !== entry.state.swipeId ||
        message.swipes !== entry.state.swipes) return null;
  } else if (!newTurn.includes(entry.type) || index !== entry.length || message === entry.message ||
      (index > 0 && ctx.chat[index - 1] !== entry.message)) return null;
  return message;
}

// TT awaits GENERATION_STARTED before appending the next user message.
// A new anchor can invalidate Knots' in-flight index snapshot. Give a busy
// previous turn a short chance to finish, without taking the write lease.
const MEMORY_GRACE_MS = 1000;
export function waitForPreviousMemory(entry) {
  const bridge = globalThis.qqj_v3_public_bridge_v1;
  const messageId = entry.length - 1;
  const { chat, message } = entry;
  const signals = [entry.cancel.signal, entry.signal].filter(s => s?.addEventListener);
  const busy = () => {
    try {
      const ctx = getFreshContext();
      if (ctx?.chat !== chat || chatIdentity(ctx) !== entry.chatId || chat.length !== entry.length ||
          chat[messageId] !== message || !sameMessageState(message, entry.state) ||
          signals.some(s => s.aborted) || !bridge || bridge !== globalThis.qqj_v3_public_bridge_v1 ||
          bridge.getStatus?.()?.status !== 'ready') return false;
      const reason = bridge.getStudioRewriteBlocker?.({ chat, messageId, message });
      return typeof reason === 'string' && reason.length > 0;
    } catch { return false; }
  };
  if (!busy()) return;
  const started = Date.now();
  return new Promise(resolve => {
    let timer;
    let interval = 25;
    const finish = reason => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', cancel);
      recordDiagnostic('memory.wait', { messageIndex: messageId, reason, durationMs: Date.now() - started });
      resolve();
    };
    const cancel = () => finish('cancelled');
    const poll = () => {
      const left = MEMORY_GRACE_MS - (Date.now() - started);
      if (left <= 0) return finish('limit');
      if (!busy()) return finish('released');
      interval = Math.min(interval * 2, 100);
      timer = setTimeout(poll, Math.min(left, interval));
    };
    for (const signal of signals) signal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(poll, interval);
  });
}

// TT hands complete, cumulative frames to the active processor. Filter this
// generation's input before the host and early rewriters read it. No writes
// under another extension's lease, replayed events or changes to its hooks.
export function filterIncomingFrames(entry, settings, current) {
  const ctx = getFreshContext();
  const stream = ctx?.streamingProcessor;
  const index = stream?.messageId;
  const message = incomingTarget(entry, ctx, index, stream?.type);
  if (!message || !stream || stream.isStopped || stream.isFinished || typeof stream.onProgressStreaming !== 'function') return;
  // Pin the recipient before filtering. Finalization awaits other handlers
  // between the last frame and ENDED, even when the text stays identical.
  entry.frameTarget ??= captureMessageTarget(ctx, index);
  const filter = streamingReasoningFilter(settings);
  const render = stream.onProgressStreaming;
  const own = Object.hasOwn(stream, 'onProgressStreaming');
  const detach = () => {
    if (stream.onProgressStreaming !== filtered) return;
    if (own) stream.onProgressStreaming = render;
    else delete stream.onProgressStreaming;
  };
  function filtered(id, text, last, ...rest) {
    let body = text;
    try {
      const live = getFreshContext();
      if (this === stream && id === index && typeof text === 'string' && current() &&
          live?.streamingProcessor === stream && !stream.isStopped && !stream.abortController?.signal?.aborted &&
          incomingTarget(entry, live, id, stream.type) === message) {
        if (last === true && stream.isFinished === true) {
          const result = transformContent(text, settings, live);
          body = result.content;
          if (result.changed) entry.filtered = { message, text, body, strategies: result.strategies };
        } else if (!last) {
          body = filter(text);
        }
      }
    } catch {
      recordDiagnostic('write.incoming', { messageIndex: id, success: false, reason: 'frame_failed' });
    }
    if (last === true) detach();
    return render.call(this, id, body, last, ...rest);
  }
  stream.onProgressStreaming = filtered;
  entry.detach = detach;
}

// Lexicon 3.6.4 uses the public chat write coordinator for both its receipt
// handler and the actual rewrite. Its request is scheduled on the next turn.
// A callback queued after that writer observes the committed candidate.
// Never hold our own lease while waiting for network or dispatching events.
export function waitForRewrite(entry, onReady) {
  const { chat, target } = entry;
  const signals = new Set([entry.cancel.signal, entry.signal, target.stop].filter(signal => signal?.addEventListener));
  const waitForTurn = () => new Promise(resolve => setTimeout(resolve, 0));
  return new Promise(resolve => {
    let active = true;
    const finish = reason => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', cancel);
      if (reason) recordDiagnostic('write.incoming', { messageIndex: target.index, reason, success: reason === 'rewrite_settled' });
      resolve(reason);
    };
    const cancel = () => finish('rewrite_cancelled');
    const timer = setTimeout(() => finish('rewrite_timeout'), 120000);
    for (const signal of signals) {
      if (signal.aborted) return cancel();
      signal.addEventListener('abort', cancel, { once: true });
    }
    const observe = async () => {
      const coordinator = getMessageWriteCoordinator();
      const rewriting = () => coordinator.isOwner(chat, 'veridis-rewrite');
      // Drain a synchronous receive callback before its scheduled request.
      // A stream may already have a request holding this lease.
      const started = rewriting();
      if (target.retry && !started) return finish();
      if (started || coordinator.isOwner(chat, 'response-linter')) {
        await withMessageWriteLease(chat, () => {});
      }
      if (!active) return;
      await waitForTurn();
      if (!active) return;
      // A changed message alone may be an edit from an unrelated listener.
      if (!started && !rewriting()) return finish();
      await withMessageWriteLease(chat, lease => {
        if (active) onReady(lease);
      });
      finish('rewrite_settled');
    };
    void observe().catch(() => finish('rewrite_failed'));
  });
}
