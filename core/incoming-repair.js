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
// A new anchor can invalidate Knots' in-flight index snapshot. Only wait for
// reported activity. The latest reply may need that very anchor to be sealed.
const MEMORY_GRACE_MS = 3000;
export function waitForPreviousMemory(entry) {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  const messageId = entry.length - 1;
  const { chat, message } = entry;
  const signals = [entry.cancel.signal, entry.signal].filter(s => s?.addEventListener);
  const report = reason => recordDiagnostic('memory.wait', {
    messageIndex: messageId, reason, durationMs: Math.round(elapsed()),
  });
  let bridge;
  const probe = () => {
    try {
      const ctx = getFreshContext();
      if (ctx?.chat !== chat || chatIdentity(ctx) !== entry.chatId || chat.length !== entry.length ||
          chat[messageId] !== message || !sameMessageState(message, entry.state) ||
          signals.some(s => s.aborted)) return 'cancelled';
      const current = globalThis.qqj_v3_public_bridge_v1;
      if (!current) return 'no_bridge';
      if (bridge && bridge !== current) return 'cancelled';
      bridge = current;
      const status = bridge.getStatus?.()?.status;
      if (status !== 'ready') return status === 'disabled' ? 'disabled' : 'not_ready';
      const reason = bridge.getStudioRewriteBlocker?.({ chat, messageId, message });
      if (typeof reason !== 'string') return 'no_probe';
      return reason ? 'busy' : 'idle';
    } catch { return 'probe_error'; }
  };
  const initial = probe();
  if (initial !== 'busy') {
    report(initial);
    return;
  }
  return new Promise(resolve => {
    let timer;
    let interval = 25;
    let finished = false;
    const finish = reason => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      for (const signal of signals) signal.removeEventListener('abort', cancel);
      report(reason);
      resolve();
    };
    const cancel = () => finish('cancelled');
    const poll = () => {
      // Suspended tabs can deliver an overdue poll before the deadline timer.
      if (elapsed() >= MEMORY_GRACE_MS) return finish('limit');
      const state = probe();
      if (finished) return;
      if (state !== 'busy') return finish(state === 'idle' ? 'released' : state);
      interval = Math.min(interval * 2, 100);
      timer = setTimeout(poll, interval);
    };
    // A separate deadline keeps the cap independent of polling and wall-clock changes.
    const deadline = setTimeout(() => finish('limit'), Math.max(0, Math.ceil(MEMORY_GRACE_MS - elapsed())));
    if (signals.some(s => s.aborted)) return cancel();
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
