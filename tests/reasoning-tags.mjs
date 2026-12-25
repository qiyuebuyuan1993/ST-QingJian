import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transformContent } from '../core/repair-service.js';
import { mergeReasoningText, sanitizeLeakedReasoning } from '../core/reasoning-sanitizer.js';
import { createStructureSettingsExport, importStructureSettingsText } from '../core/settings-transfer.js';
import { validateStructureProfile } from '../core/structure-profiles.js';

const profile = {
  id: 'reasoning-example',
  name: '推理标签测试',
  body: { open: '<content>', close: '</content>' },
  time: { mode: 'sdc' },
};
const body = '<content>实际正文</content>';
const settingsFor = (active = profile) => ({
  removeLeakedReasoning: true,
  structureProfiles: [active],
  structureProfileId: active.id,
});
const repair = (source, active = profile) => transformContent(source, settingsFor(active));

test('an orphan think closer followed by a complete thinking block is removed with the reasoning', () => {
  const result = repair('</think><thinking>\n思考内容……\n</thinking>\n' + body);
  assert.equal(result.content, body);
  assert.deepEqual(result.warnings, []);
});

test('a single thinking closer removes just the marker and preserves surrounding words', () => {
  const result = repair('<content>正文前半</thinking>，正文后半。</content>');
  assert.equal(result.content, '<content>正文前半，正文后半。</content>');
  assert.deepEqual(result.warnings, []);
});

test('a stray think closer before the body removes the leading reasoning tail', () => {
  const result = repair('\x60收束\n</think>\n' + body);
  assert.equal(result.content, body);
  assert.equal(result.details.reasoning.removedLeaks, 1);
  assert.equal(repair(result.content).changed, false);
});

test('leading reasoning ends at the last orphan closer before the first anchor', () => {
  const result = repair('前半</think>\n收束</THINKING>引子\n<content>正文</think>后半</content>');
  assert.equal(result.content, '引子\n<content>正文后半</content>');
});

test('leading reasoning cleanup uses the active profile body delimiter or time start', () => {
  const active = {
    ...profile,
    body: { open: '<story>', close: '</story>' },
    time: { mode: 'none' },
    reasoning: { blocks: ['konatan_planning~'], tagsOnly: [] },
  };
  const story = '<story>实际正文</story>';
  assert.equal(repair('收束</konatan_planning~>\n' + story, active).content, story);

  const start = '<!-- SDC-start | date=1年夏6日 | weekday=周六 | time=20:10 -->\r\n正文';
  assert.equal(repair('\n收束\r\n</thinking>\r\n' + start).content, start);
});

test('an orphan closer without a real body anchor preserves the text before it', () => {
  for (const tail of [
    '正文',
    '\n行内示例 \x60<content>\x60',
    '\n<span title="<content>">属性示例</span>',
    '\n<!-- 说明：<content> -->',
  ]) {
    assert.equal(repair('保留这段</think>' + tail).content, '保留这段' + tail);
  }
});

test('a leading orphan closer does not erase an earlier mismatched reasoning block', () => {
  const active = { ...profile, reasoning: { blocks: ['think', 'thinking', 'plan'], tagsOnly: [] } };
  const prefix = '<think>配对不明</thinking>\n收束';
  const result = repair(prefix + '</plan>\n' + body, active);
  assert.equal(result.content, prefix + '\n' + body);
  assert.match(result.warnings.join(' '), /错配/);
});

test('a chosen block name ending in a tilde is recognized, including the angle-bracket entry form', () => {
  const text = '<konatan_planning~>\n思考内容……\n</konatan_planning~>\n' + body;
  const active = { ...profile, reasoning: { blocks: ['<konatan_planning~>'], tagsOnly: [] } };
  assert.equal(repair(text).content, text, 'custom tags require a profile choice');
  assert.equal(repair(text, active).content, body);
  assert.equal(repair('<think>用户没有选择的标签</think>\n' + body, active).changed, false);
});

test('the tags-only list removes both wrappers and single markers without modifying whitespace or contents', () => {
  const active = { ...profile, reasoning: { blocks: ['think'], tagsOnly: ['</Konatan_Planning~>'] } };
  const text = '<content>前半  <konatan_planning~>\n保留这里\n</konatan_planning~> </konatan_planning~> 后半</content>';
  const result = repair(text, active);
  assert.equal(result.content, '<content>前半  \n保留这里\n  后半</content>');
  assert.equal(repair(result.content, active).changed, false);
  assert.equal(repair('保留这里</konatan_planning~>\n' + body, active).content, '保留这里\n' + body);
});

