// 清笺 · 回复整理 2.2.0 — based on Response Linter by shin/il1umi.
// Modified by qiyuebuyuan1993 on 2026-12-18. See README.md and LICENSE.
// Only the three structure-repair features, editable reply-structure profiles,
// calendar awareness, Quick Reply/wand/drawer entry points and manual/auto
// repair/undo are active. Legacy generic validation rules are archived inertly
// and never loaded into an executor.
import { getFreshContext, hasValidSwipe, isStreamingContext, latestAIEntry, messageContent } from './core/host-context.js';
import { describeCalendar } from './core/calendar-engine.js';
import { defaultSettings, restoreSettings } from './core/settings-bootstrap.js';
import { BINDING_KEY, chatBinding, effectiveSettings, saveBinding, setProfileFlags, syncProfileFeatures } from './core/profile-binding.js';
import { withMessageWriteLease } from './core/message-write-lease.js';
import {
  createStructureSettingsExport,
  importStructureSettingsText,
} from './core/settings-transfer.js';
import {
  FEATURE_DEFAULTS,
  mergeFeatureSettings,
  readFeatureSettings,
  seedCustomCalendarDraft,
} from './core/feature-settings.js';
import {
  escapeHtmlText as escapeHtml,
  formatErrorForToast,
  joinWarningToasts,
} from './core/text-safety.js';
import { structureProfileUI } from './presentation/modules/structure-profile-ui.js';
import { openRepairPreview } from './presentation/modules/repair-preview-ui.js';
import {
  installDrawerLauncher,
  installWandLauncher,
  setupMainPanel,
} from './presentation/modules/main-panel-ui.js';
import {
  STRUCTURE_PROFILES_MIGRATION_KEY,
  STRUCTURE_PROFILES_MIGRATION_VERSION,
  mergeStructureProfiles,
  migrateStructureProfileSettings,
} from './core/structure-profiles.js';
import {
  resolveCalendarAwareness,
  watchCalendarAwareness,
} from './core/calendar-awareness.js';
import { registerQuickReplyCommand } from './core/quick-reply-command.js';
import {
  createQuickReplyInstaller,
  normalizeQuickReplyInstallState,
} from './core/quick-reply-installer.js';
import {
  createLegacyRulesBackupExport,
  archiveLegacyRules,
  readLegacyRulesBackup,
  stripActiveLegacyRules,
} from './core/legacy-rules.js';

const __getCtx = () => getFreshContext();
const extensionName = 'response-linter';
const extensionFolderPath = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

