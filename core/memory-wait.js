import { getFreshContext, chatIdentity, sameMessageState } from './host-context.js';
import { recordDiagnostic } from './diagnostics.js';

// TT awaits GENERATION_STARTED before appending the next user message.
// A new anchor can invalidate Knots' in-flight index snapshot. Only wait for
// reported activity. The latest reply may need that very anchor to be sealed.
const MEMORY_GRACE_MS = 3000;
export function waitForMemory(entry) {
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
