// Pointer, touch and keyboard all move the same siblings in the draft.
// The document is used for feature controls only. Never render reply HTML.
import { layoutGroups, moveLayoutGroup } from '../../core/tag-layout.js';

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function makeRow(item, index, count) {
  const row = element('li', 'rl-order-row');
  const label = item.name + (item.id ? ' #' + item.id : '');
  const handle = element('span', 'rl-drag');
  handle.setAttribute('aria-hidden', 'true');
  if (count > 1) handle.title = '拖动调整顺序';
  else handle.hidden = true;
  const title = element('span', 'rl-order-name');
  title.append(element('strong', '', '<' + item.name + '>'));
  if (item.id) title.append(' #' + item.id);
  if (item.count > 1) title.append(' × ' + item.count);
  const children = item.children;
  if (children.length) title.append(element('small', '', '含 ' + children.slice(0, 3).join('、') + (children.length > 3 ? ' 等' : '')));
  row.append(handle, title);
  if (count > 1) {
    for (const delta of [-1, 1]) {
      const action = delta < 0 ? '上移' : '下移';
      const button = element('button', 'rl-shift');
      button.type = 'button';
      button.title = action;
      button.setAttribute('aria-label', action + ' ' + label);
      button.disabled = index + delta < 0 || index + delta >= count;
      button.dataset.shift = delta;
      row.append(button);
    }
  }
  return row;
}

export function createLayoutOrder(list, input, status, hint) {
  let drag = null;
  function announce(message, warning = false) {
    status.textContent = message;
    status.classList.toggle('rl-profile-error', warning);
  }
  function render() {
    finish(false);
    list.replaceChildren();
    announce('');
    const groups = layoutGroups(input.value);
    hint.textContent = !groups.length ? '读取当前显示的 AI 回复，只填入标签和顺序。'
      : groups.some(group => group.items.length > 1) ? '拖动左侧手柄或点箭头调整同层顺序，子标签会一起移动。'
      : '每组只有一个可移动块。正文内外分开排列。';
    if (groups.some(group => group.items.some(item => item.count > 1))) {
      hint.textContent += ' 相同标签合并移动，可用不同 id 区分。';
    }
    for (const [id, group] of groups.entries()) {
      const rows = element('ol', 'rl-order-group');
      rows.dataset.group = id;
      rows.setAttribute('aria-label', group.label);
      group.items.forEach((item, i) => rows.append(makeRow(item, i, group.items.length)));
      list.append(element('p', 'rl-note rl-order-title', group.label), rows);
    }
  }

  function move(rows, from, to, keyboard) {
    const id = Number(rows.dataset.group);
    const result = moveLayoutGroup(input.value, id, from, to);
    if (!result.ok) return announce(result.error, true);
    const name = rows.children[from].querySelector('.rl-order-name').firstChild.textContent;
    input.value = result.text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    announce(name + ' 已移到第 ' + (to + 1) + ' 位，尚未保存。');
    const target = list.querySelector('[data-group="' + id + '"]')?.children[to];
    if (keyboard && target) {
      const button = target.querySelector('[data-shift="' + Math.sign(to - from) + '"]:enabled')
        || target.querySelector('button:enabled');
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: 'nearest' });
    }
  }

  function step(event, delta) {
    const row = event.target.closest('.rl-order-row');
    if (!row) return;
    const rows = row.parentElement;
    const from = [...rows.children].indexOf(row);
    if (rows.children[from + delta]) move(rows, from, from + delta, true);
  }
  list.addEventListener('click', event => {
    const button = event.target.closest('[data-shift]');
    if (button) step(event, Number(button.dataset.shift));
  });
  list.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    step(event, event.key === 'ArrowUp' ? -1 : 1);
  });

  function pointAt(x, y) {
    const { rows, from, row } = drag;
    const box = rows.getBoundingClientRect();
    const over = x >= box.left - 16 && x <= box.right + 16 && y >= box.top - 12 && y <= box.bottom + 12;
    let to = from;
    if (over) {
      to = [...rows.children].findIndex(item => y < item.getBoundingClientRect().bottom);
      if (to < 0) to = rows.children.length - 1;
    }
    rows.children[drag.to].classList.remove('rl-drop-before', 'rl-drop-after');
    drag.to = to;
    row.classList.toggle('rl-dragging', over);
    if (to !== from) rows.children[to].classList.add(to < from ? 'rl-drop-before' : 'rl-drop-after');
  }

  // Keep a long list usable without taking over normal one-finger scrolling.
  function scrollEdge() {
    const { scroller, rows, x, y } = drag;
    drag.frame = 0;
    const area = scroller.getBoundingClientRect();
    const box = rows.getBoundingClientRect();
    if (!area.height || x < box.left || x > box.right || y < area.top || y > area.bottom) return;
    const top = area.top + 48;
    const bottom = area.bottom - 64;
    const step = y < top + 28 && box.top < top ? -7 : y > bottom - 28 && box.bottom > bottom ? 7 : 0;
    if (!step) return;
    const old = scroller.scrollTop;
    scroller.scrollTop += step;
    if (scroller.scrollTop === old) return;
    pointAt(x, y);
    drag.frame = requestAnimationFrame(scrollEdge);
  }
  function cancel(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  }
  function finish(commit) {
    if (!drag) return;
    const { handle, pointer, row, rows, to, from, initial } = drag;
    document.removeEventListener('keydown', cancel, true);
    if (drag.frame) cancelAnimationFrame(drag.frame);
    drag = null;
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    row.classList.remove('rl-dragging');
    rows.children[to].classList.remove('rl-drop-before', 'rl-drop-after');
    if (commit && from !== to && initial === input.value) move(rows, from, to, false);
  }
  list.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.rl-drag');
    if (!handle || !event.isPrimary || event.button !== 0 || drag) return;
    const row = handle.parentElement, rows = row.parentElement;
    const from = [...rows.children].indexOf(row);
    handle.setPointerCapture(event.pointerId);
    drag = { pointer: event.pointerId, handle, row, rows, from, to: from, initial: input.value,
      scroller: list.closest('.rl-main-panel-body') };
    document.addEventListener('keydown', cancel, true);
    row.classList.add('rl-dragging');
  });
  list.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.pointer) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    pointAt(drag.x, drag.y);
    if (!drag.frame && drag.scroller) drag.frame = requestAnimationFrame(scrollEdge);
  });
  list.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.pointer) return;
    pointAt(event.clientX, event.clientY);
    finish(true);
  });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    list.addEventListener(name, event => { if (event.pointerId === drag?.pointer) finish(false); });
  }
  return { render, announce };
}
