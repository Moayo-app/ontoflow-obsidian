// 이름을 바꾼 노트 (ISSUE-1683) — 덤프는 상태라 「이름이 바뀌었다」를 싣지 못한다. 플러그인이 덤프 옆에 따로 보낸다.
import { hasUniqueId } from "./unique-ids.js";

/** 노트 하나의 이름 변경. `id` 는 같은 것을 두 번 받았는지 가린다 — 저장은 됐는데 응답이 끊기면 플러그인이 다시 보낸다. */
export interface NoteMove {
  id: string;
  from: string;
  to: string;
}

/** 이름이 순서대로 바뀐 뒤 그 노트가 선 경로. */
export const movedPath = (note: string | null, moves: readonly NoteMove[]): string | null =>
  moves.reduce((at, m) => (at === m.from ? m.to : at), note);

/** 요청에 실린 이름 변경 — 옛 플러그인은 싣지 않는다. 꼴이 틀리면 null. 고유식별정보가 든 이름은 저장하지 않는다 (ISSUE-2080). */
export function readNoteMoves(value: unknown): NoteMove[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const filled = (v: unknown): v is string => typeof v === "string" && v !== "";
  const moves = value.map((m: Partial<NoteMove> | null) =>
    filled(m?.id) && filled(m.from) && filled(m.to) ? { id: m.id, from: m.from, to: m.to } : null,
  );
  if (moves.includes(null)) return null;
  return (moves as NoteMove[]).filter((m) => !hasUniqueId(m.from) && !hasUniqueId(m.to));
}
