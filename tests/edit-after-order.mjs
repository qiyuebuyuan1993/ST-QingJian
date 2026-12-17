import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { validateStructureProfile } from '../core/structure-profiles.js';

globalThis.document = new EventTarget();
globalThis.window = globalThis;
let ctx, controller, row, preview, saved, screen;
globalThis.SillyTavern = { getContext: () => ctx };
const { BackendController } = await import('../core/backend-controller.js');
document.addEventListener('responseLinter.confirmationRequired', event => { preview = event.detail; });

const main = '<content>推敲改过的正文</content>';
const first = '<details><summary>手记</summary>出门</details>';
const second = '<status>晴</status>';
const original = main + first + second, sorted = main + second + first;
const tag = '<image>sky, clouds</image>';
const { profile } = validateStructureProfile({ id: 'demo', name: '排序',
  layout: '<content></content><status></status><details><summary></summary></details>' });
const settings = { enabled: true, autoFix: false, defaultAutoFixAction: 'apply',
  repairDetailsOrder: true, structureProfileId: profile.id, structureProfiles: [profile] };
const visible = message => message.extra?.display_text || message.mes;
const other = { extra: { display_text: '另一候选的译文', receipt: 2 } };

beforeEach(() => {
  delete globalThis.qqj_v3_public_bridge_v1;
  row = { mes: original, swipes: [original, '另一候选'], swipe_id: 0,
    extra: { keep: 1 }, swipe_info: [{ extra: { receipt: 1 } }, structuredClone(other)] };
  preview = null;
  saved = [];
  ctx = { chat: [row], chatId: 'fixture', eventSource: new EventEmitter(),
    eventTypes: { MESSAGE_EDITED: 'edited', MESSAGE_UPDATED: 'updated', MESSAGE_SWIPED: 'swiped', CHAT_CHANGED: 'chat' },
    updateMessageBlock(index, message) { assert.equal(message, ctx.chat[index]); screen = visible(message); },
    async saveChat() { saved.push(JSON.stringify(row)); } };
  controller = new BackendController('fixture');
  controller.initialize(settings);
});

function confirm(yes = true) { return controller.confirmFix('0', yes, preview.token); }

for (const writeScope of ['source', 'auto']) {
  test(writeScope + ' sorts the edited source, then native text and eventless TAG writes remain visible', async () => {
    controller.updateSettings({ ...settings, writeScope, defaultAutoFixAction: 'preview' });
    row.extra.display_text = row.swipe_info[0].extra.display_text = original;
    assert.ok((await controller.triggerManualFix('0')).metadata.requiresConfirmation);
    assert.equal(preview.newContent, sorted);
    assert.ok((await confirm()).success);
    assert.equal(screen, sorted);
    assert.equal(row.swipes[0], sorted);
    assert.deepEqual(row.extra, { keep: 1 });
    assert.deepEqual(row.swipe_info, [{ extra: { receipt: 1 } }, other]);
    row.mes = row.swipes[0] = sorted.replace('推敲', '酒馆');
    ctx.eventSource.emit('edited', 0);
    assert.equal(visible(row), row.mes);
    row.mes += tag;
    ctx.updateMessageBlock(0, row);
    assert.equal(screen, sorted.replace('推敲', '酒馆') + tag);
    assert.equal(controller.canUndoFix('0'), false);
    assert.equal(saved.length, 1);
  });
}

test('legacy display permission previews only, even if the old action was direct', async () => {
  controller.updateSettings({ ...settings, writeScope: 'display' });
  assert.ok((await controller.triggerManualFix('0')).metadata.requiresConfirmation);
  assert.equal(preview.target.mode, 'source');
  assert.equal(row.mes, original);
  assert.equal(saved.length, 0);
  assert.ok((await confirm()).success);
  assert.deepEqual(row.swipes, [sorted, '另一候选']);
  assert.equal(row.mes, sorted);
  assert.deepEqual(row.extra, { keep: 1 });
});

test('a late host replacement with display-only permission previews rather than writing', async () => {
  ctx.extensionSettings = { fixture: { ...settings, writeScope: 'display' } };
  assert.ok((await controller.triggerManualFix('0')).metadata.requiresConfirmation);
  assert.equal(row.mes, original);
  assert.equal(saved.length, 0);
  await confirm(false);
});

