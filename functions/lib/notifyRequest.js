// HTTP 함수 notifyRequest — 고객 화면이 견적 요청을 저장한 직후 불러, 사장님 휴대폰에 "새 견적 요청" 알림(FCM)을 보낸다.
// 로그인 없는 고객이 부르므로 검증은 요청 문서로 한다 (requestNotice.js: 실제로 있음 · 방금 만듦 · 아직 안 알림). 키·비밀값 없음.
// 주 경로는 서버 트리거 notifyOnRequest 다. 이 함수는 1주 병행 후 제거한다 (두 길이 같이 돌아도 트랜잭션 덕분에 1번만 보냄).
import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { ALLOWED_ORIGINS } from './area.js';
import { NotifyError } from './notify.js';
import { handleRequestNotice } from './requestNotice.js';

if (!getApps().length) initializeApp();

const BAD_TOKEN = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];
const PUSH_TTL = String(24 * 60 * 60); // 사장님 폰이 하루 꺼져 있어도 켜지면 알림이 온다 (예전 1시간)

// 에뮬레이터에서는 실제 FCM 대신 가짜로 보낸다 (FUNCTIONS_EMULATOR 는 에뮬레이터만 설정. 운영에선 항상 실제 발송)
const FAKE_FCM = process.env.FUNCTIONS_EMULATOR === 'true';

const toFs = (notify) => ({ ...notify, at: Timestamp.fromMillis(notify.at) });

/** requestNotice.js 에 넣을 Firebase 연결 (HTTP·트리거 공용) */
export function requestNoticeDeps() {
  const db = getFirestore();
  return {
    now: Date.now(),
    getDoc: async (path) => { const s = await db.doc(path).get(); return s.exists ? s.data() : null; },
    claim: (path, decide) => db.runTransaction(async (tx) => {
      const ref = db.doc(path);
      const snap = await tx.get(ref);
      const request = snap.exists ? snap.data() : null;
      const d = decide(request);
      if (d.go) tx.update(ref, { notify: toFs(d.notify) });
      return { ...d, request };
    }),
    setNotify: (path, notify) => db.doc(path).update({ notify: toFs(notify) }),
    removeTokens: (path, tokens) => db.doc(path).update({ tokens: FieldValue.arrayRemove(...tokens) }),
    send: async ({ tokens, data }) => {
      if (FAKE_FCM) { logger.info('가짜 FCM 발송', { tokens: tokens.length, title: data.title }); return tokens.map((t) => ({ ok: t !== 'fail', badToken: false })); }
      const r = await getMessaging().sendEachForMulticast({
        tokens,
        data, // 알림 모양은 서비스워커(sw.js)가 만든다
        webpush: { headers: { Urgency: 'high', TTL: PUSH_TTL } },
      });
      return r.responses.map((x) => ({ ok: x.success, badToken: !x.success && BAD_TOKEN.includes(x.error?.code) }));
    },
  };
}

export const notifyRequest = onRequest({
  region: 'asia-northeast3',
  cors: ALLOWED_ORIGINS,
  maxInstances: 5,
  memory: '256MiB',
  timeoutSeconds: 30,
}, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ ok: false, reason: 'method' }); return; }
  if (!ALLOWED_ORIGINS.includes(req.get('origin') || '')) { res.status(403).json({ ok: false, reason: 'origin' }); return; }
  try {
    const { retry, ...out } = await handleRequestNotice(req.body, requestNoticeDeps(), 'http');
    logger.info('notifyRequest', { ...out, retry: !!retry });
    res.json({ ok: true, ...out });
  } catch (e) {
    if (e instanceof NotifyError) { res.status(e.status).json({ ok: false, reason: e.reason }); return; }
    logger.error('notifyRequest 오류', { error: e?.code || e?.name || 'Error', detail: String(e?.message || '').slice(0, 200) });
    res.status(500).json({ ok: false, reason: 'server' });
  }
});
