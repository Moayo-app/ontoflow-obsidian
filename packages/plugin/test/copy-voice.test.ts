// 플러그인 문체 가드 (#687 스윕 ⑤ — 마지막 면). 어휘 가드(`vocabulary.test.ts`) 옆에 문체
// 가드가 선다. 원칙의 정본은 `docs/launch-copy.md` 「제품 표면 카피 원칙」이고, 집행 목록은
// `packages/core/src/copy-voice.ts` 하나다.
//
// ⚠️ **분모는 콘솔과 같은 꼴**이다(`packages/hub/test/copy-voice.test.ts`): 설정 화면의 설명은
//    카드 본문이라 문장 수까지 재고, 문장이 여럿인 것이 제 일인 자리는 뺀다.
// ⚠️ **옵시디언 쪽 어휘는 걷지 않는다** — vault · 명령 팔레트 · 설정 탭 · frontmatter 는 독자가
//    이미 아는 말이고, 우리가 고칠 이름이 아니다. 걷는 것은 **우리 쪽 내부어**뿐이다.
import { describe, expect, it } from "vitest";
import {
  CARD_RULES,
  PROSE_RULES,
  checkCopyVoice,
  describeVoiceFindings,
  flattenCopy,
} from "../../core/src/copy-voice.js";
import { PLUGIN_STRINGS } from "../src/strings.js";

/**
 * 민감정보 동의의 **영문 참조역** — 한국어 원문이 구속력이고 이 영문은 조항과 문장이 1:1 로
 * 맞아야 하는 참조 번역이라, 문장을 쪼개면 원문과 갈린다. 콘솔의 같은 예외와 짝이다
 * (`packages/hub/test/copy-voice.test.ts` — 정본은 코어 `SENSITIVE_CONSENT_TEXT_EN`).
 */
const LEGAL_REFERENCE_PATHS: readonly string[] = ["en.consentTextEn"];

/**
 * 문장 수 상한(원칙 ③)의 분모 — **한눈에 보는 글**만. 온보딩 단계 설명·하이라이트·알림이 그
 * 자리다.
 *
 * ⛔ **설정 설명(`*Desc` · `settingsNetworkNote`)은 카드가 아니다.** 옵시디언 설정 탭의
 *    `setDesc` 는 그 설정을 설명하는 **유일한 자리**다 — ⓘ 툴팁도, 「자세히」 링크도 없다.
 *    거기에 두 문장 상한을 걸면 줄일 데가 없어 **뜻을 지우게 된다**: 스윕 ⑤ 가 실제로 그렇게
 *    지웠다(「텔레메트리·사용 분석은 없습니다」라는 프라이버시 약속 · 워크스페이스 허용
 *    게이트와 보류·따라잡기 안내 · 「자동 이관 없음」의 대안인 내보내기·가져오기 경로).
 *    되살렸고, 이 자리는 **설명 네 규칙**(`PROSE_RULES`)으로만 잰다.
 * ⛔ 확인창·경고(`*Confirm*`·`*Warn*`)도 같은 자리 — 지우는 행동의 결과는 다 말해야 한다.
 */
function isCardBody(path: string): boolean {
  const key = path.split(".")[1] ?? "";
  if (/Desc$/.test(key) || key === "settingsNetworkNote") return false;
  if (/Confirm|Warn/i.test(key)) return false;
  return !LEGAL_REFERENCE_PATHS.includes(path);
}

const findings = flattenCopy(PLUGIN_STRINGS)
  .flatMap(({ path, text }) =>
    checkCopyVoice(text, { path, rules: isCardBody(path) ? CARD_RULES : PROSE_RULES }),
  )
  .filter((f) => !LEGAL_REFERENCE_PATHS.includes(f.path));

describe("플러그인 문체 (#687 스윕 ⑤) — 다섯 규칙 위반 0", () => {
  it.each([...CARD_RULES])("%s 위반이 없다", (rule) => {
    expect(describeVoiceFindings(findings.filter((f) => f.rule === rule))).toBe("");
  });

  it("예외는 법무 참조역 하나뿐이다 — 늘어나면 스윕이 아니라 덮은 것이다", () => {
    expect(LEGAL_REFERENCE_PATHS).toHaveLength(1);
    expect(PLUGIN_STRINGS.ko.consentTextEn).toBe(""); // ko 가 차면 예외를 다시 판정한다
  });

  it("스윕이 지웠던 뜻이 되살아 있다 — 문장이 줄어든 자리는 한 번 더 읽는다", () => {
    // ⚠️ 가드는 **문체를 재지 뜻을 못 잰다** — 녹색인데 약속이 사라질 수 있다. 아래 셋이 그
    //    실례였다(스윕 ⑤ 1차). 되살린 뒤 이 단언이 그 자리를 지킨다.
    expect(PLUGIN_STRINGS.ko.settingsNetworkNote).toContain("텔레메트리·사용 분석은 없습니다");
    expect(PLUGIN_STRINGS.en.settingsNetworkNote).toMatch(/No telemetry/i);
    // 「따라잡기」(은유)는 쉬운 말 스윕(2026-12-18)이 「다음 동기화 때」로 풀었다 — 뜻(허용 뒤 다시 보낸다)은 남는다.
    expect(PLUGIN_STRINGS.ko.workspaceDesc).toContain("허용되면 다음 동기화 때 다시 보내집니다");
    expect(PLUGIN_STRINGS.ko.workspaceDesc).toContain("「내 워크스페이스」");
    expect(PLUGIN_STRINGS.en.workspaceDesc).toMatch(/sent again on the next sync after it is allowed/);
    expect(PLUGIN_STRINGS.ko.dbPlaceDesc).toContain("내보내기·가져오기");
    expect(PLUGIN_STRINGS.en.dbPlaceDesc).toMatch(/export and import/);
    // 더 내부어로 가지 않았는지 — 「내 스키마」는 「내 영역」보다 내부어다.
    expect(PLUGIN_STRINGS.ko.workspaceDesc).not.toContain("스키마");
    expect(PLUGIN_STRINGS.en.workspaceDesc).not.toMatch(/schema/i);
  });

  it("오류 문장이 가이드 「문제 해결」 소제목과 글자가 같다 (#583 배선)", () => {
    // ⚠️ 이 짝이 갈리면 사용자가 **오류 문구로 가이드를 검색해도 찾지 못한다**. 스윕 ② 가
    //    가이드 소제목을 먼저 고쳐 한동안 갈려 있었고, 스윕 ⑤ 가 플러그인 쪽을 맞췄다.
    expect(PLUGIN_STRINGS.ko.hubUnreachableHeld.startsWith("서버에 닿지 않습니다 — ")).toBe(true);
    expect(PLUGIN_STRINGS.en.hubUnreachableHeld.startsWith("The server is unreachable — ")).toBe(true);
    expect(PLUGIN_STRINGS.ko.usage100.startsWith("크레딧을 다 썼습니다 — ")).toBe(true);
    expect(PLUGIN_STRINGS.en.usage100.startsWith("Your credits are used up — ")).toBe(true);
  });

  it("옵시디언 쪽 어휘는 그대로다 — 걷는 것은 우리 쪽 내부어뿐이다", () => {
    const all = JSON.stringify(PLUGIN_STRINGS);
    expect(all).toContain("vault"); // 옵시디언의 말 — 「보관함」으로 옮기지 않는다
    expect(all).toMatch(/설정 탭|settings tab/);
    expect(all).toMatch(/Logseq/);
    expect(all).toMatch(/Bear \(macOS\)/);
  });
});
