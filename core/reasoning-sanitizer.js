// Pure cleanup & extraction of the reasoning tags selected in a reply profile.
import {
  findHtmlCommentRanges,
  findMatchesOutsideRanges,
  findProtectedRanges,
  removeRanges,
  resolveRemovalRanges,
  REPLY_TAG_RE,
} from './text-scan.js';

export const DEFAULT_REASONING_BLOCK_TAGS = Object.freeze(['think', 'thinking']);
const TAG_NAME_RE = /^[\p{L}][\p{L}\p{N}_.:~-]{0,59}$/u;
const CLEAR_ANCHOR_RE = /<content\b[^>]*>|<!--\s*SDC-start\b/gi;

export function normalizeReasoningTagName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim().replace(/^<\/?([^\s<>/]+)\s*>$/, '$1');
  return TAG_NAME_RE.test(name) ? name.toLowerCase() : '';
}

function uncertainWarning(tagName) {
  return `检测到未闭合的 <${tagName}>，后面没有可确认的正文或时间起点。已保留原文，请检查推理块边界。`;
}

function malformedWarning() {
  return '检测到交叉或错配的推理标签，无法安全配对；已保留该处原文，请手动检查推理块边界。';
}

function overlaps(left, right) {
  return left.start < right.end && right.start < left.end;
}

function isLineStart(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return !text.slice(lineStart, index).trim();
}

function toOriginalOffset(pos, history) {
  let offset = pos;
  for (let i = history.length - 1; i >= 0; i--) {
    for (const range of history[i]) {
      if (range.start <= offset) offset += range.end - range.start;
    }
  }
  return offset;
}

function normalizeReasoningCompare(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim();
}

function hasReasoningBlock(existingNorm, candidateNorm) {
  if (!existingNorm || !candidateNorm) return false;
  if (existingNorm === candidateNorm) return true;
  return `\n\n${existingNorm}\n\n`.includes(`\n\n${candidateNorm}\n\n`);
}

/**
 * 将提取出的多段思考内容按顺序追加到已有推理块末尾，保留原内容并按段落去重。
 * @param {string|undefined|null} existing
 * @param {string[]|string|undefined|null} extracted
 * @returns {string}
 */
export function mergeReasoningText(existing, extracted) {
  const segments = Array.isArray(extracted)
    ? extracted.map(item => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : (typeof extracted === 'string' && extracted.trim() ? [extracted.trim()] : []);
  const base = typeof existing === 'string' ? existing.trim() : '';
  if (!segments.length) return base;
  const parts = base ? [base] : [];
  let combinedNorm = normalizeReasoningCompare(base);
  for (const segment of segments) {
    const norm = normalizeReasoningCompare(segment);
    if (!norm || hasReasoningBlock(combinedNorm, norm)) continue;
    parts.push(segment);
    combinedNorm = combinedNorm ? `${combinedNorm}\n\n${norm}` : norm;
  }
  return parts.join('\n\n');
}

function mergeOuterUnmatchedOpenings(analysis, anchors) {
  if (!analysis.unmatchedOpenings.length || !analysis.removablePairs.length) return analysis.removablePairs;
  const pairs = analysis.removablePairs.map(pair => ({ ...pair }));
  const claimed = new Set();
  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const outer = analysis.unmatchedOpenings.find(open =>
      !claimed.has(open) &&
      open.tag === pair.open.tag &&
      open.end <= pair.start &&
      !analysis.malformed.some(range => overlaps(range, { start: open.start, end: pair.end })) &&
      !analysis.unmatchedOpenings.some(other =>
        other !== open && other.start > open.start && other.start < pair.start && other.tag !== open.tag) &&
      !pairs.some((other, idx) => idx !== i && other.start >= open.end && other.end <= pair.start));
    if (!outer) continue;
    const hasAnchorBetween = anchors.some(anchor => anchor.index >= outer.end && anchor.index < pair.start);
    const hasAnchorAfter = anchors.some(anchor => anchor.index >= pair.end);
    if (hasAnchorBetween && !hasAnchorAfter) continue;
    claimed.add(outer);
    pairs[i] = { start: outer.start, end: pair.end, open: outer, close: pair.close };
  }
  return pairs;
}

function findLeadingAnchor(text, anchors, looseClosings, malformed) {
  if (!anchors.length) return { anchor: null, leadingClose: null };
  const first = anchors[0];
  const beforeFirst = looseClosings.filter(token => token.end <= first.index).at(-1) ?? null;
  if (beforeFirst) return { anchor: first, leadingClose: beforeFirst };
  // 思考文本里可能夹着行内提及的 <content>（未加反引号），再以落单 </think> 结束并进入真正正文。
  if (!isLineStart(text, first.index) && text.slice(0, first.index).trim()) {
    const realAnchor = anchors.find(anchor =>
      anchor.index > first.index &&
      isLineStart(text, anchor.index) &&
      looseClosings.some(token => token.end <= anchor.index));
    if (realAnchor) {
      const candidate = looseClosings.filter(token => token.end <= realAnchor.index).at(-1) ?? null;
      if (candidate && !malformed.some(range => range.start < candidate.end)) {
        return { anchor: realAnchor, leadingClose: candidate };
      }
    }
  }
  return { anchor: first, leadingClose: null };
}

