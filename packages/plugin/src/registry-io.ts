// 등록부 파일의 플러그인 쪽 입출력 — 그래프 홈의 registry.yml (vault 안 파일, moayo-hq#271).
// SQLite 모드에선 이 파일이 등록부의 자리이고, PG 모드에선 시작 적재가 덮고 flush 가 되미는 작업
// 사본이다(등록부의 자리는 사용자 PG — sync.ts loadPgCanonical · ISSUE-937: 옛 「정본은 이 파일」은 #63 이전의 말).
import {
  REGISTRY_FILE,
  parseRegistry,
  resolveHome,
  serializeRegistry,
  type FileIo,
  type Registry,
} from "./core.js";
import { PluginError } from "./plugin-error.js";

export async function loadRegistryFile(io: FileIo, vaultDir: string): Promise<Registry> {
  const home = await resolveHome(io, vaultDir);
  const text = await io.readText(`${home.dir}/${REGISTRY_FILE}`);
  if (text === null) {
    throw new PluginError(`등록부가 없다: ${home.dir}/${REGISTRY_FILE} — openVault 가 먼저다`, [{ code: "registryMissing" }]);
  }
  return parseRegistry(text);
}

export async function saveRegistryFile(io: FileIo, vaultDir: string, registry: Registry): Promise<void> {
  const home = await resolveHome(io, vaultDir);
  const path = `${home.dir}/${REGISTRY_FILE}`;
  const tmp = `${path}.tmp`;
  await io.writeText(tmp, serializeRegistry(registry));
  await io.rename(tmp, path);
}
