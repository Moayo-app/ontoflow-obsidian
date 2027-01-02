// Atlassian 수집 어댑터 경계 (ISSUE-314 — moayo-hq#279 B안 편입 ③) — 한 3LO 자격으로
// 수집 둘(벤더 1 · API 2): Jira 이슈는 `updated` 커서 증분(#313 GitHub 꼴), Confluence
// 페이지는 내용 스탬프(#312 GitLab 위키 꼴 — v2 목록이 본문을 동승해 시각 의존이 없다).
// HTTP 는 허브 어댑터(atlassian-http.ts), 자격증명·스코프 규율은 #60 금고가 진다.
// 닻은 둘 다 자격증명에 산다(jiraProjectKey · confluenceSpaceKey) — 사이트 전역은 최소
// 스코프 초과다. 본문은 ADF 로 오고, 변환기(adfToMd)는 결정적이다.
//
// 1비트 (#215 정본 조사):
// - Jira 는 **상수**다 — 줄 수 있는 신호가 없다(accessLevel 은 GET 표면에 없고, isPrivate 는
//   정보량 0, 보안 수준은 의미가 어긋난다) ⇒ 「신호 없음 = 비공유」 상수. 항목에 필드 자체가
//   없는 것이 그 상수의 구조면이다.
// - Confluence 는 **공간 조회표**다(후보 1 채택 — restriction-state 는 상속 보정이 ~2N 이라
//   기각): personal 공간은 소유자 본인 것만 비공유, 남의 personal·그 밖은 공유 신호.
//   조회 실패·모름 = 비공유 (AC2 거짓 공개 금지). 이 신호는 **메타데이터 보존**이다 — 공유
//   그 자체는 구성원 직접 표시가 정본이다 (#218 최종 모델).
//
// ⚠️ 레이트리밋 (AC3) — Confluence 풀은 **앱 전역**이다: 429 재시도는 남의 워크스페이스
// 예산을 태우는 일이라 어댑터에 자동 재시도가 없고, 코어는 중단 + 재개 커서로 돌려준다.
import type { CollectState, VaultFileStat } from "./collect.js";
import { participationOf, type Participation } from "./tracker-participation.js";
import { keptEntryStats, sourceEntryPath, sourceIssueMd, sourceKnownStats, type SourceReader } from "./sources.js";
import { assertPersonalSolo, type PersonalSoloFacts } from "./personal-solo.js";
import type { ConfluenceSynthesisPage } from "./synthesis.js";
import { ATLASSIAN_ALLOWED_SCOPES } from "./oauth-scopes.js"; // 잎 — 금고 본체를 번들로 끌고 가지 않는다

export class AtlassianError extends Error {
  constructor(readonly problems: string[]) {
    super(`Atlassian 수집 거부:\n- ${problems.join("\n- ")}`);
    this.name = "AtlassianError";
  }
}

/** 자격 상실의 명시면 (#313 꼴) — 서버 라우트가 이 꼴만 재연결 안내 상태코드로 번역한다. */
export class AtlassianAuthError extends AtlassianError {
  constructor(problems: string[]) {
    super(problems);
    this.name = "AtlassianAuthError";
  }
}

/**
 * 가져올 Jira 프로젝트가 안 보인다 (ISSUE-1228) — 가져온 것이 없는 연결의 검색 0건 + 프로젝트 404.
 * 토큰은 살아 있으니 재연결 안내가 아니다: 서버 라우트가 「프로젝트 멤버인지 확인」 안내로 번역한다
 * (GitLab 404 · Asana 403 · Linear 팀과 같은 결). 프로젝트 키는 싣지 않는다(「내용 0」).
 */
export class JiraProjectUnreachableError extends AtlassianError {
  constructor() {
    super(["가져올 Jira 프로젝트가 보이지 않는다"]);
    this.name = "JiraProjectUnreachableError";
  }
}

// ---- 스코프 핀 · 레이트리밋 (어댑터 집행) ----

/** 요청 스코프의 전부 — 읽기 셋 + offline_access(refresh 재료): 쓰기 급은 요청 밖이라 즉시 422 다 (AC4). */
export const ATLASSIAN_INGEST_SCOPES = ATLASSIAN_ALLOWED_SCOPES;

export const ATLASSIAN_MIN_INTERVAL_MS = 200;

export class AtlassianApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AtlassianApiError";
  }
}

const isAuthLoss = (e: unknown): e is AtlassianApiError =>
  e instanceof AtlassianApiError && (e.status === 401 || e.status === 404 || (e.status === 403 && e.retryAfterMs === undefined));

