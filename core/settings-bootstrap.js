import { FEATURE_DEFAULTS } from './feature-settings.js';
import { defaultQuickReplyInstallState } from './quick-reply-installer.js';
import { archiveLegacyRules, stripActiveLegacyRules } from './legacy-rules.js';
import { migrateStructureProfileSettings } from './structure-profiles.js';

export function defaultSettings() {
  return {
    enabled: false, autoFix: false, defaultAutoFixAction: 'preview',
    writeScope: 'auto', panelTheme: 'host',
    ...FEATURE_DEFAULTS,
    structureProfilesVersion: 1, structureProfiles: [], structureProfileId: '',
    quickReplyInstall: defaultQuickReplyInstallState(),
  };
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
  const invalidAction = !['apply', 'preview'].includes(settings.defaultAutoFixAction);
  if (invalidAction) settings.defaultAutoFixAction = 'preview';
  return { settings, changed: settings !== stored || archive.archived || stripped || migration.migrated || invalidAction };
}
