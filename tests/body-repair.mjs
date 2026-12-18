import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { bodyEdits, insertBodyTags } from '../core/body-boundaries.js';
import { validateStructureProfile } from '../core/structure-profiles.js';
import { getMessageWriteCoordinator } from '../core/messageWriteCoordinator.js';
import { transformContent } from '../core/repair-service.js';

globalThis.window = globalThis;
globalThis.document = new EventTarget();
const { BackendController } = await import('../core/backend-controller.js');
const key = Symbol.for('st.qingjian.body-repair.v1');
const peer = Symbol.for('st.tuiqiao.job-state.v1');
const layout = '<content><inner></inner></content><status></status><details><summary></summary></details>';
const makeProfile = (extra = {}) => validateStructureProfile({ id: 'sample', name: '示例', layout, ...extra }).profile;
const profile = makeProfile();
const open = '<content>', close = '</content>', a = '甲。' + close, first = open + a;
const b = first + '乙。' + close, two = first + open + '乙。' + close;
const c = first + open + '乙。', d = a + open + '乙。' + close;
const status = '<status>天气</status>', fold = '<details><summary>行程</summary>晴</details>';
const prefix = '<版权水印>原样🌧️</版权水印>' + '\r\n';
const start = '<!-- SDC-start | date=1年夏6日 | weekday=周六 | time=20:10 -->';
const end = '<!-- SDC-end | date=1年夏6日 | weekday=周六 | time=20:35 -->';
const edits = (source, final = true, active = profile) => bodyEdits(source, active, ['content'], final);
const flush = () => new Promise(resolve => setImmediate(resolve));

test('only unambiguous boundaries are inserted at original UTF-16 offsets', () => {
  for (const [raw, expected, early = true] of [
    [a, first], [b, two], [d, two], [c, two, false], [open + '甲。', first, false],
    [prefix + a + status, prefix + first + status],
    [prefix + '<think>分析</think>\n' + a, prefix + '<think>分析</think>\n' + first],
    [a + '乙。' + close, two], [a + open + '乙。', two, false],
    [open + '甲。\r\n' + status + fold, first + '\r\n' + status + fold, false],
    ['甲。<inner>天气</inner>' + close, open + '甲。<inner>天气</inner>' + close],
    ['甲。' + close + '\n' + first, first + '\n' + first],
  ]) {
    const plan = edits(raw);
    assert.equal(insertBodyTags(raw, plan), expected);
    assert.equal(edits(expected), null);
    assert.deepEqual(edits(raw, false), early ? plan : null);
    assert.ok(plan.every((e, i) => e.tag === 'content' && (!i || e.at > plan[i - 1].at)));
  }
  assert.deepEqual(edits(prefix + a), [{ at: prefix.length, tag: 'content', closing: false }]);
});

test('explicit timing locates several paragraphs and preserves all markers', () => {
  const timed = makeProfile({ time: { mode: 'sdc' } });
  const body = start + '\n甲。\n乙。\n' + end;
  const src = prefix + body + close + status;
  assert.equal(insertBodyTags(src, edits(src, false, timed)), prefix + open + body + close + status);
  assert.equal(insertBodyTags(src, edits(src, false)), prefix + open + body + close + status);
  const tail = open + body + '\r\n' + status;
  assert.equal(insertBodyTags(tail, edits(tail, true, timed)), open + body + close + '\r\n' + status);
  for (const raw of [start + start + a, end + start + a, a + start, open + body + '裸尾', start + a + end]) {
    assert.equal(edits(raw, true, timed), null, raw);
  }
});

test('class-qualified scopes do not invent competing classes or attributes', () => {
  const tags = ['content#plot'];
  const qualified = '<content class="plot">甲。';
  assert.equal(insertBodyTags(a, bodyEdits(a, profile, tags, false)), qualified + close);
  assert.equal(insertBodyTags(qualified, bodyEdits(qualified, profile, tags, true)), qualified + close);
  assert.equal(bodyEdits(open + '甲。', profile, tags, true), null);
  for (const bad of [['story'], [], null, [...tags, 'content#other'], ['content#x" bad']]) {
    assert.equal(bodyEdits(a, profile, bad, true), null);
  }
});

