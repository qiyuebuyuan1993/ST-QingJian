import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreSettings } from '../core/settings-bootstrap.js';
import { createBlankProfile } from '../core/structure-profiles.js';
import { createStructureSettingsExport, importStructureSettingsText } from '../core/settings-transfer.js';
import { BINDING_KEY, chatBinding, effectiveSettings, profileFlags, saveBinding, setProfileFlags, syncProfileFeatures } from '../core/profile-binding.js';

const first = { removeLeakedReasoning: true, repairSdcBoundary: false, repairDetailsOrder: true };
const second = { removeLeakedReasoning: false, repairSdcBoundary: true, repairDetailsOrder: false };
const profiles = () => ['first', 'second'].map(id => createBlankProfile({ id, name: id }));
function setup() {
  const { settings } = restoreSettings({ structureProfiles: profiles(), structureProfileId: 'first',
    enabled: true, autoFix: true, defaultAutoFixAction: 'apply', ...first });
  setProfileFlags(settings, 'second', second);
  return settings;
}
const chat = () => ({ chatId: 'same-title', chatMetadata: { keep: 3 }, async saveMetadata() {} });

test('2.1.9 switches seed each saved profile once, including legacy aliases', () => {
  const { settings, changed } = restoreSettings({ structureProfiles: profiles(), structureProfileId: 'first',
    removeReasoning: true, repairSdcContent: true });
  assert.equal(changed, true);
  assert.deepEqual(settings.profileFeatures.second, { ...second, removeLeakedReasoning: true });
  assert.notEqual(settings.profileFeatures.first, settings.profileFeatures.second);
  setProfileFlags(settings, 'second', second);
  assert.equal(restoreSettings(settings).changed, false);
  assert.deepEqual(settings.profileFeatures.second, second);
  assert.equal(settings.removeLeakedReasoning, true);
});

test('one chat can bind, change, reload and unbind without moving the default or its namesake', async () => {
  const settings = setup(), a = chat(), b = chat();
  const before = structuredClone(settings);
  await saveBinding(settings, chatBinding(settings, a), 'first', a);
  await saveBinding(settings, chatBinding(settings, a), 'second', a);
  a.chatMetadata = structuredClone(a.chatMetadata);
  a.chatId = 'renamed';
  assert.equal(effectiveSettings(settings, a).structureProfileId, 'second');
  assert.deepEqual(profileFlags(effectiveSettings(settings, a)), second);
  assert.deepEqual(profileFlags(effectiveSettings(settings, b)), first);
  assert.equal(effectiveSettings(settings, a).defaultAutoFixAction, 'apply');
  await saveBinding(settings, chatBinding(settings, a), null, a);
  assert.deepEqual(a.chatMetadata, { keep: 3 });
  assert.deepEqual(settings, before);
  assert.deepEqual(profileFlags(effectiveSettings(settings, a)), first);
});

test('bindings follow stable ids across renames, independent copies and deleted profiles', () => {
  const settings = setup(), ctx = chat();
  ctx.chatMetadata[BINDING_KEY] = 'second';
  settings.structureProfiles[1].name = 'renamed';
  settings.structureProfiles.push(createBlankProfile({ id: 'copy', name: 'copy' }));
  syncProfileFeatures(settings, { initial: effectiveSettings(settings, ctx) });
  assert.deepEqual(settings.profileFeatures.copy, second);
  setProfileFlags(settings, 'copy', first);
  assert.deepEqual(profileFlags(effectiveSettings(settings, ctx)), second);
  settings.structureProfiles.splice(1, 1);
  syncProfileFeatures(settings);
  assert.equal(chatBinding(settings, ctx).stale, true);
  assert.deepEqual(profileFlags(effectiveSettings(settings, ctx)), first);
  assert.equal(Object.hasOwn(settings.profileFeatures, 'second'), false);
});

test('unsupported hosts, absent chats and previous chat handles never write metadata', async () => {
  const settings = setup(), old = chat(), expected = chatBinding(settings, old);
  for (const ctx of [null, chat(), { ...old, chatId: '' }, { ...old, saveMetadata: null },
    { ...old, chatId: 'new' }, { ...old, chatMetadata: undefined }]) {
    await assert.rejects(saveBinding(settings, expected, 'second', ctx));
    assert.deepEqual(profileFlags(effectiveSettings(settings, ctx)), first);
  }
  assert.deepEqual(old.chatMetadata, { keep: 3 });
});

test('failed saves roll back only this binding and never overwrite a newer choice', async () => {
  const settings = setup(), ctx = chat();
  ctx.chatMetadata[BINDING_KEY] = 'first';
  for (const failure of [false, { ok: false }, { success: false }, new Error()]) {
    ctx.saveMetadata = async () => {
      ctx.chatMetadata.keep++;
      if (failure instanceof Error) throw failure;
      return failure;
    };
    await assert.rejects(saveBinding(settings, chatBinding(settings, ctx), 'second', ctx));
    await assert.rejects(saveBinding(settings, chatBinding(settings, ctx), null, ctx));
    assert.equal(ctx.chatMetadata[BINDING_KEY], 'first');
  }
  assert.equal(ctx.chatMetadata.keep, 11);
  ctx.saveMetadata = async () => { delete ctx.chatMetadata[BINDING_KEY]; return false; };
  await assert.rejects(saveBinding(settings, chatBinding(settings, ctx), 'second', ctx));
  assert.equal(Object.hasOwn(ctx.chatMetadata, BINDING_KEY), false);
});

test('exports transfer three switches per profile but never transfer chat bindings', () => {
  const settings = setup();
  const data = createStructureSettingsExport({ ...settings, [BINDING_KEY]: 'second', chatMetadata: { name: 'private' } });
  const json = JSON.stringify(data);
  assert.doesNotMatch(json, /private|qingjianProfileId|chatMetadata/);
  const imported = importStructureSettingsText(json);
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(imported.settings.profileFeatures, settings.profileFeatures);
  delete data.profileFeatures;
  const legacy = importStructureSettingsText(JSON.stringify(data), settings);
  assert.deepEqual(legacy.settings.profileFeatures.second, first);
});

test('partial settings preserve other profiles and reject incomplete per-profile imports', () => {
  const settings = setup();
  const partial = importStructureSettingsText('{"repairDetailsOrder":false}', settings);
  assert.deepEqual(partial.settings.profileFeatures.first, { ...first, repairDetailsOrder: false });
  assert.deepEqual(partial.settings.profileFeatures.second, second);
  const data = createStructureSettingsExport(settings);
  const a = { id: 'first', ...first }, b = { id: 'second', ...second };
  for (const invalid of [null, {}, [], [a, { ...b, repairDetailsOrder: 'false' }],
    [a, a], [a, b, a], [a, { id: 'unknown', ...second }]]) {
    data.profileFeatures = invalid;
    assert.equal(importStructureSettingsText(JSON.stringify(data), settings).ok, false);
  }
  assert.deepEqual(settings.profileFeatures, { first, second });
});