test('unclosed custom reasoning stops at a real time anchor and stays intact if there is no clear end', () => {
  const active = { ...profile, reasoning: { blocks: ['konatan_planning~'], tagsOnly: [] } };
  const anchor = '<!-- SDC-start | date=1年夏6日 | weekday=周六 | time=20:10 -->';
  const text = '<Konatan_Planning~ note="a > b">思考内容\n' + anchor + '\n' + body;
  assert.equal(repair(text, active).content, anchor + '\n' + body);
  const unclear = '<content>正文<konatan_planning~>边界不明的文本</content>';
  const result = repair(unclear, active);
  assert.equal(result.content, unclear);
  assert.match(result.warnings.join(' '), /未闭合/);
});

test('configured reasoning tags inside code, ordinary HTML comments or another tag attribute stay intact', () => {
  const active = { ...profile, reasoning: { blocks: ['konatan_planning~'], tagsOnly: ['think'] } };
  const text = [
    '~~~html', '<konatan_planning~>代码</konatan_planning~>', '~~~',
    '\x60</konatan_planning~>\x60',
    '<!-- <konatan_planning~>注释</konatan_planning~> -->',
    '<span title="<think>">属性</span>', '<code><think>示例</think></code>',
    body,
  ].join('\n');
  assert.equal(repair(text, active).content, text);
});

test('a quoted or unclosed example of a body or time anchor cannot authorize deletion', () => {
  for (const text of [
    '<think>尚未闭合 <span title="<content>">演示</span>',
    '<think>尚未闭合 <!-- 说明：<content> 演示 -->',
    '<think>尚未闭合 <!-- SDC-start | date=示例未结束',
  ]) {
    const result = repair(text);
    assert.equal(result.content, text);
    assert.match(result.warnings.join(' '), /未闭合/);
  }
});

test('tag modes round-trip through configuration import/export and conflicting rules are rejected', () => {
  const active = { ...profile, reasoning: { blocks: ['<KONATAN_planning~>'], tagsOnly: ['</think>'] } };
  const exported = createStructureSettingsExport(settingsFor(active));
  const imported = importStructureSettingsText(JSON.stringify(exported), {});
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.settings.structureProfiles[0].reasoning, {
    blocks: ['konatan_planning~'], tagsOnly: ['think'],
  });
  for (const reasoning of [
    { blocks: ['think'], tagsOnly: ['<Think>'] },
    { blocks: ['content'], tagsOnly: [] },
    { blocks: ['think.*'], tagsOnly: [] },
  ]) assert.equal(validateStructureProfile({ ...profile, reasoning }).ok, false);
});

test('multiple think, thinking and custom blocks anywhere in a reply are extracted in document order', () => {
  const active = { ...profile, reasoning: { blocks: ['think', 'thinking', 'planning'], tagsOnly: ['note'] } };
  const text = [
    '<think>第一段思考</think>',
    '<content>正文前半<note>保留文本</note></content>',
    '<planning>第二段规划</planning>',
    '尾声',
    '<thinking>第三段补充</thinking>',
  ].join('\n');
  const result = repair(text, active);
  assert.equal(result.content, '<content>正文前半保留文本</content>\n尾声');
  assert.deepEqual(result.details.reasoning.extracted, ['第一段思考', '第二段规划', '第三段补充']);
});

test('orphan leading reasoning and later complete blocks preserve original document order', () => {
  const result = repair('开头残余思考</think>\n<thinking>第二段完整思考</thinking>\n' + body);
  assert.equal(result.content, body);
  assert.deepEqual(result.details.reasoning.extracted, ['开头残余思考', '第二段完整思考']);

  const multiOrphan = repair('前半</think>\n收束</THINKING>\n' + body);
  assert.equal(multiOrphan.content, body);
  assert.deepEqual(multiOrphan.details.reasoning.extracted, ['前半\n收束']);
});

