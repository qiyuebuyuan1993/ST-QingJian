// One shared main-settings DOM. The extension drawer and wand menu only hold
// small launchers; the full form lives in a dedicated accessible overlay.
function isModalVisible() {
  try {
    const selectors = [
      '.rl-modal',
      'dialog.popup[open]',
      '.popup[open]',
      '#dialogue_popup:not([hidden])',
      '.dialogue_popup:not([hidden])',
      '.rl-compat-overlay',
      '.rl-confirmation-dialog',
    ];
    const candidates = Array.from(document.querySelectorAll(selectors.join(',')));
    return candidates.some(element => {
      const style = window.getComputedStyle?.(element);
      if (!style) return !element.hidden;
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && !element.hidden
        && rect.width > 0 && rect.height > 0;
    });
  } catch {
    return false;
  }
}

function drawerLauncherHtml() {
  // Native inline-drawer header row/card. The whole row is the accessible
  // launcher; there is no separate tiny button.
  return `
    <div class="rl-drawer-card" data-rl-launcher="drawer">
      <div class="inline-drawer">
        <div id="rl-open-main-panel" class="inline-drawer-toggle inline-drawer-header rl-drawer-launcher"
          role="button" tabindex="0" aria-label="打开清笺 · 回复整理设置">
          <b>清笺 · 回复整理</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down fa-fw" aria-hidden="true"></div>
        </div>
        <div class="inline-drawer-content">
          <span id="rl-drawer-status">打开设置以配置回复修复方案、历法与自动修复</span>
        </div>
      </div>
    </div>
  `;
}

function wandLauncherHtml() {
  return `
    <div id="rl_wand_container" class="extension_container">
      <div id="rl-wand-button" class="list-group-item flex-container flexGap5" role="button" tabindex="0"
        title="清笺 · 回复整理" aria-label="打开清笺 · 回复整理设置">
        <i class="fa-solid fa-wrench extensionsMenuExtensionButton" aria-hidden="true"></i>
          <span>清笺 · 回复整理</span>
      </div>
    </div>
  `;
}

export function installWandLauncher({ attempts = 1, delayMs = 250, setTimeoutFn = globalThis.setTimeout?.bind(globalThis) } = {}) {
  const install = () => {
    if (document.getElementById('rl-wand-button')) return true;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    const template = document.createElement('template');
    template.innerHTML = wandLauncherHtml().trim();
    const container = template.content.firstElementChild;
    if (container) menu.appendChild(container);
    return true;
  };
  if (install()) return true;
  if (attempts <= 1 || !setTimeoutFn) return false;
  let remaining = attempts - 1;
  const retry = () => {
    if (install()) return;
    remaining--;
    if (remaining > 0) setTimeoutFn(retry, delayMs);
  };
  setTimeoutFn(retry, delayMs);
  return false;
}

export function installDrawerLauncher(target) {
  if (!target || typeof target.appendChild !== 'function') return false;
  if (document.getElementById('rl-open-main-panel')) return true;
  const template = document.createElement('template');
  template.innerHTML = drawerLauncherHtml().trim();
  const element = template.content.firstElementChild;
  if (!element) return false;
  target.appendChild(element);
  return true;
}

function setupTabs(root, onOrderOpen) {
  const bar = root.querySelector('.rl-tabs');
  if (!bar) return;
  const tabs = [...bar.querySelectorAll('[role="tab"]')];
  const select = tab => {
    for (const item of tabs) {
      const active = item === tab;
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      root.querySelector('#' + item.getAttribute('aria-controls')).hidden = !active;
    }
    root.querySelector('#rl-profile-bar').hidden = tab.id === 'rl-tab-more';
    root.scrollTop = 0;
    if (tab.id === 'rl-tab-order') onOrderOpen();
  };
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next == null) return;
      event.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      select(target);
      target.focus();
    });
  });
}

// Use the full home content, even when the viewport clips the scroll area.
// Keep the same size when reopening an editor with a draft in progress.
function sizePanelFromHome(overlay) {
  const home = overlay.querySelector('#rl-home');
  if (!home || home.hidden) return;
  const content = home.parentElement;
  const body = overlay.querySelector('#rl-main-panel-body');
  body.style.flexBasis = getComputedStyle(content).height;
}

/**
 * @param {Object} options
 * @param {string} options.settingsHtml rendered settings template
 * @param {Function} options.onOpen
 * @param {Function} options.onOrderOpen
 * @param {Function} options.onClose
 * @param {Function} options.onQrRestore
 * @param {Function} options.onStatusText
 */
