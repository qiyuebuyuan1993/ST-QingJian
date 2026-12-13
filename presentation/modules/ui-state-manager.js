// 清笺 · 回复整理
// Legacy rule lists, guides and statistics are intentionally absent.
import { getFreshContext, repairTarget, isStreamingContext } from '../../core/host-context.js';
import { hasEnabledFeature } from '../../core/repair-service.js';

function getCurrentExtensionSettings() {
  try {
    const root = getFreshContext()?.extensionSettings || window.extension_settings;
    return root?.['response-linter'] || {};
  } catch {
    return window.extension_settings?.['response-linter'] || {};
  }
}

export class UIStateManager {
  constructor() {
    this.isExtensionEnabled = false;
    this.isAutoFixEnabled = false;
  }

  static async initialize() {
    if (!window.ResponseLinter) window.ResponseLinter = {};
    const uiStateInstance = new UIStateManager();
    window.ResponseLinter.UIState = uiStateInstance;
    window.UIState = uiStateInstance;
  }

  updateStatusIndicator() {
    try {
      const indicator = $('#rl-status-indicator');
      const backendStatus = window.backendController
        ? window.backendController.getStatus()
        : { isRunning: false };
      const settings = getCurrentExtensionSettings();
      const hasFeature = hasEnabledFeature(settings);
      if (!this.isExtensionEnabled) {
        indicator.removeClass('active warning error').addClass('disabled');
        indicator.attr('title', '扩展已禁用');
      } else if (!hasFeature) {
        indicator.removeClass('active disabled error').addClass('warning');
        indicator.attr('title', '未启用任何回复修复功能');
      } else if (!backendStatus.isRunning) {
        indicator.removeClass('active disabled error').addClass('warning');
        indicator.attr('title', '自动修复未运行（手动修复仍可用）');
      } else {
        indicator.removeClass('disabled warning error').addClass('active');
        indicator.attr('title', '扩展运行中');
      }
    } catch (error) {
      console.error('更新状态指示器失败:', error);
    }
  }

  updateStatistics() {
    this.refreshManualFixButton();
  }

  /**
   * Refresh the two top-level repair actions from the current chat/settings.
   * Does not depend on a window settings mirror or any legacy rules.
   */
  refreshManualFixButton() {
    try {
      const settings = getCurrentExtensionSettings();
      const enabled = Object.prototype.hasOwnProperty.call(settings, 'enabled')
        ? settings.enabled === true
        : this.isExtensionEnabled === true;
      this.isExtensionEnabled = enabled;
      const latestMessageId = this.getLatestAIMessageId();
      const preview = settings.defaultAutoFixAction === 'preview';
      const target = repairTarget(settings.writeScope);
      const streaming = isStreamingContext(getFreshContext());
      const canUndo = latestMessageId !== null && window.backendController?.canUndoFix(latestMessageId);
      const available = hasEnabledFeature(settings);
      const start = !enabled || !available;
      const blocker = !window.backendController ? '清笺还在加载，请稍候。'
        : streaming ? '回复还在生成，请等它写完。'
        : !start && latestMessageId === null ? '还没有 AI 回复。收到回复后就能修复。' : '';
      const help = start
        ? (!available ? '开启手动预览，先检查推理泄漏。可勾选其他项目。'
          : '启用后按已选项目手动预览，不会自动检查。')
        : settings.autoFix ? (preview ? '新回复有问题时会弹出预览。' : '新回复会自动修复，不再弹出预览。')
        : preview ? '仅检查当前聊天的最新一条 AI 回复。' : '立即修改最新一条 AI 回复，跳过预览。';
      const first = !start && settings.autoFix && !preview && target.mode !== 'display';
      const scopeHelp = first && target.displayOnly ? '新回复自动改原文。手动修复只改显示。'
        : target.displayOnly ? '只改显示，记忆和模型仍读取原文。'
        : preview || start ? '确认应用后会修改聊天原文。'
        : target.memoryActive ? '会改聊天原文，千千结可能重做摘要。'
        : '会改聊天原文，影响后续模型读取。';
      const shortcut = !first || !settings.removeLeakedReasoning;
      $('#rl-quick-setup').prop('hidden', !shortcut);
      $('#rl-begin-preview').prop('hidden', !start).prop('disabled', !!this.busy || streaming || !window.backendController);
      $('#rl-begin-preview').text(latestMessageId === null ? '启用手动预览' : '启用并预览最新回复');
      $('#rl-manual-fix').prop('hidden', start).prop('disabled', start || !!blocker || !!this.busy);
      $('#rl-undo-fix').prop('disabled', !canUndo || streaming || !!this.busy);
      $('#rl-manual-fix').text(this.busy === 'apply' ? '检查中…' : preview ? '预览最新回复' : target.displayOnly ? '直接修复显示' : '直接修复原文');
      $('#rl-main-panel-status').text(!enabled ? '未启用' : !available ? '待选择' : settings.autoFix ? '自动检查' : '手动检查');
      $('#rl-scope-help').text(scopeHelp).toggleClass('rl-writes-source', !target.displayOnly || first);
      $('#rl-undo-help').prop('hidden', !canUndo);
      $('#rl-action-help').text(blocker || help);
    } catch (error) {
      console.warn('刷新手动修复按钮失败:', error);
    }
  }

  getLatestAIMessageId() {
    try {
      const latest = window.backendController?.getLatestAIMessage();
      return latest ? String(latest.id) : null;
    } catch (error) {
      console.error('获取最新AI消息ID失败:', error);
      return null;
    }
  }
}

export function getUIState() {
  return window.UIState || window.ResponseLinter?.UIState;
}
