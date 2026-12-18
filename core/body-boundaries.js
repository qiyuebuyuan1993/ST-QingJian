// A rewrite may use only insertions that are already justified by the raw
// frame. Never run a formatter or manufacture a time marker in this pass.
import { parseTagLayout, scanExample, matchRule } from './tag-layout.js';
import { tagNameOf } from './structure-profiles.js';
import { findTimeMarkers } from './time-markers.js';
import { DEFAULT_REASONING_BLOCK_TAGS } from './reasoning-sanitizer.js';

const unsafeNames = new Set(['script', 'style', 'iframe', 'textarea', 'pre', 'code', 'template', 'bbi_image']);
const className = /^[\p{L}\p{N}_:][\p{L}\p{N}\p{M}_.:~-]*$/u;
// Match the peer's frame and insertion limits before offering a proposal.
const maxFrame = 500000;
const maxEdits = 64;

// TuiQiao sends normalized selectors (tag or tag#class). A closing tag
// alone cannot distinguish two different classes of the same element.
function selector(tag, bodyTags) {
  if (!Array.isArray(bodyTags) || !bodyTags.length || unsafeNames.has(tag)) return null;
  const matches = new Set(bodyTags.filter(item => typeof item === 'string' &&
    (item === tag || item.startsWith(tag + '#'))));
  if (matches.has(tag)) return { tag };
  if (matches.size !== 1) return null;
  const cls = [...matches][0].slice(tag.length + 1);
  return className.test(cls) && tag.length + cls.length + 11 <= 256 ? { tag, cls } : null;
}

