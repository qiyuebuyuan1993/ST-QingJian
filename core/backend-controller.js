import { getFreshContext, latestAIEntry } from './host-context.js';
import { buildRepairPlan, hasEnabledFeature } from './repair-service.js';
import { fixCoordinator } from './fix-coordinator.js';
import { messageHandler } from './message-handler.js';
import { messageModifier } from './message-modifier.js';
import { migrateWriteScope } from './settings-bootstrap.js';
import { effectiveSettings } from './profile-binding.js';

export class BackendController {
  isInitialized = false;
  settings = {};

  constructor(extensionName) {
    this.extensionName = extensionName;
  }

  initialize(settings) {
    if (!this.isInitialized) this.updateSettings(settings);
  }

  currentSettings() {
    const ctx = getFreshContext();
    const fresh = ctx?.extensionSettings?.[this.extensionName];
    const current = { ...this.settings, ...fresh };
    migrateWriteScope(current);
    return effectiveSettings(current, ctx);
  }

  get isRunning() { return messageHandler.isListening; }

  updateSettings(settings) {
    this.settings = { ...settings };
    migrateWriteScope(this.settings);
    this.isInitialized = true;
    const active = effectiveSettings(this.settings);
    fixCoordinator.updateSettings(active, () => this.currentSettings());
    this.listen(active.enabled === true && active.autoFix === true && hasEnabledFeature(active));
  }

  listen(enabled) {
    const wasRunning = this.isRunning;
    messageHandler.configure(() => {
      const current = this.currentSettings();
      return enabled ? current : { ...current, autoFix: false };
    }, enabled);
    if (this.isRunning !== wasRunning) {
      const name = this.isRunning ? 'backendStarted' : 'backendStopped';
      document.dispatchEvent(new CustomEvent('responseLinter.' + name, {
        detail: { timestamp: new Date(), status: this.getStatus() },
      }));
    }
  }

  start() { this.listen(true); }
  stop() { this.listen(false); }

  getStatus() {
    return { isInitialized: this.isInitialized, isRunning: this.isRunning, extensionName: this.extensionName,
      messageHandler: messageHandler.getStatus(), fixCoordinator: fixCoordinator.getStatus() };
  }

  getStatistics() {
    const stats = fixCoordinator.getStatistics();
    return { ...stats, totalValidations: 0, failedValidations: 0, totalFixAttempts: stats.totalTasks };
  }

  getFixStatistics() {
    const stats = fixCoordinator.getStatistics();
    return { ...stats, totalAttempts: stats.totalTasks };
  }

  resetStatistics() { fixCoordinator.resetStatistics(); }
  cleanup() {
    this.stop();
    fixCoordinator.cleanup();
  }

  getLatestAIMessage() { return messageHandler.getLatestAIMessage(); }

  plan(messageId) {
    return buildRepairPlan({ messageId, settings: this.currentSettings(), ctx: getFreshContext() });
  }

  async triggerManualFix(messageId) {
    if (!fixCoordinator.isEnabled) return { success: false, reason: '扩展未启用' };
    try {
      const plan = this.plan(messageId);
      if (plan.success && plan.settings.raw.enabled !== true) return { success: false, reason: '扩展未启用' };
      const result = plan.success ? await fixCoordinator.applyManual(plan)
        : { success: false, reason: plan.reason, suppressed: plan.suppressed === true };
      return { ...result, warnings: plan.warnings || [], calendarResult: plan.calendarResult || null };
    } catch (error) {
      return { success: false, reason: '修复过程出错', error: error.message };
    }
  }

  async previewSourceDisplay() {
    const latest = latestAIEntry(getFreshContext());
    if (!latest) return { success: false, reason: '没有找到 AI 回复。' };
    const { message, index } = latest;
    return messageModifier.modifyMessage(message.id ?? index, message.mes, 'restore-source-display',
      true, message.extra?.display_text);
  }

  previewLatestFix() {
    const latest = this.getLatestAIMessage();
    if (!latest) return { success: false, reason: '未找到AI消息' };
    const plan = this.plan(latest.id);
    return { success: plan.success, reason: plan.reason, messageId: latest.id, swipeId: plan.swipeId,
      originalContent: plan.content ?? latest.content, newContent: plan.fixedContent ?? latest.content,
      strategy: plan.strategy, strategies: plan.strategies, warnings: plan.warnings || [],
      calendarResult: plan.calendarResult };
  }

  // Older macros may ask for a rule preview. Never execute a rule from an archive.
  previewFix() { return { success: false, reason: '已移除通用规则修复，请使用“修复最新回复”。', newContent: '' }; }
  isPreviewCurrent(token) { return messageModifier.isPreviewCurrent(token); }
  confirmFix(id, confirmed, token = null) { return fixCoordinator.confirmFix(id, confirmed, token); }
  undoFix(id, steps = 1) { return fixCoordinator.undoFix(id, steps); }
  getFixHistory(id) { return messageModifier.getModificationHistory(id); }
  canUndoFix(id) { return messageModifier.canUndo(id); }
}

export function createBackendController(extensionName) {
  return new BackendController(extensionName);
}
