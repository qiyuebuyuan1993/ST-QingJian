import test from 'node:test';
import assert from 'node:assert/strict';
import { transformContent } from '../core/repair-service.js';
import { createEditableLegacyProfile, validateStructureProfile } from '../core/structure-profiles.js';

const start = '<!-- SDC-start | date=1年夏6日 | weekday=周六 | time=20:10 -->';
const end = start.replace('start', 'end').replace('20:10', '20:35');
const close = '</content>';
const mark = '<版权水印>署名</版权水印>';
const fold = '<details open><summary>信</summary>内容</details>';
const footer = '<版权水印>页脚</版权水印>';
const status = '<状态栏>值</状态栏>';
const join = (...parts) => parts.filter(Boolean).join('\r\n');
const prefix = join('<content>', start, '甲。');
const legacy = createEditableLegacyProfile();
const profile = (layout, auxiliaries = []) => {
  const checked = validateStructureProfile({ id: 'test', name: '测试', layout, auxiliaries, time: { mode: 'sdc' } });
  assert.ok(checked.ok, checked.error);
  return checked.profile;
};
const layout = profile('<content></content><状态栏></状态栏><版权水印></版权水印><details></details>');
const aux = profile('<content></content>', ['<版权水印>', '<details>', '<状态栏>']);
const run = (p, source, order = true) => transformContent(source, {
  structureProfiles: [p], structureProfileId: p.id, repairSdcBoundary: true,
  repairDetailsOrder: order, sdcCalendarSource: 'four-seasons-28',
});

for (const [name, p] of Object.entries({ legacy, layout, aux })) {
  for (const order of [true, false]) {
    test(name + ' keeps prose after inline tags, order=' + order, () => {
      for (const mid of [mark, fold, mark + fold, '<版权水印>', '<section>' + mark + '</section>',
        '<DETAILS title="a > b"><summary>标题</summary>' + fold + '</DETAILS>', status]) {
        for (const tail of ['', footer]) {
          const source = join(mark, prefix, mid, '乙。', end, close, tail);
          const result = run(p, source, order);
          assert.equal(result.content, source);
          assert.deepEqual(result.strategies, []);
        }
      }
    });
  }
  test(name + ' keeps inline groups when repairing a real misplaced footer', () => {
    const body = join(prefix, mark, '乙。');
    const source = join(body, '---', footer, '---', fold, end, close);
    const expected = join(body, end, close, '---', footer, '---', fold) + '\r\n';
    assert.equal(run(p, source).content, expected);
    assert.equal(run(p, expected).changed, false);
  });
  test(name + ' uses the remaining end anchor when one is missing', () => {
    const body = join(prefix, mark, '乙。');
    const fixed = run(p, join(body, close, footer)).content;
    assert.ok(fixed.indexOf('乙。') < fixed.indexOf('SDC-end'));
    assert.ok(fixed.indexOf('SDC-end') < fixed.indexOf(close));
    assert.ok(fixed.endsWith(join(close, footer)));
    assert.equal(run(p, join(body, end, footer)).content, join(body, end, close, footer));
    assert.equal(run(p, join(body, end)).content, join(body, end, close));
    assert.equal(run(p, body).content, body);
  });
}

test('outside sorting never trades a mid-paragraph block for a footer', () => {
  const body = join(prefix, fold, '乙。', end, close);
  assert.equal(run(layout, join(body, footer, status)).content, join(body, status, footer));
});

test('a nested marker, code and quoted markup cannot cut the body in half', () => {
  for (const mid of ['<section>' + mark + '</section>', '<!-- ' + fold + ' -->', '`' + mark + '`']) {
    const text = join(prefix, mid, end, close);
    assert.equal(run(legacy, text).content, text);
  }
});

test('literal line markers in the middle do not hide later lines of prose', () => {
  const p = { ...legacy, auxiliaries: ['【水印】'] };
  const text = join(prefix, '【水印】署名', '乙。', end, close, '【水印】页尾');
  assert.equal(run(p, text).content, text);
});

test('custom paired markers are not treated as terminal just because the name matches', () => {
  const p = { ...legacy, blocks: [{ id: 'note', label: '附注', open: '【附】', close: '【/附】' }] };
  const body = join(prefix, '【附】中段【/附】', '乙。');
  assert.equal(run(p, join(body, end, close)).content, join(body, end, close));
  const repaired = run(p, join(body, '【附】页脚【/附】', end, close)).content;
  assert.ok(repaired.startsWith(join(body, end, close, '【附】页脚【/附】')));
});

test('the end moves past later prose even if the host already put it at the inner watermark', () => {
  for (const p of [legacy, layout, aux]) {
    const source = join(prefix, end, mark, '乙。', close, footer);
    const fixed = run(p, source).content;
    assert.equal(fixed, join(prefix, mark, '乙。', end, close, footer));
    assert.equal(run(p, fixed).changed, false);
  }
});

test('a bound layout without a time marker also protects repeated inline groups', () => {
  const p = profile('<content></content><版权水印></版权水印>');
  const input = join('<content>', '甲。', mark, '第二行', mark, '末行', close, footer);
  assert.equal(run(p, input).content, input);
});
