// 옵시디언 진입점 — 조립만 한다: 수집(F1) 배선 · S1/S2 화면 · 커맨드 · 설정 (이슈 #42).
// 판단은 전부 코어와 뷰모델(screens·sync·commands)에 있다 — 이 파일은 옵시디언 API 와의 접착뿐이다.
import { Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, getLanguage, requireApiVersion, type App, type SettingDefinitionItem } from "obsidian";
import {
  FALLBACK_VERB_ID,
  SOURCE_KINDS,
  SUPERCLASSES,
  chooseVault,
  collectApiSource,
  collectGitHubSources,
  removedByAccessLoss,
  collectRegisteredSources,
  isApiSourceKind,
  firstIndexHighlights,
  connectHub,
  bearSourceReader,
  designateHome,
  designateSynthesisDir,
  openSqlDatabase,
  readBearNotes,
  grantConsent,
  loadSynthesisState,
  saveSynthesisState,
  loadCollectState,
  loadHoldQueue,
  loadOnboarding,
  loadReviewQueue,
  saveReviewQueue,
  settleRewind,
  markShared,
  noteShareEffect,
  openVault,
  retractShare,
  registerSource,
  removeSourceState,
  suggestVerbId,
  sourceIdFromFolder,
  guessSourceKind,
  unregisterSource,
  type CanonicalDump,
  type CollectedChange,
  type FileIo,
  loadConfluencePage,
  saveConfluencePage,
  type IngestSource,
  type SourceReader,
  type GraphStore,
  type NoteShareEffect,
  type SourceKind,
  type Superclass,
  type VaultReader,
} from "./core.js";
import { HubClientError, hubClient, vaultClosed, type Extractor, type HubClient, type IngestSourcesInfo } from "./hub-client.js";
import { obsidianFetch } from "./net.js";
import { runProjection } from "./projection.js";

// 문구 한 벌 (ISSUE-368) — 로케일은 로드 시 한 번: 옵시디언 언어 변경은 재시작을 동반한다.
// getLanguage 는 @since 1.8.7 — minAppVersion(1.8.7) 플로어 안이다(도입 버전의 정본은 d.ts 의
// @since, 패치 버전까지 — 1.8.0 선언은 심사 Error 였다). typeof 가드는 바인딩을 안 드는
// 테스트 더블(모의 obsidian 모듈)의 방어다.
const LOCALE = detectLocale(typeof getLanguage === "function" ? getLanguage() : "en");
const P = PLUGIN_STRINGS[LOCALE];
/** 알림의 {msg} — 오류의 문장을 그대로 싣지 않는다(코어와 서버의 문장은 한국어 한 벌이다 · ISSUE-1793). */
const why = (e: unknown): string => errorText(LOCALE, e);

// 확신 밴드 (ISSUE-372) — 경계는 추출 게이트의 관례(0.8 고확신)와 0.5 중간선이다.
/**
 * 버튼·입력이 많은 줄은 그것들을 이름·설명 아래 줄로 내린다 — 한 줄에 두면 이름·설명 칸이
 * 눌려 영어에서는 폭 0 으로 사라졌다(소스 등록 · 온보딩 첫 줄 · 어긋나는 관계).
 */
function stackControls(setting: Setting): Setting {
  // 스타일은 setCssStyles 로만 — style 속성에 직접 대입하면 포털 심사 Error 다(1.2.1 Review branch 실측).
  setting.settingEl.setCssStyles({ flexWrap: "wrap" });
  setting.infoEl.setCssStyles({ flex: "1 1 100%", marginInlineEnd: "0" });
  setting.controlEl.setCssStyles({ flex: "1 1 100%", flexWrap: "wrap", justifyContent: "flex-start", marginTop: "8px" });
  return setting;
}

const confidenceBand = (v: number): string => (v >= 0.8 ? P.confidenceHigh : v >= 0.5 ? P.confidenceMid : P.confidenceLow);
import { errorText, findingText, highlightText, superclassName, verbName, verbOption } from "./locale-text.js";
import { PluginError } from "./plugin-error.js";
import { configureEmbeddedSqlJs } from "./sql-wasm.js";
import { desktopVaultPath, mcpConfigSnippet } from "./mcp-config.js";
import { PLUGIN_VAULT_DIR, obsidianFileIo } from "./obsidian-io.js";
import { BEAR_DEFAULT_ROOT, bearDbPath, isMacDesktop, nodeBearFs, readBearDbBytes } from "./bear-io.js";
import { electronFolderPicker } from "./folder-picker.js";
import { folderSourceReader, nodeFolderFs } from "./source-io.js";
import { PERSONAL_MOVES, pendingMoves, settleMoves } from "./note-moves.js";
import { loadRegistryFile } from "./registry-io.js";
import { PLUGIN_STRINGS, detectLocale, fmt } from "./strings.js";
import {
  retractInferenceAction,
  dismissInferenceAction,
  acceptMergeAction,
  acceptTypingAction,
  confirmVerbAction,
  onboardingView,
  rejectMergeAction,
  rejectTypingAction,
  typingHint,
  rejectVerbAction,
  revertActed,
  reviewView,
  shareConfirmView,
  updateOnboarding,
} from "./screens.js";
import { BATCH_NOTES_DEFAULT, DEFAULT_SETTINGS, byoEndpointOf, clampBatchNotes, parseSettings, type PluginSettings } from "./settings.js";
import {
  EVENT_QUIET_MS,
  drainPgInbox,
  runResurface,
  applyLocal,
  clearMissingNotes,
  catchUp,
  collectEvents,
  extractorFor,
  flushPgCanonicalWithRewind,
  IndexAllHeldError,
  IndexRunElsewhere,
  IndexRunStopped,
  inspectInterruptedIndex,
  loadIndexRun,
  sendToHubInBatches,
  backfillVaultLinks,
  holdBareNotes,
  holdForLater,
  loadPgCanonical,
  nextFlushDelay,
  observedFromEvents,
  projectWorkspace,
  promoteProjectionEdits,
  reholdFromDispatch,
  rewindAndCatchUp,
  runInitialIndex,
  runSynthesis,
  sendHeld,
  settleHeld,
  touchedPaths,
  withoutHeld,
  workspaceOwnership,
  type ObservedNote,
  type VaultEvent,
} from "./sync.js";
import { EXPORT_FILES, exportCommand, projectNoteCommand, type ExportFormat } from "./commands.js";

// 보류 자동 재시도 간격 (ISSUE-850) — 전송 백오프 합 ~7초는 GPU 콜드 기동 창(실측 7.8~11분)을
// 못 덮는다. 창을 걸치는 두 번만 자동으로 다시 보내고, 그 뒤는 수동 커맨드 몫이다.
const HELD_AUTO_RETRY_DELAYS_MS = [6 * 60_000, 12 * 60_000];

/** 반영 선택지 (ISSUE-939). */
interface PersistOptions {
  /** 반영이 서면 되감기 장부에서 걷을 경로 — 이 반영이 실은 수집분. */
  settle?: Iterable<string>;
  /** 409 재적재가 덮은 이 호출의 행동을 새 작업본에 다시 세운다(공유·검토 — 수집 밖의 변경). */
  redo?: (store: GraphStore) => Promise<void>;
}

interface PersistOutcome {
  /** 409 재적재가 돌았다 — 작업본이 PG 의 것으로 갈렸고, 되감기 밖의 처리분은 사라졌다. */
  reloaded: boolean;
}

