// 플러그인 문구 카탈로그 (ISSUE-368) — 콘솔 console-strings 패턴의 플러그인 판: ko·en 두 벌이
// 같은 키를 지니고, 로케일은 옵시디언의 getLanguage() 값을 조립 뿌리(main.ts)가 넘겨 한 번
// 정해진다 — 이 모듈은 순수하게 남는다(옵시디언 import 0 · 테스트에 스텁 불요). 어휘는
// GLOSSARY 통일어(#199 — 동기화·가져오기·데이터베이스·수신함·인사이트), 말씨는 존댓말
// (#346 전례 — 정보량·의미 무변)이다. 마켓 퍼널의 입구가 영어라 기본값은 en 이다.
//
// 보간은 콘솔과 같은 {토큰} 치환이다 — 템플릿 리터럴을 카탈로그에 두면 두 벌이 코드가 된다.

import { SENSITIVE_CONSENT_TEXT_EN } from "./core.js"; // 법적 문안의 한 벌 원천 (ISSUE-484) — 번역이 콘솔과 갈리지 않는다

export type PluginLocale = "ko" | "en";

/** 옵시디언 getLanguage() 의 값 → 카탈로그 로케일. ko 만 ko — 그 외·빈 값은 en 이다. */
export function detectLocale(language: string): PluginLocale {
  return language === "ko" ? "ko" : "en";
}

export function fmt(text: string, values: Record<string, string | number>): string {
  // 한 번에 훑는다 — 값은 노트에서 온 이름이라 `$&` 나 `{n}` 같은 글자를 품을 수 있다.
  return text.replace(/\{(\w+)\}/g, (token, key: string) => (key in values ? String(values[key]) : token));
}

export interface PluginStrings {
  // 커맨드 이름 — id 는 불변(연기 시험 접두 검사 축), 이름만 로케일을 탄다.
  cmdOnboarding: string;
  cmdReview: string;
  cmdSyncNote: string;
  cmdExportJsonld: string;
  cmdExportGraphml: string;
  cmdRetryHeld: string;
  cmdResumeSync: string;
  cmdStopSync: string;
  statusSync: string;
  indexStopped: string;
  syncStopped: string;
  indexElsewhere: string;
  indexResuming: string;
  indexResumable: string;
  stopRequested: string;
  nothingToStop: string;
  nothingToResume: string;
  resumeIndexBtn: string;
  batchNotesName: string;
  batchNotesDesc: string;
  autoResumeName: string;
  autoResumeDesc: string;
  cmdReextractBare: string;
  cmdImportSources: string;
  cmdSynthesize: string;
  /** 동기화 집행 커맨드 둘 (ISSUE-372 — 출고 표면): 라우트만 있던 Notion·PostgreSQL 투영의 입구. */
  cmdSyncNotion: string;
  cmdSyncPostgres: string;
  projSyncDone: string;
  projSyncInterrupted: string;
  projSyncFailed: string;
  synthDelivered: string;
  synthDeliverSkipped: string;
  cmdWeeklyReport: string;
  cmdShareNote: string;
  cmdRetractShare: string;
  // 시작·수집(가져오기) 사이클
  startFailed: string;
  collectFailed: string;
  /** 수집 유실 0 (#439 ①) — store 준비 전 편집의 대기 안내: 세션당 한 번만 선다. */
  eventsDeferred: string;
  inboxDrained: string;
  inboxDrainFailed: string;
  dbFlushFailed: string;
  workspaceProjectionFailed: string;
  // 보류·거래 고지 (ISSUE-362)
  heldTail: string;
  hubUnreachableHeld: string;
  usage80: string;
  usage100: string;
  noHeld: string;
  heldWalletRest: string;
  noBareNotes: string;
  indexFirst: string;
  bareNotesFound: string;
  indexInterrupted: string;
  indexAllHeld: string;
  heldProcessed: string;
  extractionHeld: string;
  // 가져오기 소스 (#55 · ISSUE-364)
  noSources: string;
  bearMacOnly: string;
  bearMissing: string;
  bearEncryptedSkipped: string;
  sourcesCollected: string;
  sourceReaderMissing: string;
  sourceListFailed: string;
  sourceIdCollision: string;
  apiSourceCollected: string;
  apiSourceFailed: string;
  /** 접근권을 잃어 지웠다 (ISSUE-1228) — 허브 당김 화면의 `ACCESS_LOST_NOTICE` 와 같은 말. {source} = 「gitlab」·「github — 저장소」. */
  apiSourceAccessLost: string;
  // 합성 (#59)
  nothingToSynthesize: string;
  synthesized: string;
  synthesizeFailed: string;
  // 인사이트(재부상 #80)·리포트
  insightNotDue: string;
  weeklyReportReady: string;
  insightPendingSuffix: string;
  nothingToSay: string;
  insightFailed: string;
  // 동기화(투영)·내보내기
  noNoteToSync: string;
  syncedNote: string;
  syncUnchanged: string;
  syncFailed: string;
  dbNotOpen: string;
  exported: string;
  exportFailed: string;
  // 공유 (ISSUE-365)
  noNoteToShare: string;
  noWorkspaceSelected: string;
  /** 관리자가 vault 가져오기를 허용하지 않은 워크스페이스 — 저장되지 않으니 공유도 서지 않는다. */
  shareVaultOff: string;
  shareConfirmTitle: string;
  shareAdds: string;
  shareAddsNone: string;
  shareAlready: string;
  shareMoreWords: string;
  shareScope: string;
  shareRetract: string;
  shareCancelBtn: string;
  shareGoBtn: string;
  shared: string;
  unshared: string;
  shareFailed: string;
  sharesDropped: string;
  // 검토 (S2)
  reviewTitle: string;
  reviewFailed: string;
  mergeHeading: string;
  typingHeading: string;
  insightQueueHeading: string;
  verbHeading: string;
  confidencePrefix: string;
  /** 확신 밴드 (ISSUE-372) — 0.82 같은 생수 대신 말로, 생수는 괄호로 남긴다(정보량 무변). */
  confidenceHigh: string;
  confidenceMid: string;
  confidenceLow: string;
  sourceNotePrefix: string;
  /**
   * 다듬기 카드의 추천 줄 (ISSUE-857 · Henry 판정 2026-11-28 「힌트 한 줄」) — 기계가 노트의
   * 표현을 보고 댄 관계. 고르는 칸은 채우지 않는다(미리 채움 아님 — #797 cut 유지).
   */
  typingHint: string;
  contradictionDesc: string;
  gapDesc: string;
  retractEdgeBtn: string;
  keepBothBtn: string;
  confirmBtn: string;
  acceptBtn: string;
  rejectBtn: string;
  verbObservedDesc: string;
  verbIdPlaceholder: string;
  // 온보딩 (S1)
  onboardingTitle: string;
  stepHubConnect: string;
  stepHubConnectDesc: string;
  openSettingsBtn: string;
  openHubConsoleBtn: string;
  checkConnectionBtn: string;
  connectionCheckFailed: string;
  stepChooseVault: string;
  useThisVaultBtn: string;
  stepConsent: string;
  consentBtn: string;
  /**
   * 동의 문안 en 병기 (ISSUE-484) — 콘솔 ISSUE-438 ② 와 같은 규율: ko 문안(view.consentText)이
   * 법적 정본으로 항상 서고, en 셸은 참고 번역을 밑에 단다. ko 로케일은 "" — 병기가 서지 않는다.
   */
  consentTextEn: string;
  stepInitialIndex: string;
  doneSuffix: string;
  /** 처음 가져오기를 시작하기 전의 진행 표기 — 코어 progressLabel 의 한국어 고정 「색인 전」을 쓰지 않는다. */
  notStartedProgress: string;
  notYetSuffix: string;
  startIndexBtn: string;
  initialIndexDone: string;
  initialIndexHeldSuffix: string;
  indexFailed: string;
  highlightsHeading: string;
  highlightContradiction: string;
  highlightGap: string;
  highlightConnection: string;
  /** 하이라이트 맺음 한 줄 (ISSUE-615) — 귀속의 사실 서술: 산출이 있을 때만 선다 (AC2 분기 안). */
  highlightsClose: string;
  // 설정 탭
  settingsNetworkNote: string;
  hubUrlName: string;
  hubKeyName: string;
  hubKeyDesc: string;
  graphHomeName: string;
  graphHomeDesc: string;
  graphHomePlaceholder: string;
  moveBtn: string;
  homeMoved: string;
  homeMoveFailed: string;
  dbPlaceName: string;
  dbPlaceDesc: string;
  dbSqliteOption: string;
  dbPgOption: string;
  dbPlaceChanged: string;
  workspaceName: string;
  workspaceDesc: string;
  myWorkspacesBtn: string;
  noWorkspaces: string;
  workspaceListFailed: string;
  vaultAllowedTag: string;
  byoUrlName: string;
  byoUrlDesc: string;
  byoModelName: string;
  byoModelDesc: string;
  byoKeyName: string;
  byoKeyDesc: string;
  // AI 연결 — 로컬 MCP 설정 조각 (ISSUE-879)
  mcpName: string;
  mcpDesc: string;
  mcpPgDesc: string;
  mcpCopyBtn: string;
  mcpCopied: string;
  mcpCopyFailed: string;
  mcpGuideBtn: string;
  mcpGuideUrl: string;
  externalSourcesName: string;
  externalSourcesDesc: string;
  openConsoleBtn: string;
  hubUrlFirst: string;
  sourcesHeading: string;
  sourcesHeadingDesc: string;
  unregisterBtn: string;
  sourceUnregistered: string;
  sourceUnregisterFailed: string;
  registerSourceName: string;
  registerSourceDesc: string;
  sourceIdPlaceholder: string;
  sourceKindMd: string;
  sourceKindLogseq: string;
  sourceKindBear: string;
  sourceRootPlaceholder: string;
  registerBtn: string;
  sourceRegistered: string;
  sourceRegisterFailed: string;
  pickFolderBtn: string;
  pickFolderFailed: string;
  pickedNone: string;
  pickedHeading: string;
  pickedHeadingDesc: string;
  registerAllBtn: string;
  discardPickBtn: string;
  sourcesRegistered: string;
  bearDefaultRoot: string;
  synthesisDirName: string;
  synthesisDirDesc: string;
  synthesisDirPlaceholder: string;
  synthesisDirMoved: string;
  synthesisDirMoveFailed: string;
  // 기본 관계 이름 · 큰 갈래 (ISSUE-1793) — 저장값은 등록부의 것이고 여기는 보이는 이름이다.
  verbIsA: string;
  verbInstanceOf: string;
  verbPartOf: string;
  verbCauses: string;
  verbSupports: string;
  verbRefutes: string;
  verbPrecedes: string;
  verbRelatedTo: string;
  groupKind: string;
  groupPart: string;
  groupCause: string;
  groupOrder: string;
  groupAssociation: string;
  quotedName: string;
  // 인사이트 문장 · 주간 리포트 (ISSUE-1793) — 코어의 발견을 화면 언어로 그린다.
  findingReverse: string;
  findingOpposing: string;
  findingCycle: string;
  findingThin: string;
  findingIsland: string;
  findingConnection: string;
  reportTitle: string;
  reportPeriod: string;
  reportPeriodStart: string;
  reportGrownHeading: string;
  reportGrown: string;
  reportGrownTop: string;
  reportConflictsHeading: string;
  reportGapsHeading: string;
  reportMore: string;
  reportQueued: string;
  reportNothingQueued: string;
  // 오류 사유 (ISSUE-1793) — 위 알림들의 {msg} 자리에 들어간다.
  errUnexpected: string;
  errStateFileBroken: string;
  errRegistryBroken: string;
  errRegistryMissing: string;
  errHomeEmpty: string;
  errHomeVaultRoot: string;
  errHomeOutsideVault: string;
  errHomeLeftovers: string;
  errHomeLost: string;
  errSourceIdShape: string;
  errSourceIdTaken: string;
  errSourcePathEmpty: string;
  errShareNotInGraph: string;
  errShareTracker: string;
  errShareDocument: string;
  errShareSlack: string;
  errShareNotMarked: string;
  errVerbIdShape: string;
  errVerbIdTaken: string;
  errVerbRawTaken: string;
  errAlreadyDecided: string;
  errAliasTaken: string;
  errSynthesisNoGraph: string;
  errSynthesisTooLong: string;
  errSynthesisNoteOwned: string;
  errSynthesisDirInvalid: string;
  errNoteMissing: string;
  errNoteKeyOwned: string;
  errConsentMissing: string;
  errServerAddressMissing: string;
  errApiKeyMissing: string;
  errWorkspaceMissing: string;
  errDesktopOnly: string;
  errBearMacOnly: string;
  errServerAuth: string;
  errServerCredits: string;
  errServerPayment: string;
  errServerForbidden: string;
  errServerNotFound: string;
  errServerConnection: string;
  errServerNoDatabase: string;
  errServerStorageFull: string;
  errServerBusy: string;
  errServerDown: string;
  errServerRefused: string;
}

