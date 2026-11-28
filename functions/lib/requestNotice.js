// 새 견적 요청 → 사장님 휴대폰 알림 — 판단과 처리 순서. Firebase 연결은 notifyRequest.js 에서 넣어준다(테스트 가능하게).
// 왜: 이 서비스의 1순위는 "문의를 놓치지 않기"(성공 기준: 응답 누락 0건). 사장님이 앱을 열어 봐야만 새 요청을 알 수 있으면 응답이 늦어진다.
// 두 길로 부른다:
//   trigger  요청 문서가 생기면 서버가 스스로 실행 (notifyOnRequest). 고객 쪽 네트워크와 상관없이 실행되고, 일시 오류면 다시 실행된다
//   http     고객 화면이 요청 저장 직후 부름 (notifyRequest, 1주 병행 후 제거 예정)
// 어느 길이든 요청 문서의 notify 칸을 트랜잭션으로 잡은 쪽만 보낸다 → 두 길이 같이 돌아도 1번만 보낸다.
// 결과는 요청 문서 notify: { status: 'sending'|'sent'|'no_token'|'failed', tries, at } 에 남는다 (잴 수 있게).
import { NotifyError } from './notify.js';

export const OWNER_URL = 'https://quote.bizmy.net/owner.html';
// 만든 지 이만큼 지난 요청은 알리지 않는다. http 는 아무나 부를 수 있어 짧게, trigger 는 재시도가 늦게 와도 보내야 해서 길게
export const FRESH_MS = { http: 10 * 60 * 1000, trigger: 24 * 60 * 60 * 1000 };
export const LEASE_MS = 5 * 60 * 1000; // 'sending' 을 잡은 실행이 이 시간 안에 끝내지 못하면 다른 실행이 다시 잡을 수 있다
export const MAX_TRIES = 5; // 이만큼 시도해도 실패하면 더 다시 하지 않는다 (무한 재시도 방지)
const SKIP_SOURCES = ['phone', 'sample']; // 사장님이 직접 넣은 요청 (전화 대신 입력 · 테스트 모드 샘플) → 알릴 필요 없음
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HTTP_ERR = { not_found: [404, '요청을 찾을 수 없습니다.'], not_new: [404, '요청을 찾을 수 없습니다.'], stale: [410, '오래된 요청입니다.'] };

/** 시도가 실패해 다시 실행해야 함 (트리거가 다시 실행되도록 던진다) */
export class RetryLater extends Error {
  constructor(reason) { super(`다시 시도: ${reason}`); this.name = 'RetryLater'; this.reason = reason; }
}

const ms = (t) => (typeof t === 'number' ? t : t?.toMillis ? t.toMillis() : 0);

/** 알림 문구. 고객 이름·연락처는 넣지 않는다 (잠금화면에 보이므로). 지역·희망일만 */
export function requestNoticeText(request) {
  const [, m, d] = /^\d{4}-(\d{2})-(\d{2})$/.exec(request.answers?.date || '') || [];
  const body = [request.customer?.region, m ? `희망일 ${Number(m)}/${Number(d)}` : ''].filter(Boolean).join(' · ');
  return {
    title: `${request.test ? '[테스트] ' : ''}새 견적 요청이 왔어요`,
    body: body ? `${body} · 눌러서 견적 보내기` : '눌러서 견적 보내기',
  };
}

/**
 * 보낼 권리 판단 (트랜잭션 안에서 최신 문서로 부른다. 순수 함수라 여러 번 불려도 안전).
 * @returns { go: true, notify } 이면 notify 를 문서에 쓰고 보낸다. 아니면 { reason }
 */
export function decideNotice(request, now, route) {
  if (!request) return { reason: 'not_found' };
  if (SKIP_SOURCES.includes(request.source)) return { reason: 'skipped' };
  const n = request.notify || {};
  const tries = Number(n.tries) || 0;
  if (request.notifiedAt || n.status === 'sent' || n.status === 'no_token') return { reason: 'already' }; // notifiedAt: 예전 방식으로 보낸 요청
  if (n.status === 'sending' && now - ms(n.at) < LEASE_MS) return { reason: 'in_progress' };
  if (tries >= MAX_TRIES) return { reason: 'gave_up' };
  if (request.status !== 'new') return { reason: 'not_new' }; // 사장님이 이미 답했으면 알릴 필요 없음
  const created = ms(request.createdAt);
  if (!created || now - created > FRESH_MS[route]) return { reason: 'stale' };
  return { go: true, notify: { status: 'sending', tries: tries + 1, at: now } };
}

/**
 * deps: {
 *   now (ms),
 *   claim(path, decide) → { ...decide(최신 문서), request }   트랜잭션: 읽고 decide 가 go 면 notify 를 쓴다
 *   setNotify(path, notify)                                    결과 기록
 *   getDoc(path) → data|null
 *   send({ tokens, data }) → [{ ok, badToken }]
 *   removeTokens(path, tokens)
 * }
 * route: 'trigger' | 'http'
 * @returns { sent: boolean, reason?, retry? }  retry: true 면 일시 오류라 다시 해야 함
 */
export async function handleRequestNotice(body, deps, route = 'http') {
  const requestId = String(body?.requestId || '');
  if (!ID_RE.test(requestId)) {
    if (route === 'http') throw new NotifyError(400, 'bad_request', '요청 형식이 올바르지 않습니다.');
    return { sent: false, reason: 'bad_request' };
  }
  const path = `requests/${requestId}`;
  const claim = await deps.claim(path, (data) => decideNotice(data, deps.now, route));
  if (!claim.go) {
    if (route === 'http' && HTTP_ERR[claim.reason]) throw new NotifyError(HTTP_ERR[claim.reason][0], claim.reason === 'not_new' ? 'not_found' : claim.reason, HTTP_ERR[claim.reason][1]);
    return { sent: false, reason: claim.reason };
  }
  const { request } = claim;
  const { tries } = claim.notify;
  const finish = (status) => deps.setNotify(path, { status, tries, at: deps.now });

  const pushPath = `shops/${request.shopId}/private/push`;
  const tokens = ((await deps.getDoc(pushPath))?.tokens || []).filter((t) => typeof t === 'string' && t);
  if (!tokens.length) { await finish('no_token'); return { sent: false, reason: 'no_token' }; }

  let results;
  try {
    results = await deps.send({
      tokens,
      data: { ...requestNoticeText(request), link: `${OWNER_URL}#req=${requestId}`, kind: 'request', requestId },
    });
  } catch {
    results = tokens.map(() => ({ ok: false, badToken: false })); // 발송 서버에 닿지 못함 = 일시 오류
  }
  const bad = tokens.filter((t, i) => results[i]?.badToken);
  if (bad.length) await deps.removeTokens(pushPath, bad); // 앱 삭제·기기 변경으로 못 쓰는 토큰 정리
  if (results.some((r) => r?.ok)) { await finish('sent'); return { sent: true }; }
  if (bad.length === tokens.length) { await finish('no_token'); return { sent: false, reason: 'no_token' }; }
  await finish('failed');
  return { sent: false, reason: 'failed', retry: tries < MAX_TRIES };
}

/** 트리거 길: 일시 오류·다른 실행이 처리 중이면 던져서 다시 실행되게 한다 */
export async function handleRequestCreated(requestId, deps) {
  const out = await handleRequestNotice({ requestId }, deps, 'trigger');
  // in_progress: 다른 실행이 잡은 채 죽었을 수도 있으므로, 끝까지 확인하려고 다시 실행한다 (다음 실행에서 sent 면 끝)
  if (out.retry || out.reason === 'in_progress') throw new RetryLater(out.reason);
  return out;
}