export function setupMainPanel({
  settingsHtml,
  onOpen = () => {},
  onOrderOpen = () => {},
  onClose = () => {},
  onQrRestore = () => {},
  onStatusText,
} = {}) {
  let overlay = document.getElementById('rl-main-panel');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'rl-main-panel';
    overlay.className = 'rl-main-panel-overlay';
    overlay.hidden = true;
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'rl-main-panel-title');
    overlay.innerHTML = `
      <div class="rl-main-panel">
        <div class="rl-main-panel-header">
          <svg class="rl-mark" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 12V5a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h5M8 8h6M8 12h3M14 18l2.5 2.5L22 15"/>
          </svg>
          <h3 id="rl-main-panel-title">清笺 · 回复整理</h3>
          <span id="rl-status-indicator" class="rl-status-indicator active" title="扩展状态">●</span>
          <span id="rl-main-panel-status" class="rl-help-text"></span>
          <span class="rl-main-panel-spacer"></span>
          <select id="rl-theme" aria-label="清笺外观" title="仅改变清笺和修复预览的外观">
            <option value="host">跟随酒馆</option>
            <option value="light">日间</option>
            <option value="dark">夜间</option>
          </select>
          <button id="rl-close-main-panel" class="rl-button secondary rl-main-panel-close" type="button" aria-label="关闭设置">×</button>
        </div>
        <div id="rl-main-panel-body" class="rl-main-panel-body"></div>
      </div>
    `;
    const body = overlay.querySelector('#rl-main-panel-body');
    if (body) {
      body.innerHTML = settingsHtml || '';
      setupTabs(body, onOrderOpen);
    }
    document.body.appendChild(overlay);
  }

  let lastFocus = null;
  const open = () => {
    if (!overlay.hidden) return;
    lastFocus = document.activeElement;
    overlay.hidden = false;
    document.body.classList.add('rl-main-panel-open');
    try {
      onOpen();
      sizePanelFromHome(overlay);
      const status = overlay.querySelector('#rl-main-panel-status');
      if (status && onStatusText) status.textContent = onStatusText();
      const focusTarget = overlay.querySelector('#rl-close-main-panel')
        || overlay.querySelector('button');
      focusTarget?.focus?.({ preventScroll: true });
    } catch (error) {
      console.warn('[ST-QingJian] open main panel callback failed', error);
    }
  };

  const close = () => {
    if (overlay.hidden) return;
    overlay.hidden = true;
    document.body.classList.remove('rl-main-panel-open');
    try { onClose(); } catch {}
    if (lastFocus && typeof lastFocus.focus === 'function') {
      try { lastFocus.focus(); } catch {}
    }
  };

  const bind = (selector, event, handler) => {
    const target = overlay.querySelector(selector) || document.querySelector(selector);
    if (!target || target.__rlMainPanelBound === true) return;
    target.__rlMainPanelBound = true;
    target.addEventListener(event, handler);
  };

  bind('#rl-close-main-panel', 'click', close);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) close();
  });
  document.addEventListener('keydown', event => {
    // Only keyboard focus/Escape handling yields to another visible modal.
    // Explicit close must never be blocked by host popup placeholders.
    if (overlay.hidden || isModalVisible()) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = Array.from(overlay.querySelectorAll(
      'button:not([disabled]), summary, [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter(element => element.offsetParent !== null || element.getClientRects?.().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  const qrButton = document.getElementById('rl-qr-install');
  if (qrButton && qrButton.__rlMainPanelBound !== true) {
    qrButton.__rlMainPanelBound = true;
    qrButton.addEventListener('click', () => onQrRestore());
  }

  // Delegated launcher handling works even when the wand menu (or a late
  // host-created container) appears after this module initialized.
  if (document.__rlMainPanelLaunchDelegated !== true) {
    document.__rlMainPanelLaunchDelegated = true;
    document.addEventListener('click', event => {
      const target = event.target?.closest?.('#rl-open-main-panel, #rl-wand-button');
      if (!target) return;
      event.preventDefault();
      open();
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target?.closest?.('#rl-open-main-panel, #rl-wand-button');
      if (!target) return;
      event.preventDefault();
      open();
    });
  }

  return {
    overlay,
    open,
    close,
    isOpen: () => !overlay.hidden,
    setStatus: text => {
      const status = overlay.querySelector('#rl-main-panel-status');
      if (status) status.textContent = text || '';
      const drawerStatus = document.getElementById('rl-drawer-status');
      if (drawerStatus) drawerStatus.textContent = text || '';
    },
  };
}