export default class OntoFlowPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  io!: FileIo;
  store: GraphStore | null = null;
  /** PG 정본(#63)의 낙관적 잠금 카운터 — sqlite 모드에서는 쓰지 않는다. */
  canonicalRev = 0;
  /**
   * 워크스페이스 투영(ISSUE-365)의 기억한 멤버 스키마 — 반영된 rev 를 싣는다. null = 아직 적재 전.
   * 워크스페이스 전환 시 리셋. 투영은 이 위에 내 몫만 갈아 끼운다 (ISSUE-939 — 허브 몫 보존).
   */
  workspaceBase: CanonicalDump | null = null;
  /** 이번 투영 창에 내가 지운 노트 — 소스 노트라도 내 몫으로 멤버 스키마에서 걷는다 (ISSUE-939). */
  private workspaceRetracted = new Set<string>();
  /** 반영의 줄 (ISSUE-939) — PG 반영·워크스페이스 투영이 한 번에 하나씩 선다. */
  private persistChain: Promise<unknown> = Promise.resolve();
  // 이벤트 대기열 (#439 ①·②) — 디바운스 버퍼이자 store 준비 전 보류함: 수집 상태에 박는
  // 것은 플러시 때뿐이라, 플러시 전에 날아간 몫은 다음 시작 따라잡기가 되줍는다 (유실 0).
  private pendingEvents: VaultEvent[] = [];
  private flushTimer: number | null = null;
  private firstQueuedAt: number | null = null;
  private flushing = false;
  private deferNoticeShown = false;
  // 보류 자동 재시도 (ISSUE-850) — 한 번에 하나만 걸고, 성공 드레인에서 횟수가 리셋된다.
  private heldRetryTimer: number | null = null;
  private heldRetryCount = 0;
  private retryingHeld = false;
  // 묶음으로 나눈 동기화 (ISSUE-1514) — 상태 줄 · 멈추기 표지 · 도는 중인 일의 수.
  private statusEl: HTMLElement | null = null;
  private stopSync = false;
  private syncing = 0;
  private indexing = false;

  override async onload(): Promise<void> {
    this.settings = parseSettings(await this.loadData());
    this.io = obsidianFileIo(this.app.vault.adapter);

    // sql.js wasm 주입 (#49 자리 · #105 내장) — 번들 런타임은 wasm 을 스스로 못 찾는다.
    // 바이트는 번들 안에 산다: 마켓 설치본에는 플러그인 디렉터리의 네 번째 파일이 없다
    // (설치기는 main.js·manifest.json·styles.css 만 내려받는다). 첫 openVault 전이어야 한다.
    configureEmbeddedSqlJs();

    this.addSettingTab(new OntoFlowSettingTab(this.app, this));
    // 커맨드 id 에 플러그인 id 를 붙이지 않는다 — 옵시디언이 `ontoflow:` 를 자동으로 앞에
    // 세운다(중복 접두 방지). 이름에도 플러그인 이름·내부 식별자(S1·S2)를 싣지 않는다.
    this.addCommand({
      id: "open-onboarding",
      name: P.cmdOnboarding,
      callback: () => new OnboardingModal(this.app, this).open(),
    });
    this.addCommand({
      id: "open-review",
      name: P.cmdReview,
      callback: () => new ReviewModal(this.app, this).open(),
    });
    this.addCommand({
      id: "project-active-note",
      name: P.cmdSyncNote,
      callback: () => void this.projectActiveNote(),
    });
    this.addCommand({
      id: "export-jsonld",
      name: P.cmdExportJsonld,
      callback: () => void this.export("jsonld"),
    });
    this.addCommand({
      id: "export-graphml",
      name: P.cmdExportGraphml,
      callback: () => void this.export("graphml"),
    });
    this.addCommand({
      id: "retry-held",
      name: P.cmdRetryHeld,
      callback: () => void this.retryHeld(),
    });
    this.addCommand({
      id: "resume-sync",
      name: P.cmdResumeSync,
      callback: () => void this.resumeSync(),
    });
    this.addCommand({
      id: "stop-sync",
      name: P.cmdStopSync,
      callback: () => this.requestStop(),
    });
    this.statusEl = this.addStatusBarItem(); // 모바일에는 상태 줄이 없다 — 거기서는 알림이 진행을 말한다
    this.addCommand({
      id: "reextract-bare-notes",
      name: P.cmdReextractBare,
      callback: () => void this.reextractBareNotes(),
    });
    this.addCommand({
      id: "collect-sources",
      name: P.cmdImportSources,
      callback: () => void this.collectSources(true),
    });
    this.addCommand({
      id: "synthesize-sources",
      name: P.cmdSynthesize,
      callback: () => void this.synthesizeSources(this.settings.sources.map((s) => s.id), true),
    });
    this.addCommand({
      id: "sync-notion",
      name: P.cmdSyncNotion,
      callback: () => void this.syncProjection("notion"),
    });
    this.addCommand({
      id: "sync-postgres",
      name: P.cmdSyncPostgres,
      callback: () => void this.syncProjection("postgres"),
    });
    this.addCommand({
      id: "weekly-report",
      name: P.cmdWeeklyReport,
      callback: () => void this.resurfaceCycle(true),
    });
    this.addCommand({
      id: "share-active-note",
      name: P.cmdShareNote,
      callback: () => void this.confirmShare(),
    });
    this.addCommand({
      id: "retract-share-active-note",
      name: P.cmdRetractShare,
      callback: () => this.retractActiveShare(),
    });

    // 수집 이벤트는 레이아웃이 선 뒤에 건다 — 시작 시의 일괄 create 이벤트는 따라잡기가 담당한다.
    this.app.workspace.onLayoutReady(() => {
      void this.startUp();
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (file instanceof TFile && file.extension === "md") void this.onWrite(file);
        }),
      );
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (file instanceof TFile && file.extension === "md") void this.onWrite(file);
        }),
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file instanceof TFile && file.extension === "md") {
            this.queueEvent({ kind: "delete", path: file.path });
          }
        }),
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          if (file instanceof TFile && file.extension === "md") void this.onRename(file, oldPath);
        }),
      );
    });
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  // 전송은 전부 requestUrl 이다 (#105) — fetch 는 플러그인 출처에서 CORS 를 받는다: 특히
  // BYO 로컬 엔드포인트가 차단돼 「본문이 기기를 떠나지 않는다」는 길이 서지 않는다.
  hub(): HubClient {
    return hubClient(
      this.settings.hubBaseUrl,
      async () => this.settings.hubToken,
      obsidianFetch,
      () => this.settings.workspaceId,
    );
  }

  /** 추출기 선택 (#88) — BYO 가 서 있으면 로컬 직행, 아니면 허브. 추출 외 허브 왕복은 hub() 그대로다. */
  extractor(): Extractor {
    return extractorFor(byoEndpointOf(this.settings), this.hub(), obsidianFetch);
  }

  reader(): VaultReader {
    return {
      list: async () =>
        this.app.vault
          .getMarkdownFiles()
          .map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size })),
      read: async (path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) throw new PluginError(`노트가 아니다: ${path}`, [{ code: "noteMissing", values: { path } }]);
        return this.app.vault.cachedRead(file);
      },
    };
  }

  private async startUp(): Promise<void> {
    let resumeIndex = false;
    try {
      this.store = await openVault(this.io, PLUGIN_VAULT_DIR);
      // 끝나지 않은 첫 색인 (ISSUE-1514) — 진행 기록이 이 기기의 것이고 판이 같으면 잇는다. 판이 바뀌었거나
      // 기록 없이 표식만 남았으면 시작 전으로 돌린다.
      const seen = await inspectInterruptedIndex(
        this.io,
        PLUGIN_VAULT_DIR,
        (await loadRegistryFile(this.io, PLUGIN_VAULT_DIR)).version,
        this.deviceId(),
      );
      if (seen.state === "reset") new Notice(P.indexInterrupted, 10000);
      else if (seen.state === "elsewhere") new Notice(P.indexElsewhere, 10000);
      else if (seen.state === "resumable") {
        resumeIndex = this.settings.autoResumeIndex;
        new Notice(fmt(resumeIndex ? P.indexResuming : P.indexResumable, { done: seen.done, total: seen.total }), 10000);
      }
      // PG 정본 (#63) — 정본은 사용자 PG: 시작 시 적재가 로컬 사본(graph.sqlite·registry.yml)을
      // 덮는다 (정본 승). 적재 실패는 안전 정지 — 로컬 사본으로 쓰기 작업을 잇지 않는다 (AC5).
      if (this.settings.canonical === "pg") {
        const handle = await loadPgCanonical(this.io, PLUGIN_VAULT_DIR, this.hub());
        this.store = handle.store;
        this.canonicalRev = handle.rev;
        // 원격 MCP 캡처 내리기 (#81) — vault 파일로 선 것만 서버에서 지워지므로 소실 0.
        // 실패는 치명이 아니다: 캡처는 PG 수집함에 그대로 남아 다음 드레인을 기다린다.
        try {
          const { written } = await drainPgInbox(this.io, PLUGIN_VAULT_DIR, this.hub(), new Date().toISOString());
          if (written.length > 0) new Notice(fmt(P.inboxDrained, { n: written.length }));
        } catch (e) {
          new Notice(fmt(P.inboxDrainFailed, { msg: why(e) }));
        }
      }
      // 처음 여는 기기는 vault 가 덜 내려왔을 수 있다 — 묵은 공유 표시의 정리는 다음 시작이 한다.
      const hadHistory = Object.keys((await loadCollectState(this.io, PLUGIN_VAULT_DIR)).files).length > 0;
      // 따라잡기 (ISSUE-451) — observed(재독 원문)가 꺼진 동안의 블록 편집을 승격에 싣는다:
      // changes 만 넘기던 때는 블록만 고친 노트가 산출 0 으로 끝나 다음 재투영에 되덮였다.
      // PG 모드는 되감기가 먼저다 (ISSUE-939) — 지난 세션이 반영 못 하고 끝났으면(409·전송 실패·
      // 중단) PG 가 방금 작업본을 덮었으니, 장부의 경로를 되감아 따라잡기가 다시 줍게 한다.
      if (this.settings.canonical === "pg") {
        const batch = await rewindAndCatchUp(this.io, PLUGIN_VAULT_DIR, this.reader());
        await this.processChanges(batch.changes, batch.observed, { alreadyHeld: batch.alreadyHeld, vacated: batch.vacated });
      } else {
        const { changes, observed } = await catchUp(this.io, PLUGIN_VAULT_DIR, this.reader());
        await this.processChanges(changes, observed);
      }
      if (hadHistory) await this.clearStaleShares();
      await this.backfillLinks();
    } catch (e) {
      this.store = this.settings.canonical === "pg" ? null : this.store; // 반쪽 연결 0
      new Notice(fmt(P.startFailed, { msg: why(e) }));
    }
    // 시작 중 적체된 이벤트 (#439 ①) — store 가 섰으면 지금 비우고, 못 섰으면 대기 안내가 선다.
    await this.flushEvents();
    await this.collectSources(false);
    if (resumeIndex && this.store !== null) void this.runIndex(); // 남은 노트부터 — 시작을 막지 않는다
  }

  // ---- 묶음으로 나눈 동기화 (ISSUE-1514) ----

  /** 이 기기의 표지 — vault 와 함께 동기화되지 않는 자리(기기 로컬 저장)에 둔다. 진행 기록의 주인을 가른다. */
  deviceId(): string {
    const key = "ontoflow-device";
    const app = this.app as unknown as { loadLocalStorage?: (k: string) => unknown; saveLocalStorage?: (k: string, v: string) => void };
    const got = app.loadLocalStorage?.(key);
    if (typeof got === "string" && got !== "") return got;
    const made = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    app.saveLocalStorage?.(key, made);
    return made;
  }

  private showProgress(done: number, total: number): void {
    this.statusEl?.setText(fmt(P.statusSync, { done, total }));
  }

  private clearProgress(): void {
    if (this.syncing === 0 && !this.indexing) this.statusEl?.setText("");
  }

  /** 「동기화 멈추기」 — 표지만 세운다. 멈추는 것은 지금 묶음이 끝난 뒤다. */
  private requestStop(): void {
    if (this.syncing === 0 && !this.indexing) {
      new Notice(P.nothingToStop);
      return;
    }
    this.stopSync = true;
    new Notice(P.stopRequested);
  }

  /** 「동기화 이어서 하기」 — 끝나지 않은 색인이 있으면 그것을, 없으면 보류된 추출을 잇는다. */
  private async resumeSync(): Promise<void> {
    if ((await loadIndexRun(this.io, PLUGIN_VAULT_DIR)) !== null) return this.runIndex();
    if ((await loadHoldQueue(this.io, PLUGIN_VAULT_DIR)).items.length > 0) return this.retryHeld();
    new Notice(P.nothingToResume);
  }

  /** 첫 색인을 나눠 보내도 되는가 — 내 추출 엔드포인트(지갑 없음)이거나 허브가 주행 단위 장부를 아는 판일 때. */
  private async indexRunsSupported(): Promise<boolean> {
    if (byoEndpointOf(this.settings) !== null) return true;
    try {
      return (await this.hub().ingestSources(this.settings.canonical)).indexRuns;
    } catch {
      return false; // 못 물었으면 옛 꼴로 — 둘째 묶음이 과금되는 쪽으로 틀리지 않는다
    }
  }

  /** 첫 색인 — 온보딩의 단추 · 「동기화 이어서 하기」 · 시작 시 자동 이어하기가 같이 쓴다. */
  async runIndex(): Promise<void> {
    if (this.indexing) return;
    this.indexing = true;
    this.stopSync = false;
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      const batched = await this.indexRunsSupported();
      const result = await runInitialIndex(
        this.io,
        PLUGIN_VAULT_DIR,
        this.reader(),
        registry,
        this.extractor(),
        new Date().toISOString(),
        () => this.store,
        batched
          ? {
              device: this.deviceId(),
              batchNotes: this.settings.batchNotes,
              stop: () => this.stopSync,
              onProgress: (done, total) => this.showProgress(done, total),
            }
          : null,
      );
      this.store = result.store; // 색인은 정본을 한 번에 바꿔 끼운다 — 열린 핸들을 바꾼다
      // PG 정본이면 지금 민다 — 재시작은 PG 로 로컬 사본을 덮으므로, 밀지 않으면 색인이 통째로 사라진다.
      await this.persistCanonical({ redo: result.apply });
      if (result.held.some((h) => h.permanent !== true)) this.scheduleHeldAutoRetry();
      new Notice(
        fmt(P.initialIndexDone, { n: result.total }) +
          (result.held.length > 0 ? fmt(P.initialIndexHeldSuffix, { n: result.held.length }) : ""),
      );
    } catch (e) {
      if (e instanceof IndexRunStopped) new Notice(fmt(P.indexStopped, { done: e.done, left: e.total - e.done }), 10000);
      else if (e instanceof IndexRunElsewhere) new Notice(P.indexElsewhere, 10000);
      else new Notice(e instanceof IndexAllHeldError ? P.indexAllHeld : fmt(P.indexFailed, { msg: why(e) }));
    } finally {
      this.indexing = false;
      this.stopSync = false;
      this.clearProgress();
    }
  }

  // 옛 판이 떠난 경로에 남긴 공유 표시 · 관계의 정리 (ISSUE-1409) — 거둘 것이 없는 시작에서 끝난다: 반영이 실패하면 PG 가 표시를 되살리므로
  // 거둔 그 시작에 「끝」을 적지 않는다.
  private async clearStaleShares(): Promise<void> {
    if (this.settings.staleSharesCleared || this.store === null) return;
    const { unshared, lost } = await clearMissingNotes(this.store, this.reader());
    if (unshared.length === 0 && lost === 0) {
      this.settings.staleSharesCleared = true;
      await this.saveSettings();
      return;
    }
    await this.persistCanonical({ redo: async (store) => void (await clearMissingNotes(store, this.reader())) });
    if (unshared.length > 0) new Notice(fmt(P.sharesDropped, { n: unshared.length }), 10000);
  }

  // PG 정본 반영 (#63) — 변경을 일으킨 호출자가 끝에서 부른다. 409(rev 가드)는 다른 자리(허브의
  // 자동 당김·콘솔 평결)의 반영이 먼저 선 것 — 임의 병합 없이 PG 를 다시 적재하고, 반영 못 한
  // 경로를 되감아 다시 처리한 뒤 다시 민다 (ISSUE-939). 전에는 알림뿐이라 rev 가 고정돼 세션
  // 내내 409 였고, 재시작이 그 세션 추출분을 덮었다. 반영은 한 줄로 선다 — 둘이 같은 rev 로
  // 겹치면 뒤의 것이 제 손으로 409 를 맞는다.
  persistCanonical(opts: PersistOptions = {}): Promise<PersistOutcome> {
    const run = this.persistChain.then(() => this.persistOnce(opts));
    this.persistChain = run.catch(() => undefined);
    return run;
  }

  private async persistOnce(opts: PersistOptions): Promise<PersistOutcome> {
    let reloaded = false;
    if (this.store !== null && this.settings.canonical === "pg") {
      const r = await flushPgCanonicalWithRewind(
        this.io,
        PLUGIN_VAULT_DIR,
        this.hub(),
        this.reader(),
        this.store,
        this.canonicalRev,
        async (store, batch) => {
          this.store = store; // 재적재본 — 재처리는 이 작업본 위에서 돈다
          await this.processChanges(batch.changes, batch.observed, {
            alreadyHeld: batch.alreadyHeld,
            vacated: batch.vacated,
            persist: false,
          });
          // 이 반영을 부른 행동(공유·검토)도 재적재에 덮였다 — 원래 순서대로 수집분 뒤에 다시 세운다.
          if (opts.redo !== undefined) await opts.redo(store);
        },
        opts.settle,
      );
      this.store = r.store;
      this.canonicalRev = r.rev; // 재적재본의 rev — 고정 rev 로 세션 내내 409 가 되지 않는다 (AC4)
      reloaded = r.reloads > 0;
      if (r.error !== null) new Notice(fmt(P.dbFlushFailed, { msg: why(r.error) }));
    }
    await this.projectToWorkspace();
    return { reloaded };
  }

  // 워크스페이스 투영 (ISSUE-365) — 조직 PG 의 내 멤버 스키마에 그래프 사본을 되민다. 정본
  // 지위는 무변(가시성 ≠ 소유 — #53·#214): 합집합·전문가 찾기는 이 사본의 공유 표시만 읽는다.
  // 멤버 스키마엔 허브 당김(조직 소스)도 쓴다 — 투영은 기억한 멤버 스키마 위에 내 몫만 갈아
  // 끼우고, 409 면 다시 적재해 같은 합치기를 한다 (ISSUE-939 — 전량 치환 재반영 0).
  private async projectToWorkspace(): Promise<void> {
    if (this.settings.workspaceId === null || this.store === null) return;
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      const retracted = new Set(this.workspaceRetracted);
      const owns = workspaceOwnership(
        this.settings.sources.map((s) => s.id),
        retracted,
      );
      const place = this.settings.workspaceId;
      const moved = await pendingMoves(this.io, PLUGIN_VAULT_DIR, place); // 덤프보다 먼저 읽는다 (ISSUE-1683)
      this.workspaceBase = await projectWorkspace(this.hub(), this.store, registry, this.workspaceBase, owns, moved);
      await settleMoves(this.io, PLUGIN_VAULT_DIR, place, moved);
      for (const note of retracted) this.workspaceRetracted.delete(note); // 지운 몫이 멤버 스키마에 섰다
    } catch (e) {
      this.workspaceBase = null; // 반쪽 상태 0 — 다음 투영이 멤버 스키마를 새로 적재한다
      new Notice(fmt(P.workspaceProjectionFailed, { msg: why(e) }));
    }
  }

  // 공유 1비트 (ISSUE-365 — #62 표면) — 현재 노트를 워크스페이스 합집합에 올리거나 거둔다.
  // 표시는 로컬 정본(shares)에 살고, 워크스페이스가 보는 것은 투영된 공유 합집합뿐이다 (#53·#214).
  private shareTarget(): { note: string; store: GraphStore } | null {
    const file = this.app.workspace.getActiveFile();
    if (!file || this.store === null) {
      new Notice(P.noNoteToShare);
      return null;
    }
    if (this.settings.workspaceId === null) {
      new Notice(P.noWorkspaceSelected);
      return null;
    }
    return { note: file.path, store: this.store };
  }

  /** 공유는 되돌려도 이미 본 사람이 있다 — 무엇이 보이는지 먼저 보여 주고 누를 때만 표시한다 (ISSUE-1770). */
  private async confirmShare(): Promise<void> {
    const target = this.shareTarget();
    if (target === null) return;
    if (await vaultClosed(this.hub(), this.settings.workspaceId)) {
      new Notice(P.shareVaultOff, 10000);
      return;
    }
    const effect = noteShareEffect(target.store, target.note);
    // 공유할 수 없는 노트다 — 확인할 것이 없으니 표시를 시도해 그 사유를 알린다(`markShared` 가 거부한다).
    if (effect === null) void this.setShare(target.note, true);
    else new ShareConfirmModal(this.app, target.note, effect, () => void this.setShare(target.note, true)).open();
  }

  private retractActiveShare(): void {
    const target = this.shareTarget();
    if (target !== null) void this.setShare(target.note, false);
  }

  private async setShare(note: string, on: boolean): Promise<void> {
    if (this.store === null) return;
    try {
      const at = new Date().toISOString();
      const mark = (store: GraphStore) =>
        on ? markShared(store, "note", note, at) : retractShare(store, "note", note);
      await mark(this.store);
      await this.persistCanonical({ redo: mark }); // 409 재적재면 새 작업본에 다시 표시한다 (ISSUE-939)
      new Notice(fmt(on ? P.shared : P.unshared, { path: note }));
    } catch (e) {
      new Notice(fmt(P.shareFailed, { msg: why(e) }));
    }
  }

  // 수집 소스 따라잡기 (#55 · ISSUE-364) — 소스는 vault 이벤트가 없어 언제나 스냅샷 대조다:
  // 시작 시 한 번 + 커맨드 수동. 파일 소스(설정 목록)와 API 소스(허브 금고의 연결) 둘 다 돈다.
  private async collectSources(verbose: boolean): Promise<void> {
    await this.collectFileSources(verbose);
    await this.collectApiSources(verbose);
  }

  // API 소스 수집 (ISSUE-364) — 분모는 허브 금고의 연결이다(설정 목록이 아니라): 콘솔의 「연결」
  // 버튼이 곧 등록이다 (#74 AC4 승계). known 증분 선별 → 허브 pull(버퍼 안 — 보관 0) → 같은
  // reconcile(디프·메아리 차단) → 같은 파이프라인. 워크스페이스 문맥이면 관리자가 연결한 조직
  // 소스를 당긴다. 이 사이클은 동인 **하나**일 뿐이다 — 허브도 콘솔 버튼(#628)과 자동 가져오기
  // 틱(ISSUE-516 — 개인·소속 워크스페이스 문맥 전부)으로 같은 소스를 당긴다(ISSUE-937: 옛
  // 「허브 타이머 비채택」은 ISSUE-516 이전의 말). PG 정본에서 둘째 작성자의 409 는 되감기가 받는다(ISSUE-939).
  private async collectApiSources(verbose: boolean): Promise<void> {
    if (this.store === null) return;
    let info: IngestSourcesInfo;
    try {
      info = await this.hub().ingestSources(this.settings.canonical); // 정본 모드 신고 (ISSUE-940)
    } catch (e) {
      // 허브 미연결(주소·키 없음)이면 API 소스도 없다 — 시작 사이클에서는 조용히 쉰다.
      if (verbose) new Notice(fmt(P.sourceListFailed, { msg: why(e) }));
      return;
    }
    for (const kind of info.kinds.filter(isApiSourceKind)) {
      if (this.settings.sources.some((s) => s.id === kind)) {
        new Notice(fmt(P.sourceIdCollision, { id: kind }));
        continue;
      }
      try {
        let changes: CollectedChange[];
        if (kind === "github" && info.githubAnchors.length > 0) {
          // 복수 닻 (ISSUE-482) — 저장소 = 소스: 저장소별로 당기고 실패를 격리한다. 실패
          // 저장소는 그 소스의 reconcile 이 돌지 않아 삭제 오판이 없고, 안내가 저장소명을 짚는다.
          const r = await collectGitHubSources(
            this.io,
            PLUGIN_VAULT_DIR,
            info.githubAnchors,
            info.githubPrimary,
            (k, known, anchor) => this.hub().ingestPull(k, known, anchor),
          );
          for (const f of r.failures) new Notice(fmt(P.apiSourceFailed, { kind, msg: `${f.anchor}: ${why(f.error)}` }));
          // 접근권을 잃어 지운 저장소 (ISSUE-1175 · #1228) — 허브 당김 화면과 같은 안내. 지운 주행에만 선다.
          for (const anchor of r.accessLost) new Notice(fmt(P.apiSourceAccessLost, { source: `${kind} — ${anchor}` }));
          changes = r.changes;
        } else {
          // 닻 목록이 비면(구 허브) 종전 단일 소스 길 그대로 — 조용한 0 수집으로 바꾸지 않는다.
          // 건너뛴 수(ISSUE-672 ⓑ)는 허브 당김 화면이 말한다 — 플러그인은 종전대로 변경만 센다.
          const r = await collectApiSource(this.io, PLUGIN_VAULT_DIR, kind, (k, known) => this.hub().ingestPull(k, known));
          // 접근권을 잃어 지웠다 (ISSUE-1228) — 조용히 사라지지 않게 그 주행에 한 번 말한다(허브 당김과 같은 판정).
          if (removedByAccessLoss(r)) new Notice(fmt(P.apiSourceAccessLost, { source: kind }));
          changes = r.changes;
        }
        await this.processChanges(changes);
        if (verbose) new Notice(fmt(P.apiSourceCollected, { kind, n: changes.length }));
        const touched = [...new Set(changes.map((c) => c.note.split(":/")[0] ?? ""))].filter((s) => s !== "");
        await this.synthesizeSources(touched, false);
      } catch (e) {
        // 한 소스의 실패가 다른 소스를 멈추지 않는다 — 소스별 명시 안내.
        new Notice(fmt(P.apiSourceFailed, { kind, msg: why(e) }));
      }
    }
  }

  private async collectFileSources(verbose: boolean): Promise<void> {
    if (this.settings.sources.length === 0 || this.store === null) {
      if (verbose) new Notice(P.noSources);
      return;
    }
    try {
      const fs = nodeFolderFs(); // 모바일이면 여기서 명시 오류 — 조용한 0 수집은 없다
      // Bear(#58)는 DB 바이트를 한 번 떠서 리더로 편다 — macOS 밖·미설치는 수집 전에 걸러
      // 무해한 안내로 선다 (AC4: 반쯤 연결 0). 리더 조립은 등록된 소스에만 닿는다 (AC4 of #55).
      const readers = new Map<string, SourceReader>();
      const collectable: IngestSource[] = [];
      for (const s of this.settings.sources) {
        if (s.kind !== "bear") {
          collectable.push(s);
          readers.set(s.id, folderSourceReader(s.root, fs));
          continue;
        }
        if (!isMacDesktop()) {
          new Notice(fmt(P.bearMacOnly, { id: s.id }));
          continue;
        }
        const bear = nodeBearFs();
        const path = s.root.trim() === "" || s.root === BEAR_DEFAULT_ROOT ? bearDbPath(bear.homedir) : s.root;
        const bytes = await readBearDbBytes(bear.fs, path);
        if (bytes === null) {
          new Notice(fmt(P.bearMissing, { id: s.id, path }));
          continue;
        }
        const db = await openSqlDatabase(bytes);
        try {
          const notes = readBearNotes(db);
          if (notes.encryptedSkipped > 0) {
            new Notice(fmt(P.bearEncryptedSkipped, { n: notes.encryptedSkipped }));
          }
          readers.set(s.id, bearSourceReader(notes));
          collectable.push(s);
        } finally {
          db.close();
        }
      }
      const changes = await collectRegisteredSources(this.io, PLUGIN_VAULT_DIR, collectable, (s) => {
        const reader = readers.get(s.id);
        if (!reader) throw new Error(fmt(P.sourceReaderMissing, { id: s.id }));
        return reader;
      });
      await this.processChanges(changes);
      if (verbose) new Notice(fmt(P.sourcesCollected, { n: this.settings.sources.length, changes: changes.length }));
      // 수집 완료 → 소스 단위 합성 갱신 (#59 트리거) — 변경이 있던 소스만.
      const changedSources = [...new Set(changes.map((c) => c.note.split(":/")[0] ?? ""))].filter((s) => s !== "");
      await this.synthesizeSources(changedSources, false);
    } catch (e) {
      new Notice(fmt(P.collectFailed, { msg: why(e) }));
    }
  }

  // 합성 갱신 (#59) — 소스 단위. 동의 전·그래프 없음은 runSynthesis 가 명시 오류로 세운다.
  // 동기화 집행 (ISSUE-372 — 출고 표면) — 델타는 로컬 정본에서 뜨고, 판정은 허브가, 매핑 반영은
  // 다시 로컬이 진다 (projection.ts). 크레딧 비소비(내보내기).
  private async syncProjection(dest: "notion" | "postgres"): Promise<void> {
    if (this.store === null) return;
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      const { sent, result } = await runProjection(this.store, registry, this.hub(), dest, new Date().toISOString());
      if (result.failure != null) {
        new Notice(fmt(P.projSyncInterrupted, { dest }));
      } else {
        new Notice(fmt(P.projSyncDone, { dest, n: sent, held: (result.held ?? []).length }));
      }
    } catch (e) {
      new Notice(fmt(P.projSyncFailed, { dest, msg: why(e) }));
    }
  }

  private async synthesizeSources(sourceIds: readonly string[], verbose: boolean): Promise<void> {
    if (this.store === null || sourceIds.length === 0) {
      if (verbose) new Notice(P.nothingToSynthesize);
      return;
    }
    for (const sourceId of sourceIds) {
      try {
        const { path, title, md } = await runSynthesis(this.io, PLUGIN_VAULT_DIR, this.store, this.hub(), sourceId, new Date().toISOString(), LOCALE);
        await this.persistCanonical(); // 합성은 그래프를 바꾸지 않지만 투영 상태가 움직일 수 있다
        if (verbose) new Notice(fmt(P.synthesized, { path }));
        // API 목적지 전송 (ISSUE-372 — 출고 표면 · #617 Confluence 합류): OneNote·Evernote·Confluence
        // 소스의 정리 노트는 그 자리로도 보낸다. API 소스의 id 는 종류 그대로다(ISSUE-364 —
        // collectApiSource 가 kind 를 id 로 쓴다).
        // 쓰기 자격증명이 없으면 허브가 404 로 세우고(#56 AC6), 그 건너뜀이 합성을 막지 않는다.
        if (sourceId === "onenote" || sourceId === "evernote" || sourceId === "confluence") {
          const kind = sourceId;
          try {
            const page = await this.hub().synthesizeTo(kind, title, md, kind === "confluence" ? loadConfluencePage(this.store) : null);
            if (page !== null) {
              saveConfluencePage(this.store, page);
              await this.persistCanonical();
            }
            if (verbose) new Notice(fmt(P.synthDelivered, { dest: kind }));
          } catch (deliverErr) {
            if (verbose) new Notice(fmt(P.synthDeliverSkipped, { dest: kind, msg: why(deliverErr) }));
          }
        }
      } catch (e) {
        new Notice(fmt(P.synthesizeFailed, { id: sourceId, msg: why(e) }));
      }
    }
  }

  private async onWrite(file: TFile): Promise<void> {
    const content = await this.app.vault.cachedRead(file);
    this.queueEvent({
      kind: "write",
      path: file.path,
      content,
      stat: { mtime: file.stat.mtime, size: file.stat.size },
    });
  }

  private async onRename(file: TFile, oldPath: string): Promise<void> {
    const content = await this.app.vault.cachedRead(file);
    this.queueEvent({
      kind: "rename",
      from: oldPath,
      to: file.path,
      content,
      stat: { mtime: file.stat.mtime, size: file.stat.size },
    });
  }

  // 디바운스 적재 (#439 ②) — 이벤트마다 전체 파이프라인(수집 직렬화·전량 덤프·허브 왕복)을
  // 돌리지 않는다: 조용 창까지 모아 한 묶음으로 민다. 지연 판정은 코어(nextFlushDelay) 몫.
  private queueEvent(event: VaultEvent): void {
    if (this.pendingEvents.length === 0) this.firstQueuedAt = Date.now();
    this.pendingEvents.push(event);
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    this.flushTimer = window.setTimeout(
      () => void this.flushEvents(),
      nextFlushDelay(this.firstQueuedAt ?? Date.now(), Date.now()),
    );
  }

  private async flushEvents(): Promise<void> {
    if (this.flushTimer !== null) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingEvents.length === 0) return;
    if (this.flushing) {
      // 플러시 중 재진입 — 끝난 뒤 조용 창으로 다시 잡는다 (이벤트 유실 0).
      this.flushTimer = window.setTimeout(() => void this.flushEvents(), EVENT_QUIET_MS);
      return;
    }
    if (this.store === null) {
      // 수집 유실 0 (#439 ①) — 상태에 박기 전 대기: 전에는 collectEvent 가 상태를 먼저
      // 저장해, PG 적재 실패·시작 미완 중의 편집이 「이미 본 것」으로 박힌 채 조용히
      // 버려졌다(재시작 reconcile 에도 안 잡히는 영구 누락). 안내는 세션당 한 번.
      if (!this.deferNoticeShown) {
        this.deferNoticeShown = true;
        new Notice(P.eventsDeferred);
      }
      return;
    }
    const events = this.pendingEvents.splice(0);
    this.firstQueuedAt = null;
    this.flushing = true;
    try {
      // PG 모드는 손댄 경로를 되감기 장부에 적는다 (ISSUE-939) — 반영이 409 면 그 경로를 되감는다.
      const changes = await collectEvents(this.io, PLUGIN_VAULT_DIR, events, { rewind: this.settings.canonical === "pg" });
      await this.processChanges(changes, observedFromEvents(events));
    } catch (e) {
      new Notice(fmt(P.collectFailed, { msg: why(e) }));
    } finally {
      this.flushing = false;
    }
  }

  override onunload(): void {
    // 플러시 전 대기분은 수집 상태 미기록이다 — 다음 시작의 따라잡기가 되줍는다 (#439 ① 유실 0).
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    // 자동 재시도 미발화분은 보류 큐에 그대로 있다 — 다음 시작·수동 커맨드가 받는다 (ISSUE-850).
    if (this.heldRetryTimer !== null) window.clearTimeout(this.heldRetryTimer);
  }

  private async processChanges(
    changes: CollectedChange[],
    observed?: readonly ObservedNote[],
    opts: { alreadyHeld?: ReadonlySet<string>; vacated?: readonly string[]; persist?: boolean } = {},
  ): Promise<void> {
    if (this.store === null) return;
    const vacated = opts.vacated ?? [];
    const touched = [...touchedPaths(changes, observed ?? []), ...vacated];
    // 작업본에 아무것도 서지 않는 길 — 되감을 것이 없으니 장부를 걷는다 (ISSUE-939, PG 모드만).
    const settleUntouched = async (): Promise<void> => {
      if (this.settings.canonical === "pg") await settleRewind(this.io, PLUGIN_VAULT_DIR, touched);
    };
    const onboarding = await loadOnboarding(this.io, PLUGIN_VAULT_DIR);
    // `§23` 동의 전 — 추출도 보류 적재도 없다 (AC2). 동의 뒤의 최초 색인이 전량을 따라잡는다.
    if (onboarding.consent === null) return settleUntouched();
    const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
    // 투영 편집 승격 (ISSUE-430 라이브 · ISSUE-451 따라잡기) — 수집 산출과 독립으로 관찰
    // 원문에서: 블록만 고친 저장은 수집 산출이 0(본문 무변)이라, 산출에 매달면 바로 그
    // 저장이 소리 없이 소실된다. 라이브는 이벤트 원문 1건, 따라잡기는 재독 원문 목록이다.
    let promoted = false;
    for (const o of observed ?? []) {
      if ((await promoteProjectionEdits(this.store, registry, o.path, o.content)) !== null) promoted = true;
    }
    if (changes.length === 0 && vacated.length === 0 && !promoted) return settleUntouched();
    if (changes.length > 0 || vacated.length > 0) {
      const local = await applyLocal(this.io, PLUGIN_VAULT_DIR, this.store, registry, changes, vacated, [
        ...(this.settings.canonical === "pg" ? [PERSONAL_MOVES] : []),
        ...(this.settings.workspaceId === null ? [] : [this.settings.workspaceId]),
      ]);
      // 409 회복의 재처리(persist: false)는 같은 표시를 다시 거두는 것이라 알림을 되풀이하지 않는다.
      if (local.unshared.length > 0 && opts.persist !== false) {
        new Notice(fmt(P.sharesDropped, { n: local.unshared.length }), 10000);
      }
      // 내가 지운 노트 — 소스 노트라도 워크스페이스 투영에서 내 몫으로 걷는다 (ISSUE-939).
      if (this.settings.workspaceId !== null) for (const note of local.retractedNotes) this.workspaceRetracted.add(note);
      // 되감아 다시 주운 디프가 이미 보류 큐에 있으면(영구 보류 #852 포함) 다시 보내지 않는다 —
      // 추출은 보류 큐가 쥐고, 여기서는 재적재가 지운 로컬 효과만 다시 세운다 (ISSUE-939).
      const send = withoutHeld(changes, opts.alreadyHeld ?? new Set());
      if (send.length > 0) {
        // 묶음으로 나눠 보낸다 (ISSUE-1514) — 묶음마다 로컬 정본에 반영되고, 멈추거나 끊기면 끝난 묶음은 남는다.
        this.syncing += 1;
        this.stopSync = false;
        let reloadedMidway = false;
        let reheld = 0;
        try {
          const sent = await sendToHubInBatches(this.io, PLUGIN_VAULT_DIR, this.store, registry, this.extractor(), send, {
            batchNotes: this.settings.batchNotes,
            stop: () => this.stopSync || reloadedMidway,
            afterBatch: async (batch, dispatch, done, total) => {
              this.surfaceBillingNotices(dispatch.notices); // 80/100% 거래 고지 — 「API 응답」 채널 (ISSUE-362)
              // 200 보류 재큐 (ISSUE-850) — 응답의 보류분을 버리면 그 디프는 전체 재색인 전까지 재추출되지 않는다.
              reheld += await reholdFromDispatch(this.io, PLUGIN_VAULT_DIR, batch, dispatch.held);
              if (total > batch.length) this.showProgress(done, total);
              // PG 정본은 묶음마다 민다 — 마지막 묶음은 아래의 반영이 민다. 409 재적재가 돌았으면 작업본이
              // 갈렸으니 여기서 멈춘다(남은 것은 보류 큐로 가고, 되감기가 이 묶음의 경로를 다시 주웠다).
              if (this.settings.canonical === "pg" && opts.persist !== false && done < total) {
                reloadedMidway = (await this.persistCanonical({ settle: touchedPaths(batch, []) })).reloaded;
              }
            },
          });
          if (reheld > 0) {
            new Notice(fmt(P.extractionHeld, { n: reheld }));
            this.scheduleHeldAutoRetry();
          }
          if (sent.rest.length > 0) {
            // 보내지 못한 몫은 보류 큐가 쥔다 — 수집 상태는 이미 전진했다.
            await holdForLater(this.io, PLUGIN_VAULT_DIR, sent.rest);
            if (sent.error !== null) {
              this.surfaceHold(sent.error, sent.rest.length); // 무언 보류 금지 (ISSUE-362) — 사유가 함께 선다
              // 402(지갑)는 사람 몫이라 자동 재시도를 걸지 않는다 (ISSUE-850).
              if (!(sent.error instanceof HubClientError && sent.error.status === 402)) this.scheduleHeldAutoRetry();
            } else if (reloadedMidway) {
              this.scheduleHeldAutoRetry();
            } else {
              new Notice(fmt(P.syncStopped, { done: sent.sent.length, left: sent.rest.length }), 10000);
            }
          }
        } finally {
          this.syncing -= 1;
          this.stopSync = false;
          this.clearProgress();
        }
      }
    }
    // PG 정본 (#63) — 변경 반영 (승격만 있어도 민다). 409 회복의 재처리(persist: false)는 회복이 민다.
    if (opts.persist !== false) await this.persistCanonical({ settle: touched });
    await this.resurfaceCycle(false); // 재부상 (#80) — 주기가 지났을 때만 돈다 (편승, 크론 0)
  }

  // 보류 표면화 (ISSUE-362) — 402(지갑)는 사유를 함께, 그 밖(오프라인 등)은 짧은 안내.
  // 전에는 catch 가 무언이라 「썼는데 그래프가 안 자란다」가 침묵 속에서 일어났다.
  private surfaceHold(e: unknown, count: number): void {
    const held = fmt(P.heldTail, { n: count });
    if (e instanceof HubClientError && e.status === 402) {
      new Notice(`${why(e)}\n${held}`, 10000);
      return;
    }
    new Notice(fmt(P.hubUnreachableHeld, { held }));
  }

  // 거래 고지 (ISSUE-362 — #193 AC12): 서버가 응답에 실은 80/100% 임계를 Notice 로 세운다.
  // 「발송 1회」 보장은 서버 장부(UsageRecord.notices) 몫이라 여기는 받은 것을 그대로 세울 뿐이다.
  private surfaceBillingNotices(kinds: readonly string[]): void {
    for (const kind of kinds) {
      if (kind === "usage-80") {
        new Notice(P.usage80, 10000);
      } else if (kind === "usage-100") {
        new Notice(P.usage100, 10000);
      }
    }
  }

  // 재부상 한 판 (#80) — 판정·큐 적재·리포트. 실패는 수집을 막지 않는다 (알림만).
  private async resurfaceCycle(force: boolean): Promise<void> {
    if (this.store === null) return;
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      const outcome = await runResurface(this.io, PLUGIN_VAULT_DIR, this.store, registry, new Date().toISOString(), force, LOCALE);
      if (outcome === null) {
        if (force) new Notice(P.insightNotDue);
        return;
      }
      if (outcome.reportPath !== null) {
        new Notice(fmt(P.weeklyReportReady, { path: outcome.reportPath }) + (outcome.queued > 0 ? fmt(P.insightPendingSuffix, { n: outcome.queued }) : ""));
      } else if (force) {
        new Notice(P.nothingToSay);
      }
    } catch (e) {
      new Notice(fmt(P.insightFailed, { msg: why(e) }));
    }
  }

  // 자동 재시도 예약 (ISSUE-850) — 한 번에 하나만, 자동분이 소진되면 걸지 않는다(수동 커맨드 몫).
  scheduleHeldAutoRetry(): void {
    if (this.heldRetryTimer !== null) return;
    const delay = HELD_AUTO_RETRY_DELAYS_MS[this.heldRetryCount];
    if (delay === undefined) return;
    this.heldRetryTimer = window.setTimeout(() => {
      this.heldRetryTimer = null;
      this.heldRetryCount += 1;
      void this.retryHeld(true);
    }, delay);
  }

  private async retryHeld(auto = false): Promise<void> {
    if (this.store === null || this.retryingHeld) return; // 큐는 끝난 뒤에 걷힌다 — 겹치면 같은 몫을 두 번 보낸다
    this.retryingHeld = true;
    let count = 0;
    try {
      const { items } = await loadHoldQueue(this.io, PLUGIN_VAULT_DIR);
      count = items.length;
      if (count === 0) {
        this.heldRetryCount = 0;
        if (!auto) new Notice(P.noHeld); // 자동 재시도의 빈 큐는 무음이다 — 알림 소음 0 (ISSUE-850)
        return;
      }
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      // 묶음으로 나눠 보낸다 (ISSUE-1514) — 묶음마다 반영하고 큐에서 걷는다. 지갑이 닫히면 절반씩 줄이는 길은 묶음 안에서 그대로다.
      const size = this.settings.batchNotes;
      this.syncing += 1;
      this.stopSync = false;
      let processed = 0;
      let added = 0;
      let reheldAll = 0;
      let done = 0;
      try {
        for (let from = 0; from < count; from += size) {
          if (from > 0 && this.stopSync) {
            new Notice(fmt(P.syncStopped, { done, left: count - done }), 10000);
            break;
          }
          const chunk = items.slice(from, from + size);
          const { sent, dispatch: r } = await sendHeld(this.io, PLUGIN_VAULT_DIR, this.store, registry, this.extractor(), chunk);
          const persisted = await this.persistCanonical();
          this.surfaceBillingNotices(r.notices);
          if (persisted.reloaded) {
            // 반영 전에 409 재적재가 작업본을 갈았다 (ISSUE-939) — 이 묶음의 추출분도 함께 사라졌다.
            // 큐를 걷지 않았으니 그대로 다시 보낸다(같은 달 무소비).
            this.scheduleHeldAutoRetry();
            return;
          }
          // 재시도 응답의 held 도 같은 유실 경로다 (ISSUE-850) — 큐에 남기고, 자동분이 남았으면 다시 건다.
          const reheld = await settleHeld(this.io, PLUGIN_VAULT_DIR, sent, r.held);
          processed += sent.length - reheld;
          added += r.patch.added;
          reheldAll += reheld;
          done += sent.length;
          if (count > size) this.showProgress(done, count);
          if (sent.length < chunk.length) {
            new Notice(fmt(P.heldWalletRest, { n: count - done }), 10000); // 지갑이 다 받지 못했다
            break;
          }
        }
      } finally {
        this.syncing -= 1;
        this.stopSync = false;
        this.clearProgress();
      }
      if (processed > 0) new Notice(fmt(P.heldProcessed, { n: processed, added }));
      if (reheldAll > 0) {
        new Notice(fmt(P.extractionHeld, { n: reheldAll }));
        this.scheduleHeldAutoRetry();
      } else {
        this.heldRetryCount = 0;
      }
    } catch (e) {
      this.surfaceHold(e, count); // 큐는 그대로다. 재시도 실패도 같은 표면 — 402 는 사유가 선다 (ISSUE-362)
      if (!(e instanceof HubClientError && e.status === 402)) this.scheduleHeldAutoRetry();
    } finally {
      this.retryingHeld = false;
    }
  }

  // 관계 없는 노트 다시 추출 — 사용자가 부를 때만 선다(크레딧이 든다).
  private async reextractBareNotes(): Promise<void> {
    if (this.store === null) {
      new Notice(P.dbNotOpen);
      return;
    }
    try {
      const queued = await holdBareNotes(this.io, PLUGIN_VAULT_DIR, this.store);
      if (queued === null) new Notice(P.indexFirst);
      else if (queued === 0) new Notice(P.noBareNotes);
      else await this.retryHeld();
    } catch (e) {
      new Notice(fmt(P.collectFailed, { msg: why(e) }));
    }
  }

  // 옛 첫 색인이 세우지 않은 위키링크 보충 — 정본마다 한 번, 엔진 0 · 크레딧 0.
  private async backfillLinks(): Promise<void> {
    if (this.store === null) return;
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      const filled = await backfillVaultLinks(this.io, PLUGIN_VAULT_DIR, this.store, registry);
      if (filled === null) return;
      await this.persistCanonical(); // 표식이 그래프와 함께 간다 — 반영이 꺾이면 다음 시작이 다시 채운다
      if (filled.bare > 0) new Notice(fmt(P.bareNotesFound, { n: filled.bare }), 15000);
    } catch (e) {
      new Notice(fmt(P.collectFailed, { msg: why(e) })); // 보충 실패가 시작을 막지 않는다
    }
  }

  private async projectActiveNote(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || this.store === null) {
      new Notice(P.noNoteToSync);
      return;
    }
    try {
      const { changed } = await projectNoteCommand(this.io, PLUGIN_VAULT_DIR, this.store, file.path);
      new Notice(changed ? fmt(P.syncedNote, { path: file.path }) : P.syncUnchanged);
    } catch (e) {
      new Notice(fmt(P.syncFailed, { msg: why(e) }));
    }
  }

  private async export(format: ExportFormat): Promise<void> {
    if (this.store === null) {
      new Notice(P.dbNotOpen);
      return;
    }
    try {
      const registry = await loadRegistryFile(this.io, PLUGIN_VAULT_DIR);
      await exportCommand(this.io, PLUGIN_VAULT_DIR, this.store, registry, format);
      new Notice(fmt(P.exported, { file: EXPORT_FILES[format] }));
    } catch (e) {
      new Notice(fmt(P.exportFailed, { msg: why(e) }));
    }
  }
}

