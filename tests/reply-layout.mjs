import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectReplyLayout, insertLayoutPart, layoutGroups, layoutOrder, moveLayoutGroup, parseTagLayout, savedFoldPreviews } from '../core/tag-layout.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
import { createStructureSettingsExport, importStructureSettingsText } from '../core/settings-transfer.js';
import { transformContent } from '../core/repair-service.js';
import { latestAIEntry, messageContent } from '../core/host-context.js';

test('layout detection and manual repair select the last assistant entry even without Array.findLast', () => {
  const message = { mes: '原文', extra: { display_text: '当前显示' } };
  const chat = [{ mes: '第一条' }, message, { is_user: true }, { is_system: true }, null];
  chat.findLast = undefined;
  const current = latestAIEntry({ chat });
  assert.equal(current.index, 1);
  assert.equal(current.message, message);
  assert.equal(messageContent(current.message), '当前显示');
  assert.equal(latestAIEntry({ chat: chat.slice(2) }), null);
  assert.equal(latestAIEntry(null), null);
});

const reply = [
  '<think><plan>private</plan></think>',
  '<content class="doc">今天<em>微风</em>。<!-- <x> --><pre><bad></pre>',
  '<status id="tab" class="secret"><weather>晴</weather><task>睡</task></status>',
  '一句话 <choices>留下</choices><notes>日记</notes></content>',
  '<meta_x>尾声</meta_x><end>终</end>',
].join('\n');

test('detects structure without retaining prose, reasoning, inline styling, code or arbitrary attributes', () => {
  const result = detectReplyLayout(reply);
  assert.equal(result.ok, true, result.error);
  assert.doesNotMatch(result.text, /private|微风|今天|class|secret|<em>|<x>|<bad>|think|plan|晴|日记/);
  assert.match(result.text, /<status id="tab">/);
  assert.deepEqual(layoutGroups(result.text).map(g => g.items.map(item => item.name)),
    [['status','choices','notes'], ['weather','task'], ['meta_x','end']]);
  assert.equal(detectReplyLayout('<story><foo></foo></story>').ok, true);
  assert.equal(detectReplyLayout('<特写><a1></a1></特写>', { bodyOpen: '<特写>' }).ok, true);
  assert.doesNotMatch(detectReplyLayout('<content><推理><test>秘密</test></推理><a1></a1></content>',
    { ignore: ['推理'] }).text, /推理|test/);
});

test('a leading watermark is fixed, while its namesake after the body and both folds can move', () => {
  const before = '<版权水印>页首声明</版权水印>';
  const after = '<版权水印>页尾声明</版权水印>';
  const body = [
    '<content>', '<!-- SDC-start | date=1年夏6日 | weekday=周六 | time=20:10 -->',
    '<!-- 测试 <忽略> -->', '示例正文',
    '<status_qyl><details><summary style="list-style:none;">附录</summary>甲</details></status_qyl>',
    '<!-- SDC-end | date=1年夏6日 | weekday=周六 | time=20:35 -->', '</content>',
  ].join('\n');
  const first = '<details><summary>标题一</summary>乙</details>';
  const second = '<details><summary>标题二</summary>丙</details>';
  const withTail = (...blocks) => [before, body, blocks.join('\n\n---\n\n')].join('\n');
  const original = withTail(after, first, second);
  const draft = detectReplyLayout(original, { bodyOpen: '<content>' });
  assert.equal(draft.ok, true, draft.error);
  assert.equal(draft.prefixCount, 1);
  assert.equal(draft.layout.body.open, '<content>');
  assert.doesNotMatch(draft.text, /声明|示例正文|标题|附录|甲|乙|丙|style|忽略|SDC/);
  assert.deepEqual(layoutGroups(draft.text).map(g => g.items.map(i => [i.name, i.count])),
    [[['status_qyl', 1]], [['版权水印', 1], ['details', 1], ['details', 1]]]);
  assert.equal(draft.layout.inside[0].children[0].children[0].name, 'summary');
  const moved = moveLayoutGroup(draft.text, 1, 0, 2);
  assert.equal(moved.ok, true, moved.error);
  const between = moveLayoutGroup(draft.text, 1, 1, 0);
  for (const [layout, expected] of [[draft.text, original], [moved.text, withTail(first, second, after)],
    [between.text, withTail(first, after, second)]]) {
    const checked = validateStructureProfile({ id: 'test', name: '测试', layout, time: { mode: 'sdc' },
      auxiliaries: ['<版权水印>', '<details>'] });
    assert.equal(checked.ok, true, checked.error);
    for (const repairSdcBoundary of [false, true]) {
      const settings = { structureProfiles: [checked.profile], structureProfileId: checked.profile.id,
        repairDetailsOrder: true, repairSdcBoundary };
      const result = transformContent(original, settings);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.content, expected);
      assert.equal(transformContent(expected, settings).content, expected);
    }
  }
});

