// 서버 트리거 notifyOnRequest 확인 (Functions + Firestore 에뮬레이터, FCM 은 가짜)
// 고객 화면은 에뮬레이터에서 notifyRequest(HTTP)를 부르지 않으므로(js/push.js), 알림이 기록되면 트리거가 한 것이다.
// 실행: cd tests/emulator && npm run trigger
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';

const env = await initializeTestEnvironment({
  projectId: 'demo-quote',
  firestore: { rules: readFileSync('../../firestore.rules', 'utf8'), host: '127.0.0.1', port: 8180 },
});
const admin = async (fn) => { let out; await env.withSecurityRulesDisabled(async (ctx) => { out = await fn(ctx.firestore()); }); return out; }; // 콜백 값을 돌려주지 않으므로 받아 둔다
await admin(async (db) => {
  for (const [id, tokens] of [['shopA', ['tok1']], ['shopB', null], ['shopC', ['fail']]]) {
    await setDoc(doc(db, 'shops', id), { ownerUid: id, templateId: 'move-in-cleaning', name: id, phone: '010' });
    if (tokens) await setDoc(doc(db, 'shops', id, 'private', 'push'), { tokens });
  }
});
const guest = env.unauthenticatedContext().firestore();
const make = (id, shopId, over = {}) => setDoc(doc(guest, 'requests', id), {
  shopId, templateId: 'move-in-cleaning', status: 'new', quoteId: null,
  customer: { name: '홍길동', phone: '010-1234-5678', region: '서울 송파구' }, answers: { date: '2026-12-05' }, createdAt: serverTimestamp(), ...over,
});
const notifyOf = (id) => admin(async (db) => (await getDoc(doc(db, 'requests', id))).data()?.notify);
async function waitNotify(id, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
    const n = await notifyOf(id);
    if (n && n.status !== 'sending') return n;
  }
  return notifyOf(id);
}

await make('rA', 'shopA');
await make('rB', 'shopB');
await make('rC', 'shopC');
await make('rP', 'shopA', { source: 'phone' });
await make('rT', 'shopA', { test: true });

const a = await waitNotify('rA');
assert.equal(a?.status, 'sent', '고객 요청 → 서버가 스스로 알림');
assert.equal(a.tries, 1);
assert.ok(a.at?.toMillis?.() > 0, '보낸 시각 기록');
console.log('✓ 고객 요청 → 트리거가 발송, notify.status=sent');
assert.equal((await waitNotify('rT'))?.status, 'sent');
console.log('✓ 고객 화면 테스트 요청도 발송 ([테스트] 표시)');
assert.equal((await waitNotify('rB'))?.status, 'no_token');
console.log('✓ 알림 안 켠 업체 → notify.status=no_token');
const c = await waitNotify('rC');
assert.equal(c?.status, 'failed', 'FCM 일시 오류 → failed 기록 (운영에선 트리거가 다시 실행)');
console.log('✓ FCM 일시 오류 → notify.status=failed');
await new Promise((r) => setTimeout(r, 2000));
assert.equal(await notifyOf('rP'), undefined, '전화 대신 입력한 요청은 알리지 않음');
console.log('✓ 전화 대신 입력(phone) → 건너뜀');
await env.cleanup();
console.log('\n✅ 서버 트리거 notifyOnRequest 확인 통과');
