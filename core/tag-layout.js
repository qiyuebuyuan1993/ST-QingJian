import {
  findHtmlCommentRanges,
  findProtectedRanges,
  isIndexProtected,
  mergeRanges,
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
  for (const match of source.matchAll(REPLY_TAG_RE)) {
    const [text, slash, rawName, attributes] = match;
    const name = rawName.toLowerCase();
    if (VOID_TAGS.has(name) || isIndexProtected(ranges, match.index)) continue;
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
    if (lastIndex != null && (lastIndex !== index - 1 ||
        JSON.stringify(rules[lastIndex].children) !== JSON.stringify(rule.children))) {
      throw new Error('同一层的 ' + openTag(rule) + ' 无法按结构区分。请使用不同外层标签或不同 id。');
    }
    positions.set(key, index);
    checkSiblingOrder(rule.children);
  }
}

function scanExample(value) {
  const protectedRanges = findProtectedRanges(value);
  const comments = findHtmlCommentRanges(value, protectedRanges);
  const tokens = scanTags(value, mergeRanges([...protectedRanges, ...comments]));
  return { tokens, comments, protectedRanges };
}

export function parseTagLayout(value) {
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
    if (body.children.some(rule => outsideKeys.has(keyOf(rule)))) {
      throw new Error('正文内外有无法区分的同名结构块。请使用不同外层标签或不同 id。');
    }
    checkSiblingOrder(body.children);
    checkSiblingOrder(outside);
    const sdc = direction => comments.some(range => !isIndexProtected(protectedRanges, range.start) &&
      new RegExp('^<!--\\s*SDC-' + direction + '\\b', 'i').test(value.slice(range.start, range.end)));
    return {
      ok: true,
      text: [body, ...outside].map(rule => printRule(rule)).join('\n'),
      layout: {
        body: { open: openTag(body), close: closeTag(body) },
        inside: body.children,
        outside,
        hasSdc: sdc('start') && sdc('end'),
      },
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// Recognition only copies structural tokens. The reply is never used as a
// draft, and display text, examples in code and arbitrary attributes stay out.
const NON_BLOCKS = new Set(('a b i u em strong s del span mark small sub sup font ruby rt rp ' +
  'img style script textarea button input label svg audio video iframe think thinking').split(' '));

export function detectReplyLayout(source, { bodyOpen = '', ignore = [] } = {}) {
  const fail = error => ({ ok: false, error });
  if (typeof source !== 'string' || !source.trim()) return fail('还没有可识别的 AI 回复。');
  if (source.length > MAX_EXAMPLE_LENGTH) return fail('回复超过 24,000 字符，请在手动编辑里粘贴需要的片段。');
  const { tokens } = scanExample(source);
  if (tokens.length > MAX_PAIRS * 2) return fail('标签超过 80 对，请在手动编辑里粘贴需要的片段。');
  const tree = readTagTree(tokens, source.length);
  if (tree.unpaired) return fail(parseTagLayout(source).error || '有标签未配对，请手动检查。');
  const skip = new Set([...NON_BLOCKS, ...ignore.map(normalizeReasoningTagName)]);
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
  const strip = (node, depth) => {
    if (skip.has(node.open.name)) return '';
    if (depth > MAX_DEPTH) throw new Error('标签嵌套超过 10 层，请先简化示例。');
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
  return { ...result, prefixCount };
}

// Make a separate sortable list per parent. Older layouts cannot distinguish
// repeated siblings with the same name/id. Keep them in one stable group.
export function layoutGroups(source) {
  const parsed = parseTagLayout(source);
  if (!parsed.ok || !parsed.layout) return [];
  const [body, ...outside] = readTagTree(scanExample(source).tokens, source.length).roots;
  const groups = [];
  function visit(nodes, label, depth) {
    const items = [];
    for (const node of nodes) {
      if (isDetailsTitle(node) || NON_BLOCKS.has(node.open.name)) continue;
      const last = items.at(-1);
      const item = last && keyOf(last) === keyOf(node.open) ? last : {
        name: node.open.name, id: node.open.id, count: 0, ranges: [],
        children: node.children.filter(child => !isDetailsTitle(child)).map(child => child.open.name),
      };
      if (item !== last) items.push(item);
      item.count++;
      item.ranges.push({ start: node.open.start, end: node.close.end });
    }
    if (!items.length) return;
    if (!depth || items.length > 1) groups.push({ label, depth, items });
    for (const node of nodes) {
      if (!node.children.length || !items.some(item => item.count === 1 && keyOf(item) === keyOf(node.open))) continue;
      visit(node.children, label + ' / ' + openTag(node.open), depth + 1);
    }
  }
  visit(body.children, '正文内 · ' + openTag(body.open), 0);
  visit(outside, '正文后', 0);
  return groups;
}

export function moveLayoutGroup(source, group, from, to) {
  const items = layoutGroups(source)[group]?.items;
  if (![group, from, to].every(Number.isInteger) || !items?.[from] || !items[to] || from === to) {
    return { ok: false, error: '只能在同一组里移动到另一个位置。' };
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
  return checked.ok ? { ok: true, text } : checked;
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
  const body = readTagTree(tokens, source.length).roots[0];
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
  return indentTagExample(insert(source, at, '<details><summary>XXX</summary>折叠内容……</details>'));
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

function matchRule(rules, token) {
  return rules.find(rule => rule.name === token.name && rule.id && rule.id === token.id) ??
    rules.find(rule => rule.name === token.name && !rule.id);
}

function inspect(source, layout, readAnchors) {
  const anchors = readAnchors(source);
  const ranges = mergeRanges([...anchors.ranges, ...anchors.exclude]);
  const tree = readTagTree(scanTags(source, ranges), source.length);
  const floor = Math.max(anchors.bodyOpen?.end ?? 0, anchors.timeStart?.end ?? 0);
  const rules = [...layout.inside, ...layout.outside];
  const inside = new Set(layout.inside);
  const roots = tree.roots.filter(node => node.open.start >= floor);
  const assign = (siblings, allowed, zone) => {
    for (const node of siblings) {
      node.rule = matchRule(allowed, node.open);
      if (!node.rule) continue;
      node.zone = zone ?? (inside.has(node.rule) ? 'inside' : 'outside');
      assign(node.children, node.rule.children, node.zone);
    }
  };
  assign(roots, rules);
  return { ...tree, roots, rules, floor, inside, anchors, ranges };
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
  const candidates = allowed.filter(rule => rule.name === token.name);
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
        if (next.unpaired >= state.unpaired) continue;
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
    const boundary = state.anchors.bodyClose;
    let ordered = content;
    if (crossBoundary && (state.anchors.bodyOpen || boundary)) {
      ordered = sortSection(content, state.roots, state.rules, 0, content.length);
    } else if (boundary) {
      const inside = state.roots.filter(node => node.close?.end <= boundary.start);
      const outside = state.roots.filter(node => node.open.start >= boundary.end);
      if (state.roots.some(node => node.rule && node.close && (node.zone === 'inside'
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