test('detection starts at the configured or recognized body without treating the preface as a rule', () => {
  const prefix = '<think><draft>忽略</draft></think><页眉><图标>甲</图标></页眉><声明>乙</声明>';
  for (const [name, bodyOpen] of [['特写', '<特写>'], ['story', '<content>'], ['content', '']]) {
    const source = prefix + '<' + name + ' class="a"><状态>丙</状态></' + name + '><选项>丁</选项>';
    const result = detectReplyLayout(source, { bodyOpen });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.prefixCount, 2);
    assert.equal(result.text, '<' + name + '>\n  <状态></状态>\n</' + name + '>\n<选项></选项>');
  }
  for (const source of [
    prefix + '<content>只有文字</content>',
    prefix + '<content><x></x></content><content></content>',
    '<页眉><content>甲</content></页眉><content><x></x></content>',
    '<页眉>未闭合<content><x></x></content>',
    prefix + '<未知>甲</未知><选项>乙</选项>',
  ]) {
    const result = detectReplyLayout(source, { bodyOpen: '<content>' });
    assert.equal(result.ok, false);
    assert.equal(result.text, undefined);
  }
});

test('recognition respects custom reasoning names accepted by the profile editor', () => {
  const reply = '<content><konatan_planning~><internal>secret</internal></konatan_planning~>' +
    '<plan><private>draft</private></plan><status>好</status><choices>去</choices></content>';
  const ignore = ['<KONATAN_PLANNING~>', '</PLAN >'];
  const detected = detectReplyLayout(reply, { ignore });
  assert.equal(detected.ok, true, detected.error);
  assert.equal(detected.text, '<content>\n  <status></status>\n  <choices></choices>\n</content>');
  assert.deepEqual(layoutGroups(detected.text)[0].items.map(item => item.name), ['status', 'choices']);
});

test('only details titles are pinned, a standalone summary can move as a normal block', () => {
  const single = detectReplyLayout('<content><summary>仅标题</summary></content>');
  assert.equal(single.text, '<content>\n  <summary></summary>\n</content>');
  const source = '<content><summary>简述</summary><status>良好</status>' +
    '<details><summary>固定标题</summary><part1>甲</part1><part2>乙</part2></details></content>';
  const draft = detectReplyLayout(source);
  assert.deepEqual(layoutGroups(draft.text).map(group => group.items.map(item => item.name)),
    [['summary', 'status', 'details'], ['part1', 'part2']]);
  const layout = moveLayoutGroup(draft.text, 0, 0, 1).text;
  const { profile } = validateStructureProfile({ id: 'test', name: '小结', layout });
  const settings = { structureProfiles: [profile], structureProfileId: profile.id, repairDetailsOrder: true };
  assert.equal(transformContent(source, settings).content, source.replace(
    '<summary>简述</summary><status>良好</status>', '<status>良好</status><summary>简述</summary>'));
});

