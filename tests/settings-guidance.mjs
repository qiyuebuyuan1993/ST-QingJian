import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { StructureProfileUI, pairedClose, splitTagList, layoutExample } from '../presentation/modules/structure-profile-ui.js';
import { createBlankProfile, validateStructureProfile } from '../core/structure-profiles.js';
import { indentTagExample, insertLayoutPart, parseTagLayout } from '../core/tag-layout.js';
import { readFeatureSettings } from '../core/feature-settings.js';

test('an unsaved profile can never delete the saved one, even if the button handler is called directly', async () => {
  const ui = new StructureProfileUI();
  ui.profiles = ['one', 'two'].map(id => createBlankProfile({ id, name: id }));
  ui.activeProfileId = 'one';
  ui.currentDraftId = 'draft';
  ui.persistProfiles = () => assert.fail('unexpected delete');
  await ui.removeCurrent();
  assert.equal(ui.activeProfileId, 'one');
  assert.equal(ui.profiles.length, 2);
});

test('the editor accepts pasted Chinese tag lists, deduplicates names and still rejects conflicting actions', () => {
  const blocks = splitTagList('think, THINK，thinking、</konatan_planning~>；<计划>\n');
  const draft = { ...createBlankProfile(), reasoning: { blocks, tagsOnly: [] } };
  const result = validateStructureProfile(draft);
  assert.deepEqual(result.profile.reasoning.blocks, ['think', 'thinking', 'konatan_planning~', '计划']);
  draft.reasoning.tagsOnly = ['<think>'];
  assert.equal(validateStructureProfile(draft).ok, false);
});

test('only a plain opening tag gets an automatic end tag', () => {
  assert.equal(pairedClose(' <story_part> '), '</story_part>');
  assert.equal(pairedClose('<正文>'), '</正文>');
  for (const value of ['[开始]', '<bad', '<div id="x">', '</end>', '<ab/>', '']) assert.equal(pairedClose(value), '');
});

test('explicitly turning off a migrated feature takes precedence over an old setting', () => {
  const raw = { removeReasoning: true, repairSdcContentBoundary: true };
  assert.equal(readFeatureSettings(raw).removeLeakedReasoning, true);
  assert.equal(readFeatureSettings(raw).repairSdcBoundary, true);
  const current = readFeatureSettings({ ...raw, removeLeakedReasoning: false, repairSdcBoundary: false });
  assert.equal(current.removeLeakedReasoning, false);
  assert.equal(current.repairSdcBoundary, false);
});

test('each setting has a unique id and the in-panel release notes contain just the latest two versions', () => {
  const template = readFileSync(new URL('../presentation/templates/settings.html', import.meta.url), 'utf8');
  const ids = [...template.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes('rl-write-scope'));
  assert.doesNotMatch(template.split('id="rl-release-notes"')[0], /只改显示|同时改原文|修改范围/);
  for (const [, value] of template.matchAll(/(?:aria-describedby|aria-labelledby|for)="([^"]+)"/g)) {
    for (const referenced of value.split(' ')) assert.ok(ids.includes(referenced), referenced);
  }
  const releases = template.split('id="rl-release-notes"')[1].split('</details>')[0];
  assert.deepEqual([...releases.matchAll(/<h4>([.\d]+)<\/h4>/g)].map(match => match[1]), ['2.1.8','2.1.7']);
  assert.match(releases, /推敲.*提前改写/);
  assert.match(releases, /补齐正文与时间.*直接应用/);
  assert.match(releases, /不.*补发/);
  assert.match(releases, /宽屏左右对照.*窄屏上下对照/);
  assert.match(releases, /删除.*新增.*调序.*逐处查看/);
});

test('settings and preview stay above the transparent host toolbar and its drawer', () => {
  const css = readFileSync(new URL('../presentation/styles/main.css', import.meta.url), 'utf8');
  const panel = Number(css.match(/\.rl-main-panel-overlay,\s*\.rl-repair-preview\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
  const preview = Number(css.match(/\.rl-repair-preview\s*\{\s*z-index:\s*(\d+)/)?.[1]);
  assert.ok(panel > 9999, 'the glass theme places its full-width toolbar at 9999');
  assert.ok(preview > panel, 'preview closes independently above the panel');
});

test('the two switches do not use the host checkbox tick as a thumb', () => {
  const template = readFileSync(new URL('../presentation/templates/settings.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../presentation/styles/main.css', import.meta.url), 'utf8');
  assert.deepEqual([...template.matchAll(/<input id="([^"]+)" role="switch" type="checkbox"/g)].map(m => m[1]),
    ['rl-enabled', 'rl-auto-fix']);
  assert.match(css, /input\[type="checkbox"\]::before,\s*#rl-main-panel input\[type="checkbox"\]::after\s*\{[^}]*content:\s*none !important/);
  assert.match(css, /\.rl-switch input\[type="checkbox"\]\s*\{[^}]*radial-gradient/);
});

test('complete example includes nested titles and two real time markers, while only rules persist', () => {
  const value = layoutExample();
  assert.match(value, /<status>\s*<details>\s*<summary>XXX<\/summary>/);
  const result = validateStructureProfile({ ...createBlankProfile(), layout: value });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.profile.time.mode, 'sdc');
  assert.match(result.profile.layout, /<summary><\/summary>/);
  assert.doesNotMatch(result.profile.layout, /XXX|折叠内容|星期|周六|20:10|状态内容|SDC/);
  assert.equal(indentTagExample(value).text, value);
});

test('no indentation is required and formatting preserves attributes, titles, code and comments', () => {
  const compact = '<story><!-- sample <bad> -->正文<status id="test"><details open><summary>天气 & 心情</summary><pre>  <x>\n   y </pre></details></status></story>';
  const formatted = indentTagExample(compact);
  assert.equal(formatted.ok, true, formatted.error);
  assert.match(formatted.text, /\n  <status id="test">\n    <details open>\n      <summary>天气 & 心情<\/summary>/);
  assert.ok(formatted.text.includes('<pre>  <x>\n   y </pre>'));
  assert.equal(parseTagLayout(formatted.text).text, parseTagLayout(compact).text);
  assert.equal(indentTagExample(formatted.text).text, formatted.text);
});

test('shortcuts insert the fold inside the body before time end and never duplicate a time pair', () => {
  const times = { start: '<!-- SDC-start | time=08:00 -->', end: '<!-- SDC-end | time=08:15 -->' };
  const timed = insertLayoutPart('<body>正文</body><tail>结尾</tail>', 'time', times);
  const folded = insertLayoutPart(timed.text, 'fold', times);
  assert.ok(parseTagLayout(folded.text).layout.hasSdc);
  assert.match(folded.text, /<details>\s*<summary>XXX<\/summary>\s*折叠内容……\s*<\/details>\s*<!-- SDC-end/);
  assert.ok(folded.text.endsWith('</body>\n<tail>结尾</tail>'));
  assert.equal(insertLayoutPart(folded.text, 'time', times).ok, false);
  assert.equal(insertLayoutPart('<body><!-- SDC-start --></body>', 'time', times).ok, false);
});

test('broken drafts identify the missing pair and a line without formatting or replacing the draft', () => {
  const bad = '<story>\n<details><summary>标题</summary></story>';
  for (const result of [indentTagExample(bad), insertLayoutPart(bad, 'fold')]) {
    assert.equal(result.ok, false);
    assert.match(result.error, /第 2 行.*<\/details>/);
    assert.equal(result.text, undefined);
  }
});