test('no guesses across ambiguous or protected text, malformed tags or unmatched structures', () => {
  for (const src of [first, two, open + close, close, open, '正文', '前言\n' + a, a + '尾文',
    a + close, first + close, open + open + a, '<think>秘密' + a, '<版权水印>声明' + a,
    '<unknown>头</unknown>' + a, '<think>' + a + '</think>', '<code>' + a + '</code>',
    '<!-- ' + a + ' -->', '\x60' + a + '\x60', '~~~xml\n' + a + '\n~~~', '{{' + a + '}}',
    '<x><y></x></y>' + a, '<x>' + a, open + '甲。' + status + '尾注', open + '甲。<x>未确认</x>',
    '<content attr="x" ' + a, '<!--' + a, '<bbi_image>提示词' + a + '</bbi_image>',
    '<details><summary>标题</summary>其他</details>' + a, ' \t' + close, '甲。' + close + open + open]) {
    assert.equal(edits(src), null, src);
  }
});

class Events extends EventEmitter {
  makeFirst(n, fn) { this.off(n, fn).prependListener(n, fn); }
  makeLast(n, fn) { this.off(n, fn).on(n, fn); }
  async emit(n, ...args) { for (const fn of this.listeners(n)) await fn(...args); }
}

function fixture(t, text = a, override = {}) {
  const settings = { enabled: true, autoFix: true, defaultAutoFixAction: 'apply', repairSdcBoundary: true,
    repairDetailsOrder: true, structureProfiles: [profile], structureProfileId: profile.id, ...override };
  const bus = new Events(), writes = [], warnings = [], events = [];
  const names = 'GENERATION_STARTED GENERATION_ENDED GENERATION_STOPPED MESSAGE_RECEIVED MESSAGE_EDITED MESSAGE_UPDATED CHAT_CHANGED MESSAGE_SWIPED CHARACTER_MESSAGE_RENDERED';
  const row = { mes: text, swipe_id: 1, swipes: ['上一页', text], swipe_info: [{}, { extra: {} }], extra: {} };
  const ctx = { chatId: 'fixture', chat: [], extensionSettings: { fixture: settings }, eventSource: bus,
    eventTypes: Object.fromEntries(names.split(' ').map(k => [k, k])), updateMessageBlock() {},
    async finalizeMessageContent() {}, async saveChat() { writes.push(structuredClone(row)); } };
  const emit = bus.emit.bind(bus);
  globalThis.SillyTavern = { getContext: () => ctx };
  const controller = new BackendController('fixture');
  const endJob = Promise.withResolvers();
  const ticket = { roundId: 1, done: endJob.promise };
  let job = ticket;
  globalThis[peer] = { apiVersion: 1, probe: () => job };
  const abort = new AbortController();
  for (const name of ['fixWarning', 'messageWriteStarted', 'messageWriteFinished', 'confirmationRequired']) {
    document.addEventListener('responseLinter.' + name, e => {
      events.push(name);
      if (name === 'fixWarning') warnings.push(...e.detail.warnings);
    }, { signal: abort.signal });
  }
  bus.on('MESSAGE_UPDATED', () => events.push('updated'));
  controller.initialize(settings);
  t.after(() => {
    abort.abort(); controller.cleanup(); delete globalThis[peer]; delete globalThis.__TAURITAVERN__;
    delete globalThis.qqj_v3_public_bridge_v1;
  });
  const plan = (fields = {}) => globalThis[key].plan({ chatId: ctx.chatId, messageIndex: 0, swipeId: 1,
    roundId: 1, bodyTags: ['content'], final: true, ...fields });
  const start = async () => {
    await emit('GENERATION_STARTED', 'normal', {}, false);
    ctx.chat.push(row);
    await emit('MESSAGE_RECEIVED', 0, 'normal');
    await emit('GENERATION_ENDED', 1);
  };
  const finish = async status => { job = null; endJob.resolve(status); await flush(); };
  return { plan, ctx, row, settings, start, finish, emit, writes, warnings, events, ticket, controller };
}

test('the speculative probe is read-only and the final plan is pinned, immutable and single-use', async t => {
  const f = fixture(t);
  assert.equal(globalThis[key].apiVersion, 1);
  await f.emit('GENERATION_STARTED', 'normal', {}, false);
  f.ctx.chat.push(f.row);
  f.row.swipes[1] = '流式旧帧';
  const early = f.plan({ final: false });
  assert.deepEqual(early, { edits: [{ at: 0, tag: 'content', closing: false }] });
  assert.equal(f.plan(), null);
  assert.equal(f.row.mes, a);
  assert.equal(f.writes.length, 0);
  f.row.swipes[1] = a;
  await f.emit('MESSAGE_RECEIVED', 0, 'normal');
  await f.emit('GENERATION_ENDED', 1);
  const p = f.plan();
  assert.throws(() => { p.edits[0].at = 4; });
  assert.match((await f.controller.triggerManualFix('0')).reason, /推敲/);
  assert.equal(await p.commit(), true);
  assert.equal(await p.commit(), false);
  assert.equal(f.plan(), null);
  assert.deepEqual(f.row.swipes, ['上一页', first]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].mes, first);
  assert.deepEqual(f.events, ['messageWriteStarted', 'messageWriteFinished', 'updated']);
  assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
  await f.finish('not_written');
  assert.ok((await f.controller.undoFix('0')).success);
  assert.equal(f.row.mes, a);
});

