// 结构清理/历法设置的导入导出（纯函数，无 DOM/网络/宿主依赖）。
// 导入采用“全有或全无”：任何非法字段都返回错误，调用方不得覆盖之前的有效设置。
import { profileFlags, syncProfileFeatures } from './profile-binding.js';
import {
  DEFAULT_ADVANCE_MINUTES,
  MAX_ADVANCE_MINUTES,
  parseCustomCalendarConfig,
} from './calendar-engine.js';
import { FEATURE_DEFAULTS, readFeatureSettings } from './feature-settings.js';
import {
  LEGACY_PROFILE_ID,
  MAX_PROFILES,
  STRUCTURE_PROFILES_MIGRATION_KEY,
  STRUCTURE_PROFILES_MIGRATION_VERSION,
  STRUCTURE_PROFILES_VERSION,
  createEditableLegacyProfile,
  materializeLegacyProfile,
  readStructureProfiles,
  validateStructureProfile,
} from './structure-profiles.js';
import {
  LEGACY_RULES_BACKUP_KEY,
  archiveLegacyRules,
  createLegacyRulesBackup,
  mergeLegacyRulesBackup,
  readLegacyRulesBackup,
  validateLegacyRulesBackup,
} from './legacy-rules.js';

export const STRUCTURE_SETTINGS_FORMAT = 'response-linter-structure-settings';
export const STRUCTURE_SETTINGS_VERSION = 1;
// A valid maximum-size profile collection (40 × 20 blocks with all allowed
// field lengths) can exceed the old 50k bound. Imports/export use the same
// practical 1 MiB ceiling so every supported export remains re-importable.
export const MAX_STRUCTURE_SETTINGS_TEXT = 4_000_000;
const SOURCES = ['gouhua', 'four-seasons-28', 'custom'];
const CALENDAR_KEYS = [
  'kind', 'months', 'weekdayCycle', 'weekdayLabels', 'weekdays', 'dateFormat',
  'era', 'displayStyle', 'id', 'revision', 'epochYear', 'epochOrdinal',
  'epochWeekday', 'absoluteCycle', 'title', 'advanceMinutes',
  'leap', 'leapMonth', 'leapMonths', 'leapDay', 'leapDays', 'leapRule',
  'leapRules', 'leapYears', 'leapCycle', 'intercalary', 'intercalaryMonths',
];

function sourceOf(value, fallback = 'gouhua') {
  if (value == null) return fallback;
  if (typeof value !== 'string') throw new Error('历法来源字段必须是字符串');
  if (!SOURCES.includes(value)) throw new Error(`未知历法来源「${value}」`);
  return value;
}

function advanceOf(value, fallback = DEFAULT_ADVANCE_MINUTES, { strictType = false } = {}) {
  if (value == null) return fallback;
  if (strictType && typeof value !== 'number') throw new Error(`推进分钟必须是 1–${MAX_ADVANCE_MINUTES} 的整数`);
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_ADVANCE_MINUTES) {
    throw new Error(`推进分钟必须是 1–${MAX_ADVANCE_MINUTES} 的整数`);
  }
  return number;
}

function customOf(value) {
  if (value == null || value === '') return { text: '', calendar: null };
  if (typeof value !== 'string' && typeof value !== 'object') throw new Error('自定义历法必须是 JSON 文本或对象');
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const parsed = parseCustomCalendarConfig(text);
  if (!parsed.ok) throw new Error(`自定义历法无效：${parsed.error}`);
  return { text, calendar: parsed.calendar };
}

function customTextFromPrevious(previousFeatures) {
  const value = previousFeatures.sdcCustomCalendarJson;
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return ''; }
}

function keywordOf(value, fallback, label) {
  if (value == null) return fallback;
  if (typeof value !== 'string') throw new Error(`${label}必须是字符串`);
  const text = value.trim();
  if (!text) throw new Error(`${label}不能为空`);
  return text;
}

function validateKeywordPair(monologue, choices) {
  if (monologue === choices) throw new Error('“内心独白”与“你的选择是”标题关键词不能相同');
}

function hasAnyKey(object, keys) {
  return keys.some(key => Object.prototype.hasOwnProperty.call(object, key));
}

function hasForbiddenKey(value, depth = 0, seen = new WeakSet()) {
  if (depth > 12 || value == null || typeof value !== 'object') return false;
  if (seen.has(value)) return true;
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') return true;
    if (hasForbiddenKey(value[key], depth + 1, seen)) return true;
  }
  return false;
}

function editableProfileFor110(item, settings = {}) {
  const result = validateStructureProfile(item);
  if (!result.ok) return result;
  if (result.profile.id === LEGACY_PROFILE_ID && result.profile.builtin === true) {
    return validateStructureProfile(materializeLegacyProfile(result.profile, settings), {
      fallbackId: LEGACY_PROFILE_ID,
    });
  }
  return result;
}

