import { captureMessageTarget, findMessage, getFreshContext, isAutoRepairReady,
  isCurrentMessageTarget, isStreamingContext } from './host-context.js';
import { messageModifier } from './message-modifier.js';
import { buildRepairPlan } from './repair-service.js';
import { withMessageWriteLease } from './message-write-lease.js';
import { recordDiagnostic } from './diagnostics.js';

function notify(name, detail) {
  document.dispatchEvent(new CustomEvent('responseLinter.' + name, {
    detail: { ...detail, timestamp: new Date() },
  }));
}

const rejected = reason => ({ success: false, reason });

// The shared chat coordinator is the only queue. Manual plans keep their
// original text. An automatic request reads the writer's final text in turn.
export class FixCoordinator {
  waiting = 0;
  running = 0;
  isEnabled = false;
  autoFixEnabled = false;
  requireConfirmation = true;

  constructor() {
    this.resetStatistics();
  }

  updateSettings(settings, getSettings) {
    this.isEnabled = settings.enabled === true;
    this.autoFixEnabled = settings.autoFix === true;
    this.requireConfirmation = settings.defaultAutoFixAction === 'preview';
    messageModifier.setEnabled(this.isEnabled, getSettings);
  }

  async applyManual(plan) {
    if (!this.isEnabled) return rejected('扩展未启用');
    if (!plan?.success) return rejected(plan?.reason || '修复计划无效');
    const ctx = getFreshContext();
    const { index, message } = findMessage(ctx, plan.messageId);
    if (!message || message !== plan.message) return rejected('消息已切换，请重新修复');
    const target = captureMessageTarget(ctx, index);
    return this.run(target, null, plan);
  }

  async run(target, readSettings, manualPlan) {
    const revision = messageModifier.revision;
    const automatic = !!readSettings;
    const { message, boundary, index } = target;
    const messageId = String(target.id ?? index);
    let entered = false;
    this.waiting++;
    if (automatic) recordDiagnostic('repair.queued', { swipeId: target.swipe, rawLength: message.mes?.length });
    try {
      const result = await withMessageWriteLease(boundary.chat, async lease => {
        entered = true;
        this.waiting--;
        this.running++;
        const ctx = getFreshContext();
        if (!this.isEnabled || messageModifier.revision !== revision) return rejected('设置已变化，本次修复已取消');
        if (!isCurrentMessageTarget(target, ctx) || message.is_user || message.is_system) {
          return rejected('聊天、楼层或候选回复已切换，本次修复已取消');
        }
        if (isStreamingContext(ctx)) return rejected('回复仍在流式生成，请等待生成完成');
        let plan = manualPlan;
        if (automatic) {
          const settings = readSettings();
          if (!this.autoFixEnabled || settings?.enabled !== true || settings.autoFix !== true ||
              message !== boundary.tail || !isAutoRepairReady(ctx, message)) {
            return rejected('自动修复已过期，未修改历史消息');
          }
          plan = buildRepairPlan({ ctx, settings, messageId, automatic: true });
        }
        if (!plan.success) return { ...rejected(plan.reason), warnings: plan.warnings };
        if (plan.message !== message || typeof plan.fixedContent !== 'string') return rejected('修复目标已变化');
        this.statistics.totalTasks++;
        const { content, fixedContent, strategy, expectedState, warnings } = plan;
        const { writeScope, defaultAutoFixAction, autoFix } = plan.settings.raw;
        const policy = { writeScope, defaultAutoFixAction, autoFix };
        const preview = this.requireConfirmation || defaultAutoFixAction === 'preview';
        const applied = await messageModifier.modifyMessage(messageId, fixedContent, strategy,
          preview, content, { lease, expectedState, warnings, writeScope, policy });
        const displayWarning = automatic && applied.success && applied.displayOnly && writeScope !== 'display';
        return { ...applied, reason: applied.metadata?.reason, warnings: displayWarning
          ? [...warnings, '这次未能在收录前修复，只改了显示。模型仍能读到原文。需要清理时，请在千千结空闲后选「同时改原文」。']
          : warnings };
      });
      if (result.success) {
        this.statistics.successfulFixes++;
        notify('fixApplied', { messageId, modificationResult: result });
      } else if (result.metadata && !result.metadata.requiresConfirmation) {
        this.statistics.failedFixes++;
      }
      return result;
    } catch (error) {
      this.statistics.failedFixes++;
      return rejected(error.message || '修复失败');
    } finally {
      if (entered) this.running--;
      else this.waiting--;
      notify('fixStatisticsChanged');
    }
  }

  async confirmFix(messageId, confirmed, token) {
    const result = await messageModifier.confirmModification(messageId, confirmed, token);
    if (confirmed && result.success) {
      this.statistics.successfulFixes++;
      notify('fixConfirmed', { messageId, warnings: result.warnings || [], result });
    } else if (!confirmed && result.metadata?.reason === '用户取消修改') {
      this.statistics.userCancellations++;
      notify('fixCancelled', { messageId });
    }
    return result;
  }

  async undoFix(messageId, steps) {
    const result = await messageModifier.undoModification(messageId, steps);
    if (result.success) notify('fixUndone', { messageId, steps, result });
    return result;
  }

  get isProcessing() { return this.waiting + this.running > 0; }

  resetStatistics() {
    this.statistics = { totalTasks: 0, successfulFixes: 0, failedFixes: 0, userCancellations: 0 };
  }

  getStatistics() {
    const { successfulFixes, totalTasks } = this.statistics;
    return { ...this.statistics, queueLength: this.waiting, isProcessing: this.isProcessing,
      successRate: totalTasks ? Math.round(100 * successfulFixes / totalTasks) : 0 };
  }

  getStatus() {
    return { isEnabled: this.isEnabled, autoFixEnabled: this.autoFixEnabled,
      requireConfirmation: this.requireConfirmation, queueLength: this.waiting,
      isProcessing: this.isProcessing, statistics: this.getStatistics() };
  }

  cleanup() {
    messageModifier.cancelPending('cleanup');
    messageModifier.clearHistory();
  }
}

export const fixCoordinator = new FixCoordinator();
