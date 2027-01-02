// 공유 투영이 받는 행의 꼴 — 타입뿐이다.
// `pg-store.ts` 는 플러그인과 함께 공개 미러에 실리고 `org-graph.ts` 는 서버 전용이라, 둘이 함께 쓰는 꼴을 여기 둔다.
// `org-graph.ts` 에 두면 미러의 타입 검사가 그 파일을 찾지 못해 멈춘다(플러그인 1.2.4 준비에서 실측).
import type { PathNameEvidence } from "./path-name.js";

export interface SharedNode {
  id: string;
  name: string;
  kind: string;
  path: string | null;
  props: string;
}

/** 공유 투영의 재료 — 작업본(전량)에서도, 공유분만 읽은 SQL(`org-shared-pg.ts`)에서도 같은 꼴로 온다. */
export interface SharedRows {
  shares: readonly { kind: string; ref: string }[];
  edges: readonly {
    id: string;
    s: string;
    v: string;
    o: string;
    confidence: number;
    fallback: number;
    by: string;
    src_note: string | null;
    src_lost: number;
  }[];
  nodes: readonly SharedNode[];
  aliases: readonly { node_id: string; alias: string }[];
  /** 경로 꼴 이름의 근거 (ISSUE-1882) — 공유분이 아니라 그 멤버의 그래프 **전체**에서 온다. */
  pathNames: PathNameEvidence;
  /** 콘솔에서 공유한 캡처의 제목 (ISSUE-1769) — `shareTitlesOf`. */
  titles?: ReadonlyMap<string, string>;
}

/** 같은 이슈로 이어진 지식의 재료 (ISSUE-2090) — 이름과 근거 문장이 든 채라 `projectIssueLinks` 를 지나야 나간다. */
export interface PeerIssueRow {
  /** `schemas` 의 자리. */
  m: number;
  id: string;
  s: string;
  sName: string;
  v: string;
  o: string;
  oName: string;
  confidence: number;
  fallback: number;
  by: string;
  note: string;
  excerpt: string;
}
