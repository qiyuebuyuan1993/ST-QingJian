import { captureMessageTarget, chatIdentity, findMessage, getFreshContext, isCurrentMessageTarget,
  isStreamingContext, memoryActive, sameMessageState, sameTextSnapshot, snapshotMessage, canCollectReasoning } from './host-context.js';
import { waitForMemory } from './memory-wait.js';
import { transformContent } from './repair-service.js';
import { recordDiagnostic } from './diagnostics.js';
import { withMessageWriteLease, ownsWriteLease } from './message-write-lease.js';
import { applyText, reasoningStateChanged, rollbackText, saveChange } from './message-write.js';
import { withoutDisplay } from './display-text.js';
import { mergeReasoningText } from './reasoning-sanitizer.js';
import { rewriteBusy, rewriteJob } from './tuiqiao.js';

let previewSequence = 0;
const failure = (reason, details) => ({ success: false, metadata: { reason, ...details } });
const unavailable = '当前回复的推理栏无法安全写入，已保留原文。';

function withCollectedReasoning(state, extracted) {
  const segments = Array.isArray(extracted)
    ? extracted.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : [];
  if (!segments.length) return state;
  const next = { ...state };
  const merged = mergeReasoningText(state.reasoning, segments);
  if (merged) {
    next.hasReasoning = true;
    next.reasoning = merged;
    if (!state.hasReasoningType || !state.reasoningType) {
      next.hasReasoningType = true;
      next.reasoningType = 'parsed';
    }
  }
  if (state.hasSwipeInfo && !state.swipeExtraSame) {
    const swipeBase = state.hasSwipeReasoning ? state.swipeReasoning : state.reasoning;
    const mergedSwipe = mergeReasoningText(swipeBase, segments);
    if (mergedSwipe) {
      next.hasSwipeReasoning = true;
      next.swipeReasoning = mergedSwipe;
      if (!state.hasSwipeReasoningType || !state.swipeReasoningType) {
        next.hasSwipeReasoningType = true;
        next.swipeReasoningType = state.reasoningType || 'parsed';
      }
    }
  }
  return next;
}

function previewDetail(request) {
  const { messageId, token, scope, originalContent, newContent, strategy, warnings, extractedReasoning } = request;
  return { messageId, token, target: { ...scope }, originalContent, newContent, strategy,
    warnings: [...warnings], collectedReasoning: [...(extractedReasoning || [])], timestamp: new Date() };
}

export class MessageModifier {
  history = new WeakMap();
  activeWrites = new Set();
  pendingModifications = new Map();
  isEnabled = false;
  revision = 0;

  setEnabled(enabled, getSettings) {
    this.isEnabled = enabled;
    this.getSettings = getSettings;
    this.cancelPending(enabled ? 'settings_changed' : 'disabled');
  }

  // Settings can also be replaced by the host without a panel change event.
  // Pin the permissions used to prepare this request until saving starts.
  allowed({ revision, policy }) {
    if (!this.isEnabled || revision !== this.revision) return false;
    if (!this.getSettings) return true;
    const current = this.getSettings();
    return current.enabled === true && (!policy ||
      (current.defaultAutoFixAction === policy.defaultAutoFixAction &&
       current.autoFix === policy.autoFix));
  }

  cancelPending(reason) {
    this.revision++;
    this.invalidatePreviews(reason);
  }

