// 수집 소스 경계 (ISSUE-55) — vault 밖 소스를 기존 수집(collect.ts — 디프·위키링크·메아리 차단)과
// 같은 꼴로 그래프에 올리는 읽기 전용 경계. Tier A(파일 기반 md: 일반 폴더·Logseq·클라우드 동기화
// 폴더 — iCloud 는 API 부재로 이 길 고정)는 외부 상시 표면 +0 이다 (moayo-hq#279). API 수집
// (#56 OneNote · #57 Evernote · #61 Drive · #62 Dropbox)은 이 경계(SourceReader)에 꽂힌다.
//
// 구조 (AC2): 이 모듈은 투영 클라이언트(notion.ts·postgres.ts — 쓰기 전용)와 물리적으로 분리돼
// 서로 import 가 없다 — 수집(읽기)·투영(쓰기)은 별개의 단방향 둘이고, 투영의 되읽기 0 구조 증명
// (스펙 AC27)은 이 경계가 아무리 자라도 침식되지 않는다. 메아리 차단(AC3)은 collect.ts 의
// stripProjection(투영 블록)·isMachineAuthored(합성 문서 — #59)가 소스에도 그대로 선다.
import type { ProblemCode } from "./problem-code.js";
import {
  emptyCollectState,
  reconcile,
  type CollectState,
  type CollectedChange,
  type VaultReader,
} from "./collect.js";
import { sliceAtCodePoint } from "./capture.js";
import { eraseUniqueIds } from "./unique-ids.js";
import { resolveHome, type FileIo } from "./store.js";

export class IngestError extends Error {
  constructor(
    readonly problems: string[],
    /** 화면이 제 언어로 말할 재료 (ISSUE-1793) — 사용자가 고칠 수 있는 오류에만 있다. */
    readonly codes: readonly ProblemCode[] = [],
  ) {
    super(`수집 소스 거부:\n- ${problems.join("\n- ")}`);
    this.name = "IngestError";
  }
}

// 읽기 연산 둘뿐이다 — 쓰기 연산이 없는 것이 수집 단방향의 구조 증명 (AC2 의 쌍대: 투영은 쓰기만,
// 수집은 읽기만). vault 수집의 VaultReader 와 같은 꼴이라 기존 수집기가 그대로 재사용된다.
export type SourceReader = VaultReader;

