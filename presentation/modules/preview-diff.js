import { pairedTagRanges } from '../../core/tag-layout.js';
import { REPLY_TAG_RE } from '../../core/text-scan.js';

// The sorter exchanges whole blocks, even when the two outer tags look
// identical. Only pair a block if its complete, literal text identifies it.
function uniqueBlocks(source, bodyOpen) {
  const blocks = new Map();
  let remaining = source.length * 8;
  for (const range of pairedTagRanges(source, bodyOpen)) {
    remaining -= range.end - range.start;
    if (remaining < 0) break; // Bound hashing for deeply nested markup.
    const text = source.slice(range.start, range.end);
    blocks.set(text, blocks.has(text) ? null : range);
  }
  return blocks;
}

function commonBlocks(before, after, bodyOpen) {
  if (!before.includes('</') || !after.includes('</')) return [];
  const right = uniqueBlocks(after, bodyOpen);
  const pairs = [];
  for (const [text, left] of uniqueBlocks(before, bodyOpen)) {
    const match = right.get(text);
    if (!left || !match || left.start < pairs.at(-1)?.before.end) continue;
    pairs.push({ before: left, after: match });
  }
  return pairs;
}

const segmenter = globalThis.Intl?.Segmenter && new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function tokens(source, fine) {
  const parts = [];
  const prose = text => {
    if (!text) return;
    if (!fine) {
      for (const line of text.matchAll(/\r\n?|[^\r\n]+|\n/g)) parts.push(line[0]);
    } else if (segmenter && text.length <= 16384) {
      for (const { segment } of segmenter.segment(text)) parts.push(segment);
    } else {
      for (const char of text) parts.push(char);
    }
  };
  let cursor = 0;
  for (const match of source.matchAll(REPLY_TAG_RE)) {
    prose(source.slice(cursor, match.index));
    parts.push(match[0]);
    cursor = match.index + match[0].length;
  }
  prose(source.slice(cursor));
  return parts;
}

// Bounded Myers diff. Keep only runs of equal tokens so two small edits
// can be separated even when there are thousands of unchanged lines between.
function matchingRuns(x, y, budget) {
  const paths = new Map([[1, { end: 0, run: null }]]);
  for (let edits = 0; edits <= x.length + y.length; edits++) {
    for (let k = -edits; k <= edits; k += 2) {
      if (--budget.steps < 0) return [];
      const down = paths.get(k + 1), across = paths.get(k - 1);
      const insert = k === -edits || (k !== edits && down.end > across.end);
      const previous = insert ? down : across;
      const start = previous.end + (insert ? 0 : 1);
      let end = start;
      while (end < x.length && end - k < y.length && x[end] === y[end - k]) end++;
      const run = end === start ? previous.run : { start, end, k, previous: previous.run };
      if (end >= x.length && end - k >= y.length) {
        const runs = [];
        for (let item = run; item; item = item.previous) runs.push(item);
        return runs.reverse();
      }
      paths.set(k, { end, run });
    }
  }
  return [];
}

// First align lines and intact tags, then refine only changed gaps. If the
// budget runs out, retain the equal ends and mark the remaining gap as a unit.
function compare(a, b, left, right, fine, budget, changes) {
  if (a === b) return;
  const add = (start, end, from, to) => {
    if (start === end && from === to) return;
    if (!fine && start < end && from < to) {
      compare(a.slice(start, end), b.slice(from, to), left + start, right + from, true, budget, changes);
    } else {
      // For a whole line inserted just before a common newline, put the
      // highlight on the new line rather than the preceding paragraph.
      if (start === end || from === to) {
        const eol = a.startsWith('\r\n', start) ? '\r\n' : '\n';
        if (a.startsWith(eol, start) && a.startsWith(eol, end) && b.startsWith(eol, from) && b.startsWith(eol, to)) {
          start += eol.length;
          end += eol.length;
          from += eol.length;
          to += eol.length;
        }
      }
      changes.push({
        before: { start: left + start, end: left + end },
        after: { start: right + from, end: right + to },
      });
    }
  };
  if (!a || !b) return add(0, a.length, 0, b.length);
  const x = tokens(a, fine), y = tokens(b, fine);
  let i = 0, j = 0, start = 0, from = 0;
  let n = x.length, m = y.length, end = a.length, to = b.length;
  while (i < n && j < m && x[i] === y[j]) {
    start += x[i++].length;
    from += y[j++].length;
  }
  while (i < n && j < m && x[n - 1] === y[m - 1]) {
    end -= x[--n].length;
    to -= y[--m].length;
  }
  if (i === n || j === m) return add(start, end, from, to);
  const prefix = i;
  for (const run of matchingRuns(x.slice(i, n), y.slice(j, m), budget)) {
    let p = start, q = from;
    while (i < prefix + run.start) p += x[i++].length;
    while (j < prefix + run.start - run.k) q += y[j++].length;
    add(start, p, from, q);
    while (i < prefix + run.end) {
      p += x[i++].length;
      q += y[j++].length;
    }
    start = p;
    from = q;
  }
  add(start, end, from, to);
}

export function previewChanges(before, after, bodyOpen) {
  if (before === after) return [];
  const budget = { steps: 80000 };
  const changes = [];
  const pairs = commonBlocks(before, after, bodyOpen);
  const ordered = pairs.slice().sort((a, b) => a.after.start - b.after.start);
  // An unbalanced wrapper may produce overlapping matches on one side.
  // Fall back to text comparison rather than rendering any characters twice.
  if (ordered.some((pair, i) => i && pair.after.start < ordered[i - 1].after.end)) pairs.length = 0;
  let left = 0, right = 0;
  for (const [index, pair] of pairs.entries()) {
    const slot = ordered[index];
    compare(before.slice(left, pair.before.start), after.slice(right, slot.after.start), left, right, false, budget, changes);
    if (pair !== slot) changes.push({ ...pair, move: true });
    left = pair.before.end;
    right = slot.after.end;
  }
  compare(before.slice(left), after.slice(right), left, right, false, budget, changes);
  return changes;
}
