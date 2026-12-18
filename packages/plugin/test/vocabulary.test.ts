// 플러그인 통일어 가드 (#619 ⑤ — #576 스윕의 영속판). 재는 것은 **렌더되는 문자열**(수출된
// PLUGIN_STRINGS)이다 — 주석·식별자는 걸지 않는다. 낱말 목록의 정본은
// `packages/core/src/vocabulary.ts` 하나(뜻은 루트 GLOSSARY.md).
import { describe, expect, it } from "vitest";
import { BANNED_WORDS, PLAIN_ALWAYS_ALLOWED, PLAIN_WORDS, stripAllowed } from "../../core/src/vocabulary.js";
import { PLUGIN_STRINGS } from "../src/strings.js";

/** 플러그인이 옛말을 합법으로 품는 자리 — 구절이 바뀌면 가드가 서고, 예외를 다시 판정한다. */
const ALLOWED: readonly string[] = [];

const rendered = stripAllowed(JSON.stringify(PLUGIN_STRINGS), ALLOWED);

describe("플러그인 통일어 (#619) — 옛말 0", () => {
  it.each(BANNED_WORDS)("옛말 「%s」 가 플러그인 렌더 문자열에 없다", (word) => {
    expect(rendered).not.toContain(word);
  });

  it("무제한 계열이 없다 (#193 재개정 뒤 죽은 말 — en 포함)", () => {
    expect(rendered).not.toMatch(/unlimited|제한 없음/i);
  });
});

describe("플러그인 쉬운 말 (GLOSSARY 「쉬운 말」 표 · 2026-12-18) — 내부어 0", () => {
  const plain = stripAllowed(rendered, PLAIN_ALWAYS_ALLOWED);
  it.each(PLAIN_WORDS)("내부어 「%s」 가 플러그인 렌더 문자열에 없다", (word) => {
    expect(plain).not.toContain(word);
  });
});