function authError(e: AtlassianApiError): AtlassianAuthError {
  return new AtlassianAuthError([
    `연결 자격이 더는 사이트에 닿지 않습니다 (${e.status}) — Atlassian refresh 토큰은 90일 무활동으로 만료되고 연결 소유자를 탑니다: 콘솔에서 Atlassian 을 다시 연결해 주세요`,
  ]);
}

// ---- 클라이언트 경계 — 읽기 연산뿐이다 ----

export interface JiraIssueEntry {
  /** 이슈 키 (예: ONTO-12) — 사이트 안 유일이라 그대로 항목 id 다. */
  key: string;
  summary: string;
  /** RFC3339 updated — 커서의 재료다. */
  updatedAt: string;
  /** ADF JSON 문자열 — md 변환은 코어(adfToMd) 몫이다. */
  descriptionAdf: string | null;
  /** 작성·담당 displayName (ISSUE-529) — fields 동승분: 추가 호출 0. 구 클라이언트는 부재. */
  reporter?: string | null;
  /** Jira 담당자는 단수다 — 합성 경계(sourceIssueMd)의 배열에 코어가 싸 넣는다. */
  assignee?: string | null;
  /** 보고자·담당자의 Atlassian account id (ISSUE-1177) — 참여 대조의 재료다. displayName 으로 대조하지 않는다. */
  reporterId?: string | null;
  assigneeId?: string | null;
  /** 만든 사람의 account id (ISSUE-1692) — 보고자는 바꿀 수 있어 혼자 쓰는 도구 길은 이것으로 본인 글을 가린다. */
  creatorId?: string | null;
}

/** 이슈 코멘트 한 건 (ISSUE-529) — 본문은 ADF 로 오고 md 변환은 코어(adfToMd) 몫이다. */
export interface JiraIssueComment {
  author: string | null;
  authorId?: string | null;
  createdAt: string;
  bodyAdf: string | null;
}

export interface ConfluenceSpaceInfo {
  id: string;
  key: string;
  /** SpaceType enum (global·personal·…) — 비트의 자리다 (#215 후보 1). */
  type: string;
  ownerId: string | null;
}

export interface ConfluencePageEntry {
  id: string;
  title: string;
  /** ADF JSON 문자열 (body-format=atlas_doc_format) — 목록에 본문이 동승한다. */
  adf: string;
  /** 처음 만든 사람 · 마지막으로 고친 사람의 account id (ISSUE-1692 — 변호사 답 질문 5 ②). 모르면 null. */
  authorId?: string | null;
  lastEditorId?: string | null;
}

export interface AtlassianIngestClient {
  /** 연결 사용자의 Atlassian account id — personal 공간 소유 대조의 재료다. */
  myAccountId(): Promise<string>;
  /** updatedAfter 가 null 이면 전량 — JQL 시각 여유·페이지 소비는 어댑터 몫 (초과분은 코어가 거른다). */
  listJiraIssues(projectKey: string, updatedAfter: string | null): Promise<JiraIssueEntry[]>;
  /** 공간 키 → 공간 정보 (없으면 null) — 비트 조회표는 공간 한 건으로 선다. */
  getSpace(spaceKey: string): Promise<ConfluenceSpaceInfo | null>;
  /** 페이지 한 배치 — 커서 페이징을 코어가 돌려야 429 중단·재개가 선다 (AC3). */
  listPageBatch(spaceId: string, cursor: string | null): Promise<{ pages: ConfluencePageEntry[]; nextCursor: string | null }>;
  /** 이슈 코멘트 (ISSUE-529) — **변경 이슈에만** 불린다(코멘트 활동도 updated 를 올리므로 기존
   * 커서가 변경을 공짜로 잡는다). 선택 구현 — 없으면 코멘트 절 없이 간다(구 가짜·구 조립). */
  listJiraComments?(issueKey: string): Promise<JiraIssueComment[]>;
  /**
   * 이 연결에 프로젝트가 보이는가 (ISSUE-1175) — 보이면 true, 프로젝트 404 면 false. 사이트가 안 보이면(0곳)
   * 던진다: 그것은 자격 상실이라 재연결 안내로 간다. **가져온 것이 있는 연결에만** 불린다. 선택 구현 —
   * 없으면 접근권 상실을 가르지 않는다(전량 대조가 지금처럼 빈 목록으로 걷는다).
   */
  jiraProjectVisible?(projectKey: string): Promise<boolean>;
  /**
   * 혼자 쓰는 도구 길의 조건 사실 (ISSUE-1692) — 닻은 `<Jira 프로젝트 키>/<Confluence 공간 키>` 꼴이다. 선택 구현: 없거나
   * 던지면 「확인하지 못했다」다.
   */
  personalFacts?(anchor: string): Promise<PersonalSoloFacts>;
}

