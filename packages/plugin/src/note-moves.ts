// 아직 알리지 못한 이름 변경 (ISSUE-1683) — 사용자가 지운 관계의 기록은 허브 쪽 데이터베이스에만 있어, 노트 이름이 바뀐 것을
// 저장할 때 함께 알려야 그 기록이 따라온다. 파일에 적어 두는 까닭: 409 회복과 재시작의 따라잡기는 이름 변경을 「삭제 + 새 노트」로 본다.
import { resolveHome, ulid, type FileIo, type NoteDeparture, type NoteMove } from "./core.js";

const MOVES_FILE = "moved-notes.json";

/** 개인 데이터베이스의 자리. 워크스페이스는 그 id 가 자리다 — 저장이 따로라 따로 센다. */
export const PERSONAL_MOVES = "personal";

type Pending = Record<string, NoteMove[]>;

const pathIn = async (io: FileIo, vaultDir: string): Promise<{ dir: string; path: string }> => {
  const { dir } = await resolveHome(io, vaultDir);
  return { dir, path: `${dir}/${MOVES_FILE}` };
};

async function load(io: FileIo, vaultDir: string): Promise<Pending> {
  const text = await io.readText((await pathIn(io, vaultDir)).path);
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as Pending | null;
    if (parsed !== null && typeof parsed === "object" && Object.values(parsed).every(Array.isArray)) return parsed;
  } catch {
    // 아래로 — 깨진 파일이 저장을 멈추게 두지 않는다
  }
  return {};
}

// 적는 쪽(수집)과 지우는 쪽(저장)이 겹쳐 돈다 — 한 줄로 세워 서로의 것을 덮지 않게 한다.
let line: Promise<unknown> = Promise.resolve();

function change(io: FileIo, vaultDir: string, edit: (pending: Pending) => Pending): Promise<void> {
  const run = line.then(async () => {
    const next = Object.fromEntries(Object.entries(edit(await load(io, vaultDir))).filter(([, moves]) => moves.length > 0));
    const { dir, path } = await pathIn(io, vaultDir);
    if (Object.keys(next).length === 0) return io.remove(path);
    await io.mkdir(dir);
    await io.writeText(`${path}.tmp`, JSON.stringify(next));
    await io.rename(`${path}.tmp`, path);
  });
  line = run.catch(() => undefined);
  return run;
}

export async function pendingMoves(io: FileIo, vaultDir: string, place: string): Promise<NoteMove[]> {
  return (await load(io, vaultDir))[place] ?? [];
}

export async function queueMoves(io: FileIo, vaultDir: string, places: readonly string[], departures: readonly NoteDeparture[]): Promise<void> {
  const moves = departures.flatMap((d) => (d.to === null ? [] : [{ id: ulid(), from: d.from, to: d.to }]));
  if (moves.length === 0 || places.length === 0) return;
  await change(io, vaultDir, (pending) => ({ ...pending, ...Object.fromEntries(places.map((p) => [p, [...(pending[p] ?? []), ...moves]])) }));
}

/** 저장이 섰다 — 보낸 것만 지운다. 그 사이 적힌 것은 다음 저장의 몫이다. */
export async function settleMoves(io: FileIo, vaultDir: string, place: string, sent: readonly NoteMove[]): Promise<void> {
  if (sent.length === 0) return;
  const done = new Set(sent.map((m) => m.id));
  await change(io, vaultDir, (pending) => ({ ...pending, [place]: (pending[place] ?? []).filter((m) => !done.has(m.id)) }));
}
