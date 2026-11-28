// 새 견적 요청 → 사장님 알림 테스트. Firebase 없이 가짜 저장소·발송으로 확인한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequestNotice, handleRequestCreated, requestNoticeText, RetryLater, FRESH_MS, LEASE_MS, MAX_TRIES } from '../lib/requestNotice.js';
import { NotifyError } from '../lib/notify.js';

const NOW = 1_800_000_000_000;
const ts = (ms) => ({ toMillis: () => ms });
const request = { shopId: 'shop1', status: 'new', createdAt: ts(NOW - 5000), customer: { name: '김고객', phone: '010-9999-8888', region: '부산 수영구' }, answers: { date: '2026-11-21' } };
const PUSH = 'shops/shop1/private/push';

/** 가짜 Firestore + FCM. results: 발송 결과 배열을 차례로 (없으면 전부 성공). 'throw' 면 발송 자체가 실패 */
function fake(docs, ...results) {
  const log = { sent: [], removed: [] };
  const deps = {
    now: NOW,
    getDoc: async (p) => docs[p] ?? null,
    claim: async (p, decide) => {
      const request = docs[p] ?? null;
      const d = decide(request);
      if (d.go) docs[p] = { ...request, notify: d.notify };
      return { ...d, request };
    },
    setNotify: async (p, notify) => { docs[p] = { ...docs[p], notify }; },
    send: async (m) => {
      log.sent.push(m);
      const r = results.shift();
      if (r === 'throw') throw new Error('network');
      return r || m.tokens.map(() => ({ ok: true }));
    },
    removeTokens: async (p, t) => { log.removed.push([p, t]); },
  };
  return { log, deps, docs };
}
const transient = (n) => Array.from({ length: n }, () => ({ ok: false, badToken: false }));

test('알림 문구에 고객 이름·연락처가 없고, 지역·희망일만 있다', () => {
  const t = requestNoticeText(request);
  assert.equal(t.title, '새 견적 요청이 왔어요');
  assert.match(t.body, /부산 수영구 · 희망일 11\/21/);
  assert.doesNotMatch(JSON.stringify(t), /김고객|9999/);
  assert.match(requestNoticeText({ ...request, test: true }).title, /^\[테스트\]/);
  assert.equal(requestNoticeText({}).body, '눌러서 견적 보내기');
});

test('① 트리거: 새 요청 → 1번 보내고 notify.status=sent 로 기록', async () => {
  const f = fake({ 'requests/r1': request, [PUSH]: { tokens: ['t1', 't2'] } });
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: true });
  assert.equal(f.log.sent.length, 1);
  assert.deepEqual(f.log.sent[0].tokens, ['t1', 't2']);
  const d = f.log.sent[0].data; // sw.js 가 읽는 형식
  assert.deepEqual(Object.keys(d).sort(), ['body', 'kind', 'link', 'requestId', 'title']);
  assert.match(d.link, /owner\.html#req=r1$/);
  assert.equal(d.kind, 'request');
  assert.doesNotMatch(JSON.stringify(d), /김고객|9999/);
  assert.deepEqual(f.docs['requests/r1'].notify, { status: 'sent', tries: 1, at: NOW });
});

test('② FCM 일시 오류 → failed 기록 후 throw(재시도) → 다음 실행에서 sent', async () => {
  const f = fake({ 'requests/r1': request, [PUSH]: { tokens: ['t1', 't2'] } }, transient(2));
  await assert.rejects(handleRequestCreated('r1', f.deps), RetryLater);
  assert.equal(f.docs['requests/r1'].notify.status, 'failed');
  assert.deepEqual(f.log.removed, [], '일시 오류는 토큰을 지우지 않는다');
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: true });
  assert.deepEqual(f.docs['requests/r1'].notify, { status: 'sent', tries: 2, at: NOW });
  // 발송 서버에 아예 닿지 못한 경우도 일시 오류
  const g = fake({ 'requests/r1': request, [PUSH]: { tokens: ['t1'] } }, 'throw');
  await assert.rejects(handleRequestCreated('r1', g.deps), RetryLater);
  assert.equal(g.docs['requests/r1'].notify.status, 'failed');
});

test('③ 같은 요청으로 여러 번 실행 (트리거 2번 · 트리거+HTTP) → 발송 1번', async () => {
  const f = fake({ 'requests/r1': request, [PUSH]: { tokens: ['t1'] } });
  await handleRequestCreated('r1', f.deps);
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: false, reason: 'already' });
  assert.deepEqual(await handleRequestNotice({ requestId: 'r1' }, f.deps), { sent: false, reason: 'already' });
  assert.equal(f.log.sent.length, 1);
  // 예전 방식(notifiedAt)으로 이미 보낸 요청은 sent 로 본다
  const old = fake({ 'requests/r1': { ...request, notifiedAt: ts(NOW) }, [PUSH]: { tokens: ['t1'] } });
  assert.deepEqual(await handleRequestCreated('r1', old.deps), { sent: false, reason: 'already' });
  assert.equal(old.log.sent.length, 0);
});

