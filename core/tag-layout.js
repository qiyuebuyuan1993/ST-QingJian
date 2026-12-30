import {
  findHtmlCommentRanges,
  findProtectedRanges,
  isIndexProtected,
  mergeRanges,
  removeRanges,
  REPLY_TAG_RE,
} from './text-scan.js';
import { normalizeReasoningTagName } from './reasoning-sanitizer.js';

const MAX_EXAMPLE_LENGTH = 24_000;
const MAX_PAIRS = 80;
const MAX_DEPTH = 10;
const VOID_TAGS = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
const SAFE_ID = /^[\p{L}\p{N}_.:-]{1,80}$/u;

function tagId(attributes) {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (match[1].toLowerCase() !== 'id') continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    return SAFE_ID.test(value) ? value : '';
  }
  return '';
}

function scanTags(source, ranges) {
  const tokens = [];
  let range = 0;
  for (const match of source.matchAll(REPLY_TAG_RE)) {
    const [text, slash, rawName, attributes] = match;
    const name = rawName.toLowerCase();
    while (range < ranges.length && ranges[range].end <= match.index) range++;
    if (VOID_TAGS.has(name) || ranges[range]?.start <= match.index) continue;
    if (slash ? attributes.trim() : /\/\s*$/.test(attributes)) continue;
    tokens.push({
      name,
      id: slash ? '' : tagId(attributes),
      closing: !!slash,
      start: match.index,
      end: match.index + text.length,
    });
  }
  return tokens;
}

function readTagTree(tokens, end) {
  const roots = [];
  const nodes = [];
  const orphans = [];
  const stack = [];
  const byName = new Map();
  const pop = () => {
    const node = stack.pop();
    byName.get(node.open.name).pop();
    return node;
  };
  for (const token of tokens) {
    const parent = stack.at(-1) ?? null;
    if (!token.closing) {
      const node = { open: token, close: null, children: [], parent, limit: end };
      (parent ? parent.children : roots).push(node);
      nodes.push(node);
      stack.push(node);
      if (!byName.has(token.name)) byName.set(token.name, []);
      byName.get(token.name).push(node);
      continue;
    }
    const target = byName.get(token.name)?.at(-1);
    if (!target) {
      orphans.push({ token, parent });
      continue;
    }
    while (stack.at(-1) !== target) pop().limit = token.start;
    pop().close = token;
  }
  return { roots, nodes, orphans, unpaired: orphans.length + nodes.filter(node => !node.close).length };
}

const openTag = ({ name, id }) => id ? '<' + name + ' id="' + id + '">' : '<' + name + '>';
const closeTag = ({ name }) => '</' + name + '>';
const keyOf = ({ name, id }) => name + '#' + id;

function makeRule(node, depth) {
  if (depth > MAX_DEPTH) throw new Error('示例嵌套超过 ' + MAX_DEPTH + ' 层，请缩短嵌套。');
  return {
    name: node.open.name,
    id: node.open.id,
    children: node.children.map(child => makeRule(child, depth + 1)),
  };
}

function printRule(rule, depth = 0, showTitles = false, parent = '') {
  const indent = '  '.repeat(depth);
  const open = indent + openTag(rule);
  const close = closeTag(rule);
  return rule.children.length
    ? [open, ...rule.children.map(child => printRule(child, depth + 1, showTitles, rule.name)), indent + close].join('\n')
    : open + (showTitles && parent === 'details' && rule.name === 'summary' ? '标题（可变）' : '') + close;
}

function checkSiblingOrder(rules) {
  const positions = new Map();
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index];
    const key = keyOf(rule);
    const lastIndex = positions.get(key);
    if (rule.name !== 'details' && lastIndex != null && (lastIndex !== index - 1 ||
        JSON.stringify(rules[lastIndex].children) !== JSON.stringify(rule.children))) {
      throw new Error('同一层的 ' + openTag(rule) + ' 无法按结构区分。请使用不同外层标签或不同 id。');
    }
    positions.set(key, index);
    checkSiblingOrder(rule.children);
  }
}

export function scanExample(value) {
  const protectedRanges = findProtectedRanges(value);
  const comments = findHtmlCommentRanges(value, protectedRanges);
  const tokens = scanTags(value, mergeRanges([...protectedRanges, ...comments]));
  return { tokens, comments, protectedRanges };
}

// After a confirmed multi-body repair only the suffix of complete, adjacent
// top-level bodies belongs to the ordinary post-body sorting pass.
export function completedBodyTail(source, name) {
  const { tokens } = scanExample(source);
  const tree = readTagTree(tokens, source.length);
  if (tree.unpaired) return null;
  const bodies = tree.nodes.filter(node => node.open.name === name);
  if (bodies.length < 2 || bodies.some(node => node.parent)) return null;
  for (let i = 1; i < bodies.length; i++) {
    if (source.slice(bodies[i - 1].close.end, bodies[i].open.start).trim()) return null;
  }
  return bodies.at(-1).close.end;
}

