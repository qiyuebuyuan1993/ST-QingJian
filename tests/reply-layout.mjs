import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectReplyLayout, layoutGroups, moveLayoutGroup, parseTagLayout } from '../core/tag-layout.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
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
