import { chatIdentity, getFreshContext } from './host-context.js';
import { readFeatureSettings } from './feature-settings.js';

export const BINDING_KEY = 'qingjianProfileId';
const keys = ['removeLeakedReasoning', 'repairSdcBoundary', 'repairDetailsOrder'];
const record = value => value && typeof value === 'object' && !Array.isArray(value);

export function profileFlags(settings) {
  const { removeLeakedReasoning, repairSdcBoundary, repairDetailsOrder } = readFeatureSettings(settings);
  return { removeLeakedReasoning, repairSdcBoundary, repairDetailsOrder };
}

// The legacy top-level switches mirror the default. Never serialize chat identities
// into account settings or include chat metadata in a profile export.
export function syncProfileFeatures(settings, {
  initial = settings, strict = false, profiles = settings.structureProfiles,
} = {}) {
  const old = settings.profileFeatures;
  if (strict && (!record(old) || Object.keys(old).length !== profiles.length)) {
    throw new Error('档案开关与档案列表不匹配');
  }
  const next = Object.fromEntries(profiles.map(({ id }) => {
    const flags = record(old) && Object.hasOwn(old, id) ? old[id] : null;
    const valid = record(flags) && keys.every(key => typeof flags[key] === 'boolean');
    if (strict && !valid) throw new Error('每份档案都需要三个布尔开关');
    return [id, profileFlags(valid ? flags : initial)];
  }));
  const defaults = next[settings.structureProfileId];
  const changed = !record(old) || Object.keys(old).length !== profiles.length ||
    profiles.some(({ id }) => !Object.hasOwn(old, id) || keys.some(key => old[id]?.[key] !== next[id][key])) ||
    keys.some(key => settings[key] !== defaults[key]);
  settings.profileFeatures = next;
  Object.assign(settings, defaults);
  return changed;
}

export function chatBinding(settings, ctx = getFreshContext()) {
  const chatId = chatIdentity(ctx);
  const metadata = ctx?.chatMetadata;
  const open = typeof chatId === 'string' ? !!chatId.trim() : Number.isFinite(chatId);
  const available = open && record(metadata) && typeof ctx.saveMetadata === 'function';
  const saved = available && Object.hasOwn(metadata, BINDING_KEY) ? metadata[BINDING_KEY] : undefined;
  const bound = typeof saved === 'string' && Object.hasOwn(settings.profileFeatures || {}, saved);
  return { chatId, metadata, open, available, bound, stale: saved !== undefined && !bound,
    id: bound ? saved : settings.structureProfileId };
}

export function effectiveSettings(settings, ctx = getFreshContext()) {
  const { id } = chatBinding(settings, ctx);
  if (!Object.hasOwn(settings.profileFeatures || {}, id)) return settings;
  return { ...settings, structureProfileId: id, ...settings.profileFeatures[id] };
}

export function setProfileFlags(settings, id, values) {
  if (!Object.hasOwn(settings.profileFeatures || {}, id)) return;
  const flags = profileFlags(values);
  settings.profileFeatures[id] = flags;
  if (id === settings.structureProfileId) Object.assign(settings, flags);
}

export async function saveBinding(settings, expected, id, ctx = getFreshContext()) {
  const { available, metadata, chatId } = chatBinding(settings, ctx);
  if (!available || metadata !== expected.metadata || chatId !== expected.chatId ||
      (id !== null && !Object.hasOwn(settings.profileFeatures || {}, id))) {
    throw new Error('聊天或档案已切换，请重新选择。');
  }
  const old = metadata[BINDING_KEY];
  if (id === null) delete metadata[BINDING_KEY];
  else metadata[BINDING_KEY] = id;
  try {
    const result = await ctx.saveMetadata();
    if (result === false || result?.ok === false || result?.success === false) throw new Error();
  } catch {
    if (metadata[BINDING_KEY] === (id ?? undefined)) {
      if (old === undefined) delete metadata[BINDING_KEY];
      else metadata[BINDING_KEY] = old;
    }
    throw new Error('酒馆未能保存聊天绑定，请重试。');
  }
}