export interface AtlassianPullOptions {
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 조건을 먼저 확인하고 본인이 쓴 글만 읽는다. */
  personal?: boolean;
  ownerAttested?: boolean;
  /** 조건 확인의 닻 — 그 연결의 `<Jira 프로젝트 키>/<Confluence 공간 키>`. 사람은 두 제품을 합쳐 센다. */
  anchor?: string;
}

/** 혼자 쓰는 도구 길의 첫 문 — 그 길이 아니면 null. 깨졌거나 확인하지 못하면 여기서 멈춘다(본문 요청 0). */
async function soloGate(client: AtlassianIngestClient, options: AtlassianPullOptions): Promise<string | null> {
  if (options.personal !== true) return null;
  return assertPersonalSolo(client.personalFacts?.bind(client), options.anchor ?? "", options.ownerAttested === true);
}

// ---- ADF → md — 결정적 변환: 같은 입력은 같은 출력이다 (스탬프의 전제) ----

type AdfNode = { type?: unknown; text?: unknown; attrs?: Record<string, unknown>; content?: unknown };

function inlineText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return "";
  return nodes
    .map((raw) => {
      const n = raw as AdfNode;
      if (n.type === "text") return typeof n.text === "string" ? n.text : "";
      if (n.type === "hardBreak") return "\n";
      if (n.type === "mention" || n.type === "emoji") {
        const t = n.attrs?.text;
        return typeof t === "string" ? t : "";
      }
      return inlineText(n.content);
    })
    .join("");
}

function blockMd(raw: unknown, depth: number): string[] {
  const n = raw as AdfNode;
  const children = Array.isArray(n.content) ? n.content : [];
  if (n.type === "paragraph") {
    const text = inlineText(children);
    return text.length === 0 ? [] : [text];
  }
  if (n.type === "heading") {
    const level = typeof n.attrs?.level === "number" ? Math.min(Math.max(n.attrs.level, 1), 6) : 1;
    return [`${"#".repeat(level)} ${inlineText(children)}`];
  }
  if (n.type === "codeBlock") {
    return ["```\n" + inlineText(children) + "\n```"];
  }
  if (n.type === "blockquote") {
    return children.flatMap((c) => blockMd(c, depth)).map((line) => `> ${line}`);
  }
  if (n.type === "bulletList" || n.type === "orderedList") {
    const marker = n.type === "bulletList" ? "-" : "1.";
    const lines = children.flatMap((item) => {
      const itemNode = item as AdfNode;
      const inner = (Array.isArray(itemNode.content) ? itemNode.content : []).flatMap((c) => blockMd(c, depth + 1));
      return inner.map((line, i) => `${"  ".repeat(depth)}${i === 0 ? `${marker} ` : "  "}${line}`);
    });
    // 목록은 한 블록이다 — 항목 사이를 빈 줄 없이 잇는다 (doc 결합은 블록 사이에 빈 줄을 둔다).
    return lines.length === 0 ? [] : [lines.join("\n")];
  }
  if (n.type === "rule") return ["---"];
  // 모르는 블록은 자식으로 내려간다 — 표·패널 등도 텍스트는 건진다 (결정적 폴백).
  return children.flatMap((c) => blockMd(c, depth));
}

/** ADF JSON 문자열 → markdown. null 은 빈 본문이고, JSON·꼴이 어긋나면 명시 거부다 (닫힌 기본). */
export function adfToMd(adf: string | null): string {
  if (adf === null) return "";
  let doc: unknown;
  try {
    doc = JSON.parse(adf);
  } catch {
    throw new AtlassianError(["본문이 ADF JSON 이 아니다 — 공급자 응답 꼴이 어긋난다"]);
  }
  if (typeof doc !== "object" || doc === null || (doc as AdfNode).type !== "doc") {
    throw new AtlassianError(["본문 루트가 ADF doc 이 아니다 — 공급자 응답 꼴이 어긋난다"]);
  }
  const raw = (doc as AdfNode).content;
  const content = Array.isArray(raw) ? raw : [];
  // 기계 마커 문단 (#617) — 첫 문단의 마커 자구를 frontmatter 마커로 접는다: 재수집이
  // collect.isMachineAuthored 로 스스로 걸러진다 (OneNote 의 meta → frontmatter 접기와 같은
  // 기전 — AC3 꼴). 이 자구를 첫 문단에 직접 쓴 사용자 페이지는 기계 소유물로 읽혀
  // 가져오기에서 빠진다 — 마커 소유 의미론 그대로다.
  const first = content[0] as AdfNode | undefined;
  const machine = first?.type === "paragraph" && inlineText(first.content).trim() === CONFLUENCE_MARKER_TEXT;
  const md = (machine ? content.slice(1) : content).flatMap((c) => blockMd(c, 0)).join("\n\n");
  return machine ? `---\nwritten-by: ontoflow\n---\n${md}` : md;
}

