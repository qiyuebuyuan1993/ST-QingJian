import { captureAutoTarget, chatIdentity, getFreshContext, isCurrentAutoTarget, isAutoRepairReady,
  snapshotMessage, sameMessageState, memoryActive } from './host-context.js';
import { waitForMemory } from './memory-wait.js';
import { REPLY_TAG_RE } from './text-scan.js';

const stateKey = Symbol.for('st.tuiqiao.job-state.v1');
export const rewriteBusy = '推敲正在改写这条回复，请等保存完成后重新检查。';
const uncertain = '还不能确认推敲是否保存成功，清笺已暂停本次整理。请核对最新回复后手动修复。';
const limit = 300000; // A warning deadline only. Never assume that a slow writer is done.

export function currentProvider() {
  try { return globalThis[stateKey]; } catch { return false; }
}

export function rewriteJob(ctx, index) {
  try {
    const api = globalThis[stateKey];
    if (api?.apiVersion !== 1 || typeof api.probe !== 'function') return null;
    const job = api.probe({ chatId: chatIdentity(ctx), messageIndex: index, swipeId: ctx.chat[index].swipe_id ?? 0 });
    if (job == null) return null;
    if (Number.isSafeInteger(job.roundId) && typeof job.done?.then === 'function') return job;
  } catch { /* A broken live peer must not be mistaken for an idle one. */ }
  return { done: Promise.resolve('unknown') };
}

export function reasoningOnly(settings) {
  return { ...settings, repairSdcBoundary: false, repairDetailsOrder: false };
}

// Capture the first observation, including a job that finishes between RECEIVED
// and ENDED. The renderer can emit multiple updates before the save is verified.
export function incomingSettings(entry, ctx, index, settings) {
  entry.rewrite ??= rewriteJob(ctx, index);
  return entry.rewrite ? reasoningOnly(settings) : settings;
}

let pending;
// A pre-rewrite boundary save is ours. A later not_written receipt may
// resume sorting only on this precise version, never on a foreign edit.
export function noteBoundarySave(message, job, before, after) {
  if (pending?.message === message && pending.job.done === job.done &&
      !pending.edited && (pending.observed === before || pending.observed === after)) {
    pending.observed = after;
    pending.boundarySaved = true;
  }
}

export function cancelRewriteWait() {
  const waiting = !!pending;
  pending?.stop();
  pending = null;
  return waiting;
}

// An attachment also emits MESSAGE_EDITED. The writer can see its own new
// prose before saveChat returns, so only it can verify an exact insertion.
// Require extra markup here as well, then wait for that same job's receipt.
function elementCount(text) {
  let count = 0;
  for (const match of text.matchAll(REPLY_TAG_RE)) {
    if (match[1] || /\/\s*$/.test(match[3])) count++;
  }
  return count;
}

export function awaitingAttachment(ctx, index) {
  if (!pending || !isCurrentAutoTarget(pending.target, ctx)) return false;
  const message = ctx.chat[index];
  if (message !== pending.message || typeof message.mes !== 'string' ||
      rewriteJob(ctx, index)?.done !== pending.job.done ||
      elementCount(message.mes) <= elementCount(pending.observed)) return false;
  pending.observed = message.mes;
  pending.edited = true;
  return true;
}

// Never return this promise to a host event handler or hold a chat lease.
// A producer may need later listeners in this very dispatch to finish its save.
export function deferForRewrite(ctx, index, announced, resume, timeout = limit) {
  const message = ctx.chat[index];
  if (pending && pending.message === message && isCurrentAutoTarget(pending.target, ctx)) return true;
  cancelRewriteWait();
  const job = announced || rewriteJob(ctx, index);
  if (!job) return false;
  const target = captureAutoTarget(ctx, message);
  const { id, mes, swipes, swipe_id: swipe } = message;
  const provider = currentProvider();
  let settle;
  const stopped = new Promise(resolve => { settle = resolve; });
  const timer = setTimeout(() => settle('unknown'), timeout);
  timer.unref?.();
  const cancel = new AbortController();
  const wait = pending = { target, message, job, observed: mes,
    stop() { clearTimeout(timer); cancel.abort(); settle('cancelled'); } };
  Promise.race([job.done, stopped]).catch(() => 'unknown').then(async status => {
    clearTimeout(timer);
    if (pending !== wait) return;
    // The rewrite or a concurrent attachment can start a memory scan. Let
    // that floor go idle outside the write queue, before offering a preview.
    if ((status === 'saved' || status === 'not_written') && memoryActive()) {
      const state = snapshotMessage(message);
      await waitForMemory({ ...target, state, cancel });
      if (pending !== wait) return;
      if (!sameMessageState(message, state)) status = 'cancelled';
    }
    pending = null;
    const fresh = getFreshContext();
    if (!isCurrentAutoTarget(target, fresh) || fresh.chat[index] !== message || message.id !== id ||
        (swipe ?? 0) !== (message.swipe_id ?? 0) || (swipes && swipes !== message.swipes) ||
        !isAutoRepairReady(fresh, message) || message.is_user || message.is_system) return;
    if (status === 'cancelled' || (status === 'not_written' && (wait.edited || message.mes !== wait.observed))) return resume(false);
    if (!provider || provider !== currentProvider() || !['saved', 'not_written'].includes(status) ||
        rewriteJob(fresh, index)?.done === job.done) {
      resume(false);
      document.dispatchEvent(new CustomEvent('responseLinter.fixWarning', {
        detail: { messageId: String(id ?? index), warnings: [uncertain] },
      }));
      return;
    }
    resume(true, wait.boundarySaved);
  });
  return true;
}