function profileFieldsForExport(input) {
  const collection = readStructureProfiles(input);
  if (!Array.isArray(collection.profiles) || !collection.profiles.length) {
    throw new Error('没有可导出的结构配置档案');
  }
  const checked = [];
  const ids = new Set();
  for (const item of collection.profiles) {
    const result = editableProfileFor110(item, input);
    if (!result.ok) throw new Error(`结构配置档案无效：${result.error}`);
    if (ids.has(result.profile.id)) throw new Error(`结构配置档案 id 重复：「${result.profile.id}」`);
    ids.add(result.profile.id);
    checked.push(result.profile);
  }
  const activeProfileId = collection.activeProfileId;
  if (!ids.has(activeProfileId)) throw new Error('当前选中的结构配置档案不在导出列表中');
  return {
    structureProfilesVersion: STRUCTURE_PROFILES_VERSION,
    structureProfiles: checked,
    structureProfileId: activeProfileId,
  };
}

function parseImportedProfiles(parsed, previousCollection, legacySettings = {}) {
  if (!hasAnyKey(parsed, ['structureProfiles', 'structureProfileId', 'structureProfilesVersion'])) {
    const normalized = previousCollection.profiles.map(item => {
      const result = editableProfileFor110(item, legacySettings);
      return result.ok ? result.profile : item;
    });
    const active = normalized.some(profile => profile.id === previousCollection.activeProfileId)
      ? previousCollection.activeProfileId
      : (normalized[0]?.id || createEditableLegacyProfile(legacySettings).id);
    return {
      structureProfilesVersion: previousCollection.version,
      structureProfiles: normalized,
      structureProfileId: active,
    };
  }
  if (parsed.structureProfilesVersion != null) {
    if (!Number.isInteger(parsed.structureProfilesVersion) ||
        parsed.structureProfilesVersion !== STRUCTURE_PROFILES_VERSION) {
      throw new Error(`不支持的结构配置档案版本：${String(parsed.structureProfilesVersion)}`);
    }
  }
  if (!Array.isArray(parsed.structureProfiles)) throw new Error('structureProfiles 必须是数组');
  if (!parsed.structureProfiles.length) throw new Error('结构配置档案列表不能为空');
  if (parsed.structureProfiles.length > MAX_PROFILES) throw new Error(`结构配置档案最多 ${MAX_PROFILES} 个`);
  if (typeof parsed.structureProfileId !== 'string' || !parsed.structureProfileId.trim()) {
    throw new Error('必须提供有效的当前结构配置档案 id');
  }
  const checked = [];
  const ids = new Set();
  const names = new Set();
  for (const item of parsed.structureProfiles) {
    const result = editableProfileFor110(item, legacySettings);
    if (!result.ok) throw new Error(`结构配置档案无效：${result.error}`);
    if (ids.has(result.profile.id)) throw new Error(`结构配置档案 id 重复：「${result.profile.id}」`);
    if (names.has(result.profile.name)) throw new Error(`结构配置档案名称重复：「${result.profile.name}」`);
    ids.add(result.profile.id);
    names.add(result.profile.name);
    checked.push(result.profile);
  }
  const activeProfileId = parsed.structureProfileId.trim();
  if (!ids.has(activeProfileId)) throw new Error('当前选中的结构配置档案不存在');
  return {
    structureProfilesVersion: STRUCTURE_PROFILES_VERSION,
    structureProfiles: checked,
    structureProfileId: activeProfileId,
  };
}

function safePreviousAdvance(value) {
  try { return advanceOf(value); } catch { return DEFAULT_ADVANCE_MINUTES; }
}

function safePreviousSource(value) {
  try { return sourceOf(value, 'gouhua'); } catch { return 'gouhua'; }
}

/**
 * Imported legacy rules are data only and are never returned as active rules.
 * An existing local backup always wins; imported old rules are archived only
 * when no earlier backup exists.
 */
function importedLegacyRulesFields(previousSettings, parsed) {
  let importedBackup = null;
  if (parsed.legacyRulesBackup != null) {
    const checked = validateLegacyRulesBackup(parsed.legacyRulesBackup);
    if (!checked.ok) throw new Error(`旧版规则备份无效：${checked.error}`);
    importedBackup = checked.backup;
  } else if (Array.isArray(parsed.rules) && parsed.rules.length) {
    importedBackup = createLegacyRulesBackup(parsed.rules, {
      note: 'Imported 1.4.9-or-earlier rules. Archived for reference only; never executed.',
    });
  }
  const merged = mergeLegacyRulesBackup(previousSettings, importedBackup);
  if (merged.error) throw new Error(`旧版规则备份无效：${merged.error}`);
  return merged.backup ? { legacyRulesBackup: merged.backup } : {};
}

