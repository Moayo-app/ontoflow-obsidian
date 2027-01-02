// 캘린더의 이름들 (ISSUE-2071) — 잎이다: 금고 · 연결 · 조직 모듈이 서로를 끌고 오지 않게 한다.
export const CALENDAR_DESTINATIONS = ["gcal", "mscal"] as const;
export type CalendarDestination = (typeof CALENDAR_DESTINATIONS)[number];

export function isCalendarDestination(v: string): v is CalendarDestination {
  return (CALENDAR_DESTINATIONS as readonly string[]).includes(v);
}

/** 가져오는 캘린더는 이것 하나다 — 연결한 사람 본인의 기본 캘린더. 관리자가 허용한 것도 멤버마다 자기 것이 된다. */
export const OWN_CALENDAR = "primary";
