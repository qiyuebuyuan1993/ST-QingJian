import { getFreshContext, noteGenerationStarted, noteGenerationEnded, noteNavigation, noteFinalMessage,
  snapshotMessage, sameMessageState, chatIdentity, currentGenerationEpoch, memoryActive, isStreamingContext,
  isCurrentMessageTarget } from './host-context.js';
import { messageModifier } from './message-modifier.js';
import { refreshReasoningUI } from './message-write.js';
import { withMessageWriteLease } from './message-write-lease.js';
import { directRepair, filterIncomingFrames, incomingTarget, waitForRewrite } from './incoming-repair.js';
import { waitForMemory } from './memory-wait.js';
import { recordDiagnostic } from './diagnostics.js';
import { cancelRewriteWait, incomingSettings, reasoningOnly, rewriteJob } from './tuiqiao.js';
import { transformContent } from './repair-service.js';
import { cancelBodyRepair, installBodyRepair } from './body-repair.js';

let source = null;
let bindings = [];
let generation = null;
let readSettings;
let observe;
let handled = null;
function clearGeneration() {
  generation?.cancel.abort();
  generation?.detach?.();
  generation = null;
}

function sameIncomingCandidate(ctx, message) {
  return !!handled && handled.message === message && handled.chat === ctx.chat && handled.chatId === chatIdentity(ctx) &&
    handled.epoch === currentGenerationEpoch() && (handled.swipe ?? 0) === (message.swipe_id ?? 0);
}

export function alreadyHandledIncoming(ctx, message) {
  if (!sameIncomingCandidate(ctx, message)) return false;
  return handled.completed ? sameMessageState(message, handled.completed)
    : handled.mes === message.mes && handled.display === message.extra?.display_text;
}

function rememberIncoming(ctx, message) {
  handled = { message, chat: ctx.chat, chatId: chatIdentity(ctx), epoch: currentGenerationEpoch(),
    mes: message.mes, display: message.extra?.display_text, swipe: message.swipe_id };
}

// Non-streaming TT emits RECEIVED before rendering. Streaming TT can emit
// ENDED without awaiting it, then RECEIVED. Stay synchronous in both paths.
function onIncoming(index, type, ending = false) {
  const entry = generation;
  if (!entry || entry.target) return;
  const ctx = getFreshContext();
  if (!ending) {
    const current = ctx?.chat?.[index];
    entry.receipt = { index, type, message: current, swipe: current?.swipe_id, swipes: current?.swipes };
  }
  const message = incomingTarget(entry, ctx, index, type);
  if (!message || (entry.message === message && message.mes === entry.state.mes &&
      !entry.filtered?.extractedReasoning.length)) return;
  const stream = ctx.streamingProcessor;
  if (entry.frameStream && stream && stream !== entry.frameStream) return;
  if ((ending && !stream) || (stream && (stream.isFinished !== true || stream.isStopped ||
      stream.abortController?.signal?.aborted || Number(stream.messageId) !== index))) return;
  const settings = readSettings?.();
  if (!directRepair(settings)) return;
  entry.target = { index, type, message, streaming: !!stream, stop: stream?.abortController?.signal,
    swipe: message.swipe_id, swipes: message.swipes, text: message.mes, retry: false };
  applyIncoming(entry, ctx, settings);
}