// Blocks may appear around a body, but a body delimiter nested in a
// different block, crossed tags or an open parent cannot prove a boundary.
function partsOf(source, profile, layout, { tag, cls }) {
  const { tokens, comments, protectedRanges } = scanExample(source);
  // Even with calendar editing disabled, don't strand visible SDC markers
  // on the wrong side of an inserted tag.
  const timed = profile.time.mode === 'none' ? { time: { mode: 'sdc' } } : profile;
  const { starts, ends } = findTimeMarkers(source, timed, protectedRanges, comments);
  const markers = new Map();
  for (const [kind, matches] of [['start', starts], ['end', ends]]) {
    for (const match of matches) markers.set(match.index, { kind, end: match.index + match[0].length });
  }
  const prefix = new Set(['版权水印', '水印', 'watermark', 'copyright', ...DEFAULT_REASONING_BLOCK_TAGS,
    ...(profile.reasoning?.blocks ?? []), ...(profile.reasoning?.tagsOnly ?? [])]);
  if (prefix.has(tag)) return null;
  const auxiliary = new Set(profile.auxiliaries.map(tagNameOf).filter(Boolean));
  const parts = [], stack = [];
  for (const token of tokens) {
    if (token.name === tag) {
      if (stack.length) return null;
      if (cls && !token.closing) {
        const raw = source.slice(token.start, token.end);
        const match = /^<[^\s>]+\s+class\s*=\s*(["'])([^"']+)\1\s*>$/i.exec(raw);
        if (!match || !match[2].split(/\s+/).includes(cls)) return null;
      }
      parts.push({ ...token, kind: token.closing ? 'close' : 'open' });
    } else if (!token.closing) stack.push(token);
    else {
      const open = stack.pop();
      if (open?.name !== token.name) return null;
      if (stack.length) continue;
      const inside = !!matchRule(layout.inside, open);
      const outside = !!matchRule(layout.outside, open) || (!inside && auxiliary.has(open.name));
      const kind = prefix.has(open.name) ? 'prefix' : inside && !outside ? 'inside'
        : outside && !inside ? 'outside' : 'block';
      parts.push({ start: open.start, end: token.end, kind });
    }
  }
  if (stack.length) return null;
  for (const { start, end } of comments) {
    if (!source.startsWith('-->', end - 3)) return null;
    parts.push({ start, end, kind: markers.get(start)?.kind ?? 'comment' });
    markers.delete(start);
  }
  for (const [start, marker] of markers) parts.push({ start, ...marker });
  for (const range of protectedRanges) parts.push({ ...range, kind: 'code' });
  parts.sort((a, b) => a.start - b.start || b.end - a.end);
  const result = [];
  let position = 0;
  for (const part of [...parts, { start: source.length, end: source.length, kind: 'eof' }]) {
    if (part.start < position) {
      if (part.end > position || part.kind === 'start' || part.kind === 'end') return null;
      continue;
    }
    const gap = source.slice(position, part.start);
    if (gap.trim()) {
      // A damaged delimiter or a template must not become the missing prose.
      if (/<\s*(?:[!?/]|[\p{L}_:])|\{\{|\}\}/u.test(gap)) return null;
      result.push({ kind: 'text', start: part.start - gap.trimStart().length, end: position + gap.trimEnd().length });
    }
    position = part.end;
    if (part.kind !== 'comment' && part.kind !== 'eof') result.push(part);
  }
  return result;
}

// With one delimiter missing, require a single stretch of visible prose or
// an explicit time anchor. Never guess which unlabelled lines are a preface,
// appendix or status. Preserve every separator outside the inferred span.
function infer(source, parts, closing, profile) {
  let start = 0, end = parts.length;
  if (!closing) {
    while (parts[start]?.kind === 'prefix') start++;
    const time = parts.findIndex(part => part.kind === 'start');
    if (time >= 0 && parts.slice(start, time).every(p => p.kind === 'block' || p.kind === 'outside')) start = time;
  } else {
    while (end && ['outside', 'prefix'].includes(parts[end - 1].kind)) end--;
  }
  const body = parts.slice(start, end);
  const timedStart = body[0]?.kind === 'start';
  const timedEnd = body.at(-1)?.kind === 'end';
  const middle = body.slice(timedStart ? 1 : 0, timedEnd ? -1 : undefined);
  if (middle[0]?.kind !== 'text' || middle.some(p => p.kind !== 'text' && p.kind !== 'inside')) return null;
  const text = source.slice(middle[0].start, middle.at(-1).end);
  if (profile.auxiliaries.some(marker => !tagNameOf(marker) && text.includes(marker))) return null;
  if (!(closing ? timedEnd : timedStart)) {
    const prose = middle.filter(p => p.kind === 'text');
    if (prose.length !== 1 || /[\r\n]/.test(source.slice(prose[0].start, prose[0].end))) return null;
  }
  return closing ? body.at(-1).end : body[0].start;
}

export function bodyEdits(source, profile, bodyTags, final) {
  if (!profile?.layout || !source || source.length > maxFrame) return null;
  const selected = selector(tagNameOf(profile.body.open), bodyTags);
  if (!selected) return null;
  const { tag, cls } = selected;
  const { layout } = parseTagLayout(profile.layout, profile.foldKeys);
  if (!layout) return null;
  const parts = partsOf(source, profile, layout, selected);
  if (!parts) return null;
  const edits = [];
  let open = false, between = [];
  for (const part of parts) {
    if (part.kind === 'open') {
      if (open || between.some(p => !['block', 'prefix', 'outside', 'code'].includes(p.kind))) return null;
      open = true;
    } else if (part.kind === 'close') {
      if (!open) {
        if (edits.length === maxEdits) return null;
        const at = infer(source, between, false, profile);
        if (at == null) return null;
        const edit = { at, tag, closing: false };
        if (cls) edit.text = '<' + tag + ' class="' + cls + '">';
        edits.push(edit);
      }
      open = false;
    } else {
      between.push(part);
      continue;
    }
    between = [];
  }
  if (open) {
    if (!final || edits.length === maxEdits) return null;
    const at = infer(source, between, true, profile);
    if (at == null) return null;
    edits.push({ at, tag, closing: true });
  } else if (between.some(p => !['block', 'prefix', 'outside', 'code'].includes(p.kind))) return null;
  const length = edits.reduce((size, edit) => size + (edit.text?.length ?? tag.length + (edit.closing ? 3 : 2)), source.length);
  return edits.length && length <= maxFrame ? edits : null;
}

export function insertBodyTags(source, edits) {
  let text = '', from = 0;
  for (const { at, tag, closing, text: literal } of edits) {
    text += source.slice(from, at) + (literal ?? ((closing ? '</' : '<') + tag + '>'));
    from = at;
  }
  return text + source.slice(from);
}