// ---- S1 — 온보딩 모달: 허브 연결 → vault 선택 → `§23` 동의 → 최초 색인 (동의 전 시작 비활성, AC2) ----

// 허브 주소 미설정 상태(첫 설치)의 콘솔 딥링크 목적지 — 설정이 서면 그 주소가 이긴다 (#441).
const HUB_CONSOLE_FALLBACK = "https://hub.ontoflow.app";

class OnboardingModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: OntoFlowPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    void this.render();
  }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: P.onboardingTitle });
    const view = onboardingView(await loadOnboarding(this.plugin.io, PLUGIN_VAULT_DIR));

    stackControls(new Setting(contentEl))
      .setName(fmt(P.stepHubConnect, { state: view.hubConnected ? "✓" : P.notYetSuffix }))
      .setDesc(P.stepHubConnectDesc)
      // 딥링크 둘 (#441) — 「설정 탭에서 넣어 주세요」가 길 없는 안내였다: 설정이 비면
      // 연결 확인 버튼은 비활성인데, 그 설정으로 가는 손잡이가 모달 안에 없었다.
      .addButton((b) =>
        b.setButtonText(P.openHubConsoleBtn).onClick(() => {
          // API 키가 발급되는 자리 — 주소 설정 전이니 공개 콘솔이 폴백이다.
          const base = this.plugin.settings.hubBaseUrl.trim().replace(/\/+$/, "");
          window.open(`${base === "" ? HUB_CONSOLE_FALLBACK : base}/console`, "_blank");
        }),
      )
      .addButton((b) =>
        b.setButtonText(P.openSettingsBtn).onClick(() => {
          // 설정 패널은 공개 타입에 없다(커뮤니티 플러그인 통용 우회) — 탭 id = manifest id.
          const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
          setting.open();
          setting.openTabById("ontoflow");
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(P.checkConnectionBtn)
          .setDisabled(
            view.hubConnected ||
              this.plugin.settings.hubBaseUrl === "" ||
              this.plugin.settings.hubToken === null,
          )
          .onClick(async () => {
            // 인증 핑 (ISSUE-372) — 자격이 실제로 서야 ✓ 로 전이한다. 전에는 무검증 전이라
            // 틀린 주소·만료 토큰도 「연결됨」으로 섰다.
            try {
              await this.plugin.hub().ping();
            } catch (e) {
              new Notice(fmt(P.connectionCheckFailed, { msg: why(e) }));
              return;
            }
            await updateOnboarding(this.plugin.io, PLUGIN_VAULT_DIR, connectHub);
            await this.render();
          }),
      );

    new Setting(contentEl).setName(fmt(P.stepChooseVault, { state: view.vaultChosen ? "✓" : P.notYetSuffix })).addButton((b) =>
      b
        .setButtonText(P.useThisVaultBtn)
        .setDisabled(view.vaultChosen)
        .onClick(async () => {
          await updateOnboarding(this.plugin.io, PLUGIN_VAULT_DIR, chooseVault);
          await this.render();
        }),
    );

    contentEl.createEl("p", { text: view.consentText });
    // en 병기 (ISSUE-484) — ko 문안이 법적 정본으로 항상 서고, en 셸만 참고 번역이 밑에 선다.
    if (P.consentTextEn !== "") contentEl.createEl("p", { text: P.consentTextEn, cls: "setting-item-description" });
    new Setting(contentEl).setName(fmt(P.stepConsent, { state: view.consentGranted ? "✓" : P.notYetSuffix })).addButton((b) =>
      b
        .setButtonText(P.consentBtn)
        .setDisabled(view.consentGranted)
        .onClick(async () => {
          await updateOnboarding(this.plugin.io, PLUGIN_VAULT_DIR, (s) =>
            grantConsent(s, new Date().toISOString()),
          );
          await this.render();
        }),
    );

    const resumable = (await loadIndexRun(this.plugin.io, PLUGIN_VAULT_DIR)) !== null; // 끝나지 않은 색인 (ISSUE-1514)
    new Setting(contentEl)
      .setName(fmt(P.stepInitialIndex, { progress: view.progress ?? P.notStartedProgress, done: view.completed ? P.doneSuffix : "" }))
      .addButton((b) =>
        b
          .setButtonText(resumable ? P.resumeIndexBtn : P.startIndexBtn)
          .setDisabled(!view.canStartIndex) // AC2 — 동의 전 비활성
          .onClick(async () => {
            await this.plugin.runIndex(); // 묶음으로 나눠 돌고, 끊긴 것이 있으면 남은 노트부터 잇는다 (ISSUE-1514)
            await this.render();
          }),
      );

    // ---- 첫 색인 하이라이트 (#89) — 「그래프를 보라」가 아니라 「이게 네 노트에서 나왔다」.
    // 산출 0 이면 절 자체가 없다 (AC2 — 빈 자리·지어낸 예시 0). 표시는 읽기 전용이고 (AC4),
    // 노트 링크가 근거로 간다 (AC3) — 확정은 검토함 몫 그대로 ----
    if (view.completed && this.plugin.store !== null) {
      const registry = await loadRegistryFile(this.plugin.io, PLUGIN_VAULT_DIR);
      const highlights = firstIndexHighlights(this.plugin.store, registry);
      if (highlights.length > 0) {
        contentEl.createEl("h3", { text: P.highlightsHeading });
        const label = { contradiction: P.highlightContradiction, gap: P.highlightGap, connection: P.highlightConnection } as const;
        for (const h of highlights) {
          const row = new Setting(contentEl).setName(label[h.kind]).setDesc(highlightText(LOCALE, registry, h));
          for (const note of h.notes) {
            row.addButton((b) =>
              b.setButtonText(note).onClick(() => {
                void this.app.workspace.openLinkText(note, "", false);
                this.close();
              }),
            );
          }
        }
        contentEl.createEl("p", { text: P.highlightsClose });
      }
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

// ---- S2 — 검토함 모달: 병합·타이핑·동사 제안의 수락·기각. 전부 사람의 호출 하나씩이다 (AC6) ----

class ShareConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly note: string,
    private readonly effect: NoteShareEffect,
    private readonly share: () => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    const view = shareConfirmView(this.note, this.effect, P);
    this.setTitle(P.shareConfirmTitle);
    contentEl.setCssStyles({ wordBreak: "keep-all", overflowWrap: "anywhere" });
    contentEl.createEl("p", { text: view.title }).setCssStyles({ fontWeight: "var(--font-semibold)" });
    contentEl.createEl("p", { text: view.adds }).setCssStyles({ fontVariantNumeric: "tabular-nums" });
    if (view.words.length > 0) {
      const list = contentEl.createEl("ul");
      list.setCssStyles({ display: "flex", flexWrap: "wrap", gap: "6px", listStyle: "none", margin: "0", padding: "0" });
      for (const word of view.words) {
        list.createEl("li", { text: word }).setCssStyles({
          margin: "0",
          padding: "2px 8px",
          borderRadius: "var(--radius-s)",
          background: "var(--background-modifier-hover)",
          fontSize: "var(--font-ui-small)",
        });
      }
    }
    for (const text of [P.shareScope, P.shareRetract]) {
      contentEl.createEl("p", { text }).setCssStyles({ color: "var(--text-muted)", fontSize: "var(--font-ui-small)" });
    }
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(P.shareCancelBtn).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(P.shareGoBtn)
          .setCta()
          .onClick(() => {
            this.close();
            this.share();
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

class ReviewModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: OntoFlowPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    void this.render();
  }

  // 검토 행동은 정본을 움직인다 — PG 모드 반영 (#63). 반영이 409 로 재적재되면(ISSUE-939) 행동의
  // 정본 효과가 덮이는데 큐는 이미 「확정」이라 카드가 다시 서지 않는다: 그 카드만 행동 전으로
  // 돌리고 같은 행동을 새 작업본에 다시 한다.
  private act(work: (store: GraphStore) => Promise<void>): void {
    void (async () => {
      try {
        const store = this.plugin.store;
        if (store === null) return;
        const io = this.plugin.io;
        const before = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
        await work(store);
        const after = await loadReviewQueue(io, PLUGIN_VAULT_DIR);
        await this.plugin.persistCanonical({
          redo: async (fresh) => {
            await saveReviewQueue(io, PLUGIN_VAULT_DIR, revertActed(before, after, await loadReviewQueue(io, PLUGIN_VAULT_DIR)));
            await work(fresh);
          },
        });
      } catch (e) {
        new Notice(fmt(P.reviewFailed, { msg: why(e) }));
      }
      await this.render();
    })();
  }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: P.reviewTitle });
    const store = this.plugin.store;
    if (store === null) {
      contentEl.createEl("p", { text: P.dbNotOpen });
      return;
    }
    const io = this.plugin.io;
    const view = await reviewView(io, PLUGIN_VAULT_DIR);
    const registry = await loadRegistryFile(io, PLUGIN_VAULT_DIR);

    contentEl.createEl("h3", { text: fmt(P.mergeHeading, { n: view.merges.length }) });
    for (const m of view.merges) {
      new Setting(contentEl)
        .setName(`${fmt(P.quotedName, { name: m.name })} → ${m.node}`)
        .setDesc(fmt(P.confidencePrefix, { band: confidenceBand(m.confidence), v: m.confidence }))
        .addButton((b) =>
          b.setButtonText(P.acceptBtn).onClick(() =>
            this.act((store) => acceptMergeAction(io, PLUGIN_VAULT_DIR, store, m.name, m.node)),
          ),
        )
        .addButton((b) =>
          b.setButtonText(P.rejectBtn).onClick(() =>
            this.act((store) => rejectMergeAction(io, PLUGIN_VAULT_DIR, store, m.name, m.node)),
          ),
        );
    }

    contentEl.createEl("h3", { text: fmt(P.typingHeading, { n: view.typings.length }) });
    const verbChoices = registry.verbs.filter((v) => v.id !== FALLBACK_VERB_ID);
    for (const t of view.typings) {
      let picked = verbChoices[0]?.id ?? "";
      const hint = typingHint(t, registry, P.typingHint, (v) => verbName(LOCALE, v)); // 추천 줄 (ISSUE-857) — 선택은 비워 둔다
      new Setting(contentEl)
        .setName(`${t.s} → ${t.o}`)
        .setDesc(
          hint === null
            ? fmt(P.sourceNotePrefix, { note: t.note })
            : `${fmt(P.sourceNotePrefix, { note: t.note })} · ${hint}`,
        )
        .addDropdown((d) => {
          for (const v of verbChoices) d.addOption(v.id, verbOption(LOCALE, v));
          d.setValue(picked).onChange((v) => {
            picked = v;
          });
        })
        .addButton((b) =>
          b.setButtonText(P.acceptBtn).onClick(() =>
            this.act((store) =>
              acceptTypingAction(io, PLUGIN_VAULT_DIR, store, registry, t.s, t.o, t.note, picked),
            ),
          ),
        )
        .addButton((b) =>
          b.setButtonText(P.rejectBtn).onClick(() =>
            this.act(() => rejectTypingAction(io, PLUGIN_VAULT_DIR, t.s, t.o, t.note)),
          ),
        );
    }

    contentEl.createEl("h3", { text: fmt(P.insightQueueHeading, { n: view.inferences.length }) });
    for (const inf of view.inferences) {
      const row = (inf.kind === "contradiction" ? stackControls(new Setting(contentEl)) : new Setting(contentEl))
        .setName(findingText(LOCALE, registry, inf))
        .setDesc(inf.kind === "contradiction" ? P.contradictionDesc : P.gapDesc);
      if (inf.kind === "contradiction") {
        inf.edges.forEach((e, index) => {
          row.addButton((b) =>
            b.setButtonText(fmt(P.retractEdgeBtn, { edge: `${e.s} ${e.v} ${e.o}` })).onClick(() =>
              this.act((store) => retractInferenceAction(io, PLUGIN_VAULT_DIR, store, registry, inf.fingerprint, index)),
            ),
          );
        });
      }
      row.addButton((b) =>
        b.setButtonText(inf.kind === "contradiction" ? P.keepBothBtn : P.acceptBtn).onClick(() =>
          this.act(() => dismissInferenceAction(io, PLUGIN_VAULT_DIR, inf.fingerprint)),
        ),
      );
    }

    contentEl.createEl("h3", { text: fmt(P.verbHeading, { n: view.verbs.length }) });
    for (const p of view.verbs) {
      // 라벨→kebab 자동 제안 (ISSUE-360) — id 는 kebab 식별자 꼴만 등록부를 지난다(원문은 label).
      // 한글 원문처럼 제안이 비면 placeholder 가 꼴을 보여 준다 — 확정 시 코어가 명시 거부한다.
      let id = suggestVerbId(p.verbRaw);
      let superclass: Superclass = p.recommendedSuperclass;
      new Setting(contentEl)
        .setName(fmt(P.quotedName, { name: p.verbRaw }))
        .setDesc(fmt(P.verbObservedDesc, { n: p.observations.length, superclass: superclassName(LOCALE, p.recommendedSuperclass) }))
        .addText((t) => t.setPlaceholder(P.verbIdPlaceholder).setValue(id).onChange((v) => (id = v.trim())))
        .addDropdown((d) => {
          for (const s of SUPERCLASSES) d.addOption(s, superclassName(LOCALE, s));
          d.setValue(superclass).onChange((v) => (superclass = v as Superclass));
        })
        .addButton((b) =>
          b.setButtonText(P.confirmBtn).onClick(() =>
            this.act(async (store) => {
              await confirmVerbAction(
                io,
                PLUGIN_VAULT_DIR,
                p.verbRaw,
                { id, label: p.verbRaw, superclass },
                store, // 같은 원문의 폴백 엣지 재적용 (ISSUE-856)
              );
            }),
          ),
        )
        .addButton((b) =>
          b.setButtonText(P.rejectBtn).onClick(() => this.act(() => rejectVerbAction(io, PLUGIN_VAULT_DIR, p.verbRaw))),
        );
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

// ---- 설정 탭 — 허브 주소·토큰(AC5: 여기 설정 저장소가 토큰의 유일한 자리) · 그래프 홈 지정 (#31) ----

/** 설정 화면의 한 줄 — 이름과 설명은 설정 검색에 실리고, 입력과 버튼은 `render` 가 단다. */
interface SettingRow {
  name: string;
  desc?: string;
  /** 고지나 머리글의 설명처럼 찾을 이름이 없는 줄은 검색에서 뺀다. */
  searchable?: boolean;
  render: (row: Setting) => void;
}

interface SettingSection {
  heading?: string;
  rows: SettingRow[];
}

class OntoFlowSettingTab extends PluginSettingTab {
  /**
   * 고른 뒤 **아직 등록하지 않은** 폴더들 (ISSUE-673). 화면 안에서만 살고 저장되지 않는다 —
   * 설정 화면을 닫으면 사라지는 것이 맞다(등록하지 않은 것은 약속이 아니다).
   */
  private picked: { id: string; kind: SourceKind; root: string }[] = [];

  constructor(
    app: App,
    private readonly plugin: OntoFlowPlugin,
  ) {
    super(app, plugin);
  }

  /**
   * 고른 폴더를 등록한다 (#673). 꼴을 재는 것은 `registerSource` 하나이고 — 고르기는 제안일
   * 뿐이라 id 중복·빈 경로는 여기서 비로소 걸린다 — **거부당한 후보는 목록에 남는다**:
   * 고치라고 남기는 것이지, 조용히 버리는 것이 아니다.
   *
   * ⚠️ 저장은 **한 번**이고 실패하면 통째로 되돌린다 — 반쯤 등록된 설정이 제일 나쁘다
   *    (`applyTableNodes` 의 롤백과 같은 규율).
   */
  private async registerPicked(indexes: readonly number[]): Promise<void> {
    const chosen = new Set(indexes);
    const before = this.plugin.settings.sources;
    let next = before;
    const keep: { id: string; kind: SourceKind; root: string }[] = [];
    const problems: string[] = [];
    let last = "";
    for (const [i, cand] of this.picked.entries()) {
      if (!chosen.has(i)) {
        keep.push(cand);
        continue;
      }
      try {
        next = registerSource(next, { id: cand.id, kind: cand.kind, root: cand.root });
        last = cand.id;
      } catch (e) {
        keep.push(cand);
        problems.push(why(e));
      }
    }
    const added = next.length - before.length;
    if (added > 0) {
      this.plugin.settings.sources = next;
      try {
        await this.plugin.saveSettings();
      } catch (e) {
        this.plugin.settings.sources = before;
        new Notice(fmt(P.sourceRegisterFailed, { msg: why(e) }));
        return; // 후보는 하나도 빠지지 않은 채 그대로 남는다
      }
      this.picked = keep;
      new Notice(added === 1 ? fmt(P.sourceRegistered, { id: last }) : fmt(P.sourcesRegistered, { n: String(added) }));
    } else {
      this.picked = keep;
    }
    if (problems.length > 0) new Notice(fmt(P.sourceRegisterFailed, { msg: problems.join(" · ") }));
    this.refresh();
  }

  /** 1.13 부터 옵시디언이 이 목록으로 화면을 그리고, 이름과 설명을 설정 검색에 싣는다. */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    return this.sections().map(({ heading, rows }) => ({
      type: "group",
      ...(heading === undefined ? {} : { heading }),
      items: rows,
    }));
  }

  /** 1.13 아래에서만 불린다 — 같은 목록을 손으로 그린다. */
  override display(): void {
    this.renderSections();
  }

  private renderSections(): void {
    this.containerEl.empty();
    for (const { heading, rows } of this.sections()) {
      if (heading !== undefined) new Setting(this.containerEl).setName(heading).setHeading();
      for (const row of rows) {
        const setting = new Setting(this.containerEl);
        if (row.name !== "") setting.setName(row.name);
        if (row.desc !== undefined) setting.setDesc(row.desc);
        row.render(setting);
      }
    }
  }

  /** 목록이 바뀐 뒤 다시 그린다. `update` 는 1.13 부터 있다. */
  private refresh(): void {
    if (requireApiVersion("1.13.0")) this.update();
    else this.renderSections();
  }

  /** 화면의 줄 전부 — 부를 때마다 지금 설정으로 만든다. */
  private sections(): SettingSection[] {
    const general: SettingRow[] = [];
    const sources: SettingRow[] = [];
    const picked: SettingRow[] = [];
    const tail: SettingRow[] = [];

    // 네트워크 고지 (#105 AC7 · 개발자 정책) — 설정 화면이 「무엇이 어디로 가는가」를 먼저
    // 말한다. 최상위 제목(「설정」·플러그인 이름)은 세우지 않는다 — 가이드라인 UI 문구 규칙.
    general.push({
      name: "",
      desc: P.settingsNetworkNote,
      searchable: false,
      // 설명 칸의 작은 회색 글씨로 두지 않는다 — 고지는 본문 크기로 읽힌다.
      render: (row) => void row.descEl.setCssStyles({ fontSize: "var(--font-ui-medium)", color: "var(--text-normal)" }),
    });

    general.push({
      name: P.hubUrlName,
      render: (row) => {
        row.addText((t) =>
          t
            .setPlaceholder("https://…")
            .setValue(this.plugin.settings.hubBaseUrl)
            .onChange(async (v) => {
              this.plugin.settings.hubBaseUrl = v.trim();
              await this.plugin.saveSettings();
            }),
        );
      },
    });

    general.push({
      name: P.hubKeyName,
      desc: P.hubKeyDesc,
      render: (row) => {
        row.addText((t) => {
          t.inputEl.type = "password";
          t.setPlaceholder("ofk_…");
          t.setValue(this.plugin.settings.hubToken ?? "").onChange(async (v) => {
            this.plugin.settings.hubToken = v.trim() === "" ? null : v.trim();
            await this.plugin.saveSettings();
          });
        });
      },
    });

    let homeInput = "";
    general.push({
      name: P.graphHomeName,
      desc: P.graphHomeDesc,
      render: (row) => {
        row
          .addText((t) => t.setPlaceholder(P.graphHomePlaceholder).onChange((v) => (homeInput = v.trim())))
          .addButton((b) =>
            b.setButtonText(P.moveBtn).onClick(
              () =>
                void (async () => {
                  try {
                    const result = await designateHome(this.plugin.io, PLUGIN_VAULT_DIR, homeInput);
                    this.plugin.store = await openVault(this.plugin.io, PLUGIN_VAULT_DIR);
                    new Notice(fmt(P.homeMoved, { n: result.moved.length }));
                  } catch (e) {
                    new Notice(fmt(P.homeMoveFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
      },
    });

    // ---- 정본 자리 (#63) — sqlite(기본) 또는 사용자 소유 PG (금고의 postgres 자격증명 경유) ----
    general.push({
      name: P.dbPlaceName,
      desc: P.dbPlaceDesc,
      render: (row) => {
        row.addDropdown((d) => {
          d.addOption("sqlite", P.dbSqliteOption);
          d.addOption("pg", P.dbPgOption);
          d.setValue(this.plugin.settings.canonical).onChange(async (v) => {
            this.plugin.settings.canonical = v === "pg" ? "pg" : "sqlite";
            await this.plugin.saveSettings();
            new Notice(P.dbPlaceChanged);
          });
        });
      },
    });

    // ---- 워크스페이스 문맥 (ISSUE-365) — 멤버로 일할 조직. 비우면 개인: 과금은 개인 지갑,
    // 투영(공유 합집합·전문가 찾기의 재료)은 돌지 않는다. 정본 지위는 어느 쪽이든 무변이다 ----
    general.push({
      name: P.workspaceName,
      desc: P.workspaceDesc,
      render: (row) => {
        row
          .addText((t) =>
            t
              .setPlaceholder("org-…")
              .setValue(this.plugin.settings.workspaceId ?? "")
              .onChange(async (v) => {
                this.plugin.settings.workspaceId = v.trim() === "" ? null : v.trim();
                this.plugin.workspaceBase = null; // 전환 — 다음 투영이 새 멤버 스키마를 적재한다
                await this.plugin.saveSettings();
              }),
          )
          .addButton((b) =>
            b.setButtonText(P.myWorkspacesBtn).onClick(
              () =>
                void (async () => {
                  try {
                    const orgs = await this.plugin.hub().listWorkspaces();
                    if (orgs.length === 0) {
                      new Notice(P.noWorkspaces);
                      return;
                    }
                    // vault 허용 표시 (ISSUE-495) — 사용 조건: 허용된 워크스페이스만 vault 추출이 그 문맥으로 선다.
                    new Notice(
                      orgs
                        .map((o) => `${o.name} (${o.role}) — ${o.orgId}${o.vaultSource ? ` · ${P.vaultAllowedTag}` : ""}`)
                        .join("\n"),
                      15000,
                    );
                  } catch (e) {
                    new Notice(fmt(P.workspaceListFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
      },
    });

    // ---- BYO 추출 (#88) — 주소·모델이 둘 다 서야 선다: 반쪽 설정은 기본 경로(모아요 서빙).
    // 자격증명은 이 설정 저장소에만 산다 — 허브 금고에 두지 않는다(기기를 떠나지 않는 것이 규율) ----
    general.push({
      name: P.byoUrlName,
      desc: P.byoUrlDesc,
      render: (row) => {
        row.addText((t) =>
          t
            .setPlaceholder("http://localhost:11434")
            .setValue(this.plugin.settings.byoUrl)
            .onChange(async (v) => {
              this.plugin.settings.byoUrl = v.trim();
              await this.plugin.saveSettings();
            }),
        );
      },
    });

    general.push({
      name: P.byoModelName,
      desc: P.byoModelDesc,
      render: (row) => {
        row.addText((t) =>
          t
            .setPlaceholder("gemma4:26b-a4b")
            .setValue(this.plugin.settings.byoModel)
            .onChange(async (v) => {
              this.plugin.settings.byoModel = v.trim();
              await this.plugin.saveSettings();
            }),
        );
      },
    });

    general.push({
      name: P.byoKeyName,
      desc: P.byoKeyDesc,
      render: (row) => {
        row.addText((t) => {
          t.inputEl.type = "password";
          t.setValue(this.plugin.settings.byoApiKey ?? "").onChange(async (v) => {
            this.plugin.settings.byoApiKey = v.trim() === "" ? null : v.trim();
            await this.plugin.saveSettings();
          });
        });
      },
    });

    // 묶음 크기와 자동 이어하기 (ISSUE-1514).
    general.push({
      name: P.batchNotesName,
      desc: P.batchNotesDesc,
      render: (row) => {
        row.addText((t) =>
          t
            .setPlaceholder(String(BATCH_NOTES_DEFAULT))
            .setValue(String(this.plugin.settings.batchNotes))
            .onChange(async (v) => {
              this.plugin.settings.batchNotes = clampBatchNotes(v);
              await this.plugin.saveSettings();
            }),
        );
      },
    });
    general.push({
      name: P.autoResumeName,
      desc: P.autoResumeDesc,
      render: (row) => {
        row.addToggle((t) =>
          t.setValue(this.plugin.settings.autoResumeIndex).onChange(async (v) => {
            this.plugin.settings.autoResumeIndex = v;
            await this.plugin.saveSettings();
          }),
        );
      },
    });

    // ---- AI 연결 (ISSUE-879) — 데스크톱에만 선다. 글상자는 읽기 전용이고, 복사가 막히면 직접 고르는 길이다 ----
    const vaultAbsPath = desktopVaultPath(this.app.vault.adapter);
    if (vaultAbsPath !== null) {
      const snippet = mcpConfigSnippet(vaultAbsPath);
      general.push({
        name: P.mcpName,
        desc: this.plugin.settings.canonical === "pg" ? `${P.mcpDesc} ${P.mcpPgDesc}` : P.mcpDesc,
        render: (row) => {
          row
            .addTextArea((t) => {
              t.setValue(snippet);
              t.inputEl.readOnly = true;
              t.inputEl.rows = 8;
              t.inputEl.cols = 36;
              t.inputEl.spellcheck = false;
              t.inputEl.setAttribute("aria-label", P.mcpName);
            })
            .addButton((b) =>
              b.setButtonText(P.mcpCopyBtn).onClick(
                () =>
                  void navigator.clipboard.writeText(snippet).then(
                    () => new Notice(P.mcpCopied),
                    () => new Notice(P.mcpCopyFailed),
                  ),
              ),
            )
            .addButton((b) => b.setButtonText(P.mcpGuideBtn).onClick(() => void window.open(P.mcpGuideUrl)));
        },
      });
    }

    // ---- 외부 소스 연결 (#74) — OAuth 중개는 허브 콘솔에서 완결된다: 토큰은 플러그인을
    // 결코 지나지 않는다 (금고 직행). 여기 버튼은 그 한 화면을 여는 손잡이다 ----
    general.push({
      name: P.externalSourcesName,
      desc: P.externalSourcesDesc,
      render: (row) => {
        row.addButton((b) =>
          b.setButtonText(P.openConsoleBtn).onClick(() => {
            const base = this.plugin.settings.hubBaseUrl.trim().replace(/\/+$/, "");
            if (base === "") {
              new Notice(P.hubUrlFirst);
              return;
            }
            window.open(`${base}/console`);
          }),
        );
      },
    });

    // ---- 수집 소스 목록 (#55) — 등록·해제가 수집의 분모다 (AC4): 해제하면 이후 변경은 수집 0 ----
    sources.push({ name: "", desc: P.sourcesHeadingDesc, searchable: false, render: () => undefined });

    for (const s of this.plugin.settings.sources) {
      sources.push({
        name: `${s.id} (${s.kind})`,
        // 저장된 값은 `BEAR_DEFAULT_ROOT` 센티널이라 그대로 내면 화면어가 아니다 — 읽는 자리에서만
        // 사람 말로 바꾼다(저장값을 바꾸면 이미 등록된 소스가 길을 잃는다).
        desc: s.root === BEAR_DEFAULT_ROOT ? P.bearDefaultRoot : s.root,
        render: (row) => {
          row.addButton((b) =>
            b.setButtonText(P.unregisterBtn).onClick(
              () =>
                void (async () => {
                  try {
                    this.plugin.settings.sources = unregisterSource(this.plugin.settings.sources, s.id);
                    await this.plugin.saveSettings();
                    await removeSourceState(this.plugin.io, PLUGIN_VAULT_DIR, s.id); // 상태도 함께 걷는다
                    new Notice(fmt(P.sourceUnregistered, { id: s.id }));
                    this.refresh();
                  } catch (e) {
                    new Notice(fmt(P.sourceUnregisterFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
        },
      });
    }

    // ---- 고른 폴더들 (#673) — 고르기와 등록 사이의 한 칸: 제안을 보고 고칠 자리다 ----
    if (this.picked.length > 0) {
      picked.push({ name: "", desc: P.pickedHeadingDesc, searchable: false, render: () => undefined });
      for (const [i, cand] of this.picked.entries()) {
        picked.push({
          name: "",
          desc: cand.root,
          searchable: false,
          render: (row) => {
            row
              .addText((t) => t.setValue(cand.id).onChange((v) => (cand.id = v.trim())))
              .addDropdown((d) => {
                // bear 는 폴더가 아니므로 고른 폴더의 선택지에 오르지 않는다.
                d.addOption("md", P.sourceKindMd).addOption("logseq", P.sourceKindLogseq);
                d.setValue(cand.kind).onChange((v) => (cand.kind = v as SourceKind));
              })
              .addButton((b) => b.setButtonText(P.registerBtn).onClick(() => void this.registerPicked([i])))
              .addButton((b) =>
                b.setButtonText(P.discardPickBtn).onClick(() => {
                  this.picked.splice(i, 1);
                  this.refresh();
                }),
              );
          },
        });
      }
      if (this.picked.length > 1) {
        picked.push({
          name: "",
          searchable: false,
          render: (row) => {
            row.addButton((b) =>
              b
                .setButtonText(P.registerAllBtn)
                .setCta()
                .onClick(() => void this.registerPicked(this.picked.map((_, i) => i))),
            );
          },
        });
      }
    }

    let srcId = "";
    let srcKind: SourceKind = "md";
    let srcRoot = "";
    tail.push({
      name: P.registerSourceName,
      desc: P.registerSourceDesc,
      render: (row) => {
        const setting = stackControls(row)
          .addText((t) => t.setPlaceholder(P.sourceIdPlaceholder).onChange((v) => (srcId = v.trim())))
          .addDropdown((d) => {
            for (const k of SOURCE_KINDS) {
              if (k === "bear" && !isMacDesktop()) continue; // macOS 밖 비노출 (AC4)
              d.addOption(k, k === "md" ? P.sourceKindMd : k === "logseq" ? P.sourceKindLogseq : P.sourceKindBear);
            }
            d.setValue(srcKind).onChange((v) => (srcKind = v as SourceKind));
          })
          .addText((t) => t.setPlaceholder(P.sourceRootPlaceholder).onChange((v) => (srcRoot = v.trim())))
          .addButton((b) =>
            b.setButtonText(P.registerBtn).onClick(
              () =>
                void (async () => {
                  try {
                    // Bear 는 경로 생략 = 고정 센티널 — 수집 시점에 홈을 붙여 푼다.
                    const root = srcKind === "bear" && srcRoot === "" ? BEAR_DEFAULT_ROOT : srcRoot;
                    this.plugin.settings.sources = registerSource(this.plugin.settings.sources, {
                      id: srcId,
                      kind: srcKind,
                      root,
                    });
                    await this.plugin.saveSettings();
                    new Notice(fmt(P.sourceRegistered, { id: srcId }));
                    this.refresh();
                  } catch (e) {
                    new Notice(fmt(P.sourceRegisterFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
        // 폴더 선택 — 데스크톱에만 선다. 피커가 null 이면 버튼이 **아예 없고** 경로 입력만 남는다
        // (모바일의 유일한 길이자, 원격·동기화 경로를 붙여 넣는 길이다 — Bear 비노출과 같은 꼴).
        const picker = electronFolderPicker();
        if (picker !== null) {
          setting.addButton((b) =>
            b.setButtonText(P.pickFolderBtn).onClick(
              () =>
                void (async () => {
                  try {
                    const paths = await picker.pick();
                    if (paths.length === 0) {
                      new Notice(P.pickedNone); // 취소도 결과다 — 아무 말이 없으면 고장으로 읽힌다
                      return;
                    }
                    for (const root of paths) {
                      // 이미 등록된 것과 **이번에 고른 것** 둘 다 피해서 id 를 짓는다 — 한 번에 여럿을
                      // 고르면 형제끼리 부딪히는 쪽이 더 흔하다(같은 이름의 폴더 둘).
                      const taken = [...this.plugin.settings.sources.map((s) => s.id), ...this.picked.map((c) => c.id)];
                      this.picked.push({
                        id: sourceIdFromFolder(root, taken),
                        kind: guessSourceKind(await picker.childDirs(root)),
                        root,
                      });
                    }
                    this.refresh();
                  } catch (e) {
                    new Notice(fmt(P.pickFolderFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
        }
      },
    });

    // ---- 합성 자리 (#59) — 기계 소유물의 전용 폴더: 지정 이동은 기존 합성 노트를 함께 옮긴다 ----
    let synthDirInput = "";
    tail.push({
      name: P.synthesisDirName,
      desc: P.synthesisDirDesc,
      render: (row) => {
        row
          .addText((t) => t.setPlaceholder(P.synthesisDirPlaceholder).onChange((v) => (synthDirInput = v.trim())))
          .addButton((b) =>
            b.setButtonText(P.moveBtn).onClick(
              () =>
                void (async () => {
                  try {
                    const state = await loadSynthesisState(this.plugin.io, PLUGIN_VAULT_DIR);
                    const moved = await designateSynthesisDir(this.plugin.io, PLUGIN_VAULT_DIR, state, synthDirInput);
                    await saveSynthesisState(this.plugin.io, PLUGIN_VAULT_DIR, moved);
                    new Notice(fmt(P.synthesisDirMoved, { dir: moved.dir, n: Object.keys(moved.notes).length }));
                  } catch (e) {
                    new Notice(fmt(P.synthesisDirMoveFailed, { msg: why(e) }));
                  }
                })(),
            ),
          );
      },
    });

    return [
      { rows: general },
      { heading: P.sourcesHeading, rows: sources },
      ...(picked.length > 0 ? [{ heading: fmt(P.pickedHeading, { n: String(this.picked.length) }), rows: picked }] : []),
      { rows: tail },
    ];
  }
}