test('thinking blocks containing backticked or bare tags are collected intact without swallowing watermarks', () => {
  const active = { ...profile, auxiliaries: ['<版权水印>', '<塔罗牌开场>'] };
  const phaseBacktick = [
    'Phase【落点起笔】',
    '1. 附卷与输出格式：`<think>` 后输出 `<版权水印>`，接着输出 `<塔罗牌开场>`，再开启 `<content>` 依次放入SDC-start、SDC-end，闭合 `</content>` 后输出第二个 `<版权水印>`。',
  ].join('\n');
  const tail = '<版权水印>水印</版权水印>\n<塔罗牌开场>节制</塔罗牌开场>\n<content>真正正文</content>';
  const backtickRes = repair(`<think>\n${phaseBacktick}\n</think>\n${tail}`, active);
  assert.equal(backtickRes.content, tail);
  assert.deepEqual(backtickRes.details.reasoning.extracted, [phaseBacktick]);

  // Bare <think> and bare <content> mentioned inside <think>...</think> without backticks
  const phaseBare = [
    'Phase【落点起笔】',
    '1. 附卷与输出格式：<think> 后输出 <版权水印>，接着输出 <塔罗牌开场>，再开启 <content> 依次放入SDC-start，闭合 </content> 后输出第二个 <版权水印>。',
  ].join('\n');
  const bareRes = repair(`<think>\n${phaseBare}\n</think>\n${tail}`, active);
  assert.equal(bareRes.content, tail);
  assert.deepEqual(bareRes.details.reasoning.extracted, [phaseBare]);

  // Bare </think> mentioned inline inside <think>...</think>
  const bareCloseText = `<think>\nPhase【落点起笔】\n1. 闭合 </think> 后输出 <版权水印>\n</think>\n${tail}`;
  const bareCloseRes = repair(bareCloseText, active);
  assert.equal(bareCloseRes.content, tail);
  assert.deepEqual(bareCloseRes.details.reasoning.extracted, ['Phase【落点起笔】\n1. 闭合', '后输出 <版权水印>']);
});

test('unclosed or orphan-closing thinking mentioning bare content stops cleanly before real watermark or body', () => {
  const active = { ...profile, auxiliaries: ['<版权水印>'] };
  const tail = '<版权水印>真水印</版权水印>\n<content>真正正文</content>';

  const orphanWithBareContent = `Phase【落点起笔】\n1. 再开启 <content> 依次放入内容，闭合 </content>\n</think>\n${tail}`;
  const orphanRes = repair(orphanWithBareContent, active);
  assert.equal(orphanRes.content, tail);
  assert.deepEqual(orphanRes.details.reasoning.extracted, [
    'Phase【落点起笔】\n1. 再开启 <content> 依次放入内容，闭合 </content>',
  ]);

  const unclosedWithBareContent = `<think>\nPhase【落点起笔】\n1. 再开启 <content> 依次放入内容\n${tail}`;
  const unclosedRes = repair(unclosedWithBareContent, active);
  assert.equal(unclosedRes.content, tail);
  assert.deepEqual(unclosedRes.details.reasoning.extracted, [
    'Phase【落点起笔】\n1. 再开启 <content> 依次放入内容',
  ]);

  // Real body between an unclosed <think> and a later closed <think> must never be swallowed
  const sandwich = '<think>前半未闭合思考\n<content>真正正文</content>\n<think>后半完整思考</think>';
  const sandwichRes = repair(sandwich, active);
  assert.equal(sandwichRes.content, '<content>真正正文</content>');
  assert.deepEqual(sandwichRes.details.reasoning.extracted, ['前半未闭合思考', '后半完整思考']);

  // A stray </think> inside real body when a second <content> follows must still preserve the first body
  const twoBodies = '<content>第一段</think>后半</content>\n<content>第二段</content>';
  const twoBodiesRes = repair(twoBodies, active);
  assert.equal(twoBodiesRes.content, '<content>第一段后半</content>\n<content>第二段</content>');
  assert.deepEqual(twoBodiesRes.details.reasoning.extracted, []);
});

test('mergeReasoningText appends without overwriting existing reasoning and deduplicates only whole blocks', () => {
  assert.equal(mergeReasoningText('', ['思考一', '思考二']), '思考一\n\n思考二');
  assert.equal(mergeReasoningText('原有推理', ['泄露一', '泄露二']), '原有推理\n\n泄露一\n\n泄露二');
  assert.equal(mergeReasoningText('原有推理\n\n泄露一', ['泄露一', '泄露二']), '原有推理\n\n泄露一\n\n泄露二');
  // Short word inside a longer sentence must not be falsely treated as duplicate
  assert.equal(mergeReasoningText('这是一段包含好字的完整推理', ['好']), '这是一段包含好字的完整推理\n\n好');
  assert.equal(sanitizeLeakedReasoning('<think>   </think>\n<content>正文</content>').extracted.length, 0);
});
