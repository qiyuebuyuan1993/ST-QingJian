import { setupComparison } from './preview-comparison.js';

const icon = path => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const check = icon('m4 12 5 5L20 6');

function setupTheme(overlay) {
  const initial = overlay.dataset.rlTheme;
  const toggle = overlay.querySelector('[data-action="theme"]');
  // Theme changes here last only for this preview. The host can be light or dark.
  const ink = getComputedStyle(overlay).color.match(/[\d.]+/g)?.map(Number) ?? [255, 255, 255];
  const natural = initial === 'host' ? (ink[0] + ink[1] + ink[2] > 384 ? 'dark' : 'light') : initial;
  const opposite = natural === 'dark' ? 'light' : 'dark';
  function apply(temporary) {
    overlay.dataset.rlTheme = temporary ? opposite : initial;
    const dark = (temporary ? opposite : natural) === 'dark';
    overlay.classList.toggle('rl-dark-preview', dark);
    toggle.title = dark ? '切换浅色预览' : '切换深色预览';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.innerHTML = dark
      ? icon('M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 1.5v2M12 20.5v2M1.5 12h2M20.5 12h2M4.5 4.5 6 6M18 18l1.5 1.5M4.5 19.5 6 18M18 6l1.5-1.5')
      : icon('M20.8 14A9 9 0 0 1 10 3.2a9 9 0 1 0 10.8 10.8Z');
  }
  apply(false);
  toggle.addEventListener('click', () => apply(overlay.dataset.rlTheme === initial));
}

// Navigation can dismiss just this preview without touching another host popup.
export function openRepairPreview(preview, isCurrent) {
  const { release, warnings, strategyLabel, collectedReasoning = [] } = preview;
  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'rl-modal rl-repair-preview';
  overlay.dataset.rlTheme = document.getElementById('rl-main-panel')?.dataset.rlTheme || 'host';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '确认修复');
  const collectedCount = Array.isArray(collectedReasoning) ? collectedReasoning.length : 0;
  const scope = release
    ? '将移除当前显示副本，可能包括译文。原文和其他候选不变。请先核对文字和生图 TAG。'
    : collectedCount
      ? `应用后将修改聊天原文、同步当前候选回复，并将 ${collectedCount} 段思考内容收进酒馆推理块（保留已有推理）。`
      : '应用后将修改聊天原文，并同步当前候选回复。';
  overlay.innerHTML = `<div class="rl-modal-content">
    <div class="rl-modal-header">
      <h3>${icon('M18 12V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5M8 8h6M8 12h3M14 18l2.5 2.5L22 15')}确认修复</h3>
      <p class="rl-note">${scope}</p>
      <button type="button" class="rl-button" data-action="theme"></button>
      <button type="button" class="rl-button" data-action="cancel" aria-label="关闭修复预览">${icon('M5.5 5.5 18.5 18.5M18.5 5.5l-13 13')}</button>
    </div>
    <div class="rl-modal-body">
      <div class="rl-diff-bar">
        <div class="rl-diff-legend" aria-label="按类型定位变化">
          <button type="button" class="rl-button" data-kind="rl-removed" title="查看删除的文字">删除<span></span></button>
          <button type="button" class="rl-button" data-kind="rl-added" title="查看新增的文字">新增<span></span></button>
          <button type="button" class="rl-button" data-kind="rl-moved" title="查看调序的标签块">调序<span></span></button>
        </div>
        <div class="rl-diff-nav">
          <button type="button" class="rl-button" data-action="previous" aria-label="上一处变化" title="上一处变化">${icon('m5 15 7-7 7 7')}<span>上一处</span></button>
          <span role="status"></span>
          <button type="button" class="rl-button" data-action="next" aria-label="下一处变化" title="下一处变化"><span>下一处</span>${icon('m5 9 7 7 7-7')}</button>
        </div>
      </div>
      <div class="rl-compare">
        <details open>
          <summary>${release ? '对照当前显示' : '对照原文'}</summary>
          <pre tabindex="0" aria-label="${release ? '当前显示' : '原文'}"></pre>
        </details>
        <section>
          <h4>${check}${release ? '酒馆中保存的原文' : '修复后'}</h4>
          <pre tabindex="0" aria-label="${release ? '酒馆中保存的原文' : '修复后'}"></pre>
        </section>
        <svg class="rl-diff-bridge" aria-hidden="true" hidden>
          <path/><path/><circle r="3.5"/><circle r="3.5"/>
        </svg>
      </div>
    </div>
    <div class="rl-modal-footer">
      <span class="rl-note"></span>
      <button type="button" class="rl-button secondary" data-action="cancel">取消</button>
      <button type="button" class="rl-button rl-primary" data-action="apply">${check}应用修复</button>
    </div>
  </div>`;
  overlay.querySelector('.rl-modal-footer .rl-note').textContent = strategyLabel;
  if (warnings.length) {
    const notice = document.createElement('div');
    notice.className = 'rl-confirmation-warnings';
    notice.textContent = '请留意　' + warnings.join('　');
    overlay.querySelector('.rl-modal-body').prepend(notice);
  }
  let resolve;
  let finished = false;
  const result = new Promise(done => { resolve = done; });
  const close = (confirmed = false, invalidated = false) => {
    if (finished) return;
    finished = true;
    document.removeEventListener('keydown', onKey, true);
    disposeComparison();
    overlay.remove();
    if (previousFocus?.isConnected) previousFocus.focus?.();
    resolve({ confirmed, invalidated });
  };
  const onKey = event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); }
    if (event.key !== 'Tab') return;
    const buttons = [...overlay.querySelectorAll('button:not([disabled]), summary')];
    const target = event.shiftKey ? buttons.at(-1) : buttons[0];
    if ((!event.shiftKey && document.activeElement === buttons.at(-1)) ||
        (event.shiftKey && document.activeElement === buttons[0])) {
      event.preventDefault(); target?.focus();
    }
  };
  overlay.addEventListener('click', event => {
    const action = event.target.closest?.('[data-action]')?.dataset.action;
    if (event.target === overlay || action === 'cancel') close();
    else if (action === 'apply') { if (isCurrent()) close(true); else close(false, true); }
  });
  document.body.appendChild(overlay);
  setupTheme(overlay);
  const disposeComparison = setupComparison(overlay, preview);
  document.addEventListener('keydown', onKey, true);
  overlay.querySelector('[data-action="cancel"]').focus({ preventScroll: true });
  return { result, close };
}