test('with Knots running, a confirmed source edit still survives reloading and switching swipes', async () => {
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }), getStudioRewriteBlocker: () => '' };
  assert.ok((await controller.triggerManualFix('0')).success);
  assert.equal(screen, sorted);
  for (const event of ['chat', 'swiped']) {
    row = JSON.parse(saved[0]);
    ctx.chat = [row];
    ctx.eventSource.emit(event, 0);
    assert.equal(visible(row), sorted);
    row.mes = row.swipes[0] = sorted + tag;
    assert.equal(visible(row), sorted + tag);
    assert.deepEqual(row.extra, { keep: 1 });
    assert.deepEqual(row.swipe_info[1], other);
  }
  assert.equal(saved.length, 1);
});

test('a replacement translation is not claimed or discarded, including after a clone', async () => {
  assert.ok((await controller.triggerManualFix('0')).success);
  for (const copy of [false, true]) {
    if (copy) row.extra = JSON.parse(saved[0]).extra;
    row.extra.display_text = '第三方译文';
    row.mes = original + tag;
    ctx.eventSource.emit('edited', 0);
    assert.deepEqual(row.extra, { keep: 1, display_text: '第三方译文' });
    assert.equal(controller.canUndoFix('0'), false);
  }
});

test('a save-before-notify TAG writer can clone extra without leaving a stale screen on reload', async () => {
  assert.ok((await controller.triggerManualFix('0')).success);
  row.extra = { ...row.extra, external: { slot: 0 } };
  row.mes = row.swipes[0] = sorted + '<bbi_image>clouds</bbi_image>';
  const archived = JSON.stringify(row);
  let paints = 0;
  ctx.updateMessageBlock = (_, message) => { paints++; screen = visible(message); };
  ctx.eventSource.emit('edited', { message_id: '0' });
  assert.equal(paints, 0, 'host will render the edit');
  ctx.updateMessageBlock(0, row);
  ctx.eventSource.emit('updated', 0);
  assert.equal(screen, row.mes);
  for (const [event, payload] of [['updated', { index: 0 }], ['swiped', '0'], ['chat', 'fixture']]) {
    row = JSON.parse(archived);
    ctx.chat = [row];
    screen = visible(row);
    assert.equal(screen, sorted + '<bbi_image>clouds</bbi_image>');
    paints = 0;
    ctx.eventSource.emit(event, payload);
    ctx.eventSource.emit(event, payload);
    assert.equal(paints, 0, 'no corrective repaint after an external edit');
    assert.equal(screen, row.mes);
    assert.deepEqual(row.extra, { keep: 1, external: { slot: 0 } });
    assert.equal(saved.length, 1, 'the extension never replays the external save');
  }
});

test('normalizing CRLF and outer whitespace is only for duplicate detection', async () => {
  row.mes = row.swipes[0] = '  ' + main + '\r\n' + first + second + '\r\n';
  row.extra.display_text = row.swipe_info[0].extra.display_text = main + '\n' + first + second;
  assert.ok((await controller.triggerManualFix('0')).success);
  assert.equal(row.mes, '  ' + main + '\r\n' + second + first + '\r\n');
  assert.deepEqual(row.extra, { keep: 1 });
  assert.deepEqual(row.swipe_info, [{ extra: { receipt: 1 } }, other]);
});

test('a selected swipe that already mirrors the new body cannot hide a later edit', async () => {
  row.swipe_info[0].extra.display_text = sorted;
  assert.ok((await controller.triggerManualFix('0')).success);
  assert.equal(row.mes, sorted);
  assert.deepEqual(row.swipe_info, [{ extra: { receipt: 1 } }, other]);
});

test('a failed undo to a mirrored old display leaves the source write intact', async () => {
  row.extra.display_text = original;
  assert.ok((await controller.triggerManualFix('0')).success);
  ctx.saveChat = async () => false;
  assert.equal((await controller.undoFix('0')).success, false);
  assert.equal(row.mes, sorted);
  assert.deepEqual(row.extra, { keep: 1 });
  assert.equal(controller.canUndoFix('0'), true);
});