// The preview needs the original offsets, including whitespace and attributes.
export function pairedTagRanges(source, bodyOpen = '<content>') {
  const { tokens } = scanExample(source);
  const bodyName = String(bodyOpen).match(/^<([^\s>]+)/)?.[1]?.toLowerCase();
  const counts = new Map();
  const ranges = [];
  for (const { open, close, parent } of readTagTree(tokens, source.length).nodes) {
    if (!close || NON_BLOCKS.has(open.name)) continue;
    // A leading watermark and the body itself are not post-body slots.
    const position = !parent && open.name === bodyName ? 0 : (counts.get(parent) ?? 0) + 1;
    counts.set(parent, position);
    ranges.push({ start: open.start, end: close.end, position });
  }
  return ranges;
}

// A key belongs to a fold's position in the saved tree, never to a tag in
// the message. Older profiles have no keys and keep their occurrence order.
function bindFoldKeys(layout, keys) {
  if (keys == null) return;
  let index = 0;
  const visit = rules => {
    for (const rule of rules) {
      if (rule.name === 'details') {
        if (keys[index]) rule.foldKey = keys[index];
        index++;
      }
      visit(rule.children);
    }
  };
  if (Array.isArray(keys) && keys.length <= MAX_PAIRS &&
      keys.every(key => typeof key === 'string' && /^(?:[a-f0-9]{16})?$/.test(key))) {
    visit(layout.inside);
    visit(layout.outside);
    if (index === keys.length) return;
  }
  throw new Error('折叠块与保存的标题指纹不匹配，请重新识别。');
}