export function createStructureSettingsExport(input = {}) {
  const source = sourceOf(input.sdcCalendarSource, 'gouhua');
  const custom = customOf(input.sdcCustomCalendarJson);
  if (source === 'custom' && !custom.calendar) throw new Error('选择自定义历法时必须提供有效 JSON');
  const detailsMonologueKeyword = keywordOf(
    input.detailsMonologueKeyword,
    FEATURE_DEFAULTS.detailsMonologueKeyword,
    '“内心独白”标题关键词',
  );
  const detailsChoicesKeyword = keywordOf(
    input.detailsChoicesKeyword,
    FEATURE_DEFAULTS.detailsChoicesKeyword,
    '“你的选择是”标题关键词',
  );
  validateKeywordPair(detailsMonologueKeyword, detailsChoicesKeyword);
  const profileFields = profileFieldsForExport(input);
  if (input.profileFeatures) {
    profileFields.profileFeatures = input.profileFeatures;
    syncProfileFeatures(profileFields, { initial: input });
    // Keep legal profile ids such as "constructor" in values, never in JSON keys.
    profileFields.profileFeatures = Object.entries(profileFields.profileFeatures)
      .map(([id, switches]) => ({ id, ...switches }));
  }
  const backup = readLegacyRulesBackup(input)
    || archiveLegacyRules(input).fields[LEGACY_RULES_BACKUP_KEY]
    || null;
  return {
    format: STRUCTURE_SETTINGS_FORMAT,
    version: STRUCTURE_SETTINGS_VERSION,
    ...profileFields,
    ...(backup ? { legacyRulesBackup: backup } : {}),
    ...profileFlags(profileFields.profileFeatures ? profileFields : input),
    detailsMonologueKeyword,
    detailsChoicesKeyword,
    sdcCalendarSource: source,
    // 保留用户原始合法 JSON，不能把校验过程中补出的 advanceMinutes 等默认值写回去。
    sdcCustomCalendarJson: custom.text || '',
    sdcAdvanceMinutes: advanceOf(input.sdcAdvanceMinutes),
    // The new export never carries an active executable `rules` array.
  };
}

