// 트리거 함수 notifyOnRequest — requests/{requestId} 문서가 생기면 서버가 스스로 사장님 휴대폰에 "새 견적 요청" 알림을 보낸다.
// 왜: 예전에는 고객 화면이 저장 직후 서버를 불렀고, 고객 쪽 네트워크가 끊기면 알림이 0건이었다 (아무도 모름).
// 이제는 문서가 저장되기만 하면 실행되고, FCM 일시 오류면 throw → 다시 실행된다 (retry: true). 최대 시도·중복 방지는 requestNotice.js.
// 리전: Firestore 데이터베이스 위치(asia-northeast3, 배포.md ①)와 같아야 배포된다. 키·비밀값 없음.
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions/v2';
import { handleRequestCreated, RetryLater } from './requestNotice.js';
import { requestNoticeDeps } from './notifyRequest.js';

export const notifyOnRequest = onDocumentCreated({
  document: 'requests/{requestId}',
  region: 'asia-northeast3',
  retry: true,
  maxInstances: 10,
  memory: '256MiB',
  timeoutSeconds: 60, // LEASE_MS(5분)보다 짧아야 한다
}, async (event) => {
  const requestId = event.params.requestId;
  try {
    const out = await handleRequestCreated(requestId, requestNoticeDeps());
    logger.info('notifyOnRequest', { requestId, ...out });
  } catch (e) {
    if (e instanceof RetryLater) logger.warn('notifyOnRequest 다시 시도', { requestId, reason: e.reason });
    else logger.error('notifyOnRequest 오류', { requestId, error: e?.code || e?.name || 'Error', detail: String(e?.message || '').slice(0, 200) });
    throw e; // 던져야 트리거가 다시 실행된다
  }
});