function analyzeTokens(text, blockTags, tagsOnly) {
  const ranges = findProtectedRanges(text);
  const comments = findHtmlCommentRanges(text, ranges);
  const tokens = [];
  const stripTags = [];
  const quotedTagRanges = [];
  for (const match of findMatchesOutsideRanges(text, REPLY_TAG_RE, [...ranges, ...comments])) {
    const [, closing, rawName, attributes] = match;
    const tag = rawName.toLowerCase();
    if (attributes.includes('<')) quotedTagRanges.push({ start: match.index, end: match.index + match[0].length });
    if ((!blockTags.has(tag) && !tagsOnly.has(tag)) || (closing && attributes.trim())) continue;
    const token = { start: match.index, end: match.index + match[0].length, type: closing ? 'close' : 'open', tag };
    if (tagsOnly.has(tag) || (!closing && /\/\s*$/.test(attributes))) stripTags.push(token);
    else tokens.push(token);
  }

  const pairs = [];
  const malformed = [];
  const looseClosings = [];
  const uncertainClosings = new Set();
  const stack = [];
  for (const token of tokens) {
    if (token.type === 'open') {
      stack.push(token);
      continue;
    }
    if (!stack.length) {
      if (!uncertainClosings.has(token.tag)) looseClosings.push(token);
      continue;
    }
    const top = stack[stack.length - 1];
    if (top.tag === token.tag) {
      const open = stack.pop();
      pairs.push({ start: open.start, end: token.end, open, close: token });
      continue;
    }
    // 交叉配对（如 <think>…</thinking>）会让中间整段无法确定归属，保守保留。
    malformed.push({ start: stack[0].start, end: token.end });
    for (const opening of stack) uncertainClosings.add(opening.tag);
    uncertainClosings.add(token.tag);
    stack.length = 0;
  }

  // 正确嵌套时同时得到内层与外层 pair；只删除最外层，避免重复计数/二次拼接。
  const removablePairs = [];
  for (const pair of pairs.sort((left, right) => left.start - right.start || right.end - left.end)) {
    if (malformed.some(range => overlaps(range, pair))) continue;
    if (removablePairs.some(outer => pair.start >= outer.start && pair.end <= outer.end)) continue;
    removablePairs.push(pair);
  }

  return {
    ranges,
    comments,
    quotedTagRanges,
    malformed,
    stripTags,
    looseClosings,
    unmatchedOpenings: [...stack],
    removablePairs,
  };
}

function findAnchors(text, { ranges, comments, quotedTagRanges }, anchorPatterns, useDefaultAnchors = true) {
  const patterns = Array.isArray(anchorPatterns) ? [...anchorPatterns] : [];
  if (useDefaultAnchors) patterns.unshift(CLEAR_ANCHOR_RE);
  const anchors = [];
  for (const pattern of patterns) {
    if (!(pattern instanceof RegExp)) continue;
    try {
      const matches = findMatchesOutsideRanges(text, pattern, ranges);
      anchors.push(...matches.filter(match =>
        !quotedTagRanges.some(range => range.start < match.index && match.index < range.end) &&
        !comments.some(range => range.start <= match.index && match.index < range.end &&
          (range.start !== match.index || text.slice(range.end - 3, range.end) !== '-->'))));
    } catch {
      // Generated patterns are trusted; malformed optional patterns are ignored.
    }
  }
  return anchors.sort((left, right) => left.index - right.index);
}

/**
 * @param {string} content
 * @param {{maxIterations?:number, anchorPatterns?:RegExp[], useDefaultAnchorPatterns?:boolean,
 *   tagRules?:{blocks:string[],tagsOnly:string[]}, bodyTag?:string}} options
 * @returns {{content:string, changed:boolean, removedBlocks:number, removedLeaks:number, extracted:string[], warnings:string[]}}
 */
