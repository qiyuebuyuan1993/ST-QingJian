import { REPLY_TAG_RE } from '../../core/text-scan.js';
import { previewChanges } from './preview-diff.js';

// Keep markup literal, including HTML-looking titles. Decorations and position
// labels are CSS only. Selecting either column yields the original characters.
function appendSource(parent, text, budget) {
  let cursor = 0, caption = false;
  if (budget.tags) {
    for (const match of text.matchAll(REPLY_TAG_RE)) {
      if (match.index > cursor) {
        const part = text.slice(cursor, match.index);
        if (caption) {
          const title = document.createElement('span');
          title.className = 'rl-diff-caption';
          title.textContent = part;
          parent.append(title);
        } else parent.append(part);
      }
      const tag = document.createElement('span');
      tag.className = 'rl-diff-tag';
      tag.textContent = match[0];
      parent.append(tag);
      caption = !match[1] && match[2].toLowerCase() === 'summary';
      cursor = match.index + match[0].length;
      if (!--budget.tags) break;
    }
  }
  if (cursor < text.length) parent.append(text.slice(cursor));
}

function renderSide(pre, text, opposite, changes, side) {
  const nodes = [];
  const ranges = changes.map((change, index) => ({ ...change[side], index }));
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const fragment = document.createDocumentFragment();
  const budget = { tags: 2048 };
  let cursor = 0;
  for (const { start, end, index } of ranges) {
    const { before, after, move } = changes[index];
    appendSource(fragment, text.slice(cursor, start), budget);
    const empty = start === end;
    const node = document.createElement(empty ? 'span' : 'mark');
    node.dataset.change = index;
    if (empty) {
      const peer = side === 'before' ? after : before;
      const diff = opposite.slice(peer.start, peer.end);
      node.className = 'rl-diff-point';
      node.setAttribute('aria-hidden', 'true');
      // Align a missing line without padding a long deletion with blank pages.
      if ((!start || text[start - 1] === '\n') && diff.endsWith('\n')) node.classList.add('rl-diff-gap');
    } else if (move) {
      node.className = 'rl-moved';
      node.dataset.move = before.position && after.position && before.position !== after.position
        ? '第 ' + before.position + ' 块  →  第 ' + after.position + ' 块' : '调整位置';
      node.title = node.dataset.move;
    } else {
      node.className = side === 'before' ? 'rl-removed' : 'rl-added';
      if (!start || text[start - 1] === '\n') node.classList.add('rl-diff-line');
      if (!text.slice(start, end).trim()) node.classList.add('rl-whitespace');
    }
    appendSource(node, text.slice(start, end), budget);
    fragment.append(node);
    nodes[index] = node;
    cursor = end;
  }
  appendSource(fragment, text.slice(cursor), budget);
  pre.append(fragment);
  return nodes;
}

// Only connect the active pair, and only while both blocks are in view.
function drawLink(svg, columns, marks) {
  const [left, right] = columns.map(el => el.getBoundingClientRect());
  if (!left.width || right.left < left.right - 1) return;
  const [a, b] = marks.map(el => el.getBoundingClientRect());
  const center = (block, pane) => {
    const top = Math.max(block.top, pane.top), bottom = Math.min(block.bottom, pane.bottom);
    return bottom - top >= 10 ? (top + bottom) / 2 : null;
  };
  const start = center(a, left), end = center(b, right);
  if (start === null || end === null) return;
  svg.removeAttribute('hidden');
  const frame = svg.getBoundingClientRect();
  const x1 = a.right - frame.left + 1, x2 = b.left - frame.left - 2;
  const y1 = start - frame.top, y2 = end - frame.top;
  const mid = (x1 + x2) / 2;
  const curve = 'M' + x1 + ' ' + y1 + ' C' + (mid + 9) + ' ' + y1 + ' ' + (mid - 9) + ' ' + y2 + ' ' + x2 + ' ' + y2;
  for (const path of svg.querySelectorAll('path')) path.setAttribute('d', curve);
  svg.querySelectorAll('circle').forEach((dot, i) => {
    dot.setAttribute('cx', i ? x2 : x1);
    dot.setAttribute('cy', i ? y2 : y1);
  });
}

