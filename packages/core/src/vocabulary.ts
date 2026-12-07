// 통일어 가드 낱말 (#619) — 어휘의 **뜻** 정본은 루트 `GLOSSARY.md` 하나이고, 이 파일은 그
// 정본의 **집행 목록**이다. 각 대외 표면의 테스트가 이 목록을 수입해 잰다 — 사이트
// `apps/website/src/i18n/vocabulary.spec.ts` · 법무 `legal/legal.spec.ts` · 허브
// `packages/hub/test/vocabulary.test.ts` · 플러그인 `packages/plugin/test/vocabulary.test.ts` ·
// 대외 가이드(`docs/guides/mcp-setup.md`·`sso-idp-setup.md` — 사이트 스펙이 함께 잰다).
// 목록이 둘이 되면 드리프트라서 여기 한 곳이다(#619 ⑤). 목록 ⊆ GLOSSARY 는
// `packages/core/test/vocabulary.test.ts` 가 집행한다.
//
// ⛔ **GLOSSARY `_Avoid_` 전량 자동 파생은 기각** (#619 ⑤ 검토, 2026-11-20): _Avoid_ 에는
// 뜻이 갈리는 낱말이 산다 — 「팀」(Team 요금제 이름·「팀 지식」 서술은 합법 — 금지는
// 워크스페이스 개체 지칭뿐), 「토큰」(OAuth 토큰·토큰 버킷은 합법 — 금지는 크레딧 단위 뜻),
// 「테넌트」(Entra 의 제 용어), 「노트 수」(서술로는 합법). 전량 금지는 거짓 양성을 낳고,
// 거짓 양성마다 예외가 자라면 자동화의 뜻이 죽는다. 그래서 **사람이 고른 목록 + GLOSSARY
// 포함 검사**가 자리다 — 뜻은 GLOSSARY 가, 집행은 이 목록이 진다.

/**
 * 대외 표면(화면·사이트·대외 가이드)에서 금지되는 옛말·죽은 말. 전부 ko — en 쪽 기각 변형
 * (projection·canonical data 등)은 각 표면의 가드가 따로 진다(legal.spec 「번역 용어」 등).
 */
export const BANNED_WORDS = [
  "조직", // → 워크스페이스
  "좌석", // → 멤버 (SCIM 프로비저닝 항목은 「대기 항목」)
  "정본", // → 사용자 데이터베이스 / 내 데이터베이스
  "판단 레이어", // → 확정한 지식
  "수집", // → 가져오기 (「수집함」도 덮는다 · 법무의 법정 용어 「개인정보 수집」만 예외)
  "투영", // → 동기화·내보내기
  "계기", // → 사용량
  "중개", // → 전문가 찾기
  "보관 0", // → 저장하지 않음 (Zero Data Retention)
  "재부상", // → 인사이트 (ISSUE-321)
  "구성원", // → 멤버
  "합류", // → 참여 (ISSUE-321)
  "무료 층", // → 무료 요금제 (「유료 층」도 같은 결 — 요금제)
  "금고", // → 「암호화되어 보관」 (#576 — 내부 부품명 「자격증명 금고」는 법무 결의 자구만 예외)
  "무제한", // 죽은 말 (#193 재개정 — 무제한 요금제는 없다, #576 재발 트랩)
  "플랜", // → 요금제 (#576 — 법무·트러스트 결의 자구의 수렴은 약관 개정과 일괄)
  "제공 자리", // → 제공 데이터베이스 (ISSUE-659 개칭 — 「자리」는 좌석과 충돌하는 내부 은유)
  "닻", // → 가져올 대상 (GLOSSARY 「프리셋」 _Avoid_ — 코드·주석의 내부 말이 오류 문구 · 가이드로 샜다)
] as const;

/**
 * 가드 예외 적용 — 표면이 옛말을 **합법으로** 품는 자리(법령 용어·결의 자구·개정 이력 인용)를
 * 정확한 구절로 걷어낸 뒤 잰다. 예외는 늘 이유 주석과 함께 호출부에 산다 — 구절이 바뀌면
 * 걷히지 않아 가드가 서고, 그때 예외를 다시 판정한다.
 */
export function stripAllowed(text: string, allowed: readonly string[]): string {
  let out = text;
  for (const phrase of allowed) out = out.split(phrase).join("");
  return out;
}