test('an invalid, ambiguous or absent body cannot replace a draft', () => {
  for (const value of ['', '没有标签', '<think>xx</think>', '<content><x></content>', '<content></content>',
    '<details><summary>标题</summary>只有折叠块</details>',
    '<status>A</status><choices>B</choices>', '<content><x></x><y></y><x></x></content>',
    '<content><foo></foo></content><content></content>', '<content>' + 'a'.repeat(24001) + '</content>',
    '<content>' + '<a1></a1>'.repeat(81) + '</content>', '<content>' + '<z>'.repeat(12) + '</z>'.repeat(12) + '</content>']) {
    const result = detectReplyLayout(value);
    assert.equal(result.ok, false, value.slice(0, 50));
    assert.equal(result.text, undefined);
  }
});

test('sorting preserves every character outside moved slots, including time markers, and carries all descendants', () => {
  const source = '<content><!-- SDC-start -->甲<X a="b"><y>1</y><z>2</z></X>中间<other>3</other>乙<!-- SDC-end --></content><tail>4</tail>';
  const next = moveLayoutGroup(source, 0, 0, 1);
  assert.equal(next.text, '<content><!-- SDC-start -->甲<other>3</other>中间<X a="b"><y>1</y><z>2</z></X>乙<!-- SDC-end --></content><tail>4</tail>');
  assert.equal(moveLayoutGroup(next.text, 0, 1, 0).text, source);
  assert.equal(moveLayoutGroup(source, 1, 0, 1).text, source.replace('<y>1</y><z>2</z>', '<z>2</z><y>1</y>'));
  for (const args of [[0,0,2],[1,-1,0],[0,0,0],[2,0,1],[8,0,1],[0,0.5,1]]) {
    assert.equal(moveLayoutGroup(source, ...args).ok, false);
  }
});

test('indistinguishable consecutive siblings stay together, ids distinguish other pairs and summary stays first', () => {
  const source = '<content><x>1</x> gap <x>2</x><y>3</y><details><summary>title</summary><a1>4</a1><b1>5</b1></details></content>';
  const groups = layoutGroups(source);
  assert.equal(groups[0].items[0].count, 2);
  assert.deepEqual(groups[1].items.map(x => x.name), ['a1','b1']);
  const changed = moveLayoutGroup(source, 0, 1, 0).text;
  assert.equal(changed, source.replace('<x>1</x> gap <x>2</x><y>3</y>', '<y>3</y> gap <x>1</x><x>2</x>'));
  assert.ok(moveLayoutGroup(source, 1, 1, 0).text.includes('<summary>title</summary><b1>5</b1><a1>4</a1>'));
  assert.equal(layoutGroups('<content><x id="a"></x><x id="b"></x></content>')[0].items.length, 2);
});

test('detected and reordered profile works through the existing repair path and is idempotent', () => {
  const draft = detectReplyLayout(reply);
  const layout = moveLayoutGroup(draft.text, 0, 1, 0).text;
  const { profile, error } = validateStructureProfile({ id: 'test', name: '测试', layout });
  assert.ok(profile, error);
  assert.equal(profile.layout, parseTagLayout(layout).text);
  const settings = { structureProfiles: [profile], structureProfileId: profile.id, repairDetailsOrder: true };
  const { content } = transformContent(reply, settings);
  assert.ok(content.indexOf('<choices>') < content.indexOf('<status'));
  assert.ok(content.includes('<status id="tab" class="secret"><weather>晴</weather><task>睡</task></status>'));
  assert.equal(transformContent(content, settings).content, content);
});

const fold = (title, body, attr = '') =>
  '<details' + attr + '>' + (title == null ? '' : '<summary>' + title + '</summary>') + body + '</details>';