  async modifyMessage(id, newContent, strategy = 'manual', preview = false, expectedContent = null, options = {}) {
    if (!this.isEnabled) return failure('消息修改服务未启用');
    this.invalidateStalePreviews('message_changed');
    if (this.pendingModifications.size) return failure('请先确认或取消当前修复预览');

    const messageId = String(id);
    const ctx = getFreshContext();
    const { message, index } = findMessage(ctx, messageId);
    if (!message || message.is_user || message.is_system) return failure('找不到指定的 AI 回复');
    const target = captureMessageTarget(ctx, index);
    if (isStreamingContext(ctx) || !isCurrentMessageTarget(target, ctx)) return failure('回复尚未完成，请等待生成结束');
    if (rewriteJob(ctx, index)) return failure(rewriteBusy);
    if (typeof message.mes !== 'string') return failure('未读取到当前回复的原文。');
    const release = strategy === 'restore-source-display';
    const originalContent = release ? message.extra?.display_text : message.mes;
    if (release && (!preview || newContent !== message.mes ||
        typeof message.extra?.display_text !== 'string')) return failure('当前回复没有需要移除的显示副本。');
    if (typeof newContent !== 'string' || !newContent.trim()) {
      return failure('清理后没有可显示的正文，已保留原回复。');
    }
    if ((expectedContent !== null && expectedContent !== originalContent) ||
        (options.expectedState && !sameMessageState(message, options.expectedState))) {
      return failure('消息已发生变化，请重新检查后修复');
    }
    if (!release && originalContent === newContent) return { success: true, messageId, originalContent, newContent };

    // Pin the text fields, before any wait.
    const before = snapshotMessage(message);
    const extractedReasoning = !release && Array.isArray(options.extractedReasoning) ? options.extractedReasoning : [];
    if (extractedReasoning.length && before.hasSwipe && before.mes !== before.swipe) {
      return failure('当前回复与所选候选页尚未同步，已保留原文。请确认翻页后重试。');
    }
    if (extractedReasoning.length && !canCollectReasoning(message)) return failure(unavailable);
    const after = withCollectedReasoning(
      withoutDisplay(before, { otherSource: newContent }),
      extractedReasoning,
    );
    if (!release) {
      after.mes = newContent;
      if (before.hasSwipe) after.swipe = newContent;
    }
    const request = { messageId, target, scope: { mode: release ? 'restore' : 'source' }, before, after, revision: this.revision,
      policy: options.policy, originalContent, newContent, strategy, warnings: options.warnings || [], extractedReasoning };
    if (!this.allowed(request)) return failure('设置已变化，本次修复已取消');
    if (!preview) return this.apply(request, options.lease);

    request.token = ++previewSequence;
    this.pendingModifications.set(messageId, request);
    recordDiagnostic('preview.created', { swipeId: target.swipe, pendingCount: 1 });
    document.dispatchEvent(new CustomEvent('responseLinter.confirmationRequired', { detail: previewDetail(request) }));
    return { ...failure('等待用户确认', { requiresConfirmation: true }), messageId, originalContent, newContent };
  }

  getPendingModifications() {
    return Array.from(this.pendingModifications.values(), previewDetail);
  }

  isPreviewCurrent(token) {
    const request = this.pendingModifications.values().next().value;
    const ctx = getFreshContext();
    return !!request && request.token === token && this.allowed(request) &&
      isCurrentMessageTarget(request.target, ctx) && !isStreamingContext(ctx) &&
      sameMessageState(request.target.message, request.before);
  }

  invalidatePreviews(reason, staleOnly = false) {
    for (const [messageId, request] of this.pendingModifications) {
      if (staleOnly && this.isPreviewCurrent(request.token)) continue;
      this.pendingModifications.delete(messageId);
      recordDiagnostic('preview.invalidated', { reason, swipeId: request.target.swipe });
      document.dispatchEvent(new CustomEvent('responseLinter.previewInvalidated', {
        detail: { messageId, token: request.token, reason },
      }));
    }
  }

  invalidateStalePreviews(reason) { this.invalidatePreviews(reason, true); }

  async confirmModification(id, confirmed, token = null) {
    const messageId = String(id);
    const request = this.pendingModifications.get(messageId);
    if (!request) return failure('没有待确认的修改');
    if (token !== null && token !== request.token) {
      recordDiagnostic('preview.rejected', { reason: 'token_mismatch' });
      return failure('预览已过期，请使用当前预览');
    }
    const current = this.isPreviewCurrent(request.token);
    this.pendingModifications.delete(messageId);
    if (!confirmed) return { ...failure('用户取消修改'), messageId };
    if (!current) return failure('消息或启用状态已变化，请重新修复');
    const { boundary, index, message } = request.target;
    if (rewriteJob(getFreshContext(), index)) return failure(rewriteBusy);
    // A scan can begin while the preview is open. Keep its exact snapshot
    // pinned and let commit recheck it after the bounded, lock-free wait.
    if (request.before.mes !== request.after.mes && message === boundary.tail && memoryActive()) {
      await waitForMemory({ ...boundary, state: request.before, cancel: new AbortController() });
    }
    recordDiagnostic('preview.confirmed', { swipeId: request.target.swipe });
    return this.apply(request);
  }

  async apply(request, lease) {
    const { messageId, originalContent, newContent, strategy, target, before, after, warnings } = request;
    const result = await this.commit(request, lease);
    if (result.success) this.record(target, originalContent, newContent, strategy, before, after);
    return { ...result, messageId, originalContent, newContent, warnings };
  }

