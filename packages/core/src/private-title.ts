// 제목만으로 빼는 글 — 회사 메일(ISSUE-2091)과 워크스페이스 캘린더(ISSUE-2071)가 함께 쓴다. 잎이다: 플러그인 번들에도 실린다(그래서 뒤돌아보기를 쓰지 않는다 — 옛 iOS 가 모른다).

// 한 사람의 서류나 일을 가리키는 말만 둔다. 「건강검진 제도」 「연말정산 안내」 「payroll」처럼 회사 제도와 제품을 다룬 업무 글에도 나오는 말은 엔진이 읽고 정한다.
const PRIVATE_TITLE =
  /(?:급여|임금|월급)\s*명세|연봉\s*(?:계약|통보|협상|조정)|퇴직금\s*(?:정산|지급|산정)|퇴직\s*(?:의사|면담)|사직서|사직\s*의사|권고\s*사직|인사\s*(?:평가|고과)\s*(?:결과|면담|통보)|징계|경위서|시말서|이력서|자기\s*소개서|검진\s*결과|진단서|소견서|처방전|진료\s*(?:비|예약|기록|확인)|병가|산재\s*(?:신청|처리)|노조|청첩장|부고|카드\s*(?:명세|대금)|신용\s*등급|pay\s*(?:slip|stub)|(?:your|my)\s+(?:salary|bonus|raise)|(?:your|my)\s+(?:performance|annual)\s+review|disciplinary|(?:letter\s+of|my)\s+resignation|sick\s+(?:leave|note)|(?:your|my)\s+(?:parental|maternity|medical)\s+leave|medical\s+certificate|curriculum\s+vitae|résumé|\b(?:my|your|attached|candidate(?:'s)?)\s+resume\b|resume\s*(?:[-–_(:]|\.(?:pdf|docx?)|$)|(?:your|my)\s+bank\s+statement/i;
/** 제목이나 첨부 이름만으로 뺄 메일인가. */
export const privateTitle = (title: string): boolean => PRIVATE_TITLE.test(title);

// 제목이 짧아 엔진이 가려낼 근거가 없다 — 낱말이 있으면 업무 일정일 수 있어도 뺀다(변호사 답 2026-12-30).
// 그 답의 목록에서 은행 · 세무는 뺐다(Henry 2026-12-30): 혼자이거나 비공개인 일정은 이미 빠지고, 남이 있는 것은 대개 업무 미팅이다.
const PRIVATE_EVENT =
  /의원|병원|치과|한의원|클리닉|검진|진료|약국|심리\s*(?:상담|검사)|면접|인터뷰|채용|연봉|평가|징계|면담|퇴사|퇴직|커피\s*챗|(?:^|\D)1\s*(?:[:：대]|on)\s*1(?!\d)|일대일|원온원|휴가|휴직|연차|반차|반반차|병가|경조사|장례|결혼식|노조|노동조합|\b(?:clinic|hospital|dentist|dental|doctor|medical|pharmacy|check-?up|therap(?:y|ist)|interview|hiring|recruit(?:ing|ment|er)?|salary|appraisal|evaluation|performance\s+review|disciplinary|resignation|one[-\s]on[-\s]one|coffee\s+chat|vacation|holiday|pto|ooo|out\s+of\s+office|(?:day|time)\s+off|(?:annual|sick|parental|maternity|paternity)\s+leave|on\s+leave|sick\s+day|funeral|wedding|union)\b/i;
/** 제목만으로 뺄 일정인가. */
export const privateEventTitle = (title: string): boolean => privateTitle(title) || PRIVATE_EVENT.test(title);
