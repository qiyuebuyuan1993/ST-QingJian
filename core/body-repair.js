// The peer can inspect a frame, never supply a replacement body. A commit
// pins one final snapshot, the saved profile and the live rewrite ticket.
import { captureMessageTarget, chatIdentity, getFreshContext, isAutoRepairReady,
  isCurrentMessageTarget, memoryActive, sameMessageState, snapshotMessage } from './host-context.js';
import { directRepair } from './incoming-repair.js';
import { readFeatureSettings } from './feature-settings.js';
import { readStructureProfiles } from './structure-profiles.js';
import { bodyEdits, insertBodyTags } from './body-boundaries.js';
import { sameDisplay, withoutDisplay } from './display-text.js';
import { currentProvider, noteBoundarySave, rewriteJob } from './tuiqiao.js';
import { waitForMemory } from './memory-wait.js';
import { messageModifier } from './message-modifier.js';

const key = Symbol.for('st.qingjian.body-repair.v1');
let readSettings;
const cancelled = new WeakSet();

export function cancelBodyRepair(ctx, index) {
  const job = rewriteJob(ctx, index);
  if (job?.done) cancelled.add(job.done);
}

function configuration() {
  const settings = readSettings?.();
  if (!messageModifier.isEnabled || !directRepair(settings) || messageModifier.pendingModifications.size) return null;
  const features = readFeatureSettings(settings);
  if (!features.repairSdcBoundary) return null;
  const { activeProfile: profile } = readStructureProfiles(settings);
  if (!profile.layout || profile.id !== settings.structureProfileId ||
      settings.structureProfiles.filter(item => item?.id === profile.id).length !== 1) return null;
  return { profile, signature: JSON.stringify([profile, features]) };
}

function ready(ctx, message) {
  const stream = ctx.streamingProcessor;
  return isAutoRepairReady(ctx, message) && !stream?.isStopped && !stream?.abortController?.signal?.aborted;
}

// TT exposes a detached tail. Check only the last row, after releasing the
// write lease. Other hosts use their save acknowledgement and live reread.
async function verifySaved(target, after) {
  const current = globalThis.__TAURITAVERN__?.api?.chat?.current;
  const history = current?.handle?.()?.history;
  if (typeof history?.tail !== 'function') return true;
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 3000); });
    const data = await Promise.race([history.tail({ limit: 1 }), timeout]);
    const row = data?.messages?.[0];
    return data?.totalCount === target.boundary.length && data.startIndex === target.index &&
      data.messages?.length === 1 && !!row && !row.is_user && !row.is_system &&
      (target.id == null || target.id === row.id) && row.mes === after.mes &&
      (row.swipe_id ?? 0) === (after.swipeId ?? 0) && (!after.hasSwipe || row.swipes?.[after.swipeId] === after.swipe);
  } finally { clearTimeout(timer); }
}

function plan({ chatId, messageIndex: index, swipeId, roundId, bodyTags, final }) {
  const ctx = getFreshContext();
  if (typeof final !== 'boolean' || !Number.isSafeInteger(index) || index < 0 ||
      !Number.isSafeInteger(swipeId) || swipeId < 0 || !Number.isSafeInteger(roundId) ||
      !Array.isArray(ctx?.chat) || index !== ctx.chat.length - 1 ||
      !String(chatId ?? '').trim() || String(chatId).trim() !== String(chatIdentity(ctx) ?? '').trim()) return null;
  const message = ctx.chat[index];
  if (!message || message.is_user || message.is_system || typeof message.mes !== 'string' ||
      (message.swipe_id ?? 0) !== swipeId || messageModifier.activeWrites.has(message) ||
      ctx.streamingProcessor?.isStopped || ctx.streamingProcessor?.abortController?.signal?.aborted) return null;
  const provider = currentProvider();
  const job = rewriteJob(ctx, index);
  if (job?.roundId !== roundId || cancelled.has(job.done)) return null;
  const config = configuration();
  if (!config) return null;
  const before = snapshotMessage(message);
  // A stream may be ahead of its swipe. A final write never may.
  if (final && (!ready(ctx, message) || (before.hasSwipe && before.swipe !== before.mes))) return null;
  if ([before.display, before.swipeDisplay].some(text => text && !sameDisplay(text, before.mes))) return null;
  const changes = bodyEdits(before.mes, config.profile, bodyTags, final);
  if (!changes) return null;
  const edits = Object.freeze(changes.map(edit => Object.freeze(edit)));
  if (!final) return Object.freeze({ edits });

  const target = captureMessageTarget(ctx, index);
  const revision = messageModifier.revision;
  const settings = readSettings;
  const newContent = insertBodyTags(before.mes, edits);
  const after = withoutDisplay(before, { otherSource: newContent, incoming: true });
  after.mes = newContent;
  if (after.hasSwipe) after.swipe = newContent;
  const sameRound = live => {
    const fresh = getFreshContext();
    return live?.roundId === roundId && live.done === job.done &&
      globalThis[key] === api && currentProvider() === provider && !cancelled.has(job.done) &&
      revision === messageModifier.revision && settings === readSettings &&
      isCurrentMessageTarget(target, fresh) && ready(fresh, message) &&
      !message.is_user && !message.is_system && configuration()?.signature === config.signature;
  };
  const valid = state => sameMessageState(message, state) && sameRound(rewriteJob(getFreshContext(), index));
  let used = false;
  async function commit() {
    if (used) return false;
    used = true;
    try {
      if (!valid(before)) return false;
      if (memoryActive()) {
        await waitForMemory({ ...target.boundary, state: before, cancel: new AbortController() });
        if (!valid(before)) return false;
      }
      const result = await messageModifier.apply({
        target, before, after, revision, messageId: String(target.id ?? index),
        originalContent: before.mes, newContent, strategy: 'sdc-content-boundary',
        bodyRepair: sameRound,
      });
      if (!result.success || !valid(after)) return false;
      if (!await verifySaved(target, after) || !valid(after)) return false;
      noteBoundarySave(message, job, before.mes, after.mes);
      return true;
    } catch { return false; }
  }
  return Object.freeze({ edits, commit });
}

const api = Object.freeze({
  apiVersion: 1,
  plan(query) {
    try { return plan(query); } catch { return null; }
  },
});

export function installBodyRepair(getSettings) {
  readSettings = getSettings;
  try { if (globalThis[key] == null) globalThis[key] = api; }
  catch { /* An unavailable optional bridge must not disable normal repairs. */ }
}
