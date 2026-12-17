import test from 'node:test';
import assert from 'node:assert/strict';

test('only one enabled copy may register UI, settings and repair listeners', async () => {
  const legacy = { display_name: '响应检查器', version: '1.4.18', js: 'index.js' };
  const ctx = {
    getExtensionManifest: name => name === 'Response-Linter' ? legacy : null,
    extensionSettings: { disabledExtensions: [] },
  };
  globalThis.window = globalThis;
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.document = new EventTarget();
  const warnings = [];
  globalThis.toastr = { warning: text => warnings.push(text) };
  const ready = [];
  globalThis.jQuery = fn => ready.push(fn);
  await import('../index.js?legacy-active');
  assert.equal(ready.length, 0);
  assert.match(warnings[0], /响应检查器/);
  assert.equal(window.backendController, undefined);
  assert.deepEqual(ctx.extensionSettings, { disabledExtensions: [] });

  ctx.extensionSettings.disabledExtensions.push('third-party/Response-Linter');
  window.ResponseLinter = { version: '1.4.18' };
  await import('../index.js?legacy-still-loaded');
  assert.equal(ready.length, 0);
  delete window.ResponseLinter;
  await import('../index.js?legacy-disabled');
  await import('../index.js?second-instance');
  assert.equal(ready.length, 1);
});

test('empty namespaces restore the account backup once, including profiles, command ownership and inert rules', async () => {
  const { restoreSettings } = await import('../core/settings-bootstrap.js');
  const legacy = {
    enabled: true, autoFix: true, defaultAutoFixAction: 'apply', panelTheme: 'dark',
    removeReasoning: true, rules: [{ name: 'old', enabled: true }],
    quickReplyInstall: { completed: true, setName: 'Response Linter (2)' },
  };
  let reads = 0;
  const backup = { getItem(key) {
    reads++;
    assert.equal(key, 'response_linter_settings');
    return JSON.stringify(legacy);
  } };
  const { settings, changed } = restoreSettings({}, backup);
  assert.equal(changed, true);
  assert.equal(settings.defaultAutoFixAction, 'apply');
  assert.equal(settings.panelTheme, 'dark');
  assert.equal(settings.removeReasoning, true);
  assert.deepEqual(settings.quickReplyInstall, legacy.quickReplyInstall);
  assert.deepEqual(settings.legacyRulesBackup.rules, legacy.rules);
  assert.equal(Object.hasOwn(settings, 'rules'), false);
  assert.equal(settings.structureProfileId, settings.structureProfiles[0].id);
  settings.structureProfiles[0].name = 'edited';
  const next = restoreSettings(settings, backup);
  assert.equal(next.changed, false);
  assert.equal(next.settings.structureProfiles[0].name, 'edited');
  assert.equal(reads, 1);
  for (const value of ['[]', 'invalid', 'null']) {
    const fresh = restoreSettings(null, { getItem: () => value }).settings;
    assert.equal(fresh.enabled, false);
    assert.equal(fresh.autoFix, false);
    assert.equal(fresh.defaultAutoFixAction, 'preview');
  }
});

for (const writeScope of ['display', 'auto', 'source', undefined]) {
  test('migrate from ' + (writeScope ?? 'default') + ' settings once in both storage paths', async () => {
    const { defaultSettings, restoreSettings } = await import('../core/settings-bootstrap.js');
    assert.equal(Object.hasOwn(defaultSettings(), 'writeScope'), false);
    for (const backup of [true, false]) for (const action of ['apply', 'preview']) {
      const old = { ...defaultSettings(), enabled: true, autoFix: true, defaultAutoFixAction: action };
      if (writeScope) old.writeScope = writeScope;
      const { settings, changed } = restoreSettings(backup ? {} : old, { getItem: () => JSON.stringify(old) });
      assert.equal(Object.hasOwn(settings, 'writeScope'), false);
      assert.equal(settings.defaultAutoFixAction, writeScope === 'display' ? 'preview' : action);
      assert.equal(settings.autoFix, true);
      if (writeScope || backup) assert.ok(changed);
      if (writeScope === 'display') settings.defaultAutoFixAction = 'apply';
      assert.equal(restoreSettings(settings).changed, false);
    }
  });
}