// ---- Confluence 합성 출고 (#617) — 쓰기 방향: md → ADF. 수집(읽기 전용 결의 무변)과
// 자격증명 분리이고, 메아리 차단은 마커 문단이다 (ADF 에는 숨은 메타 채널이 없다) ----

export const CONFLUENCE_MARKER_TEXT = "written-by: ontoflow";

/**
 * 합성 노트(#59) md → Confluence ADF 문서 — 결정적 역변환: 마커 문단이 먼저 서고, 꼴은
 * decideSynthesis 산출(제목·요약·섹션 머리글·불릿)의 블록 집합만 안다. 위키링크는 자구
 * 그대로다 — 노드 이름은 원문 그대로가 작성 규칙 1(`docs/guides/synthesis-note-style.md`)이다.
 */
export function synthesisPageAdf(md: string): string {
  const text = (t: string): { type: "text"; text: string }[] => [{ type: "text", text: t }];
  const blocks: Record<string, unknown>[] = [{ type: "paragraph", content: text(CONFLUENCE_MARKER_TEXT) }];
  let bullets: string[] = [];
  const flushBullets = (): void => {
    if (bullets.length === 0) return;
    blocks.push({
      type: "bulletList",
      content: bullets.map((b) => ({ type: "listItem", content: [{ type: "paragraph", content: text(b) }] })),
    });
    bullets = [];
  };
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (line === "") {
      flushBullets();
      continue;
    }
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2).trim());
      continue;
    }
    flushBullets();
    const h = /^(#{1,6}) (.*)$/.exec(line);
    if (h !== null) blocks.push({ type: "heading", attrs: { level: h[1]?.length ?? 1 }, content: text(h[2] ?? "") });
    else blocks.push({ type: "paragraph", content: text(line) });
  }
  flushBullets();
  return JSON.stringify({ type: "doc", version: 1, content: blocks });
}

export interface AtlassianSynthesisClient {
  /** 공간 키 아래 페이지 생성 — ADF 본문 그대로 싣는다. 공간 해석(키→id)·전송은 어댑터 몫이다. */
  createPage(spaceKey: string, title: string, adf: string): Promise<{ id: string; version: number }>;
  /** 지금 연결된 사이트의 id. */
  site(): Promise<string>;
  /** 본문 바꿔 쓰기 — `version` 은 지금 버전 + 1 이어야 한다. */
  updatePage(id: string, title: string, adf: string, version: number): Promise<void>;
  /** 제목만 바꾸고 지금 버전을 돌려준다 — 읽기 권한 없이 버전을 아는 길이다. */
  retitlePage(id: string, title: string): Promise<{ version: number }>;
}

/**
 * 정리된 노트를 페이지 하나에 쓴다 (ISSUE-2075) — 전에 만든 페이지가 있으면 고쳐 쓰고, 없거나 지워졌으면 새로 만든다.
 * 사람이 그 페이지를 고쳤으면 적어 둔 버전이 어긋난다. 그때는 제목 바꾸기의 답으로 지금 버전을 알아낸다.
 */
export async function deliverConfluenceSynthesis(
  client: AtlassianSynthesisClient,
  space: string,
  title: string,
  md: string,
  prev: ConfluenceSynthesisPage | null,
): Promise<ConfluenceSynthesisPage> {
  const adf = synthesisPageAdf(md);
  const site = await client.site();
  const own = prev !== null && prev.site === site && prev.space === space ? prev : null;
  const status = (e: unknown) => (e instanceof AtlassianApiError ? e.status : null);
  const overwrite = async (page: ConfluenceSynthesisPage, name: string): Promise<ConfluenceSynthesisPage> => {
    let version = page.version + 1;
    try {
      await client.updatePage(page.id, name, adf, version);
    } catch (e) {
      if (status(e) !== 400 && status(e) !== 409) throw e;
      version = (await client.retitlePage(page.id, name)).version + 1;
      await client.updatePage(page.id, name, adf, version);
    }
    return { ...page, version };
  };
  const write = async (name: string): Promise<ConfluenceSynthesisPage> => {
    if (own !== null) {
      try {
        return await overwrite(own, name);
      } catch (e) {
        if (status(e) !== 404) throw e;
      }
    }
    return { site, space, ...(await client.createPage(space, name, adf)) };
  };
  try {
    return await write(title);
  } catch (e) {
    // 한 공간에 같은 제목의 페이지는 둘일 수 없다.
    if (status(e) !== 400) throw e;
    return write(`${title} (OntoFlow)`);
  }
}

