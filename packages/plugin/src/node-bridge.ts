// 렌더러에서 node·electron 에 닿는 단 하나의 자리. 옵시디언 데스크톱은 Electron 이라
// `window.require` 가 서 있고, 모바일에는 없다 — 그 **하나의 사실**을 여기서만 묻는다.
//
// ⭐ 모듈이 따로 있는 이유: 전에는 `bear-io.ts` 안에 같은 가드가 숨어 있었다. 네이티브에 닿는
//    기능이 둘(Bear 읽기 · 폴더 선택)이 되면서, 「데스크톱인가」의 답이 두 군데서 따로 나는 것이
//    위험해졌다 — 한쪽만 고치면 모바일에서 한쪽만 숨는다.
// ⛔ 이 모듈은 **무엇도 읽지 않는다** — 다리만 놓는다. 읽기는 쓰는 쪽(bear-io · folder-picker)이
//    각자 좁게 한다.

/**
 * `window.require` — 없으면 null. window 기준인 것은 옵시디언 팝아웃 호환 규약이다
 * (globalThis 비사용). 창이 없는 런타임(테스트·모바일 꼴)은 typeof 가드가 걸러 null 이 된다.
 */
export function nodeRequire(): ((m: string) => unknown) | null {
  if (typeof window === "undefined") return null;
  const req = (window as unknown as { require?: (m: string) => unknown }).require;
  return typeof req === "function" ? req : null;
}