export const PLUGIN_STRINGS: Record<PluginLocale, PluginStrings> = {
  ko: {
    cmdOnboarding: "온보딩",
    cmdReview: "검토함",
    cmdSyncNote: "현재 노트 동기화",
    cmdExportJsonld: "JSON-LD 내보내기",
    cmdExportGraphml: "GraphML 내보내기",
    cmdRetryHeld: "보류된 노트 다시 보내기",
    cmdResumeSync: "동기화 이어서 하기",
    cmdStopSync: "동기화 멈추기",
    statusSync: "동기화 {done} / {total}",
    indexStopped: "처음 가져오기를 멈췄습니다. 노트 {done}개를 처리했고, 남은 {left}개는 「동기화 이어서 하기」로 이어집니다.",
    syncStopped: "동기화를 멈췄습니다. 노트 {done}개를 반영했고, 남은 {left}개는 다음 동기화가 이어서 처리합니다.",
    indexElsewhere: "다른 기기에서 진행 중인 처음 가져오기가 있습니다. 이 기기에서는 이어서 하지 않습니다.",
    indexResuming: "끝나지 않은 처음 가져오기를 이어서 합니다 ({done} / {total}).",
    indexResumable: "끝나지 않은 처음 가져오기가 있습니다 ({done} / {total}). 「동기화 이어서 하기」를 실행해 주세요.",
    stopRequested: "지금 처리 중인 묶음이 끝나면 멈춥니다.",
    nothingToStop: "진행 중인 동기화가 없습니다.",
    nothingToResume: "이어서 할 동기화가 없습니다.",
    resumeIndexBtn: "이어서 하기",
    batchNotesName: "한 번에 처리할 노트 수",
    batchNotesDesc: "가져오기와 동기화를 이 수만큼 나눠 처리합니다. 중간에 끊겨도 끝난 묶음은 남습니다.",
    autoResumeName: "끝나지 않은 처음 가져오기 자동으로 이어서 하기",
    autoResumeDesc: "옵시디언을 다시 열면 남은 노트부터 이어서 처리합니다.",
    cmdReextractBare: "관계 없는 노트 다시 처리",
    // 커맨드 팔레트 검색성 (ISSUE-577) — 「따라잡기」는 은유라 검색에 안 걸린다: 행동 그대로.
    cmdImportSources: "연결한 소스 지금 가져오기",
    cmdSynthesize: "소스별 정리된 노트 만들기",
    cmdSyncNotion: "Notion 으로 동기화",
    cmdSyncPostgres: "PostgreSQL 로 동기화",
    projSyncDone: "{dest} 동기화 완료 — {n}건 반영, 보류 {held}건.",
    projSyncInterrupted: "{dest} 동기화가 중단됐습니다 — 다음 실행이 이어서 진행합니다.",
    projSyncFailed: "{dest} 동기화에 실패했습니다: {msg}",
    synthDelivered: "정리된 노트를 {dest} 로 보냈습니다.",
    synthDeliverSkipped: "{dest} 전송은 건너뛰었습니다: {msg}",
    cmdWeeklyReport: "주간 리포트 지금 만들기",
    cmdShareNote: "현재 노트를 워크스페이스에 공유",
    cmdRetractShare: "현재 노트 공유 거두기",
    startFailed: "OntoFlow 시작에 실패했습니다: {msg}",
    collectFailed: "OntoFlow 가져오기에 실패했습니다: {msg}",
    eventsDeferred: "그래프 연결 전의 편집을 대기해 두었습니다 — 연결되면 자동으로 반영됩니다(유실 없음)",
    inboxDrained: "원격 캡처 {n}건이 수신함으로 내려왔습니다",
    inboxDrainFailed: "수신함 내리기에 실패했습니다(캡처는 서버 데이터베이스에 남아 있습니다): {msg}",
    dbFlushFailed: "데이터베이스 반영에 실패했습니다: {msg} — 플러그인을 재시작하면 다시 불러옵니다",
    workspaceProjectionFailed: "워크스페이스 동기화에 실패했습니다: {msg}",
    heldTail: "노트 {n}건이 보류로 쌓였습니다(유실 없음) — 「보류된 노트 다시 보내기」 커맨드로 다시 보낼 수 있습니다",
    hubUnreachableHeld: "서버에 닿지 않습니다 — {held}",
    usage80: "크레딧의 80% 를 썼습니다 — 잔량·소진 예측은 OntoFlow 콘솔 「사용량」에서 보실 수 있습니다",
    usage100: "크레딧을 다 썼습니다 — 이후 AI 처리와 정리된 노트 만들기는 보류로 쌓입니다(유실 없음). 팩 충전·업그레이드는 OntoFlow 콘솔에서 하실 수 있습니다",
    noHeld: "보류된 노트가 없습니다",
    heldWalletRest: "크레딧이 모자라 보류 {n}건은 남겨 두었습니다. 충전한 뒤 「보류된 노트 다시 보내기」로 다시 보내 주세요.",
    noBareNotes: "모든 노트에 관계가 있거나 재시도를 기다리고 있습니다",
    indexFirst: "먼저 「온보딩」에서 처음 가져오기를 끝내 주세요.",
    bareNotesFound: "관계를 찾지 못한 노트가 {n}개 있습니다. 「관계 없는 노트 다시 처리」로 다시 보낼 수 있고 크레딧이 듭니다.",
    indexInterrupted: "지난번 처음 가져오기가 끝나지 않았습니다. 「온보딩」에서 다시 시작해 주세요.",
    indexAllHeld: "지금은 노트를 처리하지 못했습니다. 10분쯤 뒤에 처음 가져오기를 다시 시작해 주세요.",
    heldProcessed: "보류 {n}건을 처리했습니다 — 관계 +{added}",
    extractionHeld: "노트 {n}건의 AI 처리가 지금은 보류됐습니다(유실 없음) — 잠시 뒤 자동으로 다시 보냅니다",
    noSources: "등록된 가져오기 소스가 없습니다",
    bearMacOnly: "Bear 가져오기({id})는 macOS 전용입니다 — 이 기기에서는 건너뜁니다",
    bearMissing: "Bear 를 찾지 못했습니다({id}) — 설치·권한을 확인해 주세요: {path}",
    bearEncryptedSkipped: "Bear 암호화 노트 {n}건은 가져오지 않습니다",
    sourcesCollected: "소스 {n}곳 — 변경 {changes}건을 가져왔습니다",
    sourceReaderMissing: "리더가 없는 소스입니다: {id}",
    sourceListFailed: "연결된 소스 조회에 실패했습니다: {msg}",
    sourceIdCollision: "소스 id 충돌 — 로컬 소스 \"{id}\" 와 이름이 같아 API 가져오기를 건너뜁니다",
    apiSourceCollected: "{kind} — 변경 {n}건을 가져왔습니다",
    apiSourceFailed: "{kind} 가져오기에 실패했습니다: {msg}",
    apiSourceAccessLost:
      "{source} — 가져올 대상에 더는 접근할 수 없어 거기서 가져온 내용을 지웠습니다. 접근 권한을 다시 받으면 다음 가져오기에서 돌아옵니다.",
    nothingToSynthesize: "정리된 노트를 만들 소스가 없습니다",
    synthesized: "정리된 노트를 만들었습니다: {path}",
    synthesizeFailed: "정리된 노트를 만들지 못했습니다({id}): {msg}",
    insightNotDue: "인사이트 주기가 아직 돌아오지 않았습니다 — 강제 실행 오류입니다 (버그)",
    weeklyReportReady: "주간 리포트를 만들었습니다: {path}",
    insightPendingSuffix: " · 확인 대기 +{n}",
    nothingToSay: "전할 것이 없습니다 — 새 변화, 서로 어긋나는 관계, 근거가 부족한 개념이 없어 리포트를 생략합니다",
    insightFailed: "인사이트 생성에 실패했습니다: {msg}",
    noNoteToSync: "동기화할 노트가 열려 있지 않습니다",
    syncedNote: "동기화했습니다: {path}",
    syncUnchanged: "변경이 없어 쓰지 않았습니다",
    syncFailed: "동기화에 실패했습니다: {msg}",
    dbNotOpen: "데이터베이스가 아직 열리지 않았습니다",
    exported: "내보냈습니다: {file}",
    exportFailed: "내보내기에 실패했습니다: {msg}",
    noNoteToShare: "열린 노트가 없습니다 — 공유 표시는 현재 노트 단위입니다",
    noWorkspaceSelected: "워크스페이스가 선택되지 않았습니다 — 설정 탭에서 먼저 골라 주세요",
    shareVaultOff: "아직 공유할 수 없습니다 — 워크스페이스 관리자가 콘솔에서 옵시디언 vault 가져오기를 허용해야 합니다",
    shareConfirmTitle: "워크스페이스에 공유",
    shareAdds: "새로 보이는 키워드 {keywords}개 · 연결 {relations}개",
    shareAddsNone: "새로 보이는 키워드와 연결은 없습니다.",
    shareAlready: "이미 공유한 노트입니다. 콘솔에서 공유를 취소했다면 다시 공유됩니다.",
    shareMoreWords: "외 {n}개",
    shareScope: "노트 본문은 공유되지 않습니다. 워크스페이스 멤버에게는 제목 · 키워드 · 연결이 보입니다.",
    shareRetract: "공유를 취소하면 바로 사라지고, 워크스페이스를 떠나도 공유한 것은 남습니다.",
    shareCancelBtn: "취소",
    shareGoBtn: "공유하기",
    shared: "워크스페이스에 공유로 표시했습니다 — {path}",
    unshared: "공유 표시를 거뒀습니다 — {path}",
    shareFailed: "공유 표시에 실패했습니다: {msg}",
    sharesDropped: "지워지거나 이름이 바뀐 노트 {n}개의 워크스페이스 공유를 거뒀습니다. 계속 공유하려면 노트를 열고 다시 공유해 주세요.",
    reviewTitle: "OntoFlow 검토함",
    reviewFailed: "검토 처리에 실패했습니다: {msg}",
    mergeHeading: "병합 제안 ({n})",
    typingHeading: "다듬기 ({n})",
    insightQueueHeading: "인사이트 확인 대기 ({n})",
    verbHeading: "관계 이름 후보 ({n})",
    confidencePrefix: "확신 {band} ({v})",
    confidenceHigh: "높음",
    confidenceMid: "중간",
    confidenceLow: "낮음",
    sourceNotePrefix: "출처 {note}",
    typingHint: "추천 「{verb}」 · 노트의 표현 「{raw}」",
    contradictionDesc: "서로 어긋나는 관계 — 한쪽을 빼거나 둘 다 둘 수 있습니다",
    gapDesc: "근거가 부족한 개념 — 확인하시면 다시 묻지 않습니다",
    retractEdgeBtn: "이 관계 빼기 · 「{edge}」",
    keepBothBtn: "어긋나는 관계 둘 다 두기",
    confirmBtn: "확정",
    acceptBtn: "수락",
    rejectBtn: "기각",
    verbObservedDesc: "{n}번 나왔습니다 · 추천하는 관계의 큰 갈래 {superclass}",
    verbIdPlaceholder: "영문 이름 (예: refers-to)",
    onboardingTitle: "OntoFlow 온보딩",
    stepHubConnect: "서버 연결 {state}",
    stepHubConnectDesc: "설정 탭에서 서버 주소와 API 키(OntoFlow 콘솔 「계정」에서 발급)를 먼저 넣어 주세요.",
    openSettingsBtn: "설정 열기",
    openHubConsoleBtn: "OntoFlow 콘솔 열기",
    checkConnectionBtn: "연결 확인",
    connectionCheckFailed: "연결 확인에 실패했습니다: {msg}",
    stepChooseVault: "vault 선택 {state}",
    useThisVaultBtn: "이 vault 사용",
    stepConsent: "민감정보 별도 동의 {state}",
    consentBtn: "동의합니다",
    consentTextEn: "", // ko 정본 화면 — 병기가 서지 않는다
    stepInitialIndex: "처음 가져오기 — {progress}{done}",
    doneSuffix: " (완료)",
    notStartedProgress: "시작 전",
    notYetSuffix: "— 전",
    startIndexBtn: "처음 가져오기 시작",
    initialIndexDone: "처음 가져오기가 끝났습니다 — 노트 {n}",
    initialIndexHeldSuffix: " · 보류 {n}",
    indexFailed: "처음 가져오기에 실패했습니다: {msg}",
    highlightsHeading: "노트에서 이런 것이 나왔습니다",
    highlightContradiction: "서로 어긋나는 관계",
    highlightGap: "근거가 부족한 개념",
    highlightConnection: "의외의 연결",
    highlightsClose: "전부 당신의 데이터베이스에 있습니다.",
    settingsNetworkNote:
      "기본값은 외부 전송 0 입니다 — 서버 주소·API 키를 넣고 민감정보 동의를 마칠 때까지 노트는 이 기기를 떠나지 않습니다. " +
      "연결한 뒤에는 AI 처리를 위해 노트 본문이 OntoFlow 서버(저장하지 않음)로 갑니다. " +
      "BYO 엔드포인트를 설정하면 노트 본문은 OntoFlow 서버 대신 그 주소로만 갑니다. " +
      "워크스페이스나 PostgreSQL 을 쓰면 처리한 결과는 저장을 위해 OntoFlow 서버를 거칩니다. 텔레메트리·사용 분석은 없습니다.",
    hubUrlName: "서버 주소",
    hubKeyName: "API 키",
    hubKeyDesc:
      "OntoFlow 콘솔 「계정」에서 발급한 API 키(ofk_…) — 만료가 없어 한 번 넣으면 됩니다. 키는 이 플러그인 설정 저장소에만 있고 로그·노트 본문에 실리지 않습니다.",
    graphHomeName: "그래프 홈 지정",
    graphHomeDesc: "이 기기에 두는 데이터베이스(.ontoflow)의 위치 — vault 안 경로만 가능합니다(모바일은 vault 밖에 닿지 않습니다).",
    graphHomePlaceholder: "예: 90-시스템/ontoflow",
    moveBtn: "이동",
    homeMoved: "홈 이동이 끝났습니다 — 옮긴 파일 {n}",
    homeMoveFailed: "홈 이동에 실패했습니다: {msg}",
    dbPlaceName: "데이터베이스 위치",
    dbPlaceDesc:
      "sqlite = 그래프 홈 파일(기본) · pg = 사용자 소유 PostgreSQL. PostgreSQL 접속 정보는 OntoFlow 콘솔 「내 데이터베이스」에서 먼저 등록하세요. 전환 시 자동 이관은 없습니다 — 내보내기·가져오기로 옮깁니다.",
    dbSqliteOption: "SQLite (기본)",
    dbPgOption: "PostgreSQL (사용자 소유)",
    dbPlaceChanged: "데이터베이스 위치를 바꿨습니다 — 플러그인 재시작(비활성/활성) 시 적용됩니다",
    workspaceName: "워크스페이스",
    workspaceDesc:
      "멤버로 일할 워크스페이스 id — 비우면 개인입니다. 적어 두면 AI 처리와 정리된 노트 만들기에 워크스페이스 크레딧을 씁니다. 그래프 사본은 워크스페이스 데이터베이스의 내 영역(멤버별로 분리됩니다)으로 동기화되고, 워크스페이스가 보는 것은 공유로 표시한 것뿐입니다. vault 노트의 AI 처리와 저장은 관리자가 콘솔에서 옵시디언 vault 가져오기를 허용한 워크스페이스에서만 됩니다. 허용 전에는 보류로 쌓였다가 허용되면 다음 동기화 때 다시 보내집니다. 「내 워크스페이스」가 id 와 허용 여부를 보여 줍니다.",
    myWorkspacesBtn: "내 워크스페이스",
    noWorkspaces: "소속된 워크스페이스가 없습니다 — 초대·가입은 OntoFlow 콘솔에서 하실 수 있습니다",
    workspaceListFailed: "워크스페이스 조회에 실패했습니다: {msg}",
    vaultAllowedTag: "vault 가져오기 허용",
    byoUrlName: "BYO AI 처리 엔드포인트",
    byoUrlDesc:
      "OpenAI 호환 주소입니다(예: http://localhost:11434 · Ollama·vLLM·LM Studio). 모델명과 함께 설정하면 노트 본문은 이 엔드포인트로만 가고, OntoFlow 서버로는 가지 않습니다. 품질은 보증하지 않습니다. 비우면 OntoFlow 서버가 처리합니다(기본).",
    byoModelName: "BYO 모델명",
    byoModelDesc: "엔드포인트에 떠 있는 모델 이름 — 선택은 사용자 몫입니다(품질 비보증).",
    byoKeyName: "BYO API 키 (선택)",
    byoKeyDesc:
      "로컬 엔드포인트는 보통 비워 둡니다. 키는 이 설정 저장소에만 있고 BYO 호출 헤더로만 흐릅니다 — OntoFlow 서버에는 실리지 않습니다.",
    mcpName: "AI 연결 (MCP)",
    mcpDesc:
      "쓰시는 AI 의 MCP 설정 파일에 붙여 넣으면 AI 가 이 vault 의 그래프를 읽습니다. 이 vault 의 경로는 이미 채워져 있습니다. 계정과 키가 필요 없는 무료 기능이고, Node.js 가 설치되어 있어야 합니다.",
    mcpPgDesc: "지금은 PostgreSQL 을 쓰고 계시므로 접속 정보를 더 적어야 합니다. 방법은 가이드에 있습니다.",
    mcpCopyBtn: "설정 복사",
    mcpCopied: "복사했습니다. AI 의 MCP 설정 파일에 붙여 넣으세요.",
    mcpCopyFailed: "복사하지 못했습니다. 설정 내용을 직접 선택해 복사해 주세요.",
    mcpGuideBtn: "가이드 열기",
    mcpGuideUrl: "https://ontoflow.app/ko/docs/personal/connect-ai",
    externalSourcesName: "외부 소스 연결",
    externalSourcesDesc:
      "OneNote·Notion·Dropbox 등을 토큰 발급 없이 연결합니다. OntoFlow 콘솔의 「연결」 버튼이 동의 화면으로 안내하고, 접속 정보는 암호화되어 서버에 보관됩니다(이 플러그인은 토큰을 보지 않습니다).",
    openConsoleBtn: "연결 관리 열기",
    hubUrlFirst: "서버 주소를 먼저 설정해 주세요",
    sourcesHeading: "가져오기 소스",
    sourcesHeadingDesc: "vault 밖 md 폴더(일반·Logseq·클라우드 동기화 폴더) — 읽기 전용 가져오기, 데스크톱 전용입니다.",
    unregisterBtn: "해제",
    sourceUnregistered: "소스를 해제했습니다: {id} — 이후 변경은 가져오지 않습니다",
    sourceUnregisterFailed: "소스 해제에 실패했습니다: {msg}",
    registerSourceName: "소스 등록",
    registerSourceDesc: "「폴더 선택」으로 고르면 id 와 종류를 제안해 드립니다. 직접 적으실 수도 있습니다.",
    sourceIdPlaceholder: "id (예: logseq-main)",
    sourceKindMd: "md 폴더",
    sourceKindLogseq: "Logseq",
    sourceKindBear: "Bear (macOS)",
    sourceRootPlaceholder: "/Users/…/폴더",
    registerBtn: "등록",
    sourceRegistered: "소스를 등록했습니다: {id}",
    sourceRegisterFailed: "소스 등록에 실패했습니다: {msg}",
    pickFolderBtn: "폴더 선택",
    pickFolderFailed: "폴더 선택에 실패했습니다: {msg}",
    pickedNone: "고른 폴더가 없습니다",
    pickedHeading: "고른 폴더 {n}곳",
    pickedHeadingDesc: "id 와 종류를 확인하신 뒤 등록하세요. 등록 전에는 아무것도 가져오지 않습니다.",
    registerAllBtn: "전부 등록",
    discardPickBtn: "빼기",
    sourcesRegistered: "폴더 {n}곳을 등록했습니다",
    bearDefaultRoot: "Bear 기본 위치",
    synthesisDirName: "정리된 노트 폴더",
    synthesisDirDesc: "정리된 노트(OntoFlow 가 씁니다)가 모이는 폴더 — 기본 ontoflow-notes. 폴더를 바꾸면 있던 정리된 노트도 함께 옮깁니다.",
    synthesisDirPlaceholder: "예: 90-시스템/정리",
    synthesisDirMoved: "정리된 노트 폴더를 옮겼습니다 — {dir} (노트 {n})",
    synthesisDirMoveFailed: "정리된 노트 폴더를 옮기지 못했습니다: {msg}",
    // 기본 관계 이름 · 큰 갈래 (ISSUE-1793)
    verbIsA: "종류다",
    verbInstanceOf: "사례다",
    verbPartOf: "부분이다",
    verbCauses: "유발한다",
    verbSupports: "뒷받침한다",
    verbRefutes: "반박한다",
    verbPrecedes: "선행한다",
    verbRelatedTo: "연관된다",
    groupKind: "분류",
    groupPart: "구성",
    groupCause: "인과",
    groupOrder: "순차",
    groupAssociation: "연관",
    quotedName: "「{name}」",
    // 인사이트 문장 · 주간 리포트 (ISSUE-1793)
    findingReverse: "「{a}」 ↔ 「{b}」: 양쪽이 서로 「{verb}」 관계로 적혀 있습니다",
    findingOpposing: "「{s}」 → 「{o}」: 「{first}」 관계와 「{second}」 관계가 함께 있습니다",
    findingCycle: "관계를 따라가면 처음으로 되돌아옵니다: {path}",
    findingThin: "「{name}」: 연결은 {degree}개인데 출처 노트는 {notes}개뿐입니다",
    findingIsland: "「{names}」: 그래프의 다른 개념과 이어져 있지 않습니다. 이어 줄 관계가 빠졌거나 필요 없는 개념일 수 있습니다.",
    findingConnection: "「{name}」: 노트 {n}개에 함께 나오는 개념입니다",
    reportTitle: "OntoFlow 주간 리포트",
    reportPeriod: "기간: {from} → {to}",
    reportPeriodStart: "처음",
    reportGrownHeading: "이번 주 늘어난 것",
    reportGrown: "새 개념 {nodes} · 새 관계 {edges}",
    reportGrownTop: "많이 이어진 개념: {names}",
    reportConflictsHeading: "서로 어긋나는 관계 — 확인 대기 {n}",
    reportGapsHeading: "근거가 부족한 개념 {n}",
    reportMore: "… 외 {n}건",
    reportQueued: "검토함에 확인할 것이 {n}건 새로 있습니다. 어떻게 할지는 직접 정하시면 됩니다.",
    reportNothingQueued: "새로 확인할 것은 없습니다.",
    // 오류 사유 (ISSUE-1793)
    errUnexpected: "예상하지 못한 문제가 생겼습니다 ({name})",
    errStateFileBroken: "상태 파일 {file} 을 읽을 수 없습니다. 백업이 있으면 그 파일로 되돌려 주세요.",
    errRegistryBroken: "관계 이름 파일 registry.yml 을 읽을 수 없습니다. 직접 고치셨다면 고치기 전으로 되돌려 주세요.",
    errRegistryMissing: "관계 이름 파일 registry.yml 이 없습니다. 옵시디언을 다시 시작하면 새로 만들어집니다.",
    errHomeEmpty: "옮길 폴더를 적어 주세요.",
    errHomeVaultRoot: "vault 맨 위 폴더는 쓸 수 없습니다. 그 안의 다른 폴더를 적어 주세요.",
    errHomeOutsideVault: "vault 밖의 폴더는 쓸 수 없습니다: {path}",
    errHomeLeftovers: "{path} 로 옮겼지만 옛 파일을 지우지 못했습니다. 직접 지워 주세요: {files}",
    errHomeLost: "그래프 홈을 찾을 수 없습니다: {path}. 폴더를 원래 자리로 되돌려 주세요.",
    errSourceIdShape: "id 는 영문 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다.",
    errSourceIdTaken: "이미 쓰고 있는 id 입니다: {id}",
    errSourcePathEmpty: "폴더 경로를 적어 주세요.",
    errShareNotInGraph: "아직 그래프에 없는 노트입니다. 동기화한 뒤 다시 공유해 주세요: {path}",
    errShareTracker: "이슈 트래커에서 가져온 노트는 공유할 수 없습니다.",
    errShareDocument: "연결한 문서 소스에서 가져온 노트는 공유할 수 없습니다.",
    errShareSlack: "Slack 에서 남긴 스레드는 공유할 수 없습니다.",
    errShareNotMarked: "공유하고 있지 않은 노트입니다: {path}",
    errVerbIdShape: "영문 이름은 소문자, 숫자, 하이픈(-)만 쓸 수 있습니다 (예: refers-to).",
    errVerbIdTaken: "이미 있는 관계 이름입니다: {id}",
    errVerbRawTaken: "「{raw}」: 이미 {id} 로 확정한 표현입니다.",
    errAlreadyDecided: "이미 처리한 항목입니다.",
    errAliasTaken: "「{alias}」: 이미 다른 개념이 쓰는 이름입니다.",
    errSynthesisNoGraph: "이 소스에서 가져온 관계가 아직 없습니다.",
    errSynthesisTooLong: "관계의 내용이 너무 길어 정리할 수 없습니다.",
    errSynthesisNoteOwned: "직접 고쳐 쓰시는 노트라 덮어쓰지 않았습니다: {path}",
    errSynthesisDirInvalid: "vault 안의 폴더 경로를 적어 주세요. 점(.)으로 시작하는 폴더는 쓸 수 없습니다.",
    errNoteMissing: "노트를 찾을 수 없습니다: {path}",
    errNoteKeyOwned: "이 노트의 속성에 직접 적으신 ontoflow 항목이 있어 덮어쓰지 않았습니다. 그 항목의 이름을 바꿔 주세요.",
    errConsentMissing: "민감정보 동의가 필요합니다. 「온보딩」에서 동의해 주세요.",
    errServerAddressMissing: "설정 탭에서 서버 주소를 먼저 적어 주세요.",
    errApiKeyMissing: "설정 탭에서 API 키를 먼저 적어 주세요.",
    errWorkspaceMissing: "설정 탭에서 워크스페이스를 먼저 골라 주세요.",
    errDesktopOnly: "vault 밖 폴더는 데스크톱 앱에서만 가져올 수 있습니다.",
    errBearMacOnly: "Bear 는 macOS 데스크톱 앱에서만 가져올 수 있습니다.",
    errServerAuth: "API 키를 확인해 주세요. 서버가 받아들이지 않았습니다.",
    errServerCredits: "크레딧을 다 썼습니다. OntoFlow 콘솔에서 크레딧을 사거나 요금제를 올려 주세요.",
    errServerPayment: "요금제나 결제 상태를 확인해 주세요. OntoFlow 콘솔에서 볼 수 있습니다.",
    errServerForbidden: "지금은 허용되지 않은 작업입니다. OntoFlow 콘솔에서 이메일 인증, 민감정보 동의, 워크스페이스 설정을 확인해 주세요.",
    errServerNotFound: "필요한 연결이나 데이터를 찾지 못했습니다. OntoFlow 콘솔에서 연결을 확인해 주세요.",
    errServerConnection: "지금 설정으로는 할 수 없습니다. OntoFlow 콘솔에서 연결과 워크스페이스 설정을 확인해 주세요.",
    errServerNoDatabase: "그래프를 저장할 데이터베이스가 아직 없습니다. OntoFlow 콘솔에서 정해 주세요.",
    errServerStorageFull: "데이터베이스의 저장 용량이 찼습니다. OntoFlow 콘솔에서 데이터를 정리하거나 요금제를 올려 주세요.",
    errServerBusy: "요청이 너무 많습니다. 몇 분 뒤 다시 시도해 주세요.",
    errServerDown: "서버에 문제가 있습니다. 몇 분 뒤 다시 시도해 주세요.",
    errServerRefused: "서버가 요청을 거절했습니다 (HTTP {status})",
  },
  en: {
    cmdOnboarding: "Onboarding",
    cmdReview: "Review inbox",
    cmdSyncNote: "Sync current note",
    cmdExportJsonld: "Export JSON-LD",
    cmdExportGraphml: "Export GraphML",
    cmdRetryHeld: "Resend held notes",
    cmdResumeSync: "Resume sync",
    cmdStopSync: "Stop sync",
    statusSync: "Sync {done} / {total}",
    indexStopped: "First import stopped. {done} notes were processed, and “Resume sync” picks up the remaining {left}.",
    syncStopped: "Sync stopped. {done} notes were applied, and the next sync picks up the remaining {left}.",
    indexElsewhere: "A first import is in progress on another device. This device will not continue it.",
    indexResuming: "Resuming the unfinished first import ({done} / {total}).",
    indexResumable: "There is an unfinished first import ({done} / {total}). Run “Resume sync” to continue.",
    stopRequested: "Sync will stop when the current batch finishes.",
    nothingToStop: "No sync is running.",
    nothingToResume: "There is no sync to resume.",
    resumeIndexBtn: "Resume",
    batchNotesName: "Notes per batch",
    batchNotesDesc: "Import and sync are processed in batches of this size. Finished batches stay if it is interrupted.",
    autoResumeName: "Resume an unfinished first import automatically",
    autoResumeDesc: "When you reopen Obsidian, it continues from the remaining notes.",
    cmdReextractBare: "Reprocess notes without relationships",
    cmdImportSources: "Import connected sources now",
    cmdSynthesize: "Make organized notes for each source",
    cmdSyncNotion: "Sync to Notion",
    cmdSyncPostgres: "Sync to PostgreSQL",
    projSyncDone: "{dest} sync complete — {n} applied, {held} held.",
    projSyncInterrupted: "{dest} sync was interrupted — the next run resumes where it left off.",
    projSyncFailed: "{dest} sync failed: {msg}",
    synthDelivered: "Sent the organized note to {dest}.",
    synthDeliverSkipped: "Skipped delivery to {dest}: {msg}",
    cmdWeeklyReport: "Generate weekly report now",
    cmdShareNote: "Share current note with workspace",
    cmdRetractShare: "Unshare current note",
    startFailed: "OntoFlow failed to start: {msg}",
    collectFailed: "OntoFlow import failed: {msg}",
    eventsDeferred: "Edits made before the graph connected are queued — they sync automatically once it is ready (nothing lost)",
    inboxDrained: "{n} remote capture(s) arrived in your inbox",
    inboxDrainFailed: "Draining the inbox failed (captures stay on the server database): {msg}",
    dbFlushFailed: "Database write failed: {msg} — restart the plugin to reload",
    workspaceProjectionFailed: "Workspace sync failed: {msg}",
    heldTail: "{n} note(s) are held (nothing lost) — run “Resend held notes” to send them again",
    hubUnreachableHeld: "The server is unreachable — {held}",
    usage80: "You have used 80% of your credits — see balance and forecast in the OntoFlow console under Usage",
    usage100:
      "Your credits are used up — further AI processing and organized notes are held (nothing lost). Buy a pack or upgrade in the OntoFlow console",
    noHeld: "No held notes",
    heldWalletRest: "{n} held note(s) are waiting because your credits ran short. They stay held until you run “Resend held notes” again.",
    noBareNotes: "Every note already has relationships or is waiting to be retried",
    indexFirst: "Please finish the first import from Onboarding first.",
    bareNotesFound: "{n} note(s) have no relationships found. “Reprocess notes without relationships” sends them again and uses credits.",
    indexInterrupted: "The first import did not finish last time. Please start it again from Onboarding.",
    indexAllHeld: "No notes could be processed right now. Please start the first import again in about 10 minutes.",
    heldProcessed: "Processed {n} held note(s) — relationships +{added}",
    extractionHeld: "AI processing for {n} note(s) is held for now (nothing lost) — they will be sent again automatically shortly",
    noSources: "No import sources registered",
    bearMacOnly: "Bear import ({id}) is macOS-only — it is skipped on this device",
    bearMissing: "Could not find Bear ({id}) — check installation and permissions: {path}",
    bearEncryptedSkipped: "{n} encrypted Bear note(s) are not imported",
    sourcesCollected: "{n} source(s) — imported {changes} change(s)",
    sourceReaderMissing: "Source has no reader: {id}",
    sourceListFailed: "Could not list connected sources: {msg}",
    sourceIdCollision: "Source id collision — a local source is also named \"{id}\", so API import is skipped",
    apiSourceCollected: "{kind} — imported {n} change(s)",
    apiSourceFailed: "{kind} import failed: {msg}",
    apiSourceAccessLost:
      "{source} — You no longer have access to what was being imported, so the content imported from it was removed. It comes back on the next import once access is restored.",
    nothingToSynthesize: "No sources to make organized notes from",
    synthesized: "Made an organized note: {path}",
    synthesizeFailed: "Could not make the organized note ({id}): {msg}",
    insightNotDue: "The insight cycle is not due yet — forced run error (bug)",
    weeklyReportReady: "Weekly report is ready: {path}",
    insightPendingSuffix: " · awaiting review +{n}",
    nothingToSay: "Nothing to report — no new changes, conflicting relationships or concepts lacking support, so the report is skipped",
    insightFailed: "Insight generation failed: {msg}",
    noNoteToSync: "No note is open to sync",
    syncedNote: "Synced: {path}",
    syncUnchanged: "No changes — nothing written",
    syncFailed: "Sync failed: {msg}",
    dbNotOpen: "The database is not open yet",
    exported: "Exported: {file}",
    exportFailed: "Export failed: {msg}",
    noNoteToShare: "No note is open — sharing marks the current note",
    noWorkspaceSelected: "No workspace selected — pick one in the settings tab first",
    shareVaultOff: "You can't share yet — a workspace owner needs to allow Obsidian vault import in the console",
    shareConfirmTitle: "Share with workspace",
    shareAdds: "New keywords: {keywords} · New links: {relations}",
    shareAddsNone: "No new keywords or links.",
    shareAlready: "You've already shared this note. If you unshared it in the console, this shares it again.",
    shareMoreWords: "+{n} more",
    shareScope: "Note text isn't shared. Workspace members see titles, keywords and links.",
    shareRetract: "Unshared notes disappear right away, and what you shared stays after you leave the workspace.",
    shareCancelBtn: "Cancel",
    shareGoBtn: "Share",
    shared: "Marked as shared with your workspace — {path}",
    unshared: "Removed the shared mark — {path}",
    shareFailed: "Sharing failed: {msg}",
    sharesDropped: "Stopped sharing {n} deleted or renamed note(s) with your workspace. To keep sharing, open the note and share it again.",
    reviewTitle: "OntoFlow review inbox",
    reviewFailed: "Review action failed: {msg}",
    mergeHeading: "Merge proposals ({n})",
    typingHeading: "Refine ({n})",
    insightQueueHeading: "Insights awaiting review ({n})",
    verbHeading: "Relationship name candidates ({n})",
    confidencePrefix: "confidence {band} ({v})",
    confidenceHigh: "high",
    confidenceMid: "medium",
    confidenceLow: "low",
    sourceNotePrefix: "source {note}",
    typingHint: "suggested “{verb}” · the note says “{raw}”",
    contradictionDesc: "Conflicting relationships — remove one, or keep both",
    gapDesc: "Concept lacking support — confirm it and it will not be asked again",
    retractEdgeBtn: "Remove this relationship · “{edge}”",
    keepBothBtn: "Keep both conflicting relationships",
    confirmBtn: "Confirm",
    acceptBtn: "Accept",
    rejectBtn: "Reject",
    verbObservedDesc: "came up {n} times · suggested main group {superclass}",
    verbIdPlaceholder: "English name (e.g. refers-to)",
    onboardingTitle: "OntoFlow onboarding",
    stepHubConnect: "Connect to the server {state}",
    stepHubConnectDesc: "Enter the server address and an API key (issued in the OntoFlow console under Account) in the settings tab first.",
    openSettingsBtn: "Open settings",
    openHubConsoleBtn: "Open the OntoFlow console",
    checkConnectionBtn: "Check connection",
    connectionCheckFailed: "Connection check failed: {msg}",
    stepChooseVault: "Choose vault {state}",
    useThisVaultBtn: "Use this vault",
    stepConsent: "Sensitive-data consent {state}",
    consentBtn: "I consent",
    consentTextEn: SENSITIVE_CONSENT_TEXT_EN,
    stepInitialIndex: "First import — {progress}{done}",
    doneSuffix: " (done)",
    notStartedProgress: "not started",
    notYetSuffix: "— pending",
    startIndexBtn: "Start first import",
    initialIndexDone: "First import finished — {n} note(s)",
    initialIndexHeldSuffix: " · held {n}",
    indexFailed: "First import failed: {msg}",
    highlightsHeading: "This came out of your notes",
    highlightContradiction: "Conflicting relationships",
    highlightGap: "Concept lacking support",
    highlightConnection: "Unexpected connection",
    highlightsClose: "All of it is in your database.",
    settingsNetworkNote:
      "The default is zero outbound transfer. Notes stay on this device until you enter the server address and API key and complete the sensitive-data consent. " +
      "Once connected, note bodies go to the OntoFlow server (nothing stored) for AI processing. " +
      "With a BYO endpoint configured, note text goes only to that address, not to the OntoFlow server. " +
      "With a workspace or PostgreSQL, the results pass through the OntoFlow server to be saved. No telemetry or usage analytics.",
    hubUrlName: "Server address",
    hubKeyName: "API key",
    hubKeyDesc:
      "An API key issued in the OntoFlow console under Account (ofk_…) — it does not expire, so you enter it once. It stays in this plugin's settings store and never appears in logs or note bodies.",
    graphHomeName: "Set graph home",
    graphHomeDesc: "Where the on-device database (.ontoflow) lives — a path inside the vault only (mobile cannot reach outside the vault).",
    graphHomePlaceholder: "e.g. 90-system/ontoflow",
    moveBtn: "Move",
    homeMoved: "Home moved — {n} file(s) relocated",
    homeMoveFailed: "Moving home failed: {msg}",
    dbPlaceName: "Database home",
    dbPlaceDesc:
      "sqlite = a file in the graph home (default) · pg = your own PostgreSQL. Register the PostgreSQL credential in the OntoFlow console under “Your database” first. There is no automatic migration on switch — move it with export and import.",
    dbSqliteOption: "SQLite (default)",
    dbPgOption: "PostgreSQL (your own)",
    dbPlaceChanged: "Database home changed — takes effect when the plugin restarts (disable/enable)",
    workspaceName: "Workspace",
    workspaceDesc:
      "The workspace id you work in as a member — leave empty for personal. When set, AI processing and organized notes use the workspace credits. A copy of your graph syncs to your own area in the workspace database, which is separate for each member. The workspace sees only what you mark as shared. Vault notes are processed and saved only in workspaces whose owner has allowed Obsidian vault import in the console. Before that they are held, and sent again on the next sync after it is allowed. “My workspaces” shows the ids and the allowance.",
    myWorkspacesBtn: "My workspaces",
    noWorkspaces: "You are not in any workspace — invites and joining happen in the OntoFlow console",
    workspaceListFailed: "Could not list workspaces: {msg}",
    vaultAllowedTag: "vault import allowed",
    byoUrlName: "BYO AI processing endpoint",
    byoUrlDesc:
      "An OpenAI-compatible address (e.g. http://localhost:11434 · Ollama, vLLM, LM Studio). With a model name set, note text goes only to this endpoint, not to the OntoFlow server. Quality is not guaranteed. Leave it empty to have the OntoFlow server process notes (default).",
    byoModelName: "BYO model name",
    byoModelDesc: "The model served at the endpoint — the choice is yours (no quality guarantee).",
    byoKeyName: "BYO API key (optional)",
    byoKeyDesc:
      "Usually empty for local endpoints. The key stays in this settings store and flows only in BYO request headers — it never reaches the OntoFlow server.",
    mcpName: "Connect AI (MCP)",
    mcpDesc:
      "Paste this into your AI client's MCP config file and the AI can read this vault's graph. The path to this vault is already filled in. It is free, needs no account or key, and requires Node.js on this computer.",
    mcpPgDesc: "You are using PostgreSQL, so you also need to add the connection details. The guide shows how.",
    mcpCopyBtn: "Copy config",
    mcpCopied: "Copied. Paste it into your AI client's MCP config file.",
    mcpCopyFailed: "Could not copy. Select the config text and copy it yourself.",
    mcpGuideBtn: "Open guide",
    mcpGuideUrl: "https://ontoflow.app/en/docs/personal/connect-ai",
    externalSourcesName: "Connect external sources",
    externalSourcesDesc:
      "Connect OneNote, Notion, Dropbox and more without issuing tokens. The OntoFlow console's Connect button walks you through consent. Tokens are stored encrypted on the server, and this plugin never sees them.",
    openConsoleBtn: "Open connection manager",
    hubUrlFirst: "Set the server address first",
    sourcesHeading: "Import sources",
    sourcesHeadingDesc: "md folders outside the vault (plain, Logseq, cloud-sync folders) — read-only import, desktop only.",
    unregisterBtn: "Remove",
    sourceUnregistered: "Source removed: {id} — further changes are not imported",
    sourceUnregisterFailed: "Removing the source failed: {msg}",
    registerSourceName: "Register a source",
    registerSourceDesc: "Choose a folder and we suggest an id and a kind. You can also type them in yourself.",
    sourceIdPlaceholder: "id (e.g. logseq-main)",
    sourceKindMd: "md folder",
    sourceKindLogseq: "Logseq",
    sourceKindBear: "Bear (macOS)",
    sourceRootPlaceholder: "/Users/…/folder",
    registerBtn: "Register",
    sourceRegistered: "Source registered: {id}",
    sourceRegisterFailed: "Registering the source failed: {msg}",
    pickFolderBtn: "Choose folder",
    pickFolderFailed: "Choosing a folder failed: {msg}",
    pickedNone: "No folder was chosen",
    pickedHeading: "{n} chosen folder(s)",
    pickedHeadingDesc: "Check the id and the kind, then register. Nothing is imported before you register.",
    registerAllBtn: "Register all",
    discardPickBtn: "Drop",
    sourcesRegistered: "Registered {n} folder(s)",
    bearDefaultRoot: "Bear default location",
    synthesisDirName: "Organized notes folder",
    synthesisDirDesc: "The folder where organized notes (written by OntoFlow) live — default ontoflow-notes. Changing it moves the existing organized notes too.",
    synthesisDirPlaceholder: "e.g. 90-system/digests",
    synthesisDirMoved: "Organized notes folder moved — {dir} ({n} note(s))",
    synthesisDirMoveFailed: "Could not move the organized notes folder: {msg}",
    verbIsA: "is a kind of",
    verbInstanceOf: "is an instance of",
    verbPartOf: "is a part of",
    verbCauses: "causes",
    verbSupports: "supports",
    verbRefutes: "refutes",
    verbPrecedes: "comes before",
    verbRelatedTo: "is related to",
    groupKind: "Kind",
    groupPart: "Part",
    groupCause: "Cause",
    groupOrder: "Order",
    groupAssociation: "Association",
    quotedName: "“{name}”",
    findingReverse: "“{a}” ↔ “{b}”: “{verb}” is recorded in both directions",
    findingOpposing: "“{s}” → “{o}”: both “{first}” and “{second}” are recorded",
    findingCycle: "These relationships lead back to where they start: {path}",
    findingThin: "“{name}”: {degree} connections, but only {notes} source note(s)",
    findingIsland: "“{names}”: not connected to the rest of your graph. A relationship may be missing, or you may not need this concept.",
    findingConnection: "“{name}” comes up in {n} different notes",
    reportTitle: "OntoFlow weekly report",
    reportPeriod: "Period: {from} → {to}",
    reportPeriodStart: "start",
    reportGrownHeading: "New this week",
    reportGrown: "New concepts {nodes} · new relationships {edges}",
    reportGrownTop: "Most connected: {names}",
    reportConflictsHeading: "Conflicting relationships — awaiting review {n}",
    reportGapsHeading: "Concepts lacking support {n}",
    reportMore: "… and {n} more",
    reportQueued: "{n} new item(s) are waiting in your review inbox. What to do with them is up to you.",
    reportNothingQueued: "Nothing new to review.",
    errUnexpected: "Something unexpected went wrong ({name})",
    errStateFileBroken: "The state file {file} cannot be read. If you have a backup, restore that file.",
    errRegistryBroken: "The relationship names file registry.yml cannot be read. If you edited it, please undo the edit.",
    errRegistryMissing: "The relationship names file registry.yml is missing. Restart Obsidian and it will be created again.",
    errHomeEmpty: "Enter a folder to move to.",
    errHomeVaultRoot: "The top folder of the vault cannot be used. Enter a folder inside it.",
    errHomeOutsideVault: "Folders outside the vault cannot be used: {path}",
    errHomeLeftovers: "Moved to {path}, but the old files could not be deleted. Please delete them yourself: {files}",
    errHomeLost: "The graph home is missing: {path}. Please put the folder back where it was.",
    errSourceIdShape: "An id can only contain lowercase letters, numbers and hyphens.",
    errSourceIdTaken: "This id is already in use: {id}",
    errSourcePathEmpty: "Enter a folder path.",
    errShareNotInGraph: "This note is not in your graph yet. Share it again after it syncs: {path}",
    errShareTracker: "Notes imported from an issue tracker cannot be shared.",
    errShareDocument: "Notes imported from a connected document source cannot be shared.",
    errShareSlack: "Threads saved from Slack cannot be shared.",
    errShareNotMarked: "This note is not shared: {path}",
    errVerbIdShape: "The name can only contain lowercase letters, numbers and hyphens (e.g. refers-to).",
    errVerbIdTaken: "This relationship name already exists: {id}",
    errVerbRawTaken: "“{raw}” is already confirmed as {id}.",
    errAlreadyDecided: "This item has already been handled.",
    errAliasTaken: "“{alias}” is already used by another concept.",
    errSynthesisNoGraph: "There are no relationships from this source yet.",
    errSynthesisTooLong: "The relationships are too long to turn into a note.",
    errSynthesisNoteOwned: "This note is now your own, so it was not overwritten: {path}",
    errSynthesisDirInvalid: "Enter a folder path inside the vault. Folders starting with a dot cannot be used.",
    errNoteMissing: "The note could not be found: {path}",
    errNoteKeyOwned: "This note has its own ontoflow property, so it was not overwritten. Please rename that property.",
    errConsentMissing: "Sensitive-data consent is needed. Please give it in Onboarding.",
    errServerAddressMissing: "Enter the server address in the settings tab first.",
    errApiKeyMissing: "Enter an API key in the settings tab first.",
    errWorkspaceMissing: "Pick a workspace in the settings tab first.",
    errDesktopOnly: "Folders outside the vault can only be imported in the desktop app.",
    errBearMacOnly: "Bear can only be imported in the desktop app on macOS.",
    errServerAuth: "The server did not accept the API key. Please check it in the settings tab.",
    errServerCredits: "Your credits are used up. Buy a pack or upgrade in the OntoFlow console.",
    errServerPayment: "Please check your plan and payment status in the OntoFlow console.",
    errServerForbidden: "This is not allowed right now. In the OntoFlow console, check your email verification, sensitive-data consent and workspace settings.",
    errServerNotFound: "The connection or data this needs was not found. Please check your connections in the OntoFlow console.",
    errServerConnection: "This cannot be done with the current setup. Check your connections and workspace settings in the OntoFlow console.",
    errServerNoDatabase: "You have not chosen a database for your graph yet. Please choose one in the OntoFlow console.",
    errServerStorageFull: "Your database is full. Free up space or upgrade in the OntoFlow console.",
    errServerBusy: "Too many requests. Please try again in a few minutes.",
    errServerDown: "The server had a problem. Please try again in a few minutes.",
    errServerRefused: "The server refused the request (HTTP {status})",
  },
};
