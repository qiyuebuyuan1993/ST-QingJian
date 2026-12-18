import test from 'node:test';
import assert from 'node:assert/strict';
import { previewChanges } from '../presentation/modules/preview-diff.js';
import { detectReplyLayout, layoutOrder } from '../core/tag-layout.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
import { transformContent } from '../core/repair-service.js';

const cut = (text, range) => text.slice(range.start, range.end);
const fold = (title, text) => '<details>\n  <summary>' + title + '</summary>\n  ' + text + '\n</details>';
const a = fold('人物状态', '在书店'), b = fold('明日行程', '乘船去南岸');

// The two equal streams must be identical when the highlighted ranges are
// taken out. A move is represented once, pointing at the same bytes twice.
function check(before, after, bodyOpen) {
  const changes = previewChanges(before, after, bodyOpen);
  function plain(text, key) {
    let cursor = 0, result = '';
    const ranges = changes.map(item => item[key]).sort((x, y) => x.start - y.start || x.end - y.end);
    for (const { start, end } of ranges) {
      assert.ok(start >= cursor && end >= start && end <= text.length);
      result += text.slice(cursor, start);
      cursor = end;
    }
    return result + text.slice(cursor);
  }
  assert.equal(plain(before, 'before'), plain(after, 'after'));
  return changes.map(change => {
    const left = cut(before, change.before), right = cut(after, change.after);
    assert.ok(left || right);
    if (!change.move) return [left, right];
    assert.equal(left, right);
    return [left, change.before.position, change.after.position];
  });
}

test('actual repair shows a leak, a missing closing tag and two whole, matched folds', () => {
  const intro = '<content>\n渡口见。\n';
  const before = '<think>思考</think>\n' + intro + a + '\n' + b;
  const after = intro + '</content>\n' + b + '\n' + a;
  const draft = detectReplyLayout(after, { previews: true });
  const { foldKeys } = layoutOrder(draft.text, draft.folds);
  const { profile } = validateStructureProfile({ id: 'demo', name: '折叠', layout: draft.text, foldKeys });
  const result = transformContent(before, { repairDetailsOrder: true, removeLeakedReasoning: true,
    repairSdcBoundary: true, structureProfiles: [profile], structureProfileId: 'demo' });
  assert.equal(result.content, after);
  assert.deepEqual(check(before, after), [
    ['<think>思考</think>\n', ''], ['', '</content>\n'], [a, 1, 2], [b, 2, 1],
  ]);
});

test('separate positions inside and after a custom body ignore leading watermarks and inline tags', () => {
  const c = fold('人物状态', '窗外'), d = fold('明日行程', '看花');
  const prefix = '<版权水印>保留</版权水印>\r\n<story>正文<b>保留</b>\r\n';
  const reply = (x, y, p, q) => prefix + x + '\r\n中间文字\r\n' + y + '</story>\n' + p + q;
  assert.deepEqual(check(reply(a, b, c, d), reply(b, a, d, c), '<story>'),
    [[a, 1, 2], [b, 2, 1], [c, 1, 2], [d, 2, 1]]);
});

test('a moved parent includes its nested tags, quoted attributes and punctuation once', () => {
  const wrapper = '<状态 id="x>z">' + a + '</状态>';
  assert.deepEqual(check(wrapper + b, b + wrapper), [[wrapper, 1, 2], [b, 2, 1]]);
  assert.deepEqual(check(wrapper, wrapper), []);
});

test('identical tags in code and comments do not make a real block ambiguous', () => {
  const examples = '<!--' + a + '-->\n' + '<pre>' + b + '</pre>\n' + '~~~\n' + a + '\n~~~\n';
  assert.deepEqual(check(examples + a + b, examples + b + a), [[a, 1, 2], [b, 2, 1]]);
});

test('same wrappers with changed text remain edits, including whole graphemes', () => {
  const old = fold('天气', '今天微风🌦️，明天有雨'), next = fold('天气', '今天微风☀️，明天无雨');
  assert.deepEqual(check(old, next), [['🌦️', '☀️'], ['有', '无']]);
});

test('line endings, leading whitespace and incomplete tags survive a preview', () => {
  assert.deepEqual(check('句子\r\n下一行', '句子\r\n</正文>\r\n下一行'), [['', '</正文>\r\n']]);
  assert.deepEqual(check('\n  字\r\n', '\n 字\r\n'), [[' ', '']]);
  assert.deepEqual(check('<content>正文', '<content>正文</content>'), [['', '</content>']]);
  assert.deepEqual(check('xy', ''), [['xy', '']]);
  assert.deepEqual(check('', 'xy'), [['', 'xy']]);
});

test('two small edits around long unchanged text remain distinct', () => {
  const body = '不变的正文\n'.repeat(12000);
  assert.deepEqual(check('<think>误显示</think>\n' + body, body + '</content>'),
    [['<think>误显示</think>\n', ''], ['', '</content>']]);
  assert.deepEqual(check('初' + body.trim().replaceAll('\n', '') + '冬',
    '仲' + body.trim().replaceAll('\n', '') + '秋'), [['初', '仲'], ['冬', '秋']]);
});

test('a large substitution falls back without dropping the common ends', () => {
  const x = '甲'.repeat(24000), y = '乙'.repeat(24000);
  assert.deepEqual(check('前' + x + '后', '前' + y + '后'), [[x, y]]);
});

test('repeated and malformed input never produces overlapping highlights', () => {
  const parts = ['\r\n', '\n', '<details>', '</details>', '甲', '乙', '<i>', '</i>', a, b, ' '];
  let seed = 217;
  function fixture() {
    return Array.from({ length: 10 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return parts[seed % parts.length];
    }).join('');
  }
  for (let i = 0; i < 250; i++) check(fixture(), fixture());
});