function applyIncoming(entry, ctx, settings, lease = null) {
  const { index, message } = entry.target;
  try {
    const selected = incomingSettings(entry, ctx, index, settings);
    // A coordinated rewrite can change the body while our first write is
    // waiting. Only carry over a frame verified before that writer finished.
    const frame = entry.filtered;
    const afterRewrite = !!lease && entry.target.retry && entry.target.text !== message.mes &&
      (frame?.body === entry.target.text || frame?.rendered === entry.target.text);
    const outcome = messageModifier.repairIncoming(ctx, index, selected, lease, frame, afterRewrite);
    if (outcome) entry.filtered = null;
    entry.target.retry = !outcome;
    entry.target.text = message.mes;
    entry.target.swipe = message.swipe_id;
    entry.target.swipes = message.swipes;
    if (!outcome) return;
    if (!entry.rewrite) rememberIncoming(ctx, message);
    if (outcome.warnings.length) {
      document.dispatchEvent(new CustomEvent('responseLinter.fixWarning', {
        detail: { messageId: String(message.id ?? index), warnings: outcome.warnings },
      }));
    }
    if (ctx.streamingProcessor && (outcome.changed || outcome.reasoningChanged)) {
      // The streaming bubble already exists. TT will send its normal render
      // event and save; never emit a second edit or received event.
      const refresh = outcome.changed
        ? ctx.updateMessageBlock?.(index, message, { rerenderMessage: true })
        : undefined;
      Promise.resolve(refresh)
        .then(() => outcome.reasoningChanged ? refreshReasoningUI(index) : undefined)
        .catch(() => recordDiagnostic('write.incoming', { reason: 'refresh_failed' }));
    }
  } catch {
    recordDiagnostic('write.incoming', { messageIndex: index, reason: 'incoming_failed', success: false });
  }
}

// A stop, idle notification or busy queue can leave a rendered frame with
// no normal receipt. Never run layout repair or edit interrupted text here.
function collectRemainder(entry, ctx) {
  const target = entry.frameTarget;
  const frame = entry.filtered;
  if (!frame?.extractedReasoning.length || entry.cancel.signal.aborted || !directRepair(readSettings?.()) ||
      !isCurrentMessageTarget(target, ctx) || target.message.is_user || target.message.is_system ||
      messageModifier.activeWrites.has(target.message)) return;
  const before = snapshotMessage(target.message);
  if ((before.hasSwipe && before.swipe !== before.mes) ||
      (frame.body !== before.mes && frame.rendered !== before.mes)) return;
  const revision = messageModifier.revision;
  void withMessageWriteLease(ctx.chat, lease => {
    if (generation !== entry) return messageModifier.collectDelayed(target, frame, before, revision, lease);
    if (entry.cancel.signal.aborted || !isCurrentMessageTarget(target)) return;
    const result = messageModifier.recordFilteredFrame(target, { ...frame, final: false });
    if (result?.reasoningChanged) void refreshReasoningUI(target.index).catch(() => {});
  }).catch(() => recordDiagnostic('write.incoming', { reason: 'interrupted_frame_failed', success: false }));
}

// This second listener must allow Lexicon's own MESSAGE_RECEIVED listener
// to finalize its early request first. Both TT final events share one wait.
function handoff(entry, index) {
  if (!entry?.target || entry.target.index !== index) return;
  if (entry.handoff) return entry.handoff;
  if (!memoryActive() || typeof source.makeLast !== 'function' ||
      !directRepair(readSettings?.()) || entry.cancel.signal.aborted) return;
  const { message, type } = entry.target;
  entry.handoff = waitForRewrite(entry, lease => {
    const ctx = getFreshContext();
    const settings = readSettings?.();
    if (generation !== entry || !directRepair(settings) || entry.cancel.signal.aborted ||
        incomingTarget(entry, ctx, index, type) !== message || message.swipe_id !== entry.target.swipe ||
        message.swipes !== entry.target.swipes) return;
    if (entry.target.retry || message.mes !== entry.target.text) applyIncoming(entry, ctx, settings, lease);
    if (!entry.rewrite) rememberIncoming(ctx, message);
  }).then(reason => {
    // A writer loaded later can schedule its request after this listener.
    // Allow one final check at the end of the non-streaming receipt.
    if (!reason && !entry.target.streaming) entry.handoff = null;
    if (generation === entry && ['rewrite_timeout', 'rewrite_failed'].includes(reason)) {
      entry.cancel.abort();
      document.dispatchEvent(new CustomEvent('responseLinter.fixWarning', {
        detail: { messageId: String(message.id ?? index), warnings: ['未能确认词汇映射已经写回，请核对最新回复与记忆。'] },
      }));
    }
  });
  return entry.handoff;
}

