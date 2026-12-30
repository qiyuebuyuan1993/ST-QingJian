import { FEATURE_DEFAULTS } from './feature-settings.js';
import { syncProfileFeatures } from './profile-binding.js';
import { defaultQuickReplyInstallState } from './quick-reply-installer.js';
import { archiveLegacyRules, stripActiveLegacyRules } from './legacy-rules.js';
import { migrateStructureProfileSettings } from './structure-profiles.js';

export function defaultSettings() {
  return {
    enabled: false, autoFix: false, defaultAutoFixAction: 'preview',
    panelTheme: 'host',
    ...FEATURE_DEFAULTS,
    structureProfilesVersion: 1, structureProfiles: [], structureProfileId: '',
    quickReplyInstall: defaultQuickReplyInstallState(),
  };
}

// Never turn permission to change only the display into permission to edit the chat automatically.
export function migrateWriteScope(settings) {
  if (!Object.hasOwn(settings, 'writeScope')) return false;
  if (settings.writeScope === 'display') settings.defaultAutoFixAction = 'preview';
  delete settings.writeScope;
  return true;
}

const hasSettings = value => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).length > 0;

// Keep the original namespace and backup format. A valid host copy always
// wins, including explicit false settings and a deliberately removed QR.
export function restoreSettings(stored, accountStorage) {
  let settings = stored;
  if (!hasSettings(settings)) {
    try {
      settings = JSON.parse(accountStorage?.getItem?.('response_linter_settings') || 'null');
    } catch { settings = null; }
    if (!hasSettings(settings)) settings = defaultSettings();
  }
  const archive = archiveLegacyRules(settings);
  Object.assign(settings, archive.fields);
  const stripped = stripActiveLegacyRules(settings);
  const migration = migrateStructureProfileSettings(settings);
  Object.assign(settings, migration.fields);
  const flagsChanged = syncProfileFeatures(settings, { profiles: migration.collection.profiles });
  const scopeMigrated = migrateWriteScope(settings);
  const invalidAction = !['apply', 'preview'].includes(settings.defaultAutoFixAction);
  if (invalidAction) settings.defaultAutoFixAction = 'preview';
  return { settings, changed: settings !== stored || archive.archived || stripped || migration.migrated || flagsChanged || scopeMigrated || invalidAction };
}