// ---- 내용 스탬프 (FNV-1a 32bit) — #312 위키와 같은 결: 결정적·무변 재수집 0 ----

export function atlassianContentStamp(md: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < md.length; i += 1) {
    h ^= md.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ---- Jira — 커서 증분 (AC1, #313 꼴) ----

export interface JiraPulledItem {
  id: string;
  title: string;
  mtime: number;
  md: string | null;
  // 1비트 필드가 없다 — Jira 는 신호를 못 줘 「신호 없음 = 비공유」 상수다 (#215 결).
  /** 호출자의 참여 꼴 (ISSUE-1177) — 부재 = 적어 둔 값을 그대로 둔다. */
  participation?: Participation;
}

export interface JiraPull {
  cursor: string | null;
  unchanged: boolean;
  items: JiraPulledItem[];
  /** 이 연결의 나를 알았는가 (ISSUE-1177) — 무변 묶음에는 없다. */
  viewerKnown?: boolean;
  /** 접근권 상실 (ISSUE-1175) — 항목 0 · 커서 없음과 함께 선다: 대조가 그 프로젝트 유래를 전부 걷는다. */
  accessLost?: true;
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 본인이 쓰지 않아 건너뛴 이슈와 댓글의 수. */
  othersSkipped?: number;
  /** 읽지 않고 그대로 두는 항목 — 전에 가져온 것은 지우지 않는다. */
  kept?: string[];
}

export interface JiraKnown {
  cursor: string | null;
  files: Record<string, number>;
  /** 접근권을 잃어 걷힌 적이 있는 연결 (ISSUE-1228) — 가져온 것이 없어도 같은 답을 「여전히 못 들어간다」로 읽는다. */
  accessLost?: boolean;
}

const jiraId = (key: string): string => key;

const JIRA_ACCESS_LOST: JiraPull = { cursor: null, unchanged: false, items: [], viewerKnown: true, accessLost: true };

/**
 * 접근권 상실 판정 (ISSUE-1175 · 실호출 2026-12-06, OAuth 경로) — 프로젝트 역할에서만 빠지면 Jira 는 검색에
 * **오류 없이 200 · 0건**을 준다(변경분 질의도 0건). 그래서 변경 0 지름길이 그것을 「무변」으로 닫아, 전체 대조
 * 바닥(8회, #1142)까지 지우지 못했다. 검색 0건 자리에서 프로젝트를 한 번 묻는다:
 *   ① 지울 것이 있다(known 에 항목 · 또는 걷힌 적이 있다) — 변경 0 지름길은 그때만 묻는다. 전량 0건은
 *      가져온 것이 없던 연결도 묻는다: 안 보이면 조용한 빈 수집 대신 「멤버인지 확인」 안내다(ISSUE-1228)
 *   ② 사이트가 보인다 — 사이트에서 빠졌거나 동의를 철회하면 사이트 목록이 0곳이라 어댑터가 던지고,
 *      그것은 자격 상실(재연결 안내 · 삭제 0)로 간다
 *   ③ 프로젝트가 404 다 — 보이면 정말로 변경 0 이다(AC4: 본문 재수집 · 추출 · 크레딧 0 그대로)
 * 지름길의 비용은 「변경 0 일 때 프로젝트 조회 1회」가 늘 뿐이다 — #1175 구현 메모 「호출 1회로 끝나야 한다」.
 * ⚠️ 프로젝트 삭제 · 키 변경도 같은 꼴이다. 원본에 없으면 지우는 것이 「부재 = 삭제」(#55)다.
 */
async function jiraProjectHidden(client: AtlassianIngestClient, projectKey: string): Promise<boolean> {
  if (client.jiraProjectVisible === undefined) return false;
  return !(await client.jiraProjectVisible(projectKey));
}

const jiraHasKnown = (known: JiraKnown): boolean => Object.keys(known.files ?? {}).length > 0 || known.accessLost === true;

/**
 * 허브 면의 증분 판정 — ① 커서가 있으면 델타로 무변을 싸게 가린다 (어댑터의 JQL 시각 여유
 * 때문에 과거분이 섞여 와도 코어가 > 로 거른다 — 놓침 0·중복 0). ② 변경이 있거나 첫 수집이면
 * 전량 재목록 — 본문은 스탯 대조로 변경분만 실린다. 자격 상실은 명시 오류다 (#313 꼴).
 */
export async function pullJiraChanges(client: AtlassianIngestClient, projectKey: string, known: JiraKnown, options: AtlassianPullOptions = {}): Promise<JiraPull> {
  const mine = await soloGate(client, options);
  let issues: JiraIssueEntry[];
  try {
    if (known.cursor !== null) {
      const cursor = known.cursor;
      const delta = (await client.listJiraIssues(projectKey, cursor)).filter((i) => i.updatedAt > cursor);
      if (delta.length === 0) {
        return jiraHasKnown(known) && (await jiraProjectHidden(client, projectKey)) ? JIRA_ACCESS_LOST : { cursor, unchanged: true, items: [] };
      }
    }
    issues = await client.listJiraIssues(projectKey, null);
    // 전량 0건 — 가져온 것이 있던 연결이면 걷고(#1175), 없던 연결이면 「멤버인지 확인」으로 말한다(#1228).
    // 빈 프로젝트는 보이므로 그대로 빈 수집이다(늘어난 것은 조회 1회).
    if (issues.length === 0 && (await jiraProjectHidden(client, projectKey))) {
      if (jiraHasKnown(known)) return JIRA_ACCESS_LOST;
      throw new JiraProjectUnreachableError();
    }
  } catch (e) {
    if (isAuthLoss(e)) throw authError(e);
    throw e;
  }
  // 이 연결의 나 (ISSUE-1177) — 못 읽으면 참여 꼴을 싣지 않는다. 자격 상실은 위 목록 호출이 이미 제 꼴로 냈다.
  let me: string | null = null;
  try {
    me = await client.myAccountId();
  } catch {
    me = null;
  }
  const items: JiraPulledItem[] = [];
  let cursor = known.cursor;
  let othersSkipped = 0;
  const kept: string[] = [];
  for (const issue of issues) {
    const mtime = Date.parse(issue.updatedAt);
    if (Number.isNaN(mtime)) throw new AtlassianError([`이슈 수정 시각이 날짜가 아니다: ${jiraId(issue.key)}`]);
    if (cursor === null || issue.updatedAt > cursor) cursor = issue.updatedAt;
    // 코멘트는 변경 이슈에만 (ISSUE-529) — 무변 항목은 본문도 코멘트도 다시 나르지 않는다.
    const changed = known.files[jiraId(issue.key)] !== mtime;
    // 혼자 쓰는 도구 길 (ISSUE-1692) — 본인이 만들지 않은 이슈는 본문도 댓글도 읽지 않는다. 전에 가져온 것은 남긴다.
    if (mine !== null && changed && issue.creatorId !== mine) {
      othersSkipped += 1;
      if (known.files[jiraId(issue.key)] !== undefined) kept.push(jiraId(issue.key));
      continue;
    }
    let md: string | null = null;
    let commenters: (string | null | undefined)[] | null = null;
    if (changed) {
      let comments: JiraIssueComment[];
      try {
        comments = client.listJiraComments === undefined ? [] : await client.listJiraComments(issue.key);
      } catch (e) {
        if (isAuthLoss(e)) throw authError(e);
        throw e;
      }
      if (mine !== null) {
        const all = comments.length;
        comments = comments.filter((c) => c.authorId === mine);
        othersSkipped += all - comments.length;
      }
      md = sourceIssueMd(
        { author: issue.reporter, assignees: issue.assignee == null ? [] : [issue.assignee], body: adfToMd(issue.descriptionAdf) },
        comments.map((c) => ({ author: c.author, createdAt: c.createdAt, bodyMd: adfToMd(c.bodyAdf) })),
      );
      commenters = comments.map((c) => c.authorId);
    }
    const participation = participationOf(me, [issue.reporterId, issue.assigneeId], commenters);
    items.push({
      id: jiraId(issue.key),
      title: issue.summary,
      mtime,
      md,
      ...(participation === undefined ? {} : { participation }),
    });
  }
  return { cursor, unchanged: false, items, viewerKnown: me !== null, ...(mine === null ? {} : { othersSkipped, kept }) };
}

// ---- Confluence — 내용 스탬프 + 전역 예산 가드 (AC2·AC3) ----

export interface ConfluencePulledItem {
  id: string;
  title: string;
  mtime: number;
  md: string | null;
  /**
   * 소스의 공유 신호 환원 (#215 후보 1) — 공유 그 자체가 아니다: 공유는 구성원 직접 표시가
   * 정본(#218)이고, 이 값은 보존 메타데이터다. false = 본인 personal 공간 또는 모름 (AC2).
   */
  sharedSignal: boolean;
}

export interface ConfluencePull {
  /** false 면 전역 레이트리밋으로 중단됐다 — resumeCursor 로 이어 받는다 (AC3). */
  complete: boolean;
  /** 중단 지점의 페이지 커서 — complete 면 null. */
  resumeCursor: string | null;
  /** true 면 중단 지점에서 이어 받은 **꼬리** 목록이다 — 단독으론 전량이 아니라서
   * reader 가 거부한다: combine 으로 머리와 붙여야 완결이다 (AC3 안전면). */
  tail: boolean;
  unchanged: boolean;
  items: ConfluencePulledItem[];
  /** 혼자 쓰는 도구 길 (ISSUE-1692) — 처음 만든 사람이나 마지막으로 고친 사람이 본인이 아니라 건너뛴 페이지의 수. */
  othersSkipped?: number;
  /** 읽지 않고 그대로 두는 항목 — 전에 가져온 것은 지우지 않는다. */
  kept?: string[];
}

export interface ConfluenceKnown {
  resumeCursor: string | null;
  files: Record<string, number>;
}

const confluenceId = (pageId: string): string => `c-${pageId}`;

function spaceSignal(space: ConfluenceSpaceInfo, myAccountId: string): boolean {
  // personal 공간: 소유자 본인 것만 비공유 — 남의 personal 에 닿았다는 것이 공유의 증거다.
  // 소유자를 모르면(필드 부재) 비공유다 — 거짓 공개 금지 (AC2).
  if (space.type === "personal") return space.ownerId !== null && space.ownerId !== myAccountId;
  // 모르는 type 도 비공유 쪽이다 — enum 밖 값은 「모름」이다.
  const KNOWN_OPEN = ["global", "collaboration", "knowledge_base", "system", "onboarding", "xflow_sample_space"];
  return KNOWN_OPEN.includes(space.type);
}

/**
 * 공간 조회 1회 + 페이지 배치 루프 — 배치 중 429 를 만나면 **그 자리에서 중단**하고 재개
 * 커서를 돌려준다 (AC3 — 어댑터에 자동 재시도가 없고, 여기서도 더 묻지 않는다: 전역 풀을
 * 태우지 않는 것이 가드다). 중단 묶음은 complete=false 라 reader 가 거부한다 — 이어 받아
 * combineConfluencePulls 로 완결한 뒤에 투입한다.
 */
export async function pullConfluencePages(
  client: AtlassianIngestClient,
  spaceKey: string,
  known: ConfluenceKnown,
  options: AtlassianPullOptions = {},
): Promise<ConfluencePull> {
  const mine = await soloGate(client, options);
  let othersSkipped = 0;
  const kept: string[] = [];
  let me: string;
  let space: ConfluenceSpaceInfo | null;
  try {
    me = await client.myAccountId();
    space = await client.getSpace(spaceKey);
  } catch (e) {
    if (isAuthLoss(e)) throw authError(e);
    throw e;
  }
  if (space === null) throw new AtlassianError([`공간을 찾을 수 없다: ${spaceKey} — 공간 키를 다시 확인한다`]);
  const signal = spaceSignal(space, me);
  const tail = known.resumeCursor !== null;
  const items: ConfluencePulledItem[] = [];
  let cursor = known.resumeCursor;
  for (;;) {
    let batch: { pages: ConfluencePageEntry[]; nextCursor: string | null };
    try {
      batch = await client.listPageBatch(space.id, cursor);
    } catch (e) {
      if (e instanceof AtlassianApiError && e.status === 429) {
        return { complete: false, resumeCursor: cursor, tail, unchanged: false, items, ...(mine === null ? {} : { othersSkipped, kept }) };
      }
      if (isAuthLoss(e)) throw authError(e);
      throw e;
    }
    for (const page of batch.pages) {
      // 혼자 쓰는 도구 길 (ISSUE-1692 · 변호사 답 질문 5 ②) — 처음 만든 사람과 마지막으로 고친 사람이 모두 본인인 페이지만.
      // 모르면 본인 글로 치지 않는다. 전에 가져온 것은 남긴다.
      if (mine !== null && (page.authorId !== mine || page.lastEditorId !== mine)) {
        othersSkipped += 1;
        if (known.files[confluenceId(page.id)] !== undefined) kept.push(confluenceId(page.id));
        continue;
      }
      const md = adfToMd(page.adf);
      const stamp = atlassianContentStamp(md);
      items.push({
        id: confluenceId(page.id),
        title: page.title,
        mtime: stamp,
        md: known.files[confluenceId(page.id)] === stamp ? null : md,
        sharedSignal: signal,
      });
    }
    if (batch.nextCursor === null) break;
    cursor = batch.nextCursor;
  }
  // 완결 목록이 섰다 — 무변 판정: 전 항목 스탬프 일치 + known 의 부재(삭제) 없음.
  // 꼬리 목록에선 부재 대조가 거짓 삭제라 무변 판정을 하지 않는다 (combine 뒤의 전량이 정본).
  const solo = mine === null ? {} : { othersSkipped, kept };
  if (tail) return { complete: true, resumeCursor: null, tail, unchanged: false, items, ...solo };
  const current = new Set([...items.map((i) => i.id), ...kept]);
  const removed = Object.keys(known.files).some((id) => id.startsWith("c-") && !current.has(id));
  const changed = removed || items.some((i) => i.md !== null);
  return { complete: true, resumeCursor: null, tail, unchanged: !changed, items, ...solo };
}

/** 중단된 묶음 잇기 (AC3) — 앞 묶음의 항목에 뒤 묶음을 이어 붙인다. 완결은 뒤 묶음이,
 * 머리 여부는 앞 묶음이 정한다 — 처음부터 받은 사슬만 combine 끝에 reader 를 통과한다. */
export function combineConfluencePulls(first: ConfluencePull, next: ConfluencePull): ConfluencePull {
  if (first.complete) throw new AtlassianError(["이미 완결된 묶음이다 — 이을 것이 없다"]);
  return {
    complete: next.complete,
    resumeCursor: next.resumeCursor,
    tail: first.tail,
    unchanged: false,
    items: [...first.items, ...next.items],
    ...(first.othersSkipped === undefined && next.othersSkipped === undefined
      ? {}
      : { othersSkipped: (first.othersSkipped ?? 0) + (next.othersSkipped ?? 0), kept: [...(first.kept ?? []), ...(next.kept ?? [])] }),
  };
}

// ---- 플러그인 면 — #55 수집 상태 접점 ----

export function jiraKnownOf(state: CollectState, sourceId: string): JiraKnown {
  const cursor = state.cursor;
  return { cursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

export function confluenceKnownOf(state: CollectState, sourceId: string): ConfluenceKnown {
  const cursor = state.cursor;
  return { resumeCursor: typeof cursor === "string" ? cursor : null, files: sourceKnownStats(state, sourceId) };
}

function readerOf(items: { id: string; title: string; mtime: number; md: string | null }[], keep: VaultFileStat[] = []): SourceReader {
  const byPath = new Map(items.map((f) => [sourceEntryPath({ id: f.id, title: f.title }), f]));
  return {
    async list(): Promise<VaultFileStat[]> {
      const listed = [...byPath.keys()].map((path) => ({ path, mtime: byPath.get(path)?.mtime ?? 0, size: 0 }));
      // 혼자 쓰는 도구 길이 건너뛴 항목(ISSUE-1692) — 전에 가져온 것은 지우지 않는다.
      return [...listed, ...keep.filter((k) => !byPath.has(k.path))];
    },
    async read(path: string): Promise<string> {
      const file = byPath.get(path);
      if (!file || file.md === null) {
        throw new AtlassianError([`본문이 실려 오지 않은 항목이다 — known 과 수집 상태가 어긋난다: ${path}`]);
      }
      return file.md;
    },
  };
}

/** Jira 묶음을 #55 경계로 편다 — 무변 묶음은 명시 거부 (빈 목록 = 전체 삭제 오판 방지). */
export function jiraPulledReader(pull: JiraPull, state?: CollectState, sourceId = "jira"): SourceReader {
  if (pull.unchanged) {
    throw new AtlassianError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  return readerOf(pull.items, state === undefined ? [] : keptEntryStats(state, sourceId, pull.kept));
}

/** Confluence 묶음을 #55 경계로 편다 — 무변·**미완결** 묶음은 명시 거부: 부분 목록을
 * reconcile 에 들이밀면 뒷부분 전체가 삭제로 오판된다 (AC3 의 안전면). */
export function confluencePulledReader(pull: ConfluencePull, state?: CollectState, sourceId = "confluence"): SourceReader {
  if (pull.unchanged) {
    throw new AtlassianError(["무변 묶음이다 — 수집을 건너뛴다 (reconcile 에 들이밀면 전체 삭제로 오판한다)"]);
  }
  if (!pull.complete || pull.tail) {
    throw new AtlassianError(["미완결·꼬리 묶음이다 — resumeCursor 로 이어 받아 combine 한 뒤 투입한다 (AC3 — 부분 목록은 전체 삭제로 오판된다)"]);
  }
  return readerOf(pull.items, state === undefined ? [] : keptEntryStats(state, sourceId, pull.kept));
}
