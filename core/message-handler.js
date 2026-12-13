import { captureMessageTarget, getFreshContext, isAutoRepairReady, isCurrentMessageTarget,
  messageContent, sameMessageState, snapshotMessage } from './host-context.js';
import { ensureRepairLifecycle, alreadyHandledIncoming } from './repair-lifecycle.js';
import { fixCoordinator } from './fix-coordinator.js';
import { messageModifier } from './message-modifier.js';

// Only the tail can be auto-repaired. Keep one observation, scoped to the
// actual candidate, rather than retaining text for every floor of every chat.
class MessageHandler {
  isListening = false;
  last = null;
  deferred = null;
  retry = null;
  processedCount = 0;

  constructor() {
    document.addEventListener('responseLinter.messageWriteFinished', ({ detail }) => {
      if (!this.isListening) return;
      const ctx = getFreshContext();
      const index = ctx?.chat?.length - 1;
      if (ctx?.chat !== detail.chat || ctx.chat[index] !== detail.message) return;
      const state = detail.committedState || detail.restoredState;
      if (state && sameMessageState(detail.message, state)) {
        this.last = { target: captureMessageTarget(ctx, index), state };
      }
      if (this.duringWrite?.message === detail.message) {
        const target = this.duringWrite;
        this.duringWrite = null;
        if (isCurrentMessageTarget(target, ctx)) this.observe(index, 'rendered');
      }
    });
  }

  configure(readSettings, enabled) {
    clearTimeout(this.retry);
    this.reset();
    this.readSettings = readSettings;
    const bind = () => {
      const ready = ensureRepairLifecycle(readSettings, (index, kind) => this.observe(index, kind));
      this.isListening = enabled && ready;
      if (!ready && enabled) {
        this.retry = setTimeout(bind, 500);
        this.retry.unref?.();
      }
    };
    bind();
  }

  reset() {
    this.last = this.deferred = this.duringWrite = null;
    this.processedCount = 0;
  }

  observe(index, kind) {
    if (!this.isListening) return;
    const ctx = getFreshContext();
    if (index !== ctx?.chat?.length - 1) return;
    const message = ctx.chat[index];
    if (!message || message.is_user || message.is_system) return;
    if (kind === 'edited') {
      // A user edit supersedes any plan waiting behind the vocabulary writer.
      this.deferred = this.duringWrite = null;
      this.last = { target: captureMessageTarget(ctx, index), state: snapshotMessage(message) };
      return;
    }
    if (!isAutoRepairReady(ctx, message) || alreadyHandledIncoming(ctx, message)) return;
    const target = captureMessageTarget(ctx, index);
    if (messageModifier.activeWrites.has(message)) {
      this.duringWrite = target;
      return;
    }
    if (kind === 'rendered') {
      // Coalesce a synchronous repaint burst and let swipe navigation settle.
      if (this.deferred && isCurrentMessageTarget(this.deferred, ctx)) return;
      this.deferred = target;
      queueMicrotask(() => {
        if (this.deferred !== target) return;
        this.deferred = null;
        if (isCurrentMessageTarget(target)) this.observe(index, 'ready');
      });
      return;
    }
    this.deferred = null;
    if (this.last && isCurrentMessageTarget(this.last.target, ctx) &&
        (this.last.waiting || sameMessageState(message, this.last.state))) return;

    const job = { target, waiting: true };
    this.last = job;
    this.processedCount++;
    void fixCoordinator.run(target, () => {
      if (this.last !== job || !this.isListening) return null;
      job.waiting = false;
      job.state = snapshotMessage(message);
      return this.readSettings();
    }).then(result => {
      if (this.last === job && job.waiting) this.last = null;
      if (!isCurrentMessageTarget(target) || !this.isListening) return;
      const warnings = result.warnings?.length ? result.warnings :
        /未完成|千千结/.test(result.reason || '') ? [result.reason] : [];
      if (warnings.length) document.dispatchEvent(new CustomEvent('responseLinter.fixWarning', {
        detail: { messageId: String(target.id ?? index), warnings },
      }));
    });
  }

  getLatestAIMessage() {
    const chat = getFreshContext()?.chat;
    for (let index = (chat?.length ?? 0) - 1; index >= 0; index--) {
      const message = chat[index];
      if (!message || message.is_user || message.is_system) continue;
      return { id: String(message.id ?? index), name: message.name || 'Unknown',
        content: messageContent(message), timestamp: message.send_date || new Date().toISOString() };
    }
    return null;
  }

  getStatus() {
    return { isListening: this.isListening, isProcessing: !!(this.deferred || this.last?.waiting),
      processedCount: this.processedCount, queueLength: this.deferred ? 1 : 0 };
  }
}

export const messageHandler = new MessageHandler();