export function importStructureSettingsText(text, previous = {}) {
  if (typeof text !== 'string') return { ok: false, error: '导入内容必须是 JSON 文本' };
  if (text.length > MAX_STRUCTURE_SETTINGS_TEXT) {
    return { ok: false, error: `配置 JSON 过长（最多 ${MAX_STRUCTURE_SETTINGS_TEXT} 字符）` };
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { return { ok: false, error: `JSON 解析失败：${error.message}` }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '配置文件必须是 JSON 对象' };
  }
  if (hasForbiddenKey(parsed)) return { ok: false, error: '配置文件包含不允许的属性名' };

  try {
    const previousFeatures = previous && typeof previous === 'object' ? previous : {};
    // 旧设置/旧导出缺少新字段时按“关闭 + 默认标题关键词”处理，且不覆盖上次有效值。
    const previousValid = readFeatureSettings(previousFeatures);
    const previousAdvance = safePreviousAdvance(previousValid.sdcAdvanceMinutes);
    const previousProfiles = readStructureProfiles(previousFeatures);

    // 直接粘贴一份自定义历法 JSON（months 等）也应可用。
    if (hasAnyKey(parsed, CALENDAR_KEYS)) {
      const calendar = parseCustomCalendarConfig(parsed);
      if (!calendar.ok) throw new Error(`自定义历法无效：${calendar.error}`);
      const directAdvance = parsed.advanceMinutes == null
        ? previousAdvance
        : advanceOf(parsed.advanceMinutes, previousAdvance, { strictType: true });
      const normalizedPreviousProfiles = previousProfiles.profiles.map(item => {
        const result = editableProfileFor110(item, previousValid);
        return result.ok ? result.profile : item;
      });
      return {
        ok: true,
        settings: {
          structureProfilesVersion: previousProfiles.version,
          structureProfiles: normalizedPreviousProfiles,
          ...(previousFeatures.profileFeatures ? { profileFeatures: previousFeatures.profileFeatures } : {}),
          structureProfileId: normalizedPreviousProfiles.some(profile => profile.id === previousProfiles.activeProfileId)
            ? previousProfiles.activeProfileId
            : (normalizedPreviousProfiles[0]?.id || LEGACY_PROFILE_ID),
          [STRUCTURE_PROFILES_MIGRATION_KEY]: STRUCTURE_PROFILES_MIGRATION_VERSION,
          ...importedLegacyRulesFields(previousFeatures, parsed),
          removeLeakedReasoning: previousValid.removeLeakedReasoning,
          repairSdcBoundary: previousValid.repairSdcBoundary,
          repairDetailsOrder: previousValid.repairDetailsOrder,
          detailsMonologueKeyword: previousValid.detailsMonologueKeyword,
          detailsChoicesKeyword: previousValid.detailsChoicesKeyword,
          sdcCalendarSource: 'custom',
          sdcCustomCalendarJson: text.trim(),
          sdcAdvanceMinutes: directAdvance,
        },
      };
    }

    // 设置包装对象：格式/版本/字段类型全部先校验，再返回单个原子结果。
    if (parsed.format != null) {
      if (typeof parsed.format !== 'string' || parsed.format !== STRUCTURE_SETTINGS_FORMAT) {
        return { ok: false, error: '未知配置文件格式' };
      }
    }
    if (parsed.version != null) {
      if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version !== STRUCTURE_SETTINGS_VERSION) {
        return { ok: false, error: `不支持的配置版本：${String(parsed.version)}` };
      }
    }
    if (!hasAnyKey(parsed, [
      'removeLeakedReasoning', 'repairSdcBoundary', 'repairDetailsOrder',
      'detailsMonologueKeyword', 'detailsChoicesKeyword',
      'sdcCalendarSource', 'sdcCustomCalendarJson', 'sdcAdvanceMinutes',
      'structureProfiles', 'structureProfileId', 'structureProfilesVersion',
      'legacyRulesBackup',
    ])) {
      return { ok: false, error: '配置为空或缺少可导入的结构清理/历法/折叠块字段' };
    }
    for (const key of ['removeLeakedReasoning', 'repairSdcBoundary', 'repairDetailsOrder']) {
      if (parsed[key] != null && typeof parsed[key] !== 'boolean') {
        return { ok: false, error: `${key} 必须是布尔值` };
      }
    }
    for (const key of ['detailsMonologueKeyword', 'detailsChoicesKeyword']) {
      if (parsed[key] != null && typeof parsed[key] !== 'string') {
        return { ok: false, error: `${key} 必须是字符串` };
      }
    }

    const source = parsed.sdcCalendarSource != null
      ? sourceOf(parsed.sdcCalendarSource)
      : safePreviousSource(previousValid.sdcCalendarSource);
    let custom;
    if (Object.prototype.hasOwnProperty.call(parsed, 'sdcCustomCalendarJson')) {
      custom = customOf(parsed.sdcCustomCalendarJson);
    } else if (source === 'custom') {
      custom = customOf(previousValid.sdcCustomCalendarJson);
    } else {
      custom = { text: customTextFromPrevious(previousValid), calendar: null };
    }
    if (source === 'custom' && !custom.calendar) throw new Error('选择自定义历法时必须提供有效 JSON');
    const advance = advanceOf(parsed.sdcAdvanceMinutes, previousAdvance, { strictType: true });

    const detailsMonologueKeyword = keywordOf(
      parsed.detailsMonologueKeyword,
      previousValid.detailsMonologueKeyword,
      '“内心独白”标题关键词',
    );
    const detailsChoicesKeyword = keywordOf(
      parsed.detailsChoicesKeyword,
      previousValid.detailsChoicesKeyword,
      '“你的选择是”标题关键词',
    );
    validateKeywordPair(detailsMonologueKeyword, detailsChoicesKeyword);
    const profileFields = parseImportedProfiles(parsed, previousProfiles, {
      ...previousFeatures,
      detailsMonologueKeyword,
      detailsChoicesKeyword,
    });
    const backupFields = importedLegacyRulesFields(previousFeatures, parsed);
    const flags = profileFlags(previousValid);
    for (const key of Object.keys(flags)) flags[key] = parsed[key] ?? flags[key];
    if (Object.hasOwn(parsed, 'profileFeatures')) {
      if (!Array.isArray(parsed.profileFeatures) || parsed.profileFeatures.length !== profileFields.structureProfiles.length ||
          parsed.profileFeatures.some(item => typeof item?.id !== 'string')) {
        throw new Error('档案开关与档案列表不匹配');
      }
      profileFields.profileFeatures = Object.fromEntries(parsed.profileFeatures.map(item => [item.id, item]));
      syncProfileFeatures(profileFields, { strict: true });
    } else if (previousFeatures.profileFeatures || parsed.structureProfiles) {
      if (!parsed.structureProfiles) {
        profileFields.profileFeatures = { ...previousFeatures.profileFeatures, [profileFields.structureProfileId]: flags };
      }
      syncProfileFeatures(profileFields, { initial: flags });
    }

    return {
      ok: true,
      settings: {
        ...profileFields,
        [STRUCTURE_PROFILES_MIGRATION_KEY]: STRUCTURE_PROFILES_MIGRATION_VERSION,
        ...backupFields,
        ...flags,
        ...profileFields.profileFeatures?.[profileFields.structureProfileId],
        detailsMonologueKeyword,
        detailsChoicesKeyword,
        sdcCalendarSource: source,
        sdcCustomCalendarJson: custom.text,
        sdcAdvanceMinutes: advance,
      },
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