// Keep the legacy settings key, command and event names for existing users.
// Check the host manifest before loading any module that attaches listeners.
function legacyActive() {
  if (window.ResponseLinter?.version || window.ResponseLinter?.backendController ||
      window.backendController?.extensionName === extensionName) return true;
  const ctx = __getCtx();
  const disabled = ctx?.extensionSettings?.disabledExtensions || [];
  try {
    if (ctx?.getExtensionManifest?.('Response-Linter') &&
        !disabled.some(name => /^(?:third-party\/)?response-linter$/i.test(name))) return true;
  } catch { /* Older hosts may not expose their manifest list yet. */ }
  return Array.from(document.scripts || []).some(script =>
    /\/scripts\/extensions\/(?:third-party\/)?Response-Linter\/index\.js(?:[?#]|$)/i.test(script.src));
}

function skipLegacy() {
  if (!legacyActive()) return false;
  const warning = '检测到旧版「响应检查器」正在运行。清笺已暂停加载，请先在扩展管理中禁用旧版，再刷新酒馆。';
  console.warn('[ST-QingJian]', warning);
  showSettingsToast('warning', warning, { timeOut: 12000 });
  return true;
}

function getSettingsRoot() {
  try {
    const ctx = __getCtx();
    return ctx?.extensionSettings || (typeof window !== 'undefined' ? window.extension_settings : null) || null;
  } catch {
    return typeof window !== 'undefined' ? window.extension_settings : null;
  }
}

function getCurrentSettingsObject() {
  const root = getSettingsRoot();
  const settings = root?.[extensionName];
  return settings && typeof settings === 'object' ? settings : defaultSettings();
}

let backendController = null;
let bindingBusy = false;
let chatRevision = 0;
const getEffectiveSettings = () => effectiveSettings(getCurrentSettingsObject());
function getBinding() {
  const settings = getCurrentSettingsObject();
  const binding = chatBinding(settings);
  return { ...binding, stale: binding.stale || (!binding.bound && staleMetadata.has(binding.metadata)),
    defaultId: settings.structureProfileId, busy: bindingBusy, chatRevision };
}

// A removed profile can still be referenced by another chat. Clear only our
// orphaned key in memory and let the next host save persist that change.
const staleMetadata = new WeakSet();
function clearMissingBinding(settings) {
  const binding = chatBinding(settings);
  if (binding.stale && !bindingBusy) {
    delete binding.metadata[BINDING_KEY];
    staleMetadata.add(binding.metadata);
  }
}

function showSettingsToast(kind, message, options = {}) {
  try {
    const fn = window.toastr?.[kind];
    if (typeof fn === 'function') fn.call(window.toastr, message, '清笺 · 回复整理', options);
  } catch {}
}

function renderProfileFlags(features) {
  $('#rl-remove-leaked-reasoning').prop('checked', features.removeLeakedReasoning);
  $('#rl-repair-sdc-boundary').prop('checked', features.repairSdcBoundary);
  $('#rl-repair-details-order').prop('checked', features.repairDetailsOrder);
}

function renderFeatureSettings(settings) {
  const features = readFeatureSettings(settings);
  renderProfileFlags(features);
  $('#rl-sdc-calendar-source').val(features.sdcCalendarSource);
  $('#rl-sdc-advance-minutes').val(features.sdcAdvanceMinutes);
  const value = customJsonForTextarea(features.sdcCustomCalendarJson);
  $('#rl-sdc-custom-calendar').val(features.sdcCalendarSource === 'custom'
    ? seedCustomCalendarDraft(value).text : value);
  updateCalendarCustomVisibility();
}

function applyPanelTheme(value) {
  const theme = ['light', 'dark'].includes(value) ? value : 'host';
  $('#rl-theme').val(theme);
  $('#rl-main-panel').attr('data-rl-theme', theme);
  return theme;
}

function saveSettings() {
  const ctx = __getCtx();
  const root = ctx?.extensionSettings || getSettingsRoot();
  if (!root || !Object.prototype.hasOwnProperty.call(root, extensionName)) {
    showSettingsToast('warning', '酒馆还在加载设置，本次选择尚未保存。请稍后重试。');
    return;
  }
  const settings = root[extensionName] || defaultSettings();
  root[extensionName] = settings;
  const binding = chatBinding(settings, ctx);
  if (structureProfileUI.binding?.id !== binding.id || bindingBusy) {
    renderProfileFlags(getEffectiveSettings());
    showSettingsToast('warning', '档案正在切换，请稍后重试。');
    return;
  }

  settings.enabled = $('#rl-enabled').prop('checked') === true;
  settings.autoFix = $('#rl-auto-fix').prop('checked') === true;
  settings.defaultAutoFixAction = $('#rl-default-auto-fix-action').val() || 'preview';
  settings.panelTheme = applyPanelTheme($('#rl-theme').val());

  const merged = mergeFeatureSettings(settings, {
    removeLeakedReasoning: $('#rl-remove-leaked-reasoning').prop('checked') === true,
    repairSdcBoundary: $('#rl-repair-sdc-boundary').prop('checked') === true,
    repairDetailsOrder: $('#rl-repair-details-order').prop('checked') === true,
    sdcCalendarSource: $('#rl-sdc-calendar-source').val() || FEATURE_DEFAULTS.sdcCalendarSource,
    sdcCustomCalendarJson: $('#rl-sdc-custom-calendar').val() || '',
    sdcAdvanceMinutes: $('#rl-sdc-advance-minutes').val(),
  });
  const { removeLeakedReasoning, repairSdcBoundary, repairDetailsOrder, ...globalFields } = merged.fields;
  Object.assign(settings, globalFields);
  setProfileFlags(settings, binding.id, { removeLeakedReasoning, repairSdcBoundary, repairDetailsOrder });

  // Legacy rules are archived once and then removed from active settings.
  // Saving can never write a `rules` array even if one was injected elsewhere.
  const archived = archiveLegacyRules(settings);
  if (Object.keys(archived.fields).length) Object.assign(settings, archived.fields);
  stripActiveLegacyRules(settings);

  if (!Array.isArray(settings.structureProfiles) || !settings.structureProfiles.length) {
    Object.assign(settings, migrateStructureProfileSettings(settings).fields);
  }
  if (settings[STRUCTURE_PROFILES_MIGRATION_KEY] == null) {
    settings[STRUCTURE_PROFILES_MIGRATION_KEY] = STRUCTURE_PROFILES_MIGRATION_VERSION;
  }

  $('#rl-sdc-calendar-source').val(settings.sdcCalendarSource);
  $('#rl-sdc-advance-minutes').val(settings.sdcAdvanceMinutes);
  updateCalendarCustomVisibility();
  for (const warning of merged.warnings) {
    showSettingsToast('warning', escapeHtml(warning), { timeOut: 6000, escapeHtml: false });
  }
  refreshCalendarStatus();
  refreshLegacyBackupStatus();

  try {
    backendController?.updateSettings(settings);
    window.backendController = backendController;
  } catch (error) {
    console.warn('[ST-QingJian] 后端暂不可用，设置保存在扩展存储中:', error);
  }

  try { if (window.extension_settings) window.extension_settings[extensionName] = settings; } catch {}
  try { UIState?.updateStatistics?.(); UIState?.updateStatusIndicator?.(); } catch {}
  persistPreferences(settings);
}

function persistPreferences(settings) {
  try {
    const acc = __getCtx()?.accountStorage;
    if (acc?.setItem) acc.setItem('response_linter_settings', JSON.stringify(settings));
  } catch {}
  try {
    const saveFn = __getCtx()?.saveSettingsDebounced || window.saveSettingsDebounced;
    if (typeof saveFn === 'function') saveFn();
  } catch {}
}

// ===== calendar (read-only automatic status) =====
function customJsonForTextarea(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    try { return JSON.stringify(value, null, 2); } catch { return ''; }
  }
  return '';
}

function updateCalendarCustomVisibility() {
  const source = $('#rl-sdc-calendar-source').val();
  $('#rl-sdc-custom-panel').toggle(source === 'custom');
}

function setCalendarStatus(text, isError = false) {
  const element = $('#rl-sdc-calendar-status-text');
  element.text(text || '');
  element.toggleClass('rl-calendar-error', !!isError);
}

function refreshCalendarStatus() {
  try {
    const persisted = getCurrentSettingsObject();
    const source = $('#rl-sdc-calendar-source').val() || persisted.sdcCalendarSource || FEATURE_DEFAULTS.sdcCalendarSource;
    const customJson = $('#rl-sdc-custom-calendar').val() || persisted.sdcCustomCalendarJson || '';
    const result = resolveCalendarAwareness({
      ...persisted,
      sdcCalendarSource: source,
      sdcCustomCalendarJson: customJson,
    }, __getCtx());
    setCalendarStatus(result.message || (result.ok
      ? `${result.sourceLabel}：${describeCalendar(result.calendar)}`
      : `${result.sourceLabel || source}：${result.error || '历法不可用'}`), !result.ok);
    return result;
  } catch (error) {
    setCalendarStatus(`历法状态读取失败：${error.message}`, true);
    return { ok: false, error: error.message };
  }
}

let calendarWatchStop = null;
let calendarRefreshTimer = null;
function ensureCalendarWatch() {
  if (calendarWatchStop) return;
  const ctx = __getCtx() || {};
  calendarWatchStop = watchCalendarAwareness({
    eventSource: ctx.eventSource || null,
    eventTypes: ctx.eventTypes || ctx.event_types || null,
    windowObject: window,
    onChanged: () => {
      if (calendarRefreshTimer) clearTimeout(calendarRefreshTimer);
      calendarRefreshTimer = setTimeout(() => {
        calendarRefreshTimer = null;
        try { refreshCalendarStatus(); } catch {}
      }, 250);
    },
  });
}

// ===== profile persistence / import / export =====
let mainPanel = null;
let quickReplyInstaller = null;
let quickReplyCommand = null;
let qrAutoTimer = null;
let qrAutoAttempts = 0;
let qrAutoStopped = false;
let qrCollisionNotified = false;

function refreshActiveProfile(chatChanged = false) {
  const settings = getCurrentSettingsObject();
  if (chatChanged) clearMissingBinding(settings);
  backendController?.updateSettings(settings);
  if (mainPanel?.isOpen()) {
    renderProfileFlags(effectiveSettings(settings));
    structureProfileUI.refreshFromSettings({ chatChanged });
  } else if (chatChanged) {
    structureProfileUI.rememberDraft();
    structureProfileUI.dirty = false;
  }
  UIState?.updateStatistics();
  UIState?.updateStatusIndicator();
}

async function writeBinding(settings, expected, id) {
  const ctx = __getCtx();
  if (bindingBusy || !Array.isArray(ctx?.chat)) throw new Error('请等聊天加载完成再试。');
  bindingBusy = true;
  structureProfileUI.refreshState();
  try {
    await withMessageWriteLease(ctx.chat, () => {
      if (chatRevision !== expected.chatRevision || ctx.chat !== __getCtx()?.chat) throw new Error('聊天已切换。');
      if (isStreamingContext(__getCtx())) throw new Error('请等生成结束后再切换绑定。');
      return saveBinding(settings, expected, id);
    });
  } finally {
    bindingBusy = false;
    structureProfileUI.refreshState();
  }
}

async function toggleBinding(binding) {
  if (!binding.available || bindingBusy || structureProfileUI.dirty) return;
  try {
    await writeBinding(getCurrentSettingsObject(), binding, binding.bound ? null : binding.id);
    staleMetadata.delete(binding.metadata);
  } catch (error) {
    showSettingsToast('warning', escapeHtml(error.message));
    return;
  }
  if (binding.chatRevision === chatRevision) refreshActiveProfile();
}

async function persistStructureProfiles(profiles, activeProfileId, binding, initial, selecting) {
  if (!hasSettingsNamespace()) return { ok: false, warnings: ['酒馆仍在加载设置。草稿已保留，请稍后再保存。'] };
  const settings = getCurrentSettingsObject();
  const current = getBinding();
  if (bindingBusy || current.chatRevision !== binding.chatRevision || current.id !== binding.id ||
      current.bound !== binding.bound || current.chatId !== binding.chatId) {
    return { ok: false, warnings: ['聊天或档案已切换，请重新选择。'] };
  }
  const removing = profiles.length < settings.structureProfiles.length;
  const selectionOnly = binding.bound && selecting;
  const keepDefault = (binding.bound || removing) && profiles.some(p => p.id === settings.structureProfileId);
  const merged = selectionOnly ? { warnings: [], fields: {} } : mergeStructureProfiles(settings, {
    structureProfiles: profiles,
    structureProfileId: keepDefault ? settings.structureProfileId : activeProfileId,
  });
  if (merged.rejected) return { ok: false, warnings: merged.warnings };
  const next = { ...settings, ...merged.fields };
  if (!selectionOnly) syncProfileFeatures(next, { initial: initial || getEffectiveSettings() });
  try {
    if (binding.bound && (removing ? !Object.hasOwn(next.profileFeatures, binding.id) : activeProfileId !== binding.id)) {
      await writeBinding(next, binding, removing ? null : activeProfileId);
    }
    if (!selectionOnly) {
      Object.assign(settings, merged.fields, { profileFeatures: next.profileFeatures }, next.profileFeatures[next.structureProfileId]);
      persistPreferences(settings);
    }
    if (binding.chatRevision !== chatRevision) {
      if (!selectionOnly) refreshActiveProfile();
      return { switched: true };
    }
    backendController.updateSettings(settings);
    renderProfileFlags(getEffectiveSettings());
    UIState.updateStatistics();
    UIState.updateStatusIndicator();
  } catch (error) {
    if (binding.chatRevision !== chatRevision) return { switched: true };
    showSettingsToast('warning', escapeHtml(error.message));
    return { ok: false, warnings: [`结构档案保存失败：${error.message}`] };
  }
  return { ok: true, activeId: getBinding().id, warnings: merged.warnings };
}

function downloadJson(filename, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function refreshLegacyBackupStatus() {
  const backup = readLegacyRulesBackup(getCurrentSettingsObject());
  const status = document.getElementById('rl-legacy-backup-status');
  const button = document.getElementById('rl-legacy-backup-export');
  if (status) {
    status.textContent = backup
      ? `已留档 ${Number(backup.count) || backup.rules?.length || 0} 条旧规则（不执行）。`
      : '没有旧版通用规则留档。';
    status.classList.toggle('rl-calendar-error', false);
  }
  if (button) button.disabled = !backup;
}

function exportLegacyRulesBackup() {
  try {
    const payload = createLegacyRulesBackupExport(getCurrentSettingsObject());
    downloadJson('response-linter-legacy-rules-backup.json', payload);
    showSettingsToast('success', '旧规则备份已导出（仅数据，不可执行）');
  } catch (error) {
    showSettingsToast('error', formatErrorForToast('导出旧规则备份失败：', error), { escapeHtml: false });
  }
}

function ensureStructureImportInput() {
  let input = document.getElementById('rl-structure-import-file');
  if (input) return input;
  input = document.createElement('input');
  input.type = 'file';
  input.id = 'rl-structure-import-file';
  input.accept = '.json,application/json';
  input.tabIndex = -1;
  input.setAttribute('aria-hidden', 'true');
  input.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(input);
  return input;
}

function importConfigFile() {
  try {
    const input = ensureStructureImportInput();
    input.value = '';
    input.onchange = event => {
      const file = event.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = e => {
        try {
          const currentSettings = getCurrentSettingsObject();
          if (bindingBusy) throw new Error('请等聊天绑定保存完成后再导入。');
          const imported = importStructureSettingsText(e.target.result, currentSettings);
          if (!imported.ok) throw new Error(imported.error);
          if (!hasSettingsNamespace()) throw new Error('酒馆仍在加载设置，请稍后重试。');
          if (!window.confirm(structureProfileUI.hasDrafts()
            ? '导入会替换当前方案并丢弃未保存的档案草稿。继续导入吗？'
            : '导入会替换当前方案和历法。继续导入吗？')) return;
          const next = imported.settings;
          Object.assign(currentSettings, next);
          clearMissingBinding(currentSettings);
          // Explicit import replaces stale editor drafts and never activates
          // imported legacy rules (none are present in imported.settings).
          stripActiveLegacyRules(currentSettings);
          renderFeatureSettings(getEffectiveSettings());
          structureProfileUI.refreshFromSettings({ preserveDraft: false });
          saveSettings();
          showSettingsToast('success', '回复修复方案已导入；旧版规则只留档，不会执行。');
        } catch (error) {
          console.error('导入配置失败:', error);
          showSettingsToast('error', formatErrorForToast('导入失败：', error), { timeOut: 6000, escapeHtml: false });
        }
      };
      reader.readAsText(file);
    };
    input.click();
  } catch (error) {
    showSettingsToast('error', formatErrorToToastSafe('导入配置失败：', error), { escapeHtml: false });
  }
}

function formatErrorToToastSafe(prefix, error) {
  try { return formatErrorForToast(prefix, error); } catch { return prefix + (error?.message || String(error)); }
}

function exportConfigFile() {
  try {
    const currentSettings = getCurrentSettingsObject();
    // Export only saved values, never a malformed calendar or an unsaved draft.
    const payload = createStructureSettingsExport({ ...currentSettings, ...readFeatureSettings(currentSettings) });
    downloadJson('response-linter-structure-settings.json', payload);
    showSettingsToast('success', '回复修复方案配置已导出（含旧规则留档）');
  } catch (error) {
    console.error('导出配置失败:', error);
    showSettingsToast('error', formatErrorToToastSafe('导出配置失败：', error), { escapeHtml: false });
  }
}

// ===== Quick Reply =====
function setQrStatus(text, isError = false) {
  const element = document.getElementById('rl-qr-status-text');
  if (!element) return;
  element.textContent = text || '';
  element.classList.toggle('rl-calendar-error', !!isError);
}

function readPersistedQuickReplyState() {
  try { return normalizeQuickReplyInstallState(getCurrentSettingsObject().quickReplyInstall); }
  catch { return defaultQuickReplyInstallState(); }
}

function hasSettingsNamespace() {
  try {
    const root = __getCtx()?.extensionSettings || getSettingsRoot();
    return !!root && Object.prototype.hasOwnProperty.call(root, extensionName);
  } catch {
    return false;
  }
}

function persistQuickReplyInstallState(state) {
  try {
    if (!hasSettingsNamespace()) throw new Error('扩展设置命名空间尚未就绪');
    const settings = getCurrentSettingsObject();
    settings.quickReplyInstall = normalizeQuickReplyInstallState(state);
    try { if (window.extension_settings) window.extension_settings[extensionName] = settings; } catch {}
    try {
      const acc = __getCtx()?.accountStorage;
      if (acc?.setItem) acc.setItem('response_linter_settings', JSON.stringify(settings));
    } catch {}
    const saveFn = __getCtx()?.saveSettingsDebounced || window.saveSettingsDebounced;
    if (typeof saveFn === 'function') saveFn();
  } catch (error) {
    console.warn('[ST-QingJian] 保存 Quick Reply 安装标记失败', error);
    throw error;
  }
}

async function runQrRepairAction() {
  if (!backendController?.triggerManualFix) throw new Error('后端尚未就绪');
  const latest = backendController.getLatestAIMessage?.();
  if (!latest) return { success: false, reason: '没有找到可修复的 AI 回复。' };
  const result = await backendController.triggerManualFix(String(latest.id));
  if (result?.metadata?.requiresConfirmation) {
    return { success: true, pendingConfirmation: true };
  }
  if (result?.success) {
    showSettingsToast('success', '修复已应用');
    return { success: true };
  }
  return { success: false, reason: result?.reason || '修复失败' };
}

function ensureQuickReplyCommand() {
  if (quickReplyCommand?.ok || quickReplyCommand?.state === 'collision') return quickReplyCommand;
  quickReplyCommand = registerQuickReplyCommand({
    ctx: __getCtx() || {},
    runRepair: runQrRepairAction,
    toastr: window.toastr,
  });
  if (!quickReplyCommand.ok && quickReplyCommand.state === 'collision') {
    setQrStatus(quickReplyCommand.reason, true);
    if (!qrCollisionNotified) {
      qrCollisionNotified = true;
      showSettingsToast('warning', escapeHtml(quickReplyCommand.reason), { escapeHtml: false, timeOut: 8000 });
    }
    qrAutoStopped = true;
    if (qrAutoTimer) clearTimeout(qrAutoTimer);
  }
  return quickReplyCommand;
}

function refreshQuickReplyStatus() {
  if (!quickReplyCommand || quickReplyCommand.state === 'unavailable') {
    setQrStatus('Quick Reply 斜杠命令尚未就绪；正在等待宿主 API。');
    return;
  }
  if (quickReplyCommand.state === 'collision') {
    setQrStatus(quickReplyCommand.reason, true);
    return;
  }
  if (!quickReplyInstaller) {
    setQrStatus('Quick Reply API 尚未就绪；可稍后重试。');
    return;
  }
  const status = quickReplyInstaller.getStatus();
  setQrStatus(status.message || '尚未检查 Quick Reply 安装状态。', ['error', 'collision', 'duplicate'].includes(status.state));
}

function ensureQuickReplyInstaller() {
  if (quickReplyInstaller) return quickReplyInstaller;
  if (!quickReplyCommand?.ok) return null;
  quickReplyInstaller = createQuickReplyInstaller({
    getApi: () => globalThis.quickReplyApi,
    getCommandReady: () => quickReplyCommand || { ok: false, state: 'unavailable' },
    readState: readPersistedQuickReplyState,
    writeState: persistQuickReplyInstallState,
    notify: (message, isError) => setQrStatus(message, isError),
  });
  return quickReplyInstaller;
}

function scheduleQrAutoCheck(delay = 1000) {
  if (qrAutoStopped) return;
  if (qrAutoTimer) clearTimeout(qrAutoTimer);
  qrAutoTimer = setTimeout(() => {
    qrAutoTimer = null;
    void autoCheckQuickReply();
  }, delay);
}

async function autoCheckQuickReply() {
  if (qrAutoStopped) return;
  ensureQuickReplyCommand();
  if (quickReplyCommand?.state === 'collision') {
    refreshQuickReplyStatus();
    return;
  }
  const installer = ensureQuickReplyInstaller();
  if (!installer) {
    refreshQuickReplyStatus();
    qrAutoAttempts++;
    if (qrAutoAttempts < 20) scheduleQrAutoCheck();
    return;
  }
  const status = await installer.ensureInstalled();
  setQrStatus(status?.message || '', ['error', 'collision', 'duplicate'].includes(status?.state));
  if (['installed', 'removed', 'collision', 'duplicate'].includes(status?.state)) {
    qrAutoStopped = true;
    if (qrAutoTimer) clearTimeout(qrAutoTimer);
    return;
  }
  qrAutoAttempts++;
  if (qrAutoAttempts < 20) scheduleQrAutoCheck();
}

function startQuickReplySurface() {
  qrAutoStopped = false;
  qrAutoAttempts = 0;
  ensureQuickReplyCommand();
  refreshQuickReplyStatus();
  scheduleQrAutoCheck(200);
}

async function restoreQuickReplyButton() {
  ensureQuickReplyCommand();
  if (quickReplyCommand?.state === 'collision') {
    refreshQuickReplyStatus();
    return;
  }
  const installer = ensureQuickReplyInstaller();
  if (!installer) {
    setQrStatus('Quick Reply API 尚未就绪，无法恢复；请稍后重试。', true);
    return;
  }
  const status = await installer.restore();
  setQrStatus(status?.message || '', ['error', 'collision', 'duplicate'].includes(status?.state));
}

// ===== panel / launchers =====
function onPanelOpen() {
  renderProfileFlags(getEffectiveSettings());
  try { structureProfileUI.onPanelOpen(); } catch {}
  try { refreshCalendarStatus(); } catch {}
  try { refreshQuickReplyStatus(); } catch {}
  try { refreshLegacyBackupStatus(); } catch {}
  try { UIState?.updateStatistics?.(); UIState?.updateStatusIndicator?.(); } catch {}
}

function setupLaunchers(settingsHtml, setupDiagnosticsUI) {
  mainPanel = setupMainPanel({
    settingsHtml,
    onOpen: onPanelOpen,
    onOrderOpen: () => structureProfileUI.onOrderOpen(),
    onQrRestore: () => { void restoreQuickReplyButton(); },
  });
  setupDiagnosticsUI(getEffectiveSettings);
  structureProfileUI.initialize({
    getSettings: getEffectiveSettings,
    getBinding, toggleBinding,
    persistProfiles: persistStructureProfiles,
    readReply() {
      const ctx = getFreshContext();
      if (isStreamingContext(ctx)) return { error: '请等回复生成结束再识别。' };
      const current = latestAIEntry(ctx)?.message;
      if (!current) return { error: '尚无 AI 回复，可以手动填入示例。' };
      if (!hasValidSwipe(current)) return { error: '候选还没切换完成，请稍后再试。' };
      return { text: messageContent(current) };
    },
  });
  const target = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
  if (target?.length) installDrawerLauncher(target[0]);
  else installDrawerLauncher(document.body);
  // Direct binding on the native inline-drawer header guarantees the panel
  // still opens if the host's drawer toggle stops event propagation. The
  // delegated handler in setupMainPanel remains the fallback for late/wand DOM.
  const drawerLauncher = document.getElementById('rl-open-main-panel');
  if (drawerLauncher && drawerLauncher.__rlDirectBound !== true) {
    drawerLauncher.__rlDirectBound = true;
    drawerLauncher.addEventListener('click', event => {
      event.preventDefault();
      mainPanel?.open();
    });
    drawerLauncher.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      mainPanel?.open();
    });
  }
  installWandLauncher({ attempts: 16, delayMs: 250 });
}

// ===== settings lifecycle =====
function loadSettings(root) {
  const { settings, changed } = restoreSettings(root[extensionName], __getCtx()?.accountStorage);
  root[extensionName] = settings;
  if (window.extension_settings) window.extension_settings[extensionName] = settings;
  clearMissingBinding(settings);

  applyPanelTheme(settings.panelTheme);
  $('#rl-enabled').prop('checked', settings.enabled === true);
  $('#rl-auto-fix').prop('checked', settings.autoFix === true);
  $('#rl-default-auto-fix-action').val(settings.defaultAutoFixAction);
  renderFeatureSettings(effectiveSettings(settings));
  try { structureProfileUI.refreshFromSettings(); } catch (error) {
    console.warn('[ST-QingJian] 档案界面刷新失败', error);
  }
  try { ensureCalendarWatch(); } catch {}
  refreshCalendarStatus();
  refreshLegacyBackupStatus();

  backendController.updateSettings(settings);
  if (changed) persistPreferences(settings);
  UIState.updateStatistics();
  UIState.updateStatusIndicator();
  return settings;
}

// ===== preview/confirmation events =====
let activeConfirmation = null;

async function showStructureConfirmation(detail) {
  if (!detail || !backendController?.isPreviewCurrent(detail.token)) return;
  if (activeConfirmation?.token === detail.token) return;
  activeConfirmation?.popup.close(false, true);
  const messageId = String(detail.messageId ?? '');
  const warnings = Array.isArray(detail.warnings) ? detail.warnings : [];
  const release = detail.strategy === 'restore-source-display';
  const strategyNames = {
    'restore-source-display': '恢复最新回复的原文显示',
    'remove-leaked-reasoning': '清理推理泄漏',
    'sdc-content-boundary': '补齐正文与时间',
    'details-outside-content-order': '按档案排列标签块',
  };
  const strategyLabel = String(detail.strategy || '').split(' | ').map(name => strategyNames[name] || name).join('、') || '结构修复';
  const settings = getEffectiveSettings();
  const profile = settings.structureProfiles?.find?.(entry => entry?.id === settings.structureProfileId);
  const popup = openRepairPreview({
    before: String(detail.originalContent ?? ''),
    after: String(detail.newContent ?? ''),
    bodyOpen: profile?.body?.open,
    collectedReasoning: detail.collectedReasoning || [],
    release, strategyLabel, warnings,
  }, () => backendController?.isPreviewCurrent(detail.token));
  const entry = { token: detail.token, popup };
  activeConfirmation = entry;
  let confirmed = false;
  try {
    const result = await popup.result;
    if (result.invalidated) { await backendController?.confirmFix(messageId, false, detail.token); return; }
    confirmed = result.confirmed;
    const applied = await backendController?.confirmFix(messageId, confirmed, detail.token);
    if (confirmed && applied?.success) showSettingsToast('success', release ? '已恢复原文显示' : '修复已应用');
    else if (!confirmed) showSettingsToast('info', '修复已取消');
    else showSettingsToast('error', applied?.reason || applied?.metadata?.reason || '确认修复失败');
  } catch (error) {
    console.error('[ST-QingJian] 确认修复失败:', error);
    showSettingsToast('error', '确认修复失败');
  } finally {
    if (activeConfirmation === entry) activeConfirmation = null;
    try { UIState?.updateStatistics?.(); UIState?.updateStatusIndicator?.(); } catch {}
  }
}

function setupRepairEventHandlers() {
  document.addEventListener('responseLinter.previewInvalidated', event => {
    if (activeConfirmation?.token === event.detail?.token) activeConfirmation.popup.close(false, true);
  });
  document.addEventListener('responseLinter.confirmationRequired', event => {
    void showStructureConfirmation(event.detail);
  });
  document.addEventListener('responseLinter.fixWarning', event => {
    const warnings = event.detail?.warnings || [];
    if (warnings.length) showSettingsToast('warning', joinWarningToasts(warnings), { timeOut: 8000, escapeHtml: false });
  });
  const refreshActions = () => {
    try { UIState?.updateStatistics?.(); UIState?.updateStatusIndicator?.(); } catch {}
  };
  document.addEventListener('responseLinter.fixApplied', refreshActions);
  document.addEventListener('responseLinter.fixStatisticsChanged', refreshActions);
  document.addEventListener('responseLinter.fixConfirmed', refreshActions);
  document.addEventListener('responseLinter.fixCancelled', refreshActions);
  document.addEventListener('responseLinter.fixUndone', refreshActions);
}

// ===== events =====
function setupEventHandlers() {
  $('#rl-theme').on('change', function () {
    const theme = applyPanelTheme(this.value);
    const settings = getSettingsRoot()?.[extensionName];
    if (!settings) return;
    settings.panelTheme = theme;
    persistPreferences(settings);
  });
  $('#rl-begin-preview').on('click', () => {
    $('#rl-enabled').prop('checked', true);
    $('#rl-auto-fix').prop('checked', false);
    $('#rl-default-auto-fix-action').val('preview');
    if (!document.querySelector('#rl-home .rl-choice input:checked')) {
      $('#rl-remove-leaked-reasoning').prop('checked', true);
    }
    saveSettings();
    const button = document.getElementById('rl-manual-fix');
    if (!button.hidden && !button.disabled && getCurrentSettingsObject().defaultAutoFixAction === 'preview') button.click();
  });
  $('#rl-repair-first').on('click', () => {
    if (!window.confirm('开启后，每条新回复都会直接修复原文，直到你关闭自动检查。清笺会清理泄漏的推理，并应用已选项目。确认开启？')) return;
    $('#rl-enabled, #rl-auto-fix, #rl-remove-leaked-reasoning').prop('checked', true);
    $('#rl-default-auto-fix-action').val('apply');
    saveSettings();
    document.getElementById('rl-tab-home')?.click();
  });
  $('#rl-enabled, #rl-auto-fix, #rl-default-auto-fix-action, #rl-remove-leaked-reasoning, #rl-repair-sdc-boundary, #rl-repair-details-order').on('change', saveSettings);

  $('#rl-sdc-calendar-source').on('change', function () {
    if ($(this).val() === 'custom') {
      const saved = getCurrentSettingsObject();
      const seeded = seedCustomCalendarDraft($('#rl-sdc-custom-calendar').val(), saved.sdcCustomCalendarJson);
      if (seeded.text !== $('#rl-sdc-custom-calendar').val()) $('#rl-sdc-custom-calendar').val(seeded.text);
    }
    updateCalendarCustomVisibility();
    saveSettings();
  });
  $('#rl-sdc-advance-minutes').on('change', saveSettings);
  $('#rl-sdc-custom-calendar').on('change', function () {
    if ($('#rl-sdc-calendar-source').val() === 'custom') saveSettings();
  });

  $('#rl-sdc-export-config').on('click', exportConfigFile);
  $('#rl-sdc-import-config').on('click', importConfigFile);
  $('#rl-legacy-backup-export').on('click', exportLegacyRulesBackup);

  $('#rl-manual-fix').on('click', async function () {
    UIState.busy = 'apply';
    UIState.updateStatistics();
    try {
      const latestMessageId = UIState.getLatestAIMessageId();
      if (latestMessageId === null) {
        showSettingsToast('warning', '没有找到可修复的 AI 回复');
        return;
      }
      const result = await backendController.triggerManualFix(latestMessageId);
      if (result?.metadata?.requiresConfirmation) return;
      if (result?.success) {
        showSettingsToast('success', '修复已应用');
      } else if (!result?.suppressed) {
        showSettingsToast('error', escapeHtml(result?.reason || '修复失败'), { escapeHtml: false });
      } else {
        showSettingsToast('warning', escapeHtml(result.reason), { escapeHtml: false });
      }
      if (Array.isArray(result?.warnings) && result.warnings.length) {
        showSettingsToast('warning', joinWarningToasts(result.warnings), { timeOut: 8000, escapeHtml: false });
      }
    } catch (error) {
      console.error('手动修复失败:', error);
      showSettingsToast('error', '修复过程出错');
    } finally {
      UIState.busy = null;
      try { UIState.updateStatistics(); } catch {}
    }
  });

  $('#rl-restore-display').on('click', async function () {
    const result = await backendController.previewSourceDisplay();
    if (!result.metadata?.requiresConfirmation) {
      showSettingsToast('warning', result.metadata?.reason || result.reason || '无法预览原文');
    }
  });

  $('#rl-undo-fix').on('click', async function () {
    UIState.busy = 'undo';
    UIState.updateStatistics();
    try {
      const id = UIState.getLatestAIMessageId();
      if (id === null) return;
      const result = await backendController.undoFix(id);
      if (result?.success) showSettingsToast('success', '修复已撤销');
      else showSettingsToast('warning', result?.metadata?.reason || result?.reason || '撤销失败');
    } finally {
      UIState.busy = null;
      try { UIState.updateStatistics(); } catch {}
    }
  });
}

// ===== initialization =====
async function initialize() {
  try {
    const ctx = __getCtx();
    const extensionNameBase = extensionFolderPath.match(/\/scripts\/extensions\/(.+)$/)?.[1] || 'third-party/ST-QingJian';
    const templatesBase = `${extensionNameBase}/presentation/templates`;
    const [settingsHtml, { UIStateManager }, { setupDiagnosticsUI }, { createBackendController }] = await Promise.all([
      ctx?.renderExtensionTemplateAsync
        ? ctx.renderExtensionTemplateAsync(templatesBase, 'settings')
        : $.get(`${extensionFolderPath}/presentation/templates/settings.html`),
      import('./presentation/modules/ui-state-manager.js'),
      import('./presentation/modules/diagnostics-ui.js'),
      import('./core/backend-controller.js'),
    ]);
    if (skipLegacy()) return;
    backendController = createBackendController(extensionName);
    window.backendController = backendController;
    window.ResponseLinter = window.STQingJian;
    await UIStateManager.initialize();

    setupLaunchers(settingsHtml, setupDiagnosticsUI);
    setupEventHandlers();
    setupRepairEventHandlers();
    startQuickReplySurface();

    try {
      const qctx = __getCtx();
      const qes = qctx?.eventSource || window.eventSource;
      const appReady = (qctx?.eventTypes || qctx?.event_types)?.APP_READY;
      if (qes && appReady && typeof qes.once === 'function') {
        qes.once(appReady, () => {
          startQuickReplySurface();
          ensureCalendarWatch();
          refreshCalendarStatus();
        });
      }
    } catch {}

    const getES = () => {
      const current = __getCtx();
      return {
        es: current?.eventSource || window.eventSource,
        et: current?.eventTypes || current?.event_types || window.event_types,
      };
    };

    let loadedSettings;
    const syncSettings = () => {
      const root = getSettingsRoot();
      if (!root || (loadedSettings && loadedSettings === root[extensionName])) return;
      loadedSettings = loadSettings(root);
    };

    let listenersBound = false;
    const tryBind = () => {
      const { es, et } = getES();
      if (!es?.once || !et || listenersBound) return !!listenersBound;
      for (const name of ['EXTENSION_SETTINGS_LOADED', 'SETTINGS_LOADED', 'APP_READY']) {
        if (et[name]) es.once(et[name], syncSettings);
      }
      for (const name of ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (et[name]) es.on?.(et[name], () => { if (mainPanel?.isOpen()) UIState.updateStatistics(); });
      }
      if (et.CHAT_CHANGED && typeof es.on === 'function') {
        es.on(et.CHAT_CHANGED, () => {
          chatRevision++;
          if (loadedSettings) refreshActiveProfile(true);
          try { refreshCalendarStatus(); } catch {}
          try { refreshQuickReplyStatus(); } catch {}
        });
      }
      listenersBound = true;
      return true;
    };

    if (!tryBind()) {
      let attempts = 0;
      const retry = () => {
        if (tryBind()) return;
        if (++attempts > 20) return;
        setTimeout(retry, 250);
      };
      setTimeout(retry, 250);
    }

    // TT exposes the populated settings root before loading third-party
    // scripts. Also handle late host availability and replaced settings.
    syncSettings();
    if (!loadedSettings) setTimeout(syncSettings, 5000);

    window.ResponseLinter.version = '2.2.0';
    window.ResponseLinter.backendController = backendController;
    console.info('[ST-QingJian] 2.2.0 初始化完成');
  } catch (error) {
    console.error('[ST-QingJian] 扩展初始化失败:', error);
    showSettingsToast('error', '清笺加载失败');
    window.STQingJian.initializationError = error;
  }
}

if (!window.STQingJian && !skipLegacy()) {
  window.STQingJian = {};
  console.info('[ST-QingJian] 2.2.0 index loaded');
  jQuery(initialize);
}
