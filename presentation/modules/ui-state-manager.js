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
      const blocker = !window.backendController ? '清笺还在加载，请稍候。'
        : !enabled ? '先启用清笺，再勾选需要修复的项目。'
        : !hasEnabledFeature(settings) ? '请至少勾选一项。看到思考内容时，选第一项就够了。'
        : streaming ? '回复还在生成，请等它写完。'
        : latestMessageId === null ? '还没有 AI 回复。收到回复后就能修复。' : '';
      const help = settings.autoFix
        ? (preview ? '新回复有问题时会弹出预览。手动检查只看最新一条 AI 回复。'
          : '新回复有问题时会直接修改。点修复按钮也会立即改动最新回复。')
        : (preview ? '只检查最新一条 AI 回复。确认应用前不会修改。' : '点按钮会立即修改最新一条 AI 回复，跳过预览。');
      const first = enabled && settings.autoFix && !preview && target.mode !== 'display' && hasEnabledFeature(settings);
      const late = target.displayOnly
        ? (target.mode === 'auto' ? '千千结已启用，手动修复和预览确认只改显示。' : '只改显示。') + '记忆和模型仍读取原文。'
        : target.memoryActive ? '手动改原文或撤销，千千结可能会重做摘要。'
        : '会修改显示和发给模型的原文。';
      const scopeHelp = first
        ? (target.memoryActive ? '新回复先修复原文。若词汇映射正在改写，会等它写完再通知。' : '新回复先修复原文，供模型读取。') +
          (target.memoryActive ? (target.displayOnly ? '手动修复只改显示，改旧回复请选「同时改原文」。' : late) : '')
        : late;
      const shortcut = !first || !settings.removeLeakedReasoning;
      $('#rl-quick-setup').prop('hidden', !shortcut);
      $('#rl-manual-fix').prop('disabled', !!blocker || !!this.busy);
      $('#rl-undo-fix').prop('disabled', !canUndo || streaming || !!this.busy);
      $('#rl-manual-fix').text(this.busy === 'apply' ? '检查中…' : preview ? '预览修复' : target.displayOnly ? '直接修复显示' : '直接修复最新回复');
      $('#rl-main-panel-status').text(!enabled ? '未启用' : !hasEnabledFeature(settings) ? '待选择' : settings.autoFix ? '自动检查' : '手动检查');
      $('#rl-scope-help').text(scopeHelp);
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