test('inactive, mismatched or ambiguous requests do not activate the boundary writer', t => {
  const f = fixture(t);
  f.ctx.chat.push(f.row);
  for (const mismatch of [{ chatId: 'x' }, { messageIndex: 1 }, { swipeId: 0 }, { roundId: 2 },
    { bodyTags: [] }, { final: 'true' }, { bodyTags: ['wrong'] }]) assert.equal(f.plan(mismatch), null);
  for (const change of [{ enabled: false }, { autoFix: false }, { defaultAutoFixAction: 'preview' },
    { repairSdcBoundary: false }, { structureProfileId: 'missing' }, { structureProfiles: [] },
    { structureProfiles: [profile, profile] }, { structureProfiles: [makeProfile({ layout: '' })] }]) {
    f.ctx.extensionSettings.fixture = { ...f.settings, ...change };
    assert.equal(f.plan(), null);
  }
  f.ctx.extensionSettings.fixture = f.settings;
  f.row.extra.display_text = '独立译文';
  assert.equal(f.plan(), null);
  delete f.row.extra.display_text;
  f.row.swipes[1] = '尚未同步';
  assert.equal(f.plan(), null);
  f.row.swipes[1] = a;
  f.ctx.chat.push({ mes: '新消息' });
  assert.equal(f.plan(), null);
  assert.deepEqual(f.writes, []);
});

for (const receipt of ['not_written', 'saved']) for (const raw of [a, b, c, d]) {
  test(receipt + ' continues sorting just once after ' + raw, async t => {
    const f = fixture(t, raw + fold + status);
    await f.start();
    assert.equal(await f.plan().commit(), true);
    const repaired = raw === a ? first : two;
    assert.equal(f.row.mes, repaired + fold + status);
    const final = receipt === 'saved' ? repaired.replace('甲', '改写') : repaired;
    if (receipt === 'saved') f.row.mes = f.row.swipes[1] = final + fold + status;
    await f.emit('MESSAGE_UPDATED', 0);
    await f.finish(receipt);
    await f.emit('CHARACTER_MESSAGE_RENDERED', 0);
    await flush();
    assert.equal(f.row.mes, final + status + fold);
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.warnings, []);
  });
}


for (const reason of ['edit', 'swipe', 'chat', 'stop', 'settings', 'profile', 'ticket', 'provider', 'newer', 'done']) {
  test('stale commit before entering the queue is rejected after ' + reason, async t => {
    const f = fixture(t);
    await f.start();
    const plan = f.plan();
    if (reason === 'edit') await f.emit('MESSAGE_EDITED', 0);
    if (reason === 'swipe') await f.emit('MESSAGE_SWIPED', 0);
    if (reason === 'chat') await f.emit('CHAT_CHANGED');
    if (reason === 'stop') await f.emit('GENERATION_STOPPED');
    if (reason === 'settings') f.settings.autoFix = false;
    if (reason === 'profile') f.settings.structureProfiles = [makeProfile({ revision: 2 })];
    if (reason === 'ticket') globalThis[peer].probe = () => ({ roundId: 1, done: Promise.resolve('unknown') });
    if (reason === 'provider') globalThis[peer] = { ...globalThis[peer] };
    if (reason === 'newer') f.row.mes = f.row.swipes[1] = '手改';
    if (reason === 'done') await f.finish('cancelled');
    assert.equal(await plan.commit(), false);
    assert.deepEqual(f.writes, []);
  });
}

test('settings changes during rendering roll back the unsaved insertion', async t => {
  const f = fixture(t);
  await f.start();
  f.ctx.updateMessageBlock = () => { f.settings.repairSdcBoundary = false; };
  assert.equal(await f.plan().commit(), false);
  assert.equal(f.row.mes, a);
  assert.equal(f.row.swipes[1], a);
  assert.equal(f.writes.length, 0);
});

