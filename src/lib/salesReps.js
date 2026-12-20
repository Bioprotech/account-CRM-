/**
 * 유효 담당자(sales rep) 목록 중앙화
 *
 * 규칙 (사용자 지시):
 *   "사업계획상의 담당자와 인위적으로 추가하는 담당자를 제외하고는 없습니다"
 *   = businessPlans의 customer/product plan에 등록된 sales_rep
 *   + 설정 > 팀 관리에서 추가한 teamMembers
 *   + '해외영업', '영업지원', '국내영업' 등 팀 이름이 rep 필드에 들어온 경우는 제외
 *   + 위 두 집합의 합집합만 유효. 그 외 orders/sales에 있는 rep 값은 모두 무시
 */

/**
 * 유효 담당자 Set 반환
 * @param {object} params
 * @param {Array} params.businessPlans - 올해 사업계획 전체
 * @param {Array<string>} params.teamMembers - 활성 팀원 목록
 * @param {Array<string>} params.inactiveReps - 비활성 담당자 목록 (집계는 유지)
 * @returns {Set<string>} 유효 담당자 이름 집합
 */
export function getValidSalesReps({ businessPlans = [], teamMembers = [], inactiveReps = [] }) {
  const reps = new Set();

  // 활성 팀 멤버 (수동 추가)
  (teamMembers || []).forEach(m => {
    if (m && typeof m === 'string') reps.add(m.trim());
  });

  // 비활성 담당자 — 로그인 불가이지만 집계에는 포함
  (inactiveReps || []).forEach(m => {
    if (m && typeof m === 'string') reps.add(m.trim());
  });

  // 사업계획상 담당자 (customer plan만 대상, product plan 제외)
  (businessPlans || []).forEach(p => {
    if (p.type === 'product') return;
    if (p.type === 'team_sales') return;
    if (p.sales_rep && typeof p.sales_rep === 'string') {
      const name = p.sales_rep.trim();
      if (name) reps.add(name);
    }
  });

  // 팀 이름 자체가 담당자로 들어온 케이스 제거
  const TEAM_NAMES = ['해외영업', '영업지원', '국내영업', '해외', 'BPU', '국내'];
  TEAM_NAMES.forEach(t => reps.delete(t));

  // 빈 문자열 제거
  reps.delete('');

  return reps;
}

/**
 * 담당자 이름이 유효한지 체크
 */
export function isValidRep(name, validReps) {
  if (!name || typeof name !== 'string') return false;
  return validReps.has(name.trim());
}

/**
 * 정렬된 유효 담당자 배열 반환 (리포트 표시용)
 * 활성 teamMembers 순서 우선, 비활성 담당자, 추가 사업계획 담당자 순
 */
export function getSortedValidReps({ businessPlans = [], teamMembers = [], inactiveReps = [] }) {
  const validSet = getValidSalesReps({ businessPlans, teamMembers, inactiveReps });
  const activList = (teamMembers || []).filter(r => validSet.has(r));
  const inactList = (inactiveReps || []).filter(r => validSet.has(r) && !activList.includes(r));
  const extras = [...validSet].filter(r => !activList.includes(r) && !inactList.includes(r)).sort();
  return [...activList, ...inactList, ...extras];
}