const detect = text => detectReplyLayout(text, { previews: true });
const move = (draft, ...args) => {
  const result = moveLayoutGroup(draft.text, ...args, draft.folds);
  assert.ok(result.ok, result.error);
  return result;
};
function saveOrder(draft) {
  const { foldKeys } = layoutOrder(draft.text, draft.folds);
  const result = validateStructureProfile({
    id: 'folds', name: '折叠', layout: draft.text, foldKeys, auxiliaries: ['<details>', '<版权水印>'],
  });
  assert.ok(result.ok, result.error);
  return { structureProfiles: [result.profile], structureProfileId: 'folds', repairDetailsOrder: true };
}

test('inside and outside folds with identical titles in opposite zones have separate orders, including after reimport', () => {
  const [a, b, c, d] = [fold('心情', '晴'), fold('行程', '去车站'), fold('心情', '阴'), fold('行程', '看花')];
  const watermark = '<版权水印>后置</版权水印>';
  const message = (first, second, ...tail) =>
    '<版权水印>前置</版权水印>\r\n<content>叙述' + first + '\r\n间隔' + second + '</content>\r\n' + tail.join('\r\n---\r\n');
  const source = message(a, b, watermark, c, d);
  const detected = detect(source);
  assert.deepEqual(layoutGroups(detected.text, detected.folds).map(g => g.items.map(i => i.title || i.name)),
    [['心情', '行程'], ['版权水印', '心情', '行程']]);
  const sorted = move(move(detected, 0, 1, 0), 1, 2, 0);
  const settings = saveOrder(sorted);
  const profile = settings.structureProfiles[0];
  assert.equal(profile.foldKeys.length, 4);
  assert.deepEqual(savedFoldPreviews(profile, detected).map(note => note.sample), ['去车站', '晴', '看花', '阴']);
  const data = JSON.stringify(createStructureSettingsExport(settings));
  assert.doesNotMatch(data, /去车站|看花|晴|阴|心情|行程|叙述|后置|前置/);
  const imported = importStructureSettingsText(data, {});
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(imported.settings.structureProfiles, [profile]);
  const expected = message(b, a, d, watermark, c);
  for (const repairSdcBoundary of [false, true]) {
    const options = { ...imported.settings, repairSdcBoundary };
    assert.equal(transformContent(source, options).content, expected);
    assert.equal(transformContent(expected, options).content, expected);
  }
  const broken = source.replace('</content>', '');
  const result = transformContent(broken, { ...settings, repairSdcBoundary: true });
  assert.equal(result.content, broken);
  assert.match(result.warnings.join(' '), /正文边界/);
});

test('only a complete, unique title set reorders siblings. Changed, duplicated, missing or extra captions retain their order', () => {
  const [a, b, c] = ['一个', '两个', '三个'].map(t => fold(t, '原文'));
  const body = '<content>正文</content>';
  const sample = detect(body + a + b + c);
  const order = move(sample, 0, 2, 0);
  const settings = saveOrder(order);
  const profile = settings.structureProfiles[0];
  assert.equal(transformContent(body + b + c + a, settings).content, body + c + a + b);
  const changedText = fold('两个', '另一段内容', ' open');
  assert.equal(transformContent(body + changedText + c + a, settings).content, body + c + a + changedText);
  const updated = detect(body + a + fold('改名', '新内容') + c);
  const fallback = savedFoldPreviews(profile, updated);
  assert.deepEqual(fallback.map(i => i.title), ['一个', '改名', '三个']);
  assert.ok(fallback.every(i => i.unmatched));
  assert.deepEqual(layoutOrder(profile.layout, fallback).foldKeys, profile.foldKeys);
  for (const tail of [a + b + fold('新标题', '不同'), b + a + b, b + a, a + c + b + a, a + c + fold(null, '无标题')]) {
    assert.equal(transformContent(body + tail, settings).content, body + tail);
  }
  for (const foldKeys of [['not-an-id'], ['1234567812345678'], [1, 2, 3], { title: '私密' }]) {
    assert.equal(validateStructureProfile({ ...profile, foldKeys }).ok, false);
  }
});

