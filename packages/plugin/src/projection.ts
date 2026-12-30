// 동기화 명령의 몸 (ISSUE-372) — 로컬 정본에서 보낼 내용을 만들고, 허브의 판정을 투영 상태에 적는다.
// main.ts 는 옵시디언을 물고 있어 시험이 닿지 않는다: 목적지마다 꼴이 맞는지는 이 파일에서 잰다 (ISSUE-2101).
import {
  computeNotionDelta,
  computePostgresDelta,
  loadProjection,
  recordProjectionResult,
  type GraphStore,
  type Registry,
} from "./core.js";
import type { HubClient, ProjectionWire } from "./hub-client.js";

export interface ProjectionRun {
  /** 보낸 노드와 관계의 수. */
  sent: number;
  result: ProjectionWire;
}

export async function runProjection(
  store: GraphStore,
  registry: Registry,
  hub: Pick<HubClient, "projectTo">,
  dest: "notion" | "postgres",
  now: string,
): Promise<ProjectionRun> {
  const { mapping } = loadProjection(store, dest);
  let sent: number;
  let result: ProjectionWire;
  if (dest === "postgres") {
    const delta = computePostgresDelta(store, registry, mapping);
    sent = delta.nodes.length + delta.edges.length;
    result = await hub.projectTo(dest, { registry, delta, mapping });
  } else {
    const delta = computeNotionDelta(store, registry, mapping);
    sent = delta.nodes.length + delta.edges.length;
    result = await hub.projectTo(dest, { registry, delta, mapping });
  }
  await recordProjectionResult(
    store,
    dest,
    {
      newMappings: result.newMappings,
      syncedLocalIds: result.syncedLocalIds,
      removedLocalIds: result.removedLocalIds,
      failure: (result.failure ?? null) as Parameters<typeof recordProjectionResult>[2]["failure"],
    },
    now,
  );
  return { sent, result };
}