test('an explicit failure restores text, mirrored display and active swipe without a second save', async t => {
  const f = fixture(t);
  f.row.extra.display_text = f.row.swipe_info[1].extra.display_text = a;
  await f.start();
  let saves = 0;
  f.ctx.saveChat = async () => { saves++; return false; };
  assert.equal(await f.plan().commit(), false);
  await f.finish('not_written');
  assert.equal(saves, 1);
  assert.deepEqual(f.row.swipes, ['上一页', a]);
  assert.equal(f.row.mes, a);
  assert.equal(f.row.extra.display_text, a);
  assert.equal(f.row.swipe_info[1].extra.display_text, a);
});

test('a pending peer or memory scan never holds the write queue', async t => {
  const f = fixture(t);
  await f.start();
  let busy = true;
  globalThis.qqj_v3_public_bridge_v1 = { getStatus: () => ({ status: 'ready' }),
    getStudioRewriteBlocker: () => busy ? 'busy' : '' };
  const committing = f.plan().commit();
  await flush();
  assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
  assert.equal(f.writes.length, 0);
  busy = false;
  assert.equal(await committing, true);
});

test('a TT save that did not persist the selected candidate is not a valid handoff', async t => {
  const f = fixture(t);
  await f.start();
  globalThis.__TAURITAVERN__ = { api: { chat: { current: { handle: () => ({ history: {
    tail: async ({ limit }) => {
      assert.equal(limit, 1);
      assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
      return { messages: [{ mes: first, swipe_id: 1, swipes: ['上一页', a] }], startIndex: 0, totalCount: 1 };
    },
  } }) } } } };
  assert.equal(await f.plan().commit(), false);
  assert.equal(f.writes.length, 1);
  await f.finish('not_written');
  assert.equal(f.writes.length, 1);
});

test('a TT readback observes the exact saved row and rechecks the candidate after releasing the lease', async t => {
  const f = fixture(t);
  await f.start();
  const inspecting = Promise.withResolvers(), release = Promise.withResolvers();
  globalThis.__TAURITAVERN__ = { api: { chat: { current: { handle: () => ({ history: {
    tail: async () => {
      inspecting.resolve();
      await release.promise;
      return { messages: f.writes, startIndex: 0, totalCount: 1 };
    },
  } }) } } } };
  const result = f.plan().commit();
  await inspecting.promise;
  assert.equal(getMessageWriteCoordinator().isOwner(f.ctx.chat, 'response-linter'), false);
  f.row.mes = f.row.swipes[1] = '改字';
  release.resolve();
  assert.equal(await result, false);
  assert.equal(f.row.mes, '改字');
  assert.equal(f.writes.length, 1);
});

test('another writer cannot make a queued plan overwrite a different body', async t => {
  const f = fixture(t);
  await f.start();
  const release = Promise.withResolvers();
  const writer = getMessageWriteCoordinator().run(f.ctx.chat, 'fixture', () => release.promise);
  const result = f.plan().commit();
  f.row.mes = f.row.swipes[1] = '正文已变' + close;
  release.resolve();
  await writer;
  assert.equal(await result, false);
  assert.equal(f.row.mes, '正文已变' + close);
  assert.deepEqual(f.writes, []);
});

for (const raw of ['<think>未闭合' + a, '<版权水印>未闭合' + a, '未标明的前言\n' + a, open + '甲。\n裸尾']) {
  test('declining an uncertain frame does not cause a fallback guess for ' + raw, async t => {
    const f = fixture(t, raw);
    await f.start();
    assert.equal(f.plan(), null);
    await f.finish('not_written');
    assert.deepEqual(f.writes, []);
    assert.equal(f.row.mes, raw);
    assert.match(f.warnings.join(' '), /分界/);
  });
}

test('a leading watermark never displaces the prose or becomes an empty body in a regular layout repair', () => {
  const active = makeProfile({ auxiliaries: ['<版权水印>'] });
  const settings = { structureProfileId: active.id, structureProfiles: [active], repairSdcBoundary: true, repairDetailsOrder: true };
  const result = transformContent(prefix + a + status, settings);
  assert.equal(result.content, prefix + open + '\n' + a + status);
  assert.equal(result.details.boundary.content, result.content);
  assert.equal(transformContent(result.content, settings).changed, false);
});

test('limits agree with the rewrite reader and never silently drop the 65th insertion', () => {
  assert.equal(edits(a.repeat(64)).length, 64);
  assert.equal(edits(a.repeat(65)), null);
  assert.equal(edits('甲'.repeat(499990) + close), null);
  assert.equal(edits('甲'.repeat(32000) + close, false)[0].at, 0);
});