export function setupComparison(overlay, { before, after, bodyOpen }) {
  const changes = previewChanges(before, after, bodyOpen);
  const sheet = overlay.querySelector('.rl-compare');
  const original = sheet.querySelector('details');
  const columns = [...sheet.querySelectorAll('pre')];
  const sides = [renderSide(columns[0], before, after, changes, 'before'),
    renderSide(columns[1], after, before, changes, 'after')];
  const bridge = sheet.querySelector('.rl-diff-bridge');
  const legend = overlay.querySelector('.rl-diff-legend');
  const nav = overlay.querySelector('.rl-diff-nav');
  const status = nav.querySelector('[role="status"]');
  if (changes.length < 2) nav.remove();
  if (!changes.length) legend.textContent = '两边文字相同';
  let current = 0;
  function redraw() {
    bridge.setAttribute('hidden', '');
    if (changes[current]?.move && original.open) drawLink(bridge, columns, sides.map(nodes => nodes[current]));
  }
  function locate() {
    if (!changes.length) return;
    for (const nodes of sides) {
      const node = nodes[current], pre = node.parentElement;
      const height = pre.clientHeight;
      if (!height) continue;
      const origin = pre.getBoundingClientRect().top - pre.scrollTop;
      let top = node.getBoundingClientRect().top - origin;
      let bottom = node.getBoundingClientRect().bottom - origin;
      if (changes[current].move) {
        // When both exchanged blocks fit, show the whole swap in each pane.
        const moved = pre.querySelectorAll('.rl-moved');
        const first = moved[0].getBoundingClientRect().top - origin;
        const last = moved[moved.length - 1].getBoundingClientRect().bottom - origin;
        if (last - first + 20 <= height) { top = first; bottom = last; }
      }
      const focus = top - height * .22;
      pre.scrollTop = bottom < height - 8 ? 0 :
        bottom - top + 20 <= height ? Math.max(focus, bottom + 10 - height) : focus;
    }
    redraw();
  }
  function select(index) {
    if (!changes.length) return;
    for (const nodes of sides) nodes[current].classList.remove('rl-current');
    current = (index + changes.length) % changes.length;
    for (const nodes of sides) nodes[current].classList.add('rl-current');
    status.textContent = (current + 1) + ' / ' + changes.length;
    status.setAttribute('aria-label', '第 ' + (current + 1) + ' 处，共 ' + changes.length + ' 处' +
      (changes[current].move ? '，' + sides[0][current].dataset.move : ''));
    locate();
  }
  for (const button of legend.querySelectorAll('button')) {
    const key = button.dataset.kind;
    const indices = changes.map((_, i) => i)
      .filter(i => sides.some(nodes => nodes[i].classList.contains(key)));
    if (!indices.length) { button.remove(); continue; }
    button.querySelector('span').textContent = indices.length;
    button.addEventListener('click', () => select(indices.find(i => i > current) ?? indices[0]));
  }
  nav.querySelector('[data-action="previous"]').addEventListener('click', () => select(current - 1));
  nav.querySelector('[data-action="next"]').addEventListener('click', () => select(current + 1));
  overlay.addEventListener('keydown', event => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !changes.length) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      select(current + (event.key === 'ArrowLeft' ? -1 : 1));
    }
  });
  sheet.addEventListener('click', event => {
    const mark = event.target.closest?.('mark[data-change]');
    if (mark && !window.getSelection()?.toString()) select(Number(mark.dataset.change));
  });
  for (const pre of columns) pre.addEventListener('scroll', redraw, { passive: true });
  original.addEventListener('toggle', locate);
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(locate) : null;
  for (const pre of columns) observer?.observe(pre);
  select(0);
  return () => observer?.disconnect();
}