// TT can return before displaying the stop button, so GENERATION_ENDED is
// not guaranteed. Its idle gate also covers these early exits. Older hosts
// without the export continue to use their normal lifecycle events.
async function waitForHostIdle(ctx) {
  const host = typeof ctx?.waitForGenerationIdle === 'function' ? ctx : await import('/script.js');
  if (typeof host.waitForGenerationIdle !== 'function') return false;
  await host.waitForGenerationIdle();
  return true;
}

function messageIndex(payload) {
  const value = payload && typeof payload === 'object'
    ? payload.messageId ?? payload.message_id ?? payload.mesid ?? payload.index ?? payload.id : payload;
  return typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
}

// A token can precede the host's update or arrive after it. If an early
// request would still see leaked reasoning, let it use the clean final frame.
const reasoningKey = Symbol.for('st.qingjian.reasoning.v1');
const reasoningProbe = Object.freeze({
  pending(index) {
    const settings = readSettings?.();
    if (!directRepair(settings) || !(settings.removeLeakedReasoning ?? settings.removeReasoning)) return false;
    const ctx = getFreshContext();
    const message = ctx?.chat?.[index];
    return !!message && transformContent(message.mes, reasoningOnly(settings), ctx).changed;
  },
});

// Always active for manual previews too; automatic listening can be disabled.
export function ensureRepairLifecycle(getSettings, onMessage) {
  if (getSettings) {
    cancelRewriteWait();
    if (!globalThis[reasoningKey]) globalThis[reasoningKey] = reasoningProbe;
    readSettings = getSettings;
    installBodyRepair(() => source && readSettings?.());
    observe = onMessage;
    // A new action or profile takes effect on the next generation.
    // Keep the host busy until the old turn ends, but stop processing it.
    generation?.cancel.abort();
    generation?.detach?.();
  }
  const ctx = getFreshContext();
  const next = ctx?.eventSource;
  const types = ctx?.eventTypes || ctx?.event_types;
  if (next === source && next?.on && types) return true;
  for (const [name, handler] of bindings) {
    if (source?.off) source.off(name, handler); else source?.removeListener?.(name, handler);
  }
  bindings = []; source = null; clearGeneration(); handled = null;
  noteGenerationEnded();
  noteFinalMessage();
  if (!next?.on || !types) return false;
  source = next;
  const on = (name, handler, first = false) => {
    if (!types[name]) return;
    if (first && typeof source.makeFirst === 'function') {
      // TT moves an existing handler. Some hosts only reorder listeners
      // registered with on(), others provide prependListener as makeFirst.
      if (typeof source.makeLast === 'function') source.on(types[name], handler);
      source.makeFirst(types[name], handler);
    } else source.on(types[name], handler);
    bindings.push([types[name], handler]);
  };
  const invalidate = reason => {
    cancelRewriteWait();
    messageModifier.invalidatePreviews(reason);
  };
  on('MESSAGE_SWIPED', payload => {
    const index = messageIndex(payload);
    noteNavigation(); clearGeneration(); invalidate('swipe_changed');
    recordDiagnostic('host.swipe', { messageIndex: index });
  });
  on('CHAT_CHANGED', () => {
    noteNavigation(); clearGeneration(); handled = null; invalidate('chat_changed');
    recordDiagnostic('host.chat_changed');
  });
  on('MESSAGE_SENT', index => {
    const entry = generation;
    const fresh = getFreshContext();
    const initial = entry?.initialUserPending;
    if (entry) entry.initialUserPending = false;
    // TT announces normal generation before appending its initiating user
    // message. Consume this exception once; later user messages cancel work.
    if (initial && entry.chat === fresh?.chat && entry.chatId === chatIdentity(fresh) &&
        Number(index) === entry.length && fresh.chat.length === entry.length + 1 &&
        (entry.length === 0 || (fresh.chat[entry.length - 1] === entry.message &&
          sameMessageState(entry.message, entry.state))) &&
        fresh.chat[entry.length]?.is_user === true) {
      preferRepair();
      entry.message = fresh.chat[entry.length];
      entry.length++;
      entry.state = snapshotMessage(entry.message);
      return;
    }
    noteNavigation(); clearGeneration(); invalidate('message_boundary');
  });
  for (const name of ['MESSAGE_DELETED', 'MESSAGE_SWIPE_DELETED']) {
    on(name, length => {
      const entry = generation;
      const fresh = getFreshContext();
      // TT starts a regeneration by deleting the previous assistant turn.
      if (name === 'MESSAGE_DELETED' && entry?.type === 'regenerate' && !entry.removed &&
          entry.chat === fresh?.chat && entry.chatId === chatIdentity(fresh) && !entry.message?.is_user &&
          length === entry.length - 1 && fresh.chat.length === length && fresh.chat.at(-1) === entry.previous) {
        entry.removed = true;
        entry.length = length;
        entry.message = entry.previous;
        entry.state = snapshotMessage(entry.message);
        return;
      }
      noteNavigation(); clearGeneration(); invalidate('message_boundary');
    });
  }
  const receive = (index, type) => {
    onIncoming(Number(index), type);
    if (generation && !generation.rewrite && generation.receipt?.message) {
      generation.rewrite = rewriteJob(getFreshContext(), Number(index));
    }
    if (!generation && !isStreamingContext(getFreshContext())) {
      // A receipt carries only an index. After a navigation it may describe
      // the old chat or swipe. Only a matching generation can lift that guard.
      if (!types.GENERATION_STARTED) noteFinalMessage();
      observe?.(Number(index), 'received');
    }
  };
  const preferRepair = () => {
    if (types.MESSAGE_RECEIVED && typeof source.makeFirst === 'function' &&
        typeof source.makeLast === 'function' && directRepair(readSettings?.())) {
      source.makeFirst(types.MESSAGE_RECEIVED, receive);
    }
  };
  on('GENERATION_STARTED', (type, options, dryRun) => {
    if (dryRun === true || type === 'quiet') return;
    const fresh = getFreshContext();
    const message = fresh?.chat?.at(-1);
    const protectPrevious = handled?.completed && message && sameIncomingCandidate(fresh, message) &&
      sameMessageState(message, handled.completed) &&
      directRepair(readSettings?.()) && [undefined, null, '', 'normal', 'generation', 'continue', 'regenerate', 'swipe'].includes(type);
    // MVU can move the rewrite listener to the front on this event.
    // Restore only our own sanitizer's priority. Leave the writer ahead of the handoff.
    preferRepair();
    clearGeneration();
    handled = null;
    generation = { cancel: new AbortController(), type, signal: options?.signal, previous: fresh?.chat?.at(-2), chat: fresh?.chat, chatId: chatIdentity(fresh), message, state: snapshotMessage(message),
      length: fresh?.chat?.length,
      initialUserPending: [undefined, null, '', 'normal', 'generation'].includes(type) && options?.automatic_trigger !== true };
    noteGenerationStarted(); invalidate('generation_started');
    recordDiagnostic('host.generation_started');
    const entry = generation;
    void waitForHostIdle(fresh).then(async idle => {
      if (!idle || generation !== entry) return;
      await entry.handoff;
      if (generation === entry) settled();
    }).catch(() => {});
    if (protectPrevious) return waitForMemory(entry);
  });
  const afterReceipt = index => {
    const entry = generation;
    if (entry?.target && !entry.target.streaming && !entry.handoff) return handoff(entry, Number(index));
  };
  on('GENERATION_AFTER_COMMANDS', (type, options, dryRun) => {
    // All STARTED listeners have now run, including late MVU integrations.
    // Continuations and new swipes do not have an initiating MESSAGE_SENT.
    if (!generation || dryRun === true || type === 'quiet' || !directRepair(readSettings?.())) return;
    preferRepair();
    if (types.MESSAGE_RECEIVED && typeof source.makeLast === 'function') {
      source.makeLast(types.MESSAGE_RECEIVED, afterReceipt);
    }
  });
  on('STREAM_TOKEN_RECEIVED', () => {
    const entry = generation;
    if (!entry || entry.detach || entry.target || entry.cancel.signal.aborted) return;
    const settings = readSettings?.();
    if (!directRepair(settings)) return;
    try { filterIncomingFrames(entry, settings, () => generation === entry && directRepair(readSettings?.())); }
    catch { recordDiagnostic('write.incoming', { success: false, reason: 'frame_unavailable' }); }
  });
  const interrupted = (entry, stream) => entry.cancel.signal.aborted || entry.signal?.aborted ||
    entry.target?.stop?.aborted || stream?.isStopped || stream?.abortController?.signal?.aborted ||
    (stream && stream.isFinished !== true);
  const settled = (stopped = false) => {
    const entry = generation;
    if (!entry) return;
    const fresh = getFreshContext();
    const stream = fresh?.streamingProcessor;
    if (entry.filtered && (!stream || (stream === entry.frameStream && stream.messageId === entry.frameTarget.index))) {
      collectRemainder(entry, fresh);
    }
    if (stopped) entry.cancel.abort();
    const index = (fresh?.chat?.length ?? 0) - 1;
    const message = incomingTarget(entry, fresh, index, stream?.type ?? entry.type);
    const valid = message && !interrupted(entry, stream) && (!stream || Number(stream.messageId) === index) &&
      (entry.message !== message || !sameMessageState(message, entry.state));
    if (!valid) {
      // A final render or receipt can still arrive after stop, edit or abort.
      noteNavigation();
    } else if (entry.target && handled?.message === entry.target.message) {
      // A synchronous program rewrite may finish between lease checks.
      // Keep the final observation separate from our own repair snapshot.
      handled.completed = snapshotMessage(entry.target.message);
    }
    clearGeneration();
    noteGenerationEnded();
    recordDiagnostic('host.generation_ended');
    messageModifier.invalidateStalePreviews('generation_ended');
    if (!valid) return;
    noteFinalMessage();
    observe?.(index, 'settled', entry.rewrite);
  };
  const finish = stopped => {
    const entry = generation;
    if (!entry) return;
    const ctx = getFreshContext();
    const stream = ctx?.streamingProcessor;
    const index = (ctx?.chat?.length ?? 0) - 1;
    if (stopped || interrupted(entry, stream)) return settled(stopped);
    if (stream) onIncoming(index, stream.type, true);
    const finished = stream && handoff(entry, index);
    if (finished) return finished.then(() => { if (generation === entry) settled(); });
    settled();
  };
  on('GENERATION_ENDED', () => finish(false), true);
  on('GENERATION_STOPPED', () => {
    const ctx = getFreshContext();
    if (ctx?.chat?.length) cancelBodyRepair(ctx, ctx.chat.length - 1);
    if (cancelRewriteWait()) noteNavigation();
    return finish(true);
  }, true);
  on('MESSAGE_RECEIVED', receive, true);
  on('MESSAGE_RECEIVED', index => handoff(generation, Number(index)));
  on('MESSAGE_RECEIVED', afterReceipt);
  for (const name of ['MESSAGE_UPDATED', 'MESSAGE_EDITED', 'CHARACTER_MESSAGE_RENDERED']) {
    on(name, payload => {
      const index = messageIndex(payload);
      if (name === 'MESSAGE_EDITED' && generation) {
        const fresh = getFreshContext();
        if (generation.target?.index === index || index === fresh?.chat?.length - 1) {
          generation.cancel.abort();
        }
      }
      messageModifier.invalidateStalePreviews('message_changed');
      recordDiagnostic('host.message_updated', { messageIndex: index });
      if (name === 'MESSAGE_EDITED') observe?.(index, 'edited');
      else if (!generation) observe?.(index, 'rendered');
    });
  }
  return true;
}