export function parseTagLayout(value, foldKeys) {
  if (value == null || (typeof value === 'string' && !value.trim())) return { ok: true, text: '', layout: null };
  if (typeof value !== 'string' || value.length > MAX_EXAMPLE_LENGTH) {
    return { ok: false, error: '标签排列示例最多 ' + MAX_EXAMPLE_LENGTH + ' 个字符。' };
  }
  const { tokens, comments, protectedRanges } = scanExample(value);
  if (tokens.length > MAX_PAIRS * 2) return { ok: false, error: '标签排列示例最多 ' + MAX_PAIRS + ' 对标签。' };
  const tree = readTagTree(tokens, value.length);
  if (!tree.roots.length || tree.unpaired) {
    const missing = tree.nodes.find(node => !node.close)?.open;
    const extra = tree.orphans[0]?.token;
    const token = missing || extra;
    const line = token && value.slice(0, token.start).split('\n').length;
    const error = missing ? '第 ' + line + ' 行的 <' + token.name + '> 缺少配对的 </' + token.name + '>，请检查闭合顺序。'
      : extra ? '第 ' + line + ' 行的 </' + token.name + '> 找不到对应的 <' + token.name + '>。'
      : '请用一对标签包住正文，例如 <content>正文</content>。';
    return { ok: false, error };
  }
  try {
    const [body, ...outside] = tree.roots.map(node => makeRule(node, 1));
    body.id = '';
    if (tree.nodes.some(node => node !== tree.roots[0] && node.open.name === body.name)) {
      throw new Error('正文标签 ' + openTag(body) + ' 在示例里只能出现一组。');
    }
    const outsideKeys = new Set(outside.map(keyOf));
    if (body.children.some(rule => rule.name !== 'details' && outsideKeys.has(keyOf(rule)))) {
      throw new Error('正文内外有无法区分的同名结构块。请使用不同外层标签或不同 id。');
    }
    checkSiblingOrder(body.children);
    checkSiblingOrder(outside);
    const sdc = direction => comments.some(range => !isIndexProtected(protectedRanges, range.start) &&
      new RegExp('^<!--\\s*SDC-' + direction + '\\b', 'i').test(value.slice(range.start, range.end)));
    const layout = {
      body: { open: openTag(body), close: closeTag(body) },
      inside: body.children,
      outside,
      hasSdc: sdc('start') && sdc('end'),
    };
    bindFoldKeys(layout, foldKeys);
    return { ok: true, text: [body, ...outside].map(rule => printRule(rule)).join('\n'), layout };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// Only structural tokens enter the draft. Fold captions are opt-in, transient
// UI data, kept separate even when the user edits or exports the profile.
const INLINE_TEXT = new Set('a b i u em strong s del span mark small sub sup font ruby rt rp'.split(' '));
const HIDDEN_BLOCKS = new Set('img style script textarea button input label svg audio video iframe think thinking'.split(' '));
const NON_BLOCKS = new Set([...INLINE_TEXT, ...HIDDEN_BLOCKS]);

// Read plain text from the direct summary. A nested fold, code example,
// comment or reasoning block must never supply its parent's caption.
function foldText(source, node, hidden, ignored) {
  if (!node?.close) return '';
  const start = node.open.end, end = node.close.start;
  const skip = hidden.filter(r => r.start < end && r.end > start);
  function visit(parent, depth = 0) {
    if (depth > MAX_DEPTH) return false;
    for (const child of parent.children) {
      if (!child.close) return false;
      const name = child.open.name;
      if (name === 'details' || name === 'summary' || ignored?.has(name) || HIDDEN_BLOCKS.has(name)) {
        skip.push({ start: child.open.start, end: child.close.end });
      } else if (!visit(child, depth + 1)) return false;
    }
    return true;
  }
  if (!visit(node)) return '';
  const text = removeRanges(source.slice(start, end), skip.map(r => ({
    start: Math.max(0, r.start - start), end: Math.min(end, r.end) - start,
  })));
  return text.replace(REPLY_TAG_RE, (_, slash, tag) => tag.toLowerCase() === 'br' ? ' ' : '')
    .replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim();
}

// Equality hint only. Never use a fold body, truncated display text, or a
// generated placeholder as an identity. Only complete, unique sets may match.
function titleKey(title) {
  if (!title || title.length > MAX_EXAMPLE_LENGTH) return '';
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < title.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(title.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function foldTitle(source, node, hidden, ignored) {
  if (ignored?.has('summary')) return '';
  const headings = node.children.filter(isDetailsTitle);
  const title = headings.length === 1 ? foldText(source, headings[0], hidden, ignored) : '';
  return title === '标题（可变）' || title === 'XXX' ? '' : title;
}

function foldPreview(source, node, hidden, ignored) {
  const title = foldTitle(source, node, hidden, ignored);
  const shorten = (text, max) => {
    const chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
  };
  return {
    title: shorten(title, 48),
    key: titleKey(title),
    sample: shorten(foldText(source, node, hidden, ignored), 28),
  };
}

export function detectReplyLayout(source, { bodyOpen = '', ignore = [], previews = false } = {}) {
  const fail = error => ({ ok: false, error });
  if (typeof source !== 'string' || !source.trim()) return fail('还没有可识别的 AI 回复。');
  if (source.length > MAX_EXAMPLE_LENGTH) return fail('回复超过 24,000 字符，请在手动编辑里粘贴需要的片段。');
  const { tokens, comments, protectedRanges } = scanExample(source);
  if (tokens.length > MAX_PAIRS * 2) return fail('标签超过 80 对，请在手动编辑里粘贴需要的片段。');
  const tree = readTagTree(tokens, source.length);
  if (tree.unpaired) return fail(parseTagLayout(source).error || '有标签未配对，请手动检查。');
  const ignored = new Set(ignore.map(normalizeReasoningTagName));
  const skip = new Set([...NON_BLOCKS, ...ignored]);
  const roots = tree.roots.filter(n => !skip.has(n.open.name));
  const preferred = /^<([^<>\s]+)>$/.exec(bodyOpen.trim())?.[1].toLowerCase();
  const body = roots.find(node => node.open.name === preferred)
    ?? roots.find(node => ['content', 'body', 'story', '正文', 'main'].includes(node.open.name))
    ?? (roots.length === 1 && !['details', 'summary'].includes(roots[0].open.name)
      && roots[0].children.length ? roots[0] : null);
  if (!body) return fail('找不到正文标签。请检查档案的正文标记，或从正文开始标签起手动粘贴示例。');
  // A saved layout starts at the body. Keep headers out of the rules even
  // when a block after the body has the same name as one of those headers.
  const prefixCount = roots.indexOf(body);
  const containsBody = node => !skip.has(node.open.name) &&
    (node.open.name === body.open.name || node.children.some(containsBody));
  if (roots.slice(0, prefixCount).some(containsBody)) {
    return fail('正文标签出现多次。请在手动编辑里只保留一组正文标签。');
  }
  const folds = [];
  const hidden = mergeRanges([...comments, ...protectedRanges]);
  const strip = (node, depth) => {
    if (skip.has(node.open.name)) return '';
    if (depth > MAX_DEPTH) throw new Error('标签嵌套超过 10 层，请先简化示例。');
    if (previews && node.open.name === 'details' && node !== body) {
      folds.push(foldPreview(source, node, hidden, ignored));
    }
    return openTag(node.open) + node.children.map(child => strip(child, depth + 1)).join('') + closeTag(node.open);
  };
  let minimal;
  try { minimal = roots.slice(prefixCount).map(node => strip(node, 1)).join('\n'); }
  catch (error) { return fail(error.message); }
  const result = parseTagLayout(minimal);
  if (!result.ok) return result;
  if (!result.layout.inside.length && !result.layout.outside.length) {
    return fail('正文内和正文后都没有找到成对的结构块。');
  }
  return { ...result, prefixCount, ...(previews ? { folds } : {}) };
}

// Fold previews follow the same pre-order as the stripped draft. Moving a
// wrapper carries all its previews, including those in nested lists.
export function layoutOrder(source, previews = []) {
  const parsed = parseTagLayout(source);
  if (!parsed.ok || !parsed.layout) return { groups: [], folds: [], foldKeys: undefined };
  const { tokens, comments, protectedRanges } = scanExample(source);
  const tree = readTagTree(tokens, source.length);
  const [body, ...outside] = tree.roots;
  const hidden = mergeRanges([...comments, ...protectedRanges]);
  const foldNodes = tree.nodes.filter(node => node !== body && node.open.name === 'details');
  const folds = foldNodes.map((node, index) => {
    node.foldIndex = index;
    node.fold = (previews.length === foldNodes.length && previews[index]) || foldPreview(source, node, hidden);
    return node.fold;
  });
  const keys = folds.map(() => '');
  const groups = [];
  function visit(nodes, label, depth) {
    const items = [];
    const peers = nodes.filter(node => node.fold);
    for (const node of nodes) {
      if (isDetailsTitle(node) || NON_BLOCKS.has(node.open.name)) continue;
      const last = items.at(-1);
      const item = !node.fold && last && keyOf(last) === keyOf(node.open) ? last : {
        name: node.open.name, id: node.open.id, count: 0, ranges: [],
        children: node.children.filter(child => !isDetailsTitle(child)).map(child => child.open.name),
      };
      if (node.fold) {
        item.number = peers.indexOf(node) + 1;
        item.title = node.fold.title;
        const same = peers.filter(other => other.open.id === node.open.id);
        if (same.length > 1) {
          const unique = new Set(same.map(other => other.fold.key));
          const identifiable = unique.size === same.length && same.every(other => other.fold.key);
          item.unmatched = !!node.fold.unmatched;
          item.fixedOrder = !identifiable || item.unmatched;
          if (identifiable) keys[node.foldIndex] = node.fold.key;
        }
        if (!item.title || peers.some(other => other !== node && other.fold.title === item.title)) {
          item.sample = node.fold.sample;
        }
      } else if (node.children.length === 1 && node.children[0].fold) {
        item.nestedTitle = node.children[0].fold.title;
      }
      if (item !== last) items.push(item);
      item.count++;
      const start = node.open.start, end = node.close.end;
      const indexes = foldNodes.flatMap((fold, i) => fold.open.start >= start && fold.open.start < end ? [i] : []);
      item.ranges.push({ start, end, indexes });
    }
    if (!items.length) return;
    if (!depth || items.length > 1) groups.push({ label, depth, items });
    for (const node of nodes) {
      if (!node.children.length || !items.some(item => item.count === 1 && keyOf(item) === keyOf(node.open))) continue;
      const number = node.fold && peers.length > 1 ? ' ' + (peers.indexOf(node) + 1) : '';
      visit(node.children, label + ' / ' + openTag(node.open) + number, depth + 1);
    }
  }
  visit(body.children, '正文内 · ' + openTag(body.open), 0);
  visit(outside, '正文后', 0);
  return { groups, folds, foldKeys: keys.some(Boolean) ? keys : undefined };
}

export function layoutGroups(source, previews) {
  return layoutOrder(source, previews).groups;
}

export function moveLayoutGroup(source, group, from, to, previews) {
  const { groups, folds } = layoutOrder(source, previews);
  const items = groups[group]?.items;
  if (![group, from, to].every(Number.isInteger) || !items?.[from] || !items[to] || from === to) {
    return { ok: false, error: '只能在同一组里移动到另一个位置。' };
  }
  if (items[from].fixedOrder && items.slice(Math.min(from, to), Math.max(from, to) + 1)
    .some(item => item !== items[from] && keyOf(item) === keyOf(items[from]))) {
    return { ok: false, error: '这几个折叠块无法区分。请从最新回复识别不同的标题，或给它们设置不同的 id。' };
  }
  const slots = items.flatMap(item => item.ranges);
  items.splice(to, 0, ...items.splice(from, 1));
  const order = items.flatMap(item => item.ranges);
  let cursor = 0;
  let text = '';
  for (const [index, slot] of slots.entries()) {
    text += source.slice(cursor, slot.start) + source.slice(order[index].start, order[index].end);
    cursor = slot.end;
  }
  text += source.slice(cursor);
  const checked = parseTagLayout(text);
  if (!checked.ok) return checked;
  const moved = folds.slice();
  const indexes = order.flatMap(slot => slot.indexes);
  slots.flatMap(slot => slot.indexes).forEach((slot, i) => { moved[slot] = folds[indexes[i]]; });
  return { ok: true, text, folds: moved };
}

// Format the draft, not its saved rule. Keep original tag spelling, quoted
// attributes, titles, comments and code intact. Never render pasted HTML.
export function indentTagExample(value) {
  const parsed = parseTagLayout(value);
  if (!parsed.ok || !parsed.layout) return parsed;
  const { tokens, comments } = scanExample(value);
  const items = [...tokens, ...comments].sort((a, b) => a.start - b.start);
  const lines = [];
  let cursor = 0;
  let depth = 0;
  const line = raw => {
    if (raw.trim()) lines.push('  '.repeat(depth) + raw.trim());
  };
  for (let i = 0; i < items.length; i++) {
    const token = items[i];
    line(value.slice(cursor, token.start));
    const next = items[i + 1];
    if (token.name && !token.closing && next?.closing && next.name === token.name &&
        !/[\r\n]/.test(value.slice(token.end, next.start))) {
      line(value.slice(token.start, next.end));
      cursor = next.end;
      i++;
      continue;
    }
    if (token.closing) depth--;
    line(value.slice(token.start, token.end));
    if (token.name && !token.closing) depth++;
    cursor = token.end;
  }
  line(value.slice(cursor));
  const text = lines.join('\n');
  const after = parseTagLayout(text);
  if (!after.ok || after.text !== parsed.text || after.layout?.hasSdc !== parsed.layout.hasSdc) {
    return { ok: false, error: after.error || '整理可能改变示例的结构，已保留原文。' };
  }
  return { ok: true, text };
}

export function insertLayoutPart(value, part, times) {
  const source = value.trim() ? value : '<content>正文……</content>';
  const parsed = parseTagLayout(source);
  if (!parsed.ok) return parsed;
  const { tokens, comments } = scanExample(source);
  const tree = readTagTree(tokens, source.length);
  const body = tree.roots[0];
  const markers = comments.filter(({ start, end }) => /^<!--\s*SDC-(?:start|end)\b/i.test(source.slice(start, end)));
  const insert = (text, at, fragment) => text.slice(0, at) + '\n' + fragment + '\n' + text.slice(at);
  if (part === 'time') {
    if (markers.length || (times.end && source.includes(times.end)) || (times.start && source.includes(times.start))) {
      return { ok: false, error: '示例里已有时间标记，请检查开头和结尾，避免重复添加。' };
    }
    return indentTagExample(insert(insert(source, body.close.start, times.end), body.open.end, times.start));
  }
  const end = markers.find(marker => marker.start > body.open.end && marker.end <= body.close.start &&
    /^<!--\s*SDC-end\b/i.test(source.slice(marker.start, marker.end)));
  const customEnd = times?.end ? source.lastIndexOf(times.end, body.close.start) : -1;
  const at = end?.start ?? (customEnd >= body.open.end ? customEnd : body.close.start);
  const result = indentTagExample(insert(source, at, '<details><summary>XXX</summary>折叠内容……</details>'));
  if (!result.ok) return result;
  const foldIndex = tree.nodes.filter(node => node !== body && node.open.name === 'details' && node.open.start < at).length;
  return { ...result, foldIndex };
}

// The editor annotates saved layouts. A pasted or unfinished draft keeps
// its original text, and display comments do not activate a time mode.
export function formatTagLayoutForEditor(value, timeMode, samples) {
  if (!value) return value;
  const parsed = parseTagLayout(value);
  if (!parsed.ok || !parsed.layout || parsed.text !== value) return value;
  const { body, inside, outside } = parsed.layout;
  const start = samples?.start ? '  ' + samples.start : timeMode === 'sdc' ? '  <!-- 开始时间 SDC-start -->' :
    timeMode === 'custom' ? '  <!-- 开始时间（自定义标记） -->' : '';
  const end = samples?.end ? '  ' + samples.end : timeMode === 'sdc' ? '  <!-- 结束时间 SDC-end -->' :
    timeMode === 'custom' ? '  <!-- 结束时间（自定义标记） -->' : '';
  const lines = [body.open, start, '  正文……'];
  if (inside.length) lines.push('  <!-- 正文内的组 -->', ...inside.map(rule => printRule(rule, 1, true)));
  lines.push(end, body.close);
  if (outside.length) lines.push('<!-- 正文外的组 -->', ...outside.map(rule => printRule(rule, 0, true)));
  const example = lines.filter(Boolean).join('\n');
  return example.length <= MAX_EXAMPLE_LENGTH ? example : value;
}

export function matchRule(rules, token) {
  return rules.find(rule => rule.name === token.name && rule.id && rule.id === token.id) ??
    rules.find(rule => rule.name === token.name && !rule.id);
}

function matchFoldSet(rules, nodes, keyForNode) {
  if (rules.length !== nodes.length || !rules.every(rule => rule.foldKey)) return null;
  const keyed = new Map(rules.map(rule => [rule.foldKey, rule]));
  if (keyed.size !== rules.length) return null;
  const matches = nodes.map(node => keyed.get(keyForNode(node)));
  return matches.every(Boolean) && new Set(matches).size === nodes.length ? matches : null;
}

// Re-open a saved order without overwriting it with the order of the latest
// reply. Match only within the same side and parent, just as during repair.
export function savedFoldPreviews(profile, detected) {
  const saved = parseTagLayout(profile.layout, profile.foldKeys).layout;
  if (!saved) return [];
  const current = detected?.folds && detected.layout?.body.open === saved.body.open ? detected.layout : null;
  const notes = new Map();
  function index(rules) {
    for (const rule of rules) {
      if (rule.name === 'details') notes.set(rule, detected.folds[notes.size]);
      index(rule.children);
    }
  }
  if (current) index([...current.inside, ...current.outside]);
  const folds = [];
  function visit(rules, peers = []) {
    for (const rule of rules) {
      const same = rules.filter(item => keyOf(item) === keyOf(rule));
      const live = peers.filter(item => keyOf(item) === keyOf(rule));
      let match = live[same.indexOf(rule)];
      if (rule.name === 'details') {
        const ordered = matchFoldSet(same, live, item => notes.get(item)?.key);
        if (ordered) match = live[ordered.indexOf(rule)];
        // Show the actual fallback order on a new reply. A changed caption
        // must not replace the saved key when a different block is edited.
        const note = notes.get(match) ?? { title: '', sample: '', key: '' };
        folds.push(rule.foldKey && !ordered ? { ...note, key: rule.foldKey, unmatched: true } : note);
      }
      if (rule.children.length) visit(rule.children, match?.children);
    }
  }
  visit(saved.inside, current?.inside);
  visit(saved.outside, current?.outside);
  return folds;
}

// Only a contiguous suffix of complete outer blocks can shorten the body.
// Text after a block proves that its opening tag alone is not a boundary.
// Examine each gap once, allowing a misplaced end marker and separator lines.
export function markInlineBlocks(source, roots, { bodyClose, timeEnd }, isOutside) {
  const limit = bodyClose?.start ?? timeEnd?.start ?? source.length;
  let cursor = limit;
  let inline = false;
  let suffix = true;
  const separator = text => !text.trim() || text.split(/\r?\n/).every(line => /^\s*(?:-{3,})?\s*$/.test(line));
  for (let i = roots.length - 1; i >= 0; i--) {
    const node = roots[i];
    if (node.open.start >= limit || !isOutside(node)) continue;
    const end = node.close?.end;
    if (suffix && end <= cursor) {
      const gap = timeEnd && end <= timeEnd.start && timeEnd.end <= cursor
        ? source.slice(end, timeEnd.start) + source.slice(timeEnd.end, cursor)
        : source.slice(end, cursor);
      if (separator(gap)) {
        cursor = node.open.start;
        continue;
      }
    }
    suffix = false;
    inline = node.inline = true;
  }
  return inline;
}

export function bodyRoots(source, from, ranges, literals) {
  const tokens = scanTags(source, ranges).filter(token => token.start >= from);
  if (literals.length) {
    for (const { start, end, type, blockId } of literals) {
      if (start >= from) tokens.push({ start, end, closing: type === 'close', name: '#' + blockId });
    }
    tokens.sort((a, b) => a.start - b.start || b.end - a.end);
  }
  return readTagTree(tokens, source.length).roots;
}

function inspect(source, layout, readAnchors) {
  const anchors = readAnchors(source);
  const ranges = mergeRanges([...anchors.ranges, ...anchors.exclude]);
  const tree = readTagTree(scanTags(source, ranges), source.length);
  const floor = Math.max(anchors.bodyOpen?.end ?? 0, anchors.timeStart?.end ?? 0);
  const rules = [...layout.inside, ...layout.outside];
  const inside = new Set(layout.inside);
  const roots = tree.roots.filter(node => node.open.start >= floor);
  const boundary = anchors.bodyClose ?? anchors.timeEnd;
  let ambiguousBoundary = false, sharedFolds = false;
  const assign = (siblings, allowed, zone) => {
    const sets = new Map();
    for (const node of siblings) {
      node.rule = matchRule(allowed, node.open);
      if (!node.rule) continue;
      if (node.rule.name === 'details') {
        const matches = allowed.filter(rule => keyOf(rule) === keyOf(node.rule));
        let candidates = matches;
        // When both sides use the same tag, its actual side takes precedence
        // over every title or occurrence. Never infer the side from a caption.
        if (!zone && matches.some(rule => inside.has(rule)) && matches.some(rule => !inside.has(rule))) {
          sharedFolds = true;
          if (!boundary || (node.open.start < boundary.start && node.close?.end > boundary.start)) {
            ambiguousBoundary = true;
            node.rule = null;
            continue;
          }
          candidates = matches.filter(rule => inside.has(rule) === (node.open.start < boundary.start));
        }
        node.rule = candidates[0];
        if (candidates.length > 1) {
          if (!sets.has(node.rule)) sets.set(node.rule, { candidates, nodes: [] });
          sets.get(node.rule).nodes.push(node);
        }
      }
    }
    for (const { candidates, nodes } of sets.values()) {
      const matched = matchFoldSet(candidates, nodes, node => titleKey(foldTitle(source, node, ranges, layout.ignored)));
      // Assign occurrences even without titles, so another block can sit
      // between two folds. A second repair must not flip them back.
      nodes.forEach((node, i) => {
        node.rule = matched ? matched[i] : candidates[Math.min(i, candidates.length - 1)];
      });
    }
    for (const node of siblings) {
      if (!node.rule) continue;
      node.zone = zone ?? (inside.has(node.rule) ? 'inside' : 'outside');
      if (node.children.length) assign(node.children, node.rule.children, node.zone);
    }
  };
  assign(roots, rules);
  const inline = !!(anchors.bodyOpen || boundary) && markInlineBlocks(source, roots, anchors, node =>
    node.zone === 'outside' || (!node.rule && layout.auxiliaryTags?.has(node.open.name)));
  // An inline occurrence must not occupy a footer slot, even temporarily
  // during cross-boundary sorting. This also protects an unclosed inline tag.
  if (inline) {
    // An explicitly misplaced inside group can still exchange slots with
    // a unique outside group. Reinspect the result before moving the end.
    const displaced = boundary && roots.some(node => node.zone === 'inside' && node.open.start >= boundary.end && node.close);
    const candidates = displaced ? roots.filter(node => node.inline && node.rule && node.close) : [];
    const swap = candidates.length === 1 && roots.filter(node => node.rule === candidates[0].rule).length === 1
      ? candidates[0] : null;
    for (const node of tree.nodes) {
      if (node === swap) continue;
      if (node.parent?.inline) node.inline = true;
      if (node.inline) node.rule = node.zone = null;
    }
  }
  return { ...tree, roots, rules, floor, inside, anchors, ranges, ambiguousBoundary, sharedFolds, inline };
}

function startOfRecognizedChildren(siblings, token, rule, floor) {
  const capacity = new Map();
  for (const child of rule.children) capacity.set(keyOf(child), (capacity.get(keyOf(child)) ?? 0) + 1);
  let start = null;
  for (const node of siblings.slice().reverse()) {
    if (node.open.start < floor || (node.close?.end ?? node.limit) > token.start) continue;
    const match = matchRule(rule.children, node.open);
    if (!match) break;
    const key = keyOf(match);
    if (!capacity.get(key)) break;
    capacity.set(key, capacity.get(key) - 1);
    start = node.open.start;
  }
  return start;
}

function findMissingOpener(source, state, orphan) {
  const { token, parent } = orphan;
  if (token.start < state.floor || (parent && !parent.rule)) return null;
  const allowed = parent ? parent.rule.children : state.rules;
  let candidates = allowed.filter(rule => rule.name === token.name);
  if (!parent && token.name === 'details' && candidates.some(rule => state.inside.has(rule)) &&
      candidates.some(rule => !state.inside.has(rule))) {
    const boundary = state.anchors.bodyClose ?? state.anchors.timeEnd;
    if (!boundary) return null;
    candidates = candidates.filter(rule => state.inside.has(rule) === (token.start < boundary.start));
  }
  const unique = [...new Map(candidates.map(rule => [keyOf(rule), rule])).values()];
  // A closing tag has no id. Two different configured identities cannot be
  // distinguished from it alone.
  if (unique.length !== 1) return null;
  const rule = unique[0];
  const siblings = parent ? parent.children : state.roots;
  const inside = state.inside.has(rule);
  const physicalFloor = parent ? parent.open.end : state.floor;
  const bodyEnd = state.anchors.bodyClose?.end ?? state.anchors.timeEnd?.end ?? 0;
  // A wrapped child provides a more precise anchor even when the close or the
  // group itself is currently on the wrong side of the body boundary.
  const childFloor = !parent && bodyEnd <= token.start ? Math.max(physicalFloor, bodyEnd) : physicalFloor;
  const childStart = startOfRecognizedChildren(siblings, token, rule, childFloor);
  if (childStart != null) return { position: childStart, rule, opening: true };

  const previous = siblings.filter(node => node.close?.end <= token.start).at(-1);
  let start = physicalFloor;
  if (parent) {
    start = previous?.close.end ?? start;
  } else if (inside) {
    // Without a preceding inside group or a nested child, the narrative
    // gives no indication of where this block starts.
    if (previous?.zone !== 'inside') return null;
    start = previous.close.end;
  } else {
    if (bodyEnd > token.start || (!bodyEnd && state.anchors.bodyOpen)) return null;
    start = Math.max(start, previous?.close.end ?? 0, bodyEnd);
  }
  if (previous?.open.name === token.name && !source.slice(start, token.start).trim()) return null;
  const gap = source.slice(start, token.start);
  return { position: start + (gap.match(/^\s*/)?.[0].length ?? 0), rule, opening: true };
}

function isDetailsTitle(node) {
  return node.open.name === 'summary' && node.parent?.open.name === 'details';
}

function findMissingCloser(source, state, node) {
  let end = node.limit;
  let lastChildEnd = node.open.end;
  const childCounts = new Map();
  for (const child of node.children) {
    const key = child.rule && keyOf(child.rule);
    const count = key ? (childCounts.get(key) ?? 0) + 1 : 0;
    if (key) childCounts.set(key, count);
    const expectedChild = key && count <= node.rule.children.filter(rule => keyOf(rule) === key).length;
    if (!expectedChild) {
      // A missing close can make a following peer look like a child.
      // A complete wrapper is never split by this test.
      let scope = node.parent;
      while (scope && !matchRule(scope.rule.children, child.open)) scope = scope.parent;
      if (scope || matchRule(state.rules, child.open)) {
        end = Math.min(end, child.open.start);
        break;
      }
    }
    if (child.close) lastChildEnd = Math.max(lastChildEnd, child.close.end);
  }
  if (node.zone === 'inside') {
    for (const marker of [state.anchors.timeEnd, state.anchors.bodyClose]) {
      if (marker && marker.start >= lastChildEnd) end = Math.min(end, marker.start);
    }
  }
  if (isDetailsTitle(node)) {
    const title = source.slice(node.open.end, end);
    const textStart = title.search(/\S/);
    const lineEnd = textStart < 0 ? -1 : title.indexOf('\n', textStart);
    if (lineEnd >= 0 && lastChildEnd <= node.open.end + lineEnd) end = node.open.end + lineEnd;
  }
  if (end < lastChildEnd) return null;
  const text = source.slice(node.open.end, end).trimEnd();
  const position = isDetailsTitle(node) ? node.open.end + text.length : end;
  return { position, rule: node.rule, opening: false };
}

function applyTagInsertion(source, { position, rule, opening }) {
  const token = opening ? openTag(rule) : closeTag(rule);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const before = source.slice(0, position);
  const after = source.slice(position);
  if (rule.name === 'summary') return before + token + after;
  return before + (before && !before.endsWith('\n') ? eol : '') + token +
    (after && !/^[\r\n]/.test(after) ? eol : '') + after;
}

function sortSection(source, nodes, rules, start, end) {
  const slots = nodes.filter(node => node.rule && node.close && rules.includes(node.rule));
  const ordered = slots.slice().sort((left, right) => rules.indexOf(left.rule) - rules.indexOf(right.rule));
  let result = '';
  let cursor = start;
  for (const [index, slot] of slots.entries()) {
    const node = ordered[index];
    result += source.slice(cursor, slot.open.start) + source.slice(node.open.start, node.open.end) +
      sortSection(source, node.children, node.rule.children, node.open.end, node.close.start) +
      source.slice(node.close.start, node.close.end);
    cursor = slot.close.end;
  }
  return result + source.slice(cursor, end);
}

function* missingTagInsertions(source, state) {
  for (const orphan of state.orphans) yield findMissingOpener(source, state, orphan);
  for (let index = state.nodes.length - 1; index >= 0; index--) {
    const node = state.nodes[index];
    if (node.rule && !node.close) yield findMissingCloser(source, state, node);
  }
}

export function repairLayoutBlocks(source, layout, { readAnchors, enabled, crossBoundary }) {
  let content = source;
  let state = inspect(content, layout, readAnchors);
  const repairs = new Set();
  const warnings = [];
  if (state.ambiguousBoundary) {
    warnings.push('正文内外都有相同的折叠块，无法确定正文边界。请先检查正文结束标签。');
    return { content, changed: false, repairs: [], warnings, state };
  }
  if (enabled) {
    // Re-read the source after each successful insertion. Each insertion must
    // pair an existing tag, so it cannot create cascading guesses.
    for (let count = 0; count < MAX_PAIRS && state.unpaired; count++) {
      let repaired = false;
      for (const insertion of missingTagInsertions(content, state)) {
        if (!insertion || state.ranges.some(range =>
          range.start < insertion.position && insertion.position < range.end)) continue;
        const candidate = applyTagInsertion(content, insertion);
        const next = inspect(candidate, layout, readAnchors);
        if (next.ambiguousBoundary || next.unpaired >= state.unpaired) continue;
        content = candidate;
        state = next;
        repairs.add(insertion.opening ? 'inserted-block-open' : 'inserted-block-close');
        repaired = true;
        break;
      }
      if (!repaired) break;
    }
    if (state.nodes.some(node => node.rule && !node.close) ||
        state.orphans.some(({ token, parent }) => token.start >= state.floor &&
          (parent ? parent.rule?.children : state.rules)?.some(rule => rule.name === token.name))) {
      warnings.push('有配置的标签只出现了一半，无法确定另一半的位置。请检查对应块的开始、结束标签或用不同 id 区分。');
    }
    // A misplaced third block must not push an indistinguishable fold from
    // one side to the other, even if boundary repair is enabled.
    const boundary = state.anchors.bodyClose ?? (state.sharedFolds && crossBoundary && state.anchors.timeEnd);
    let ordered = content;
    if (crossBoundary && !state.sharedFolds && (state.anchors.bodyOpen || boundary)) {
      ordered = sortSection(content, state.roots, state.rules, 0, content.length);
    } else if (boundary) {
      const inside = state.roots.filter(node => node.close?.end <= boundary.start);
      const outside = state.roots.filter(node => node.open.start >= boundary.end);
      if (!crossBoundary && state.roots.some(node => node.rule && node.close && (node.zone === 'inside'
        ? node.close.end > boundary.start : node.open.start < boundary.end))) {
        warnings.push('有结构块跨过正文边界。开启“修复正文 / 时间边界”后可一起调整。');
      }
      ordered = sortSection(content, inside, layout.inside, 0, boundary.end) +
        sortSection(content, outside, layout.outside, boundary.end, content.length);
    } else if (!state.anchors.bodyOpen && !state.anchors.bodyClose) {
      ordered = sortSection(content, state.roots, layout.outside, 0, content.length);
    }
    if (ordered !== content) {
      content = ordered;
      state = inspect(content, layout, readAnchors);
      repairs.add('reordered-blocks');
    }
  }
  return { content, changed: content !== source, repairs: [...repairs], warnings, state };
}