export function sanitizeLeakedReasoning(content, options = {}) {
  const source = typeof content === 'string' ? content : String(content ?? '');
  const maxIterations = Number.isInteger(options.maxIterations) && options.maxIterations > 0
    ? Math.min(options.maxIterations, 100)
    : 30;
  let result = source;
  let changed = false;
  let removedBlocks = 0;
  let removedLeaks = 0;
  const extractedEntries = [];
  const removalHistory = [];
  const warnings = [];
  const blockTags = new Set(options.tagRules?.blocks ?? DEFAULT_REASONING_BLOCK_TAGS);
  const tagsOnly = new Set(options.tagRules?.tagsOnly ?? []);
  blockTags.delete(options.bodyTag);
  tagsOnly.delete(options.bodyTag);

  const applyRemoval = (removals, removeOptions) => {
    const resolved = resolveRemovalRanges(result, removals, removeOptions);
    if (resolved.length) removalHistory.push(resolved);
    result = removeRanges(result, removals, removeOptions);
  };

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (!blockTags.size && !tagsOnly.size) break;
    const analysis = analyzeTokens(result, blockTags, tagsOnly);
    let cachedAnchors = null;
    const getAnchors = () => cachedAnchors ??= findAnchors(result, analysis, options.anchorPatterns,
      options.useDefaultAnchorPatterns !== false);

    if (analysis.removablePairs.length) {
      const pairs = analysis.unmatchedOpenings.length
        ? mergeOuterUnmatchedOpenings(analysis, getAnchors())
        : analysis.removablePairs;
      for (const pair of pairs) {
        const inner = result.slice(pair.open.end, pair.close.start).trim();
        if (inner) extractedEntries.push({ pos: toOriginalOffset(pair.start, removalHistory), text: inner });
      }
      removedBlocks += pairs.length;
      applyRemoval(pairs, { trimLines: true });
      changed = true;
      continue;
    }
    if (analysis.stripTags.length) {
      applyRemoval(analysis.stripTags);
      changed = true;
      continue;
    }
    const anchors = getAnchors();
    if (analysis.looseClosings.length) {
      const { anchor, leadingClose } = findLeadingAnchor(result, anchors, analysis.looseClosings, analysis.malformed);
      const anchorStart = anchor?.index;
      let prefixEnd = 0;
      // 第一个正文或时间起点前的落单闭合标签，可以界定开头残留的推理。
      if (leadingClose && !analysis.malformed.some(range => range.start < leadingClose.end)) {
        const earlierClosings = analysis.looseClosings.filter(token => token.end <= leadingClose.start);
        const leadingRaw = removeRanges(result.slice(0, leadingClose.start), earlierClosings).trim();
        if (leadingRaw) extractedEntries.push({ pos: toOriginalOffset(0, removalHistory), text: leadingRaw });
        prefixEnd = result.slice(leadingClose.end, anchorStart).trim() ? leadingClose.end : anchorStart;
        removedLeaks++;
      }
      const remainingClosings = analysis.looseClosings
        .filter(token => token.start >= prefixEnd)
        .map(token => ({ start: token.start - prefixEnd, end: token.end - prefixEnd }));
      const stepRemovals = [];
      if (prefixEnd > 0) stepRemovals.push({ start: 0, end: prefixEnd });
      const tail = result.slice(prefixEnd);
      const tailResolved = resolveRemovalRanges(tail, remainingClosings, { trimLines: true });
      for (const range of tailResolved) {
        stepRemovals.push({ start: range.start + prefixEnd, end: range.end + prefixEnd });
      }
      if (stepRemovals.length) removalHistory.push(resolveRemovalRanges(result, stepRemovals));
      result = removeRanges(tail, remainingClosings, { trimLines: true });
      changed = true;
      continue;
    }

    // 没有可安全配对的完整块时，才处理“未闭合但后面有明确正文锚点”的泄漏。
    let leak = null;
    for (const open of analysis.unmatchedOpenings) {
      const candidates = anchors.filter(match => match.index >= open.end);
      if (!candidates.length) continue;
      const anchor = (!isLineStart(result, candidates[0].index) &&
        result.slice(open.end, candidates[0].index).trim() &&
        candidates.find(match => isLineStart(result, match.index))) || candidates[0];
      const hasMalformedBeforeAnchor = analysis.malformed.some(range =>
        range.start >= open.end && range.end <= anchor.index);
      if (hasMalformedBeforeAnchor) continue;
      leak = { start: open.start, end: anchor.index, openEnd: open.end };
      break;
    }
    if (leak) {
      const inner = result.slice(leak.openEnd, leak.end).trim();
      if (inner) extractedEntries.push({ pos: toOriginalOffset(leak.start, removalHistory), text: inner });
      removedLeaks++;
      applyRemoval([leak]);
      changed = true;
      continue;
    }

    // 到这里不能安全删除任何内容；警告只描述最终实际保留的文本。
    for (const range of analysis.malformed) {
      if (range.end > range.start) warnings.push(malformedWarning());
    }
    for (const open of analysis.unmatchedOpenings) {
      const hasAnchor = anchors.some(match => match.index >= open.end);
      if (!hasAnchor) warnings.push(uncertainWarning(open.tag));
    }
    break;
  }

  const extracted = extractedEntries
    .sort((left, right) => left.pos - right.pos)
    .map(entry => entry.text);

  return {
    content: result,
    changed,
    removedBlocks,
    removedLeaks,
    extracted,
    warnings: [...new Set(warnings)],
  };
}