  async commit(request, lease) {
    const { target } = request;
    const allowed = () => this.allowed(request);
    const write = held => {
      if (!allowed()) return failure('设置已变化，本次修复已取消');
      if (this.activeWrites.has(target.message)) return failure('此消息正在保存，请稍后重试');
      return saveChange(request, held, this.activeWrites, allowed);
    };
    try {
      return await (lease ? write(lease) : withMessageWriteLease(target.boundary.chat, write));
    } catch (error) {
      return failure('消息修改或保存失败', { error: error.message });
    }
  }

  async undoModification(id, steps = 1) {
    const messageId = String(id);
    if (!this.isEnabled) return failure('消息修改服务未启用');
    const { ctx, index, message, entries: chain } = this.historyFor(messageId);
    if (isStreamingContext(ctx)) return failure('回复尚未完成，请等待生成结束');
    const latest = chain.at(-1);
    if (!latest || !Number.isInteger(steps) || steps < 1) return failure('没有可撤销的修改或撤销步数无效');
    if (!sameMessageState(message, latest.after)) return failure('消息已被编辑，请勿覆盖后续修改');
    const offset = Math.max(0, chain.length - steps);
    const after = chain[offset].before;
    const result = await this.commit({ target: captureMessageTarget(ctx, index), messageId,
      before: latest.after, after, revision: this.revision });
    if (result.success) {
      chain.splice(offset);
      this.invalidateStalePreviews('undo');
    }
    return { ...result, messageId, newContent: after.display ?? after.mes };
  }

  // A verified frame can contribute reasoning without authorizing a body
  // rollback. TT and ST both remove line-end whitespace in cleanUpMessage.
  recordFilteredFrame(target, frame, afterRewrite = false) {
    const { message, index } = target;
    if (!frame || frame.message !== message || (frame.extractedReasoning.length && !canCollectReasoning(message))) return null;
    const received = snapshotMessage(message);
    if (received.hasSwipe && received.swipe !== received.mes) return null;
    const exact = frame.body === received.mes;
    const trimmed = !exact && frame.extractedReasoning.length > 0 &&
      frame.body.replace(/[^\S\r\n]+$/gm, '') === received.mes;
    if (!exact && !trimmed && frame.rendered !== received.mes && !afterRewrite) return null;
    const reversible = frame.final && (exact || trimmed) && !afterRewrite;
    if (!reversible && !frame.extractedReasoning.length) return null;
    // TT or a decorator may have mirrored an already filtered last frame.
    // The source is clean here, so the normal transform below would be a no-op.
    const cleaned = reversible ? withoutDisplay(received, { otherSource: frame.text, incoming: true }) : received;
    const after = withCollectedReasoning(cleaned, frame.extractedReasoning);
    const reasoningChanged = reasoningStateChanged(received, after);
    if (!sameTextSnapshot(after, received)) {
      try { applyText(message, after); }
      catch (error) { rollbackText(message, received, after); throw error; }
    }
    if (reversible) {
      const original = trimmed ? frame.text.replace(/[^\S\r\n]+$/gm, '') : frame.text;
      const before = { ...cleaned, mes: original };
      if (cleaned.hasSwipe) before.swipe = original;
      this.record(target, original, after.mes, frame.strategies.join(','), before, after);
    }
    recordDiagnostic('write.incoming', { messageIndex: index, success: true, streaming: true });
    return {
      repaint: !!received.display && received.display !== received.mes && !after.hasDisplay,
      reasoningChanged,
    };
  }

  // When another writer outlives the generation the host may have saved
  // already. Recheck the original candidate and commit only its metadata.
  async collectDelayed(target, frame, before, revision, lease) {
    if (revision !== this.revision || !isCurrentMessageTarget(target) ||
        !sameMessageState(target.message, before) || !canCollectReasoning(target.message)) return;
    const after = withCollectedReasoning(before, frame.extractedReasoning);
    if (sameTextSnapshot(before, after)) return;
    return this.commit({ target, before, after, revision, messageId: String(target.id ?? target.index) }, lease);
  }