// md = 일반 md 폴더·클라우드 동기화 폴더 (동기화는 OS 몫 — 우리는 파일만 본다, 표면 +0).
// logseq = md 폴더 + 내부 폴더(`logseq/` — 설정·백업) 제외 규칙. 본문은 md 그대로 둔다 (AC5).
// bear = macOS 로컬 SQLite 읽기 (#58 — 표면 +0, 리더 조립은 플러그인 bear-io 몫).
export const SOURCE_KINDS = ["md", "logseq", "bear"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface IngestSource {
  /** 노트 경로 접두(`<id>:/…`)가 된다 — 옵시디언 경로에 `:` 가 금지라 vault 경로와 충돌 0. */
  id: string;
  kind: SourceKind;
  /** 리더를 조립할 자리(로컬 절대 경로 등) — 코어는 운반만 하고 해석은 리더 구현 몫이다. */
  root: string;
}

const ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * 소스 노트 경로 판별 — `<id>:/…` 접두(ID_SHAPE + `:`)면 소스, 아니면 vault 노트다. 옵시디언
 * 경로에 `:` 가 금지라 겹침 0 (IngestSource.id 주석과 같은 사실). 워크스페이스 vault 소스
 * 허용 판정(org.ts — ISSUE-495)이 과금 경로의 노트 id 에 이 판별을 쓴다.
 */
export const isSourceNotePath = (note: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}:/.test(note);

// ---- 소스 등록·해제 (AC4) — 연결 사실만이 수집의 근거다: 목록에 없으면 수집 자체가 없다 ----

export function registerSource(list: readonly IngestSource[], source: IngestSource): IngestSource[] {
  const problems: string[] = [];
  const codes: ProblemCode[] = [];
  if (!ID_SHAPE.test(source.id)) {
    problems.push(`소스 id 는 ${ID_SHAPE} 꼴이어야 한다: "${source.id}"`);
    codes.push({ code: "sourceIdShape" });
  }
  if (!SOURCE_KINDS.includes(source.kind)) problems.push(`모르는 소스 종류다: "${source.kind}"`);
  if (source.root.trim() === "") {
    problems.push("소스 경로가 비었다");
    codes.push({ code: "sourcePathEmpty" });
  }
  if (list.some((s) => s.id === source.id)) {
    problems.push(`이미 등록된 id 다: "${source.id}"`);
    codes.push({ code: "sourceIdTaken", values: { id: source.id } });
  }
  if (problems.length > 0) throw new IngestError(problems, codes);
  return [...list, { id: source.id, kind: source.kind, root: source.root }];
}

export function unregisterSource(list: readonly IngestSource[], id: string): IngestSource[] {
  if (!list.some((s) => s.id === id)) throw new IngestError([`등록되지 않은 소스다: "${id}"`]);
  return list.filter((s) => s.id !== id);
}

// ---- 폴더 선택의 제안 둘 (ISSUE-673) — 사람이 치던 것을 기계가 먼저 적어 준다 ----
//
// ⭐ 이 둘이 **코어에 있는 이유**: id 의 꼴을 정하는 `ID_SHAPE` 와 종류의 목록인 `SOURCE_KINDS`
//    가 여기 살기 때문이다. 제안을 플러그인에 두면 꼴의 정본과 제안이 갈려, 제안이 거부당하는
//    id 를 만드는 날이 온다(여기 두면 같은 파일 안에서 어긋날 수가 없다).
// ⛔ 둘 다 **제안이고 확정이 아니다** — 호출부는 사람이 고칠 수 있는 자리에 내놓는다.

/** 길의 마지막 칸 — 구분자는 `/`·`\` 둘 다 받는다(윈도 경로가 그대로 들어온다). */
function folderBaseName(path: string): string {
  const parts = path.split(/[/\\]+/).filter((p) => p !== "");
  return parts[parts.length - 1] ?? "";
}

/**
 * 폴더 경로 → 소스 id 제안. `ID_SHAPE` 를 **반드시** 만족하는 값만 돌려준다 — 제안이 곧바로
 * `registerSource` 에 들어가도 거부되지 않는 것이 이 함수의 계약이다.
 *
 * 한글·일본어처럼 ASCII 밖 이름은 남는 글자가 없어 `folder` 로 떨어진다(음차하지 않는다 —
 * 음차는 사람마다 답이 달라 제안이 못 된다). 이미 쓰인 id 면 `-2`·`-3` 으로 비켜 간다.
 */
export function sourceIdFromFolder(path: string, taken: readonly string[] = []): string {
  // ⚠️ **자르기가 꼴 검사보다 먼저**다 — 뒤집으면 64 자를 넘는 폴더가 꼴을 어겼다고 판정돼
  //    이름을 통째로 잃고 `folder` 로 떨어진다(테스트가 잡은 실결함).
  const slug = folderBaseName(path)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, ""); // 자른 자리에 남은 꼬리표
  const base = ID_SHAPE.test(slug) ? slug : "folder";
  if (!taken.includes(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${String(n)}`;
    // 꼬리를 붙이느라 64 를 넘기지 않게 **앞을 자른다** — 자른 뒤 끝에 남은 `-` 는 걷는다.
    const head = base.slice(0, 64 - suffix.length).replace(/-+$/, "");
    const next = `${head === "" ? "folder" : head}${suffix}`;
    if (!taken.includes(next)) return next;
  }
  throw new IngestError([`같은 이름의 소스가 너무 많다: "${base}"`]);
}

/**
 * 폴더의 바로 아래 디렉터리 이름들 → 종류 제안. Logseq 는 `journals/` 와 `pages/` 를 **둘 다**
 * 두는 것이 그 그래프의 꼴이라, 둘이 함께 있을 때만 그렇게 읽는다(하나만 있는 폴더는 그냥
 * 노트 폴더인 쪽이 훨씬 흔하다). `bear` 는 폴더가 아니라 로컬 DB 라 제안에 오르지 않는다.
 */
export function guessSourceKind(childDirs: readonly string[]): SourceKind {
  const names = new Set(childDirs.map((d) => folderBaseName(d).toLowerCase()));
  return names.has("journals") && names.has("pages") ? "logseq" : "md";
}

// 설정 저장소(플러그인 data.json)에서 읽은 값의 복원 — 꼴이 어긋난 항목은 버린다 (임의 보정 0
// 이 원칙이지만, 설정 파일은 사용자 소유라 손상 한 줄이 플러그인 전체를 멈추게 하지 않는다).
export function parseIngestSources(raw: unknown): IngestSource[] {
  if (!Array.isArray(raw)) return [];
  const out: IngestSource[] = [];
  for (const item of raw) {
    const s = item as Partial<IngestSource>;
    if (
      typeof s?.id === "string" &&
      ID_SHAPE.test(s.id) &&
      typeof s.root === "string" &&
      s.root.trim() !== "" &&
      (SOURCE_KINDS as readonly string[]).includes(s.kind as string) &&
      !out.some((x) => x.id === s.id)
    ) {
      out.push({ id: s.id, kind: s.kind as SourceKind, root: s.root });
    }
  }
  return out;
}

// ---- 소스 수집 — 기존 수집기의 재사용 (AC1·AC5) ----

/** 소스 노트의 정본 경로 — `<id>:/<상대경로>`. 노드 이름(파일명)·src.note 전부 이 경로 기준이다. */
export function sourceNotePath(id: string, rel: string): string {
  return `${id}:/${rel}`;
}

/**
 * #55 수집 상태에서 API 소스의 {항목id → mtime} 맵을 만든다 — 증분 선별(known)의 공통 재료.
 * 경로 꼴 `<소스id>:/<항목id>/….md` 의 첫 마디가 항목 id 다.
 */
export function sourceKnownStats(state: CollectState, sourceId: string): Record<string, number> {
  const prefix = `${sourceId}:/`;
  const known: Record<string, number> = {};
  for (const [path, f] of Object.entries(state.files)) {
    if (!path.startsWith(prefix)) continue;
    const id = path.slice(prefix.length).split("/")[0];
    if (id) known[id] = f.mtime;
  }
  return known;
}

/**
 * 이번 묶음이 「그대로 둔다」고 한 항목의 파일 (ISSUE-1548) — 수집 상태에 있는 그 항목의 경로와 스탯을 그대로 낸다.
 * 읽지 않기로 한 글(개인 저장소 길의 남의 글 · 위키)이 「부재 = 삭제」로 지워지지 않는다. 제목이 바뀌어도 경로는 옛것이다.
 */
export function keptEntryStats(state: CollectState, sourceId: string, kept: readonly string[] | undefined): { path: string; mtime: number; size: number }[] {
  if (kept === undefined || kept.length === 0) return [];
  const prefix = `${sourceId}:/`;
  const ids = new Set(kept);
  const out: { path: string; mtime: number; size: number }[] = [];
  for (const [path, f] of Object.entries(state.files)) {
    if (!path.startsWith(prefix)) continue;
    const rel = path.slice(prefix.length);
    if (ids.has(rel.split("/")[0] ?? "")) out.push({ path: rel, mtime: f.mtime, size: 0 });
  }
  return out;
}

/**
 * API 소스 항목(페이지·노트)의 상대 경로 꼴 — `<항목id>/<제목>.md`: 제목이 노드 이름이 되고,
 * 항목 id 가 충돌을 막는다. OneNote(#56)·Evernote(#57)가 같은 꼴을 쓴다.
 */
export function sourceEntryPath(entry: { id: string; title: string }): string {
  const title = sliceAtCodePoint(eraseUniqueIds(entry.title).replace(/[\\/:#^[\]|?*]/g, " ").replace(/\s+/g, " ").trim(), 120);
  return `${entry.id}/${title === "" ? "무제" : title}.md`;
}

// 소스 안 수집 대상 판별 — md 만, 숨김 마디(`.`로 시작 — .obsidian·.trash·.ontoflow·동기화
// 도구 내부) 제외. 클라우드 미수신 자리표(`*.md.icloud`)는 확장자가 md 가 아니라 자연 제외다.
// Logseq 꼴은 내부 폴더(`logseq/`)만 더 뺀다 — journals/·pages/ 의 본문은 md 그대로 수집한다 (AC5).
export function isSourceCollectable(rel: string, kind: SourceKind): boolean {
  if (!rel.endsWith(".md")) return false;
  if (rel.split("/").some((seg) => seg.startsWith("."))) return false;
  return !(kind === "logseq" && rel.startsWith("logseq/"));
}

/**
 * 소스 한 곳의 따라잡기 수집 (AC1) — 경로에 `<id>:/` 접두를 입혀 기존 reconcile 에 그대로 태운다:
 * 디프·위키링크 폴백·메아리 차단·스탯 선별 전부 vault 수집과 같은 꼴이다. 소스는 이벤트가 없어
 * 수집은 언제나 스냅샷 대조다 — 이름변경은 삭제+생성으로 잡힌다 (reconcile 계약 그대로).
 * ⭐ 「못 읽음」은 셋으로 갈린다 (ISSUE-1175 · 실호출 #1180, 2026-12-05):
 *   - 인증 실패(401 — 토큰 만료·철회) → 재연결 안내 · 대조 비진입 · 삭제 0
 *   - 일시 오류(5xx · 429) → 실패가 상태에 드러난다 · 대조 비진입 · 삭제 0
 *   - 접근권 상실(토큰은 살아 있는데 그 프로젝트만 안 보인다) → **빈 전량으로 대조** = 그 프로젝트 유래 전부 삭제.
 *     응답으로 확실히 갈리는 소스에만 선다: GitLab(404) · Asana(403) · GitHub(404 + 주인 계정의 앱 설치가 `all` —
 *     실호출 2026-12-05 #1175: 설치가 `selected` 거나 안 보이면 「앱 미설치」와 갈리지 않아 재연결 안내 그대로다,
 *     #313 · #501) · Linear(`Entity not found: Team` — 어댑터가 404 로 세운다 · 「나」가 읽힐 때) · Jira(검색 0건 +
 *     프로젝트 404 · 사이트는 보일 때 — 사이트 목록 0곳은 자격 상실로 재연결 안내다. 검색이 오류 없이 0건이라
 *     변경 0 지름길에서도 프로젝트를 한 번 묻는다). 둘 다 실호출 2026-12-06(#1175). Linear 비공개 팀은 배정된
 *     이슈도 함께 닫아 아래 Asana 의 「배정된 것만」 길이 없다.
 *     Asana 는 403 이어도 원본이 배정해 열어 준 작업이 있으면 그것만 받는다(ISSUE-1173 AC5) — 배정 밖 작업만
 *     걷히고, 배정된 것도 없을 때 위의 「전부 삭제」가 선다.
 *   문서류(ISSUE-1187): **문서 하나**의 접근권 상실은 「목록에서 빠짐」으로 와 이 대조가 그대로 걷는다 — 따로
 *   가를 것이 없다. **닻 자체**를 잃었을 때는 소스마다 다르다(실호출 2026-12-05 — 삭제된 닻 기준): Drive 는
 *   200 · 0건이라 이 대조가 그대로 걷고, Dropbox 는 409 `path/not_found` 라 빈 전량으로 접는다(ISSUE-1211 —
 *   전에 가져온 것이 있고 재확인도 같은 답일 때만). OneNote · Evernote · OneDrive 는 재지 않았다 — 실패로 남고 삭제 0 이다.
 *   ⚠️ 커서 지름길을 쓰는 문서류는 Drive · Dropbox 둘이다(#1191 조사, 2026-12-05). 「접근권만 잃음」을 원본의
 *      변경분이 알려 줘야 같은 동기화에 걷힌다 — Drive 는 알려 준다(changes 의 `removed`: 공식 문서
 *      "by deletion or loss of access"), Dropbox 는 삭제만 문서에 있고 공유 해제는 재지 않았다. 알려 주지 않는
 *      경우의 바닥은 전체 대조(#1142 · 지름길 연속 8회마다)다. Evernote 는 매번 목록 전량을 받아 집합으로
 *      비교하므로(`sameSet`) 목록에서 빠지면 그 동기화에 걷힌다 — 커서 지름길이 아니다.
 */
export async function collectSource(
  reader: SourceReader,
  source: IngestSource,
  state: CollectState,
): Promise<CollectedChange[]> {
  const prefixed: VaultReader = {
    list: async () =>
      (await reader.list())
        .filter((f) => isSourceCollectable(f.path, source.kind))
        .map((f) => ({ ...f, path: sourceNotePath(source.id, f.path) })),
    read: (path) => reader.read(path.slice(source.id.length + 2)),
  };
  return reconcile(prefixed, state, null);
}

// ---- 소스별 수집 상태의 영속 — 그래프 홈의 sources.json (collect.json 과 같은 규율) ----

export const SOURCES_STATE_FILE = "sources.json";
export const SOURCES_SCHEMA_VERSION = 1;

export interface SourceStates {
  schema: typeof SOURCES_SCHEMA_VERSION;
  sources: Record<string, CollectState>;
}

export function emptySourceStates(): SourceStates {
  return { schema: SOURCES_SCHEMA_VERSION, sources: {} };
}

export async function loadSourceStates(io: FileIo, vaultDir: string): Promise<SourceStates> {
  const home = await resolveHome(io, vaultDir);
  const text = await io.readText(`${home.dir}/${SOURCES_STATE_FILE}`);
  if (text === null) return emptySourceStates();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new IngestError([`${SOURCES_STATE_FILE} 이 JSON 이 아니다: ${(e as Error).message}`], [{ code: "stateFileBroken", values: { file: SOURCES_STATE_FILE } }]);
  }
  const states = parsed as SourceStates;
  if (states?.schema !== SOURCES_SCHEMA_VERSION || typeof states.sources !== "object" || states.sources === null) {
    throw new IngestError([`${SOURCES_STATE_FILE} 스키마가 맞지 않는다 (기대 ${SOURCES_SCHEMA_VERSION})`], [{ code: "stateFileBroken", values: { file: SOURCES_STATE_FILE } }]);
  }
  return states;
}

export async function saveSourceStates(io: FileIo, vaultDir: string, states: SourceStates): Promise<void> {
  const { dir } = await resolveHome(io, vaultDir);
  await io.mkdir(dir);
  const path = `${dir}/${SOURCES_STATE_FILE}`;
  const tmp = `${path}.tmp`;
  await io.writeText(tmp, JSON.stringify(states));
  await io.rename(tmp, path);
}

/** 해제의 뒷정리 (AC4) — 상태를 지워 재등록이 백지에서 서게 한다. 없는 id 는 무해한 무연산. */
export async function removeSourceState(io: FileIo, vaultDir: string, id: string): Promise<void> {
  const states = await loadSourceStates(io, vaultDir);
  if (!(id in states.sources)) return;
  delete states.sources[id];
  await saveSourceStates(io, vaultDir, states);
}

/**
 * 등록된 소스 전부의 수집 — 목록이 수집의 분모다 (AC4): 해제된 소스는 여기 안 와서 이후 변경이
 * 영영 수집되지 않는다. 산출은 vault 수집과 같은 CollectedChange[] — 호출자가 같은 파이프라인
 * (applyLocal·sendToHub·보류 큐)에 태운다.
 */
export async function collectRegisteredSources(
  io: FileIo,
  vaultDir: string,
  sources: readonly IngestSource[],
  readerFor: (source: IngestSource) => SourceReader,
): Promise<CollectedChange[]> {
  if (sources.length === 0) return [];
  const states = await loadSourceStates(io, vaultDir);
  const out: CollectedChange[] = [];
  for (const source of sources) {
    const state = states.sources[source.id] ?? emptyCollectState();
    states.sources[source.id] = state;
    out.push(...(await collectSource(readerFor(source), source, state)));
  }
  await saveSourceStates(io, vaultDir, states);
  return out;
}

// ---- 이슈 → 노트 md 합성 (ISSUE-529) — GitHub·GitLab·Jira 가 같은 꼴을 쓴다 ----
// 메타데이터는 위키링크 줄로 선다: 수집의 위키링크 승격(설계 결정 ⓓ — related-to·fallback·
// 엔진 0)이 그대로 사람 엣지를 만들어 새 와이어·동사·스키마가 0 이다. 코멘트 본문은 노트에
// 실려 추출 재료가 된다 — 「결의·판정이 코멘트에 산다」 운영 꼴의 수리.

export interface SourceIssueMeta {
  author?: string | null;
  assignees?: string[];
  body: string | null;
}

export interface SourceIssueComment {
  author: string | null;
  /** RFC3339 — 코멘트 절의 시각 표기. */
  createdAt: string;
  bodyMd: string;
}

/** 위키링크 안전화 — 트래커 계정명은 대개 통과: 링크 문법 문자만 접는다. */
export const wikiSafeName = (name: string): string => name.replace(/[[\]|#^\n]/g, "").trim();

export function sourceIssueMd(meta: SourceIssueMeta, comments: readonly SourceIssueComment[]): string {
  const lines: string[] = [];
  const author = meta.author ?? null;
  if (author !== null && wikiSafeName(author) !== "") lines.push(`작성: [[${wikiSafeName(author)}]]`);
  const assignees = (meta.assignees ?? []).map(wikiSafeName).filter((a) => a !== "");
  if (assignees.length > 0) lines.push(`담당: ${assignees.map((a) => `[[${a}]]`).join(" · ")}`);
  if (lines.length > 0) lines.push("");
  lines.push(meta.body ?? "");
  if (comments.length > 0) {
    lines.push("", "## 코멘트");
    for (const c of comments) {
      const who = c.author !== null && wikiSafeName(c.author) !== "" ? `[[${wikiSafeName(c.author)}]]` : "(알 수 없음)";
      lines.push("", `### ${who} — ${c.createdAt}`, "", c.bodyMd);
    }
  }
  return lines.join("\n");
}