test('captions are display-only text, skip hidden material and follow wrappers and nested moves', () => {
  const first = fold('<b>心声</b><!--comment--><script>secret</script>', '一');
  const second = fold('<span>去向</span><plan>private</plan>', '二');
  const panel = '<panel>' + first + second + '</panel>';
  const status = '<status>' + fold('进度', '三') + '</status>';
  const source = '<content>' + panel + status + '</content>' + fold('附录', '四');
  const draft = detectReplyLayout(source, { previews: true, ignore: ['plan'] });
  assert.doesNotMatch(JSON.stringify(draft.folds), /<|secret|private|comment/);
  assert.doesNotMatch(draft.text, /心声|去向|进度|附录|secret|private/);
  assert.equal(detectReplyLayout(source).folds, undefined);
  const sorted = move(move(draft, 1, 1, 0), 0, 1, 0);
  assert.deepEqual(sorted.folds.map(i => i.title), ['进度', '去向', '心声', '附录']);
  assert.equal(layoutGroups(sorted.text, sorted.folds)[0].items[0].nestedTitle, '进度');
  const settings = saveOrder(sorted);
  settings.structureProfiles[0].reasoning = { blocks: ['plan'], tagsOnly: [] };
  assert.equal(transformContent(source, settings).content, source.replace(panel + status,
    status + '<panel>' + second + first + '</panel>'));
});

test('empty and duplicate headings have numbered text previews. Unknown siblings keep their original order', () => {
  const a = fold('状态', '内容甲'), b = fold('状态', '内容乙'), c = fold(null, '<think>隐藏</think>一段无标题文本');
  const x = '<other>间隔块</other>';
  const draft = detect('<content>' + x + a + b + c + '</content>');
  const items = layoutGroups(draft.text, draft.folds)[0].items;
  assert.deepEqual(items.slice(1).map(i => [i.number, i.sample]),
    [[1,'内容甲'],[2,'内容乙'],[3,'一段无标题文本']]);
  assert.equal(moveLayoutGroup(draft.text, 0, 2, 1, draft.folds).ok, false);
  const settings = saveOrder(move(draft, 0, 0, 1));
  assert.equal(settings.structureProfiles[0].foldKeys, undefined);
  assert.equal(transformContent('<content>' + x + a + b + c + '</content>', settings).content,
    '<content>' + a + x + b + c + '</content>');
});

test('explicit ids remain sufficient regardless of titles. Old unkeyed profiles use occurrence order', () => {
  const a = fold('同一标题', '甲', ' id="a"'), b = fold('同一标题', '乙', ' id="b"');
  const body = '<content>正文</content>';
  const draft = detect(body + a + b);
  const settings = saveOrder(move(draft, 0, 0, 1));
  assert.equal(settings.structureProfiles[0].foldKeys, undefined);
  assert.equal(transformContent(body + a + b, settings).content, body + b + a);
  const plain = detect(body + fold('甲', '一') + fold('乙', '二'));
  const old = { layout: plain.text };
  assert.deepEqual(savedFoldPreviews(old, plain).map(i => i.title), ['甲', '乙']);
  assert.deepEqual(savedFoldPreviews(old, null).map(i => i.title), ['', '']);
});

test('inserting an inside fold preserves outside captions and does not count examples in comments', () => {
  const draft = detect('<content><panel>' + fold('状态', '甲') + '</panel></content>' + fold('通知', '乙') + fold('选项', '丙'));
  const added = insertLayoutPart(draft.text.replace('<content>', '<content><!-- <details> -->'), 'fold');
  assert.equal(added.foldIndex, 1);
  const notes = draft.folds.slice();
  notes.splice(added.foldIndex, 0, null);
  const result = layoutOrder(added.text, notes);
  assert.deepEqual(result.folds.map(item => item.title), ['状态', '', '通知', '选项']);
  assert.deepEqual(result.foldKeys.slice(-2), draft.folds.slice(-2).map(note => note.key));
});