test('③ 다른 실행이 보내는 중(5분 안)이면 보내지 않고, 트리거는 나중에 다시 확인 / 5분 지나면 다시 잡는다', async () => {
  const busy = { ...request, notify: { status: 'sending', tries: 1, at: ts(NOW - 1000) } };
  const f = fake({ 'requests/r1': busy, [PUSH]: { tokens: ['t1'] } });
  await assert.rejects(handleRequestCreated('r1', f.deps), (e) => e instanceof RetryLater && e.reason === 'in_progress');
  assert.deepEqual(await handleRequestNotice({ requestId: 'r1' }, f.deps), { sent: false, reason: 'in_progress' });
  assert.equal(f.log.sent.length, 0);
  const stuck = fake({ 'requests/r1': { ...busy, notify: { status: 'sending', tries: 1, at: ts(NOW - LEASE_MS - 1) } }, [PUSH]: { tokens: ['t1'] } });
  assert.deepEqual(await handleRequestCreated('r1', stuck.deps), { sent: true });
  assert.equal(stuck.docs['requests/r1'].notify.tries, 2);
});

test('④ 전화 대신 입력(phone)·샘플(sample) 요청은 건너뛴다, 고객 화면 테스트 요청은 [테스트]로 보낸다', async () => {
  for (const source of ['phone', 'sample']) {
    const f = fake({ 'requests/r1': { ...request, test: source === 'sample', source }, [PUSH]: { tokens: ['t1'] } });
    assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: false, reason: 'skipped' }, source);
    assert.equal(f.log.sent.length, 0);
    assert.equal(f.docs['requests/r1'].notify, undefined);
  }
  const t = fake({ 'requests/r1': { ...request, test: true }, [PUSH]: { tokens: ['t1'] } });
  assert.deepEqual(await handleRequestCreated('r1', t.deps), { sent: true });
  assert.match(t.log.sent[0].data.title, /^\[테스트\]/);
});

test(`⑤ ${MAX_TRIES}번째 시도도 실패하면 throw 하지 않고 failed 로 끝, 그 뒤로는 시도하지 않는다`, async () => {
  const f = fake({ 'requests/r1': { ...request, notify: { status: 'failed', tries: MAX_TRIES - 1, at: ts(NOW - 60000) } }, [PUSH]: { tokens: ['t1'] } }, transient(1));
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: false, reason: 'failed', retry: false });
  assert.deepEqual(f.docs['requests/r1'].notify, { status: 'failed', tries: MAX_TRIES, at: NOW });
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: false, reason: 'gave_up' });
  assert.equal(f.log.sent.length, 1);
});

test('알림을 안 켠 사장님 → no_token 기록·재시도 없음, 못 쓰는 토큰은 지운다', async () => {
  const none = fake({ 'requests/r1': request });
  assert.deepEqual(await handleRequestCreated('r1', none.deps), { sent: false, reason: 'no_token' });
  assert.equal(none.docs['requests/r1'].notify.status, 'no_token');
  const bad = fake({ 'requests/r1': request, [PUSH]: { tokens: ['old', 'ok'] } }, [{ ok: false, badToken: true }, { ok: true }]);
  assert.deepEqual(await handleRequestCreated('r1', bad.deps), { sent: true });
  assert.deepEqual(bad.log.removed, [[PUSH, ['old']]]);
  const allBad = fake({ 'requests/r1': request, [PUSH]: { tokens: ['old'] } }, [{ ok: false, badToken: true }]);
  assert.deepEqual(await handleRequestCreated('r1', allBad.deps), { sent: false, reason: 'no_token' }, '토큰 오류는 재시도하지 않는다');
  assert.deepEqual(allBad.log.removed, [[PUSH, ['old']]]);
});

test('신선도: HTTP 는 10분, 트리거는 24시간 (재시도가 늦게 와도 보낸다)', async () => {
  const late = { ...request, createdAt: ts(NOW - FRESH_MS.http - 1) };
  const f = fake({ 'requests/r1': late, [PUSH]: { tokens: ['t1'] } });
  await assert.rejects(handleRequestNotice({ requestId: 'r1' }, f.deps), (e) => e instanceof NotifyError && e.reason === 'stale');
  assert.deepEqual(await handleRequestCreated('r1', f.deps), { sent: true });
  const old = fake({ 'requests/r1': { ...request, createdAt: ts(NOW - FRESH_MS.trigger - 1) }, [PUSH]: { tokens: ['t1'] } });
  assert.deepEqual(await handleRequestCreated('r1', old.deps), { sent: false, reason: 'stale' });
  // 사장님이 이미 답한 요청은 트리거도 건너뛴다
  const answered = fake({ 'requests/r1': { ...request, status: 'sent' }, [PUSH]: { tokens: ['t1'] } });
  assert.deepEqual(await handleRequestCreated('r1', answered.deps), { sent: false, reason: 'not_new' });
});

test('HTTP: 없는 요청·이미 답한 요청·오래된 요청·이상한 ID 는 거절 (가짜 알림 방지)', async () => {
  const f = fake({
    'requests/sent': { ...request, status: 'sent' },
    'requests/old': { ...request, createdAt: ts(NOW - FRESH_MS.http - 1) },
  });
  for (const [id, reason] of [['nope', 'not_found'], ['sent', 'not_found'], ['old', 'stale'], ['a/b', 'bad_request'], ['', 'bad_request']]) {
    await assert.rejects(handleRequestNotice({ requestId: id }, f.deps), (e) => e instanceof NotifyError && e.reason === reason, id);
  }
  assert.equal(f.log.sent.length, 0);
});