  // TT owns the render and save. Never let a late queued callback mutate this turn.
  repairIncoming(ctx, index, settings, heldLease = null, frame = null, afterRewrite = false) {
    const message = ctx.chat[index];
    const target = captureMessageTarget(ctx, index);
    if (!this.isEnabled || this.activeWrites.has(message)) return false;
    let accepting = true;
    let outcome = null;
    const apply = lease => {
      if (!accepting || !ownsWriteLease(lease, ctx.chat)) return;
      const filtered = frame && isCurrentMessageTarget(target) ? this.recordFilteredFrame(target, frame, afterRewrite) : null;
      const before = snapshotMessage(message);
      const result = transformContent(before.mes, settings, ctx);
      if (!result.changed) {
        outcome = {
          changed: !!filtered?.repaint,
          reasoningChanged: !!filtered?.reasoningChanged,
          warnings: result.warnings,
        };
        return;
      }
      const extractedReasoning = result.details.reasoning?.extracted ?? [];
      if (extractedReasoning.length && !canCollectReasoning(message)) {
        outcome = { changed: false, reasoningChanged: false, warnings: [...result.warnings, unavailable] };
        return;
      }
      const after = withCollectedReasoning(
        withoutDisplay(before, { otherSource: result.content, incoming: true }),
        extractedReasoning,
      );
      after.mes = result.content;
      if (before.hasSwipe) after.swipe = after.mes;
      const reasoningChanged = !!filtered?.reasoningChanged || reasoningStateChanged(before, after);
      const fresh = getFreshContext();
      if (!isCurrentMessageTarget(target, fresh) || target.boundary.tail !== message ||
          !sameMessageState(message, before)) return;
      // A non-streaming TT reply can have no selected candidate until
      // after RECEIVED. Readers include its index in the memory fingerprint.
      // Initialize only the missing first candidate. TT still owns swipe_info.
      const first = !ctx.streamingProcessor && before.swipes === undefined &&
        before.swipeId === undefined && message.swipe_info === undefined ? [after.mes] : null;
      try {
        applyText(message, after);
        if (first) {
          message.swipes = first;
          message.swipe_id = 0;
        }
        const written = snapshotMessage(message);
        const undo = written.hasSwipe
          ? { ...before, swipe: before.mes, hasSwipe: true, swipes: written.swipes, swipeId: written.swipeId }
          : before;
        this.record(target, before.mes, after.mes, result.strategies.join(','), undo, written);
        outcome = { changed: true, reasoningChanged, warnings: result.warnings };
      } catch (error) {
        if (first && message.swipes === first) {
          delete message.swipes;
          if (message.swipe_id === 0) delete message.swipe_id;
        }
        rollbackText(message, before, after);
        throw error;
      }
    };
    if (heldLease) apply(heldLease);
    else {
      const work = withMessageWriteLease(ctx.chat, apply);
      accepting = false;
      void work.catch(() => recordDiagnostic('write.incoming', { messageIndex: index, success: false, reason: 'error' }));
    }
    if (outcome?.changed) recordDiagnostic('write.incoming', { messageIndex: index, success: true, swipeId: message.swipe_id });
    return outcome;
  }

  // A new edit or an intervening rewrite starts a new undo chain. No record
  // is allowed to restore text from before somebody else's change.
  record(target, originalContent, modifiedContent, strategy, before, after) {
    const { message, index, id, boundary: { chat, chatId } } = target;
    const messageId = String(id ?? index);
    const previous = this.history.get(message);
    const entries = previous?.chat === chat && previous.chatId === chatId && previous.id === id
      && sameTextSnapshot(before, previous.entries.at(-1)?.after) ? previous.entries : [];
    entries.push({ messageId, originalContent, modifiedContent, strategy, before, after,
      timestamp: new Date() });
    if (entries.length > 10) entries.shift();
    this.history.set(message, { chat, chatId, id, entries });
  }

  historyFor(messageId) {
    const ctx = getFreshContext();
    const { index, message } = findMessage(ctx, messageId);
    const chain = this.history.get(message);
    if (chain && (chain.chat !== ctx.chat || chain.chatId !== chatIdentity(ctx) || chain.id !== message.id ||
        message.is_user || message.is_system || chain.entries.at(-1)?.after.swipeId !== message.swipe_id)) {
      this.history.delete(message);
    }
    return { ctx, index, message, entries: this.history.get(message)?.entries ?? [] };
  }

  getModificationHistory(messageId) {
    return this.historyFor(messageId).entries.map(({ messageId, originalContent, modifiedContent, strategy, timestamp }) =>
      ({ messageId, originalContent, modifiedContent, strategy, timestamp }));
  }

  canUndo(messageId) {
    const { ctx, message, entries } = this.historyFor(messageId);
    return this.isEnabled && !isStreamingContext(ctx) && sameMessageState(message, entries.at(-1)?.after);
  }

  clearHistory(messageId = null) {
    if (messageId == null) this.history = new WeakMap();
    else this.history.delete(findMessage(getFreshContext(), messageId).message);
  }
}

export const messageModifier = new MessageModifier();