test('a shared selected extra object is cleared and restored only once', async () => {
  row.swipe_info[0].extra = row.extra;
  row.extra.display_text = original;
  assert.ok((await controller.triggerManualFix('0')).success);
  assert.equal(screen, sorted);
  assert.ok((await controller.undoFix('0')).success);
  assert.equal(row.extra, row.swipe_info[0].extra);
  assert.deepEqual(row.extra, { keep: 1, display_text: original });
});

test('legacy display recovery always previews the current source and supports cancel, undo and retry', async () => {
  row.extra.display_text = row.swipe_info[0].extra.display_text = sorted;
  row.mes = row.swipes[0] = sorted + tag;
  const before = structuredClone(row);
  controller.updateSettings({ enabled: true, writeScope: 'source', defaultAutoFixAction: 'apply' });
  for (const apply of [false, true]) {
    assert.ok((await controller.previewSourceDisplay()).metadata.requiresConfirmation);
    assert.equal(preview.originalContent, sorted);
    assert.equal(preview.newContent, sorted + tag);
    assert.equal(preview.target.mode, 'restore');
    assert.equal(saved.length, 0);
    assert.deepEqual(row, before);
    assert.equal((await confirm(apply)).success, apply);
  }
  assert.equal(screen, before.mes);
  assert.deepEqual(row.swipes, before.swipes);
  assert.deepEqual(row.swipe_info, [{ extra: { receipt: 1 } }, other]);
  assert.equal((await controller.previewSourceDisplay()).success, false);
  assert.equal((await controller.undoFix('0')).success, true);
  assert.deepEqual(row, before);
  assert.equal(saved.length, 2);
});

test('legacy display can be released even when it still equals the source', async () => {
  row.extra.display_text = row.mes;
  await controller.previewSourceDisplay();
  assert.ok((await confirm()).success);
  row.mes += tag;
  assert.equal(visible(row), row.mes);
});

test('release never overwrites newer edits or a changed candidate display during preview', async () => {
  row.extra.display_text = sorted;
  await controller.previewSourceDisplay();
  row.mes += tag;
  assert.equal((await confirm()).success, false);
  await controller.previewSourceDisplay();
  row.swipe_info[0].extra.display_text = '新译文';
  assert.equal((await confirm()).success, false);
  assert.equal(row.extra.display_text, sorted);
  assert.equal(row.swipe_info[0].extra.display_text, '新译文');
  assert.equal(saved.length, 0);
});

test('source repair never promotes a stale display over edited text and TAGs', async () => {
  row.extra.display_text = original;
  row.mes = row.swipes[0] = original.replace('推敲', '更新') + tag;
  row.swipe_info[0].extra.display_text = '独立的候选译文';
  assert.ok((await controller.triggerManualFix('0')).metadata.requiresConfirmation);
  assert.equal(preview.originalContent, row.mes);
  assert.ok((await confirm()).success);
  assert.equal(row.mes, sorted.replace('推敲', '更新') + tag);
  assert.equal(screen, row.mes);
  assert.equal(row.swipe_info[0].extra.display_text, '独立的候选译文');
});

test('a failed restore rolls both copies back, preserving a new third-party write', async () => {
  row.extra.display_text = row.swipe_info[0].extra.display_text = sorted;
  ctx.saveChat = async () => { row.extra.receipt = 3; return false; };
  await controller.previewSourceDisplay();
  assert.equal((await confirm()).success, false);
  assert.equal(visible(row), sorted);
  assert.equal(row.swipe_info[0].extra.display_text, sorted);
  assert.equal(row.extra.receipt, 3);
  ctx.saveChat = async () => { row.mes += tag; return false; };
  await controller.previewSourceDisplay();
  assert.equal((await confirm()).success, false);
  assert.equal(visible(row), original + tag);
});

test('source editing without event hooks preserves edits in the ST fallback renderer', async () => {
  delete ctx.eventSource;
  assert.equal((await controller.triggerManualFix('0')).success, true);
  assert.equal(visible(row), sorted);
  row.mes = original + tag;
  assert.equal(visible(row), row.mes);
});
