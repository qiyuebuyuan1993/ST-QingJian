// Shared, single-instance structure-profile editor. The DOM is created once
// from settings.html; this module never replaces the live form on save.
import {
  LEGACY_PROFILE_ID,
  LEGACY_PROFILE_NAME,
  STRUCTURE_PROFILES_VERSION,
  createBlankProfile,
  moveProfileBlock,
  readStructureProfiles,
  validateStructureProfile,
} from '../../core/structure-profiles.js';
import { detectReplyLayout, formatTagLayoutForEditor, parseTagLayout, indentTagExample, insertLayoutPart, savedFoldPreviews } from '../../core/tag-layout.js';
import { createLayoutOrder } from './layout-order-ui.js';
import { DEFAULT_REASONING_BLOCK_TAGS } from '../../core/reasoning-sanitizer.js';

function nowId(prefix = 'custom') {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

function asText(value) {
  return value == null ? '' : String(value);
}

const field = key => document.getElementById?.('rl-profile-' + key);
function sampleTimes(mode, start, end) {
  if (mode === 'none') return null;
  const sample = (template, direction, time) => {
    if (mode === 'custom') {
      const value = template.replaceAll('{date}', '1年夏6日').replaceAll('{weekday}', '周六').replaceAll('{time}', time);
      // A template containing tag syntax must never become a layout rule.
      return /[<>]/.test(value) && !/^<!--[^<>]*-->$/.test(value) ? '<!-- ' + value.replaceAll('-->', '—') + ' -->' : value;
    }
    return '<!-- SDC-' + direction + ' | date=1年夏6日 | weekday=周六 | time=' + time + ' -->';
  };
  return { start: sample(start, 'start', '20:10'), end: sample(end, 'end', '20:35') };
}

export function layoutExample(times = sampleTimes('sdc')) {
  return [
    '<content>', '  ' + times.start, '  正文……', '  <status>', '    <details>',
    '      <summary>XXX</summary>', '      状态内容……', '    </details>', '  </status>',
    '  ' + times.end, '</content>', '<choices>', '  <details>', '    <summary>选项</summary>',
    '    选择内容……', '  </details>', '</choices>',
  ].join('\n');
}

function profileLabel(profile) {
  return profile?.id === LEGACY_PROFILE_ID && profile.name === LEGACY_PROFILE_NAME
    ? '默认档案' : profile?.name || '未命名';
}

export function splitTagList(value) {
  return value.split(/[\r\n,，、;；]+/).map(name => name.trim()).filter(Boolean);
}

export function pairedClose(open) {
  const name = /^<([\p{L}][\p{L}\p{N}_.:~-]*)>$/u.exec(open.trim())?.[1];
  return name ? '</' + name + '>' : '';
}

export class StructureProfileUI {
  constructor() {
    this.profiles = [];
    this.activeProfileId = '';
    this.currentDraft = null;
    this.currentDraftId = '';
    this.drafts = new Map();
    this.draftFlags = new Map();
    this.draftFolds = new WeakMap();
    this.dirty = false;
    this.getSettings = () => ({});
    this.persistProfiles = async () => ({ ok: false, warnings: ['尚未连接设置保存接口。'] });
  }

  initialize(options = {}) {
    const editor = field('editor');
    if (!editor || this.initialized) return;
    this.initialized = true;
    this.getSettings = options.getSettings || this.getSettings;
    this.getBinding = options.getBinding;
    field('bind').addEventListener('click', () => options.toggleBinding(this.binding));
    this.persistProfiles = options.persistProfiles || this.persistProfiles;
    this.readReply = options.readReply;
    this.order = createLayoutOrder(field('order-list'), field('layout'), field('order-status'), field('order-hint'));
    const actions = {
      detect: () => this.detectLayout(this.readReply?.()),
      try: () => this.detectLayout({ text: '<content><状态栏></状态栏><内心独白></内心独白><选项></选项></content>' }),
      new: () => this.beginDraft(false),
      copy: () => this.beginDraft(true),
      remove: () => this.removeCurrent(),
      save: () => this.saveDraft(),
      discard: () => this.discardDraft(),
      'add-block': () => this.addBlock(),
      'default-tags': () => {
        if (!window.confirm('把收进推理块的标签恢复为 think 和 thinking，并清空只删标签列表？保存档案后生效。')) return;
        field('reasoning-blocks').value = DEFAULT_REASONING_BLOCK_TAGS.join('\n');
        field('reasoning-tags-only').value = '';
        this.markDirty();
      },
      example: () => this.editLayout('example'),
      indent: () => this.editLayout('indent'),
      fold: () => this.editLayout('fold'),
      'add-time': () => this.editLayout('time'),
    };
    for (const [id, action] of Object.entries(actions)) field(id).addEventListener('click', action);
    field('select').addEventListener('change', event => this.selectProfile(event.target.value));
    field('blocks-list').addEventListener('click', event => {
      const button = event.target.closest('button[data-rl-block-action]');
      if (button) this.handleBlockAction(button.dataset.rlBlockAction, Number(button.dataset.rlBlockIndex));
    });
    editor.addEventListener('input', event => {
      this.markDirty();
      if (event.target === field('layout')) {
        this.layoutEdited = true;
        this.updateLayoutVisibility();
      }
    });
    field('time-mode').addEventListener('change', () => {
      this.ignoreSampleTimes = field('time-mode').value === 'none';
      this.updateTimeVisibility();
      this.updateLayoutVisibility(false);
    });
    editor.addEventListener('focusin', event => {
      const input = event.target;
      if (input === field('body-open') || input.dataset.rlBlockField === 'open') {
        input.dataset.previousClose = pairedClose(input.value);
      }
    });
    editor.addEventListener('change', event => {
      const input = event.target;
      const close = input === field('body-open') ? field('body-close')
        : input.dataset.rlBlockField === 'open' ? input.closest('.rl-profile-block').querySelector('[data-rl-block-field="close"]') : null;
      const next = close && pairedClose(input.value);
      if (next && (!close.value || close.value === input.dataset.previousClose)) close.value = next;
    });
    this.refreshFromSettings();
  }

  hasDrafts() { return this.dirty || this.drafts.size > 0; }

  markDirty() {
    this.setMessage('');
    if (!this.dirty) {
      this.dirty = true;
      this.refreshState();
    }
  }

  refreshState() {
    const active = this.profiles.find(item => item.id === this.activeProfileId);
    const saved = this.profiles.some(item => item.id === this.currentDraftId);
    const name = profileLabel(active);
    const binding = this.binding = this.getBinding?.() || {};
    const defaultName = profileLabel(this.profiles.find(item => item.id === binding.defaultId));
    const status = !binding.open ? '当前未打开聊天，使用默认：' + name
      : !binding.available ? '当前酒馆不支持聊天绑定，使用默认：' + name
      : binding.stale ? '原绑定档案已删除，已回退默认：' + name
      : binding.bound ? '当前聊天已绑定：' + name + '（默认：' + defaultName + '）'
      : '当前聊天未绑定，跟随默认：' + name;
    field('state').textContent = status + (this.dirty ? ' · 有未保存草稿' : '');
    field('features').textContent = '以下三项随当前生效档案保存与切换（当前：' + name + '）';
    const button = field('bind');
    button.hidden = !binding.available;
    button.textContent = binding.bound ? '解除绑定' : '绑定当前聊天';
    button.title = this.dirty ? '请先保存草稿' : '';
    button.disabled = this.dirty || binding.busy;
    field('select').disabled = !!binding.busy;
    field('remove').disabled = binding.busy || !saved || this.profiles.length <= 1;
    field('remove').title = !saved ? '新档案请点放弃草稿' : this.profiles.length <= 1 ? '至少保留一个档案' : '';
    field('discard').disabled = !this.dirty;
    field('save').disabled = binding.busy || !this.dirty;
  }

  rememberDraft() {
    if (!this.dirty || !this.currentDraft) return;
    this.currentDraft = this.captureDraftFromForm();
    this.draftFolds.set(this.currentDraft, this.order?.folds);
    this.drafts.set(this.currentDraftId, this.currentDraft);
  }

  refreshFromSettings({ preserveDraft = true, chatChanged = false } = {}) {
    if (!preserveDraft) {
      this.drafts.clear();
      this.draftFlags.clear();
      this.dirty = false;
    } else if (chatChanged) {
      this.rememberDraft();
      this.dirty = false;
    }
    const collection = readStructureProfiles(this.getSettings());
    this.profiles = collection.profiles;
    this.activeProfileId = collection.activeProfileId;
    if (this.dirty && this.currentDraft) {
      // Do not replace live inputs or their caret on a delayed host reload.
      this.rememberDraft();
      this.renderSelect();
      if (field('state')) this.refreshState();
      return;
    }
    this.openDraft(this.activeProfileId);
  }

  openDraft(id) {
    const draft = this.drafts.get(id) || this.profiles.find(item => item.id === id);
    if (!draft) return;
    this.ignoreSampleTimes = draft.time?.mode === 'none' && !!parseTagLayout(draft.layout).layout?.hasSdc;
    this.currentDraft = draft;
    this.currentDraftId = draft.id;
    this.dirty = this.drafts.has(id);
    this.layoutEdited = false;
    this.renderSelect();
    this.renderEditor();
    this.setMessage('');
  }

  renderSelect() {
    const select = field('select');
    select.replaceChildren();
    const choices = new Map(this.profiles.map(profile => [profile.id, profile]));
    for (const [id, draft] of this.drafts) if (!choices.has(id)) choices.set(id, draft);
    for (const [id, profile] of choices) {
      const option = document.createElement('option');
      option.value = id;
      option.textContent = profileLabel(profile) + (this.drafts.has(id) ? '（草稿）' : '');
      select.appendChild(option);
    }
    select.value = this.currentDraftId;
  }

  renderEditor() {
    const draft = this.currentDraft;
    if (!draft) return;
    const set = (id, value) => {
      const element = document.getElementById(id);
      if (element) element.value = asText(value);
    };
    set('rl-profile-name', profileLabel(draft));
    const times = sampleTimes(draft.time?.mode || 'none', draft.time?.startTemplate ?? '', draft.time?.endTemplate ?? '');
    set('rl-profile-layout', formatTagLayoutForEditor(draft.layout, draft.time?.mode, times));
    set('rl-profile-reasoning-blocks', (draft.reasoning?.blocks ?? DEFAULT_REASONING_BLOCK_TAGS).join('\n'));
    set('rl-profile-reasoning-tags-only', (draft.reasoning?.tagsOnly ?? []).join('\n'));
    set('rl-profile-body-open', draft.body?.open);
    set('rl-profile-body-close', draft.body?.close);
    set('rl-profile-time-mode', draft.time?.mode || 'none');
    set('rl-profile-time-start', draft.time?.startTemplate || '');
    set('rl-profile-time-end', draft.time?.endTemplate || '');
    set('rl-profile-auxiliaries', (draft.auxiliaries || []).join('\n'));
    this.renderBlocks(draft);
    this.updateTimeVisibility();
    this.order.setFolds(this.draftFolds.get(draft) ?? this.readSavedFolds());
    this.updateLayoutVisibility();
    this.refreshState();
  }


  renderBlocks(draft) {
    const list = document.getElementById('rl-profile-blocks-list');
    if (!list) return;
    list.replaceChildren();
    (draft.blocks || []).forEach((block, index) => {
      const row = document.createElement('div');
      row.className = 'rl-profile-block';
      row.dataset.rlBlockIndex = String(index);
      const grid = document.createElement('div');
      grid.className = 'rl-profile-block-grid';
      const fields = [
        ['这组叫什么', 'label', block.label, '例如：选项'],
        ['开头标记', 'open', block.open, '<选项>'],
        ['结尾标记', 'close', block.close, '</选项>'],
        ['标题标签（选填）', 'titleTag', block.titleTag, 'summary'],
        ['标题关键词（选填）', 'titleKeyword', block.titleKeyword, '你的选择是'],
      ];
      for (const [labelText, key, value, placeholder] of fields) {
        const label = document.createElement('label');
        label.textContent = labelText;
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'text_pole';
        input.value = asText(value);
        input.placeholder = placeholder;
        input.maxLength = key === 'titleKeyword' ? 80 : 240;
        input.dataset.rlBlockField = key;
        input.dataset.rlBlockIndex = String(index);
        label.appendChild(input);
        grid.appendChild(label);
      }
      row.appendChild(grid);
      const actions = document.createElement('div');
      actions.className = 'rl-profile-block-actions';
      const actionButtons = [
        ['up', '↑ 上移', index === 0],
        ['down', '↓ 下移', index === (draft.blocks || []).length - 1],
        ['remove', '移除这组', false],
      ];
      for (const [action, text, disabled] of actionButtons) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `rl-button secondary small rl-profile-block-${action}`;
        button.dataset.rlBlockAction = action;
        button.dataset.rlBlockIndex = String(index);
        button.textContent = text;
        button.disabled = disabled;
        actions.appendChild(button);
      }
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  updateTimeVisibility() {
    const custom = field('time-mode').value === 'custom';
    field('custom-time').hidden = !custom;
    if (custom && !field('time-start').value && !field('time-end').value) {
      field('time-start').value = '【开始 {date}·{weekday}·{time}】';
      field('time-end').value = '【结束 {date}·{weekday}·{time}】';
    }
  }

  recognize(reply) {
    return detectReplyLayout(reply?.text, {
      bodyOpen: parseTagLayout(field('layout').value).layout?.body.open || field('body-open').value,
      ignore: splitTagList(field('reasoning-blocks').value),
      previews: true,
    });
  }

  // Read captions only while the user is looking at the order panel. This
  // never replaces a draft, changes a saved rule or writes to the chat.
  readSavedFolds() {
    const draft = this.currentDraft;
    if (!draft?.layout || !/<details[\s>]/i.test(draft.layout)) return [];
    const visible = !field('editor').hidden && !document.getElementById('rl-main-panel').hidden;
    const detected = visible && !this.dirty ? this.recognize(this.readReply?.()) : null;
    return savedFoldPreviews(draft, detected);
  }

  onOrderOpen() {
    if (!this.order || this.dirty || !this.order.folds.length) return;
    this.order.setFolds(this.readSavedFolds());
    this.order.render();
  }

  detectLayout(reply) {
    if (reply?.error) return this.order.announce(reply.error, true);
    const input = field('layout');
    const result = this.recognize(reply);
    if (!result.ok) return this.order.announce(result.error, true);
    if (this.dirty && input.value.trim() && !window.confirm('用识别到的标签顺序替换当前排版草稿？其他档案设置会保留。')) return;
    input.value = result.text;
    this.order.setFolds(result.folds);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const count = result.layout.inside.length + result.layout.outside.length;
    const prefix = result.prefixCount ? '正文前的 ' + result.prefixCount + ' 个标签块保留原位。' : '';
    this.order.announce('已填入 ' + count + ' 个顶层标签块。' + prefix);
  }

  editLayout(action) {
    const input = field('layout');
    const mode = field('time-mode');
    if (action === 'example' && input.value.trim()) return;
    const times = sampleTimes(mode.value === 'custom' ? 'custom' : 'sdc',
      field('time-start').value, field('time-end').value);
    let result;
    if (action === 'indent') result = indentTagExample(input.value);
    else if (action === 'example') result = { ok: true, text: layoutExample(times) };
    else result = insertLayoutPart(input.value, action, times);
    if (!result.ok) {
      field('layout-result').textContent = result.error;
      field('layout-result').classList.add('rl-profile-error');
      return;
    }
    if (action === 'time' || action === 'example') this.ignoreSampleTimes = false;
    input.value = result.text;
    if (action === 'indent' || action === 'time') this.order.setFolds(this.order.folds);
    if (action === 'fold') {
      // The new fold goes at the end of the body. Keep the captions of
      // existing blocks, including those that now follow it outside.
      const folds = this.order.folds.slice();
      folds.splice(result.foldIndex, 0, null);
      this.order.setFolds(folds);
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus({ preventScroll: true });
    const title = input.value.lastIndexOf('<summary>XXX</summary>');
    if (action === 'fold' && title >= 0) input.setSelectionRange(title + 9, title + 12);
    else input.setSelectionRange(0, 0);
    if (action !== 'fold') input.scrollTop = 0;
  }

  updateLayoutVisibility(detectTime = true) {
    const input = field('layout');
    this.order?.render();
    const active = !!input.value.trim();
    field('example').disabled = active;
    field('try').hidden = active;
    field('legacy-body').hidden = active;
    field('legacy-blocks').hidden = active;
    const { ok, layout, error } = parseTagLayout(input.value);
    field('indent').disabled = !active || !ok;
    field('fold').disabled = !ok;
    field('add-time').disabled = !ok || !!layout?.hasSdc;
    const mode = field('time-mode');
    if (!active) this.ignoreSampleTimes = false;
    if (detectTime && !this.ignoreSampleTimes && layout?.hasSdc && mode.value === 'none') mode.value = 'sdc';
    const status = field('layout-result');
    input.setAttribute('aria-invalid', String(!ok));
    status.classList.toggle('rl-profile-error', !ok);
    status.textContent = !ok ? error : !layout ? '留空时使用下面手填的标记和顺序。'
      : '正文从 ' + layout.body.open + ' 开始，里面有 ' + layout.inside.length +
        ' 组，外面有 ' + layout.outside.length + ' 组。' + (layout.hasSdc ? (mode.value === 'sdc' ? '已识别 SDC 时间。' : '按下方选择的时间格式保存。') : '') +
        '清空示例可恢复手填。';
  }

  captureDraftFromForm() {
    const value = id => document.getElementById(id)?.value ?? '';
    const lines = text => text.split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    const reasoning = {
      blocks: splitTagList(value('rl-profile-reasoning-blocks')),
      tagsOnly: splitTagList(value('rl-profile-reasoning-tags-only')),
    };
    const blocks = [];
    const list = document.getElementById('rl-profile-blocks-list');
    if (list) {
      for (const row of list.querySelectorAll('.rl-profile-block')) {
        const read = field => row.querySelector(`[data-rl-block-field="${field}"]`)?.value ?? '';
        const index = Number(row.dataset.rlBlockIndex);
        const original = this.currentDraft?.blocks?.[index] || {};
        blocks.push({
          id: original.id || nowId('block'),
          label: read('label').trim(),
          open: read('open'),
          close: read('close'),
          titleTag: read('titleTag').trim(),
          titleKeyword: read('titleKeyword').trim(),
        });
      }
    }
    return {
      ...(this.currentDraft || {}),
      version: STRUCTURE_PROFILES_VERSION,
      id: this.currentDraft?.id || this.currentDraftId || nowId(),
      name: value('rl-profile-name').trim() === profileLabel(this.currentDraft)
        ? this.currentDraft.name : value('rl-profile-name').trim(),
      layout: value('rl-profile-layout'),
      foldKeys: this.layoutEdited ? this.order.foldKeys : this.currentDraft?.foldKeys,
      reasoning,
      builtin: false,
      body: { open: value('rl-profile-body-open'), close: value('rl-profile-body-close') },
      time: {
        mode: value('rl-profile-time-mode') || 'none',
        startTemplate: value('rl-profile-time-start'),
        endTemplate: value('rl-profile-time-end'),
      },
      auxiliaries: lines(value('rl-profile-auxiliaries')),
      blocks,
    };
  }

  setMessage(text, isError = false) {
    const element = field('messages');
    if (!element) return;
    element.textContent = text || '';
    element.classList.toggle('rl-profile-error', !!isError);
  }

  async selectProfile(id) {
    if (!id || id === this.currentDraftId) return;
    this.rememberDraft();
    const saved = this.profiles.some(item => item.id === id);
    if (saved && id !== this.activeProfileId && !await this.persist(this.profiles, id, true)) {
      this.renderSelect();
      return;
    }
    this.openDraft(id);
    if (this.dirty) document.getElementById('rl-tab-order')?.click();
  }

  async persist(profiles, activeId, selecting = false) {
    const result = await this.persistProfiles(profiles, activeId, this.binding, this.draftFlags.get(activeId), selecting);
    if (result?.switched) return false;
    if (!result?.ok) {
      document.getElementById('rl-tab-order')?.click();
      this.setMessage(result?.warnings?.join(' ') || '没有保存成功，草稿已保留。', true);
      return false;
    }
    this.profiles = profiles;
    this.activeProfileId = result.activeId || activeId;
    return true;
  }

  beginDraft(copy) {
    this.rememberDraft();
    const base = copy ? profileLabel(this.currentDraft).slice(0, 49) + ' 副本' : '自定义结构';
    const taken = new Set([...this.profiles, ...this.drafts.values()].map(item => item.name));
    let name = base;
    for (let n = 2; taken.has(name); n++) name = base + ' ' + n;
    const id = nowId();
    const settings = this.getSettings();
    const source = copy ? this.currentDraftId : this.activeProfileId;
    this.draftFlags.set(id, this.draftFlags.get(source) || settings.profileFeatures?.[source]);
    const next = copy ? { ...this.currentDraft, id, name, builtin: false } : createBlankProfile({ id, name });
    if (copy) this.draftFolds.set(next, this.order.folds);
    this.drafts.set(id, next);
    this.openDraft(id);
    field('manage').open = true;
    field('name').select();
  }

  async removeCurrent() {
    const profile = this.profiles.find(item => item.id === this.currentDraftId);
    if (!profile || this.profiles.length <= 1) return;
    if (!window.confirm('删除档案「' + profileLabel(profile) + '」和它的草稿？此操作无法撤销。')) return;
    const next = this.profiles.filter(item => item.id !== profile.id);
    const fallback = next.find(item => item.id === LEGACY_PROFILE_ID) || next[0];
    if (!await this.persist(next, fallback.id)) return;
    this.drafts.delete(profile.id);
    this.openDraft(this.activeProfileId);
    this.setMessage('档案已删除。');
  }

  addBlock() {
    const draft = this.captureDraftFromForm();
    draft.blocks = draft.blocks || [];
    draft.blocks.push({
      id: nowId('block'),
      label: `结构块 ${draft.blocks.length + 1}`,
      open: '',
      close: '',
      titleTag: '',
      titleKeyword: '',
    });
    this.currentDraft = draft;
    this.markDirty();
    this.renderBlocks(draft);
    field('blocks-list').lastElementChild?.querySelector('input')?.focus();
  }

  handleBlockAction(action, index) {
    if (!Number.isInteger(index)) return;
    let draft = this.captureDraftFromForm();
    if (action === 'remove') {
      draft.blocks.splice(index, 1);
    } else if (action === 'up' || action === 'down') {
      const next = moveProfileBlock(draft, index, index + (action === 'up' ? -1 : 1));
      if (!next) return;
      draft = next;
    } else {
      return;
    }
    this.currentDraft = draft;
    this.markDirty();
    this.renderBlocks(draft);
  }

  async saveDraft() {
    const draft = this.captureDraftFromForm();
    // Respect an explicit “没有时间标记” even if the draft still shows
    // example dates. Only the canonical tag structure is persisted.
    const layout = parseTagLayout(draft.layout);
    if (draft.time.mode === 'none' && layout.layout?.hasSdc) draft.layout = layout.text;
    const checked = validateStructureProfile(draft);
    if (this.profiles.some(item => item.id !== draft.id && (item.name === draft.name || profileLabel(item) === profileLabel(draft)))) {
      this.setMessage('已有同名档案，请换个名字再保存。', true);
      field('manage').open = true;
      field('name').focus();
      return;
    }
    if (!checked.ok) {
      this.setMessage(checked.error, true);
      if (!draft.name) {
        field('manage').open = true;
        field('name').focus();
      }
      else if (!parseTagLayout(draft.layout).ok) {
        field('layout-section').open = true;
        field('layout').focus();
      } else if (/推理|整段清理|只删标签/.test(checked.error)) field('tags').open = true;
      else if (/时间|模板|辅助/.test(checked.error)) field('time').open = true;
      else if (/正文/.test(checked.error)) field('legacy-body').open = true;
      else {
        // Hidden manual groups must stay editable if they fail validation.
        field('legacy-blocks').hidden = false;
        field('legacy-blocks').open = true;
      }
      return;
    }
    const next = new Map(this.profiles.map(item => [item.id, item]));
    next.set(draft.id, checked.profile);
    if (!await this.persist([...next.values()], draft.id)) return;
    this.drafts.delete(draft.id);
    this.draftFlags.delete(draft.id);
    this.openDraft(draft.id);
    const enableOrder = checked.profile.layout && !document.getElementById('rl-repair-details-order')?.checked;
    this.setMessage('已保存并使用「' + profileLabel(checked.profile) + '」。' +
      (enableOrder ? '回到「整理回复」勾选「按档案排列标签块」后生效。' : ''));
  }

  discardDraft() {
    this.drafts.delete(this.currentDraftId);
    this.draftFlags.delete(this.currentDraftId);
    this.dirty = false;
    this.openDraft(this.activeProfileId);
    this.setMessage('已放弃这份草稿。');
  }

  onPanelOpen() { this.refreshFromSettings(); }
}

export const structureProfileUI = new StructureProfileUI();
