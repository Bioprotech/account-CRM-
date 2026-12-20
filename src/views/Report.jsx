import { useState, useMemo, useEffect, useRef, Fragment } from 'react';
import { useAccount } from '../context/AccountContext';
import { GAP_CAUSES, OPPORTUNITY_TYPES, SCORE_CATEGORIES, SALES_TEAMS, TASK_TYPES, TASK_STATUSES, TASK_PRIORITIES } from '../lib/constants';
import { daysSince } from '../lib/utils';
import { HBarChart, DonutChart, ProgressBars } from '../components/Charts';
import { aggregateByRep, classifyForRepView, loadPriorYearCustomers, isDomestic } from '../lib/customerClassification';
import { getValidSalesReps, getSortedValidReps } from '../lib/salesReps';
import { computeScore } from '../lib/scoring';
import { filterValidOrders, filterValidSales } from '../lib/aggregation';
import { analyzeLossReasons, analyzeActivityOutcomes, analyzeForecastAccuracy } from '../lib/reportInsights';

const CURRENT_YEAR = new Date().getFullYear();
const CURRENT_MONTH = new Date().getMonth() + 1;

/* ── 팀 표시명 매핑 ── */
const TEAM_DISPLAY = { '해외영업': '해외(본사)', '영업지원': 'BPU', '국내영업': '국내' };
const TEAM_ORDER = ['해외영업', '영업지원', '국내영업'];

/* ── 매출 팀 (사업계획 월별매출 시트 기준: 해외/BPU/국내) ── */
const SALES_TEAM_ORDER = ['해외', 'BPU', '국내'];
const SALES_TEAM_DISPLAY = { '해외': '해외(본사)', 'BPU': 'BPU', '국내': '국내(직판포함)' };
// 수주 team → 매출 team 매핑 (동일 plan 공유)
const ORDER_TEAM_TO_SALES = { '해외영업': '해외', '영업지원': 'BPU', '국내영업': '국내' };

/* ── helpers ── */

/**
 * v3.14 — ProMES delta-aware 주간 transaction 전개
 *
 * ProMES Import은 월 단위 집계라 order_date/sale_date가 모두 월 첫째 날(YYYY-MM-01)로
 * 저장됨. 주간 리포트에서 "5/3~5/9" 범위 필터링 시 5월 데이터가 모두 5/1로 잡혀 0건이 됨.
 *
 * 해결: ProMES transaction에 imports[] = [{date, amount, delta}, ...] 배열을 보관.
 * 각 import 시점의 delta(직전 import 대비 누적 증가분) = 그 주의 신규 수주/매출.
 *
 * 이 헬퍼는:
 * - 영업현황/수동 입력 transaction → order_date/sale_date 기준으로 그 주에 속하면 그대로 포함
 * - ProMES transaction → imports[]를 순회하면서 그 주에 속하는 import만 별개 row로 expand
 *   (amount 자리에 delta, date 자리에 import.date 채워서)
 *
 * 결과는 기존 weekOrders.forEach((o) => total += o.order_amount) 같은 누적 합산 로직과
 * 그대로 호환됨.
 */
function isPromesTransaction(t) {
  return t && (t.source === 'excel_import_promes_O' || t.source === 'excel_import_promes_S');
}

function expandWeeklyTransactions(transactions, start, end, amountField, dateField) {
  const result = [];
  (transactions || []).forEach(t => {
    if (isPromesTransaction(t) && Array.isArray(t.imports) && t.imports.length > 0) {
      // 그 주에 속하는 imports만 별개 transaction으로 expand
      t.imports.forEach(imp => {
        const d = imp?.date || '';
        if (d >= start && d <= end && (imp.delta || 0) !== 0) {
          result.push({
            ...t,
            [amountField]: imp.delta,
            [dateField]: d,
            _delta_import: true,
            _delta_origin: imp,
          });
        }
      });
    } else {
      // ProMES인데 imports[] 없는 경우 (백필 안 됨) → 일자 기반 fallback
      // 영업현황/수동: 일자 기반 필터
      const d = t[dateField] || '';
      if (d >= start && d <= end) result.push(t);
    }
  });
  return result;
}

function fmtKRW(n) {
  if (!n) return '0';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 100000000) return sign + (abs / 100000000).toFixed(1) + '억';
  if (abs >= 10000) return sign + Math.round(abs / 10000).toLocaleString() + '만';
  return n.toLocaleString();
}
/** 백만원 단위 포맷 (리포트 테이블용) */
function fmtM(n) {
  if (!n) return '-';
  return Math.round(n / 1000000).toLocaleString();
}
function pct(actual, target) {
  if (!target) return 0;
  return Math.round((actual / target) * 100);
}
function pctColor(p) {
  if (p >= 100) return 'blue';
  if (p >= 80) return '';
  return 'red';
}
/** 달성률 스타일 (스펙: ≥100% 파랑, 80~99% 검정, <80% 빨강) */
function achieveStyle(p) {
  if (p >= 100) return { color: 'var(--blue, #2563eb)', fontWeight: 700 };
  if (p >= 80) return { color: 'var(--text)', fontWeight: 600 };
  return { color: 'var(--red)', fontWeight: 700 };
}

/** v3.20: 월별 트렌드 12개월 배열에 분기·반기 소계 컬럼 삽입
 *   레이아웃: 1·2·3·Q1 · 4·5·6·Q2·상반기 · 7·8·9·Q3 · 10·11·12·Q4·하반기 */
function buildMonthlyColumnsWithSubtotals(trend) {
  if (!trend || trend.length === 0) return [];
  const sub = (months, label) => ({
    isSubtotal: true,
    label,
    month: label,
    prevYearActual: months.reduce((s, m) => s + (m?.prevYearActual || 0), 0),
    target: months.reduce((s, m) => s + (m?.target || 0), 0),
    actual: months.reduce((s, m) => s + (m?.actual || 0), 0),
  });
  const cols = [];
  cols.push(...trend.slice(0, 3)); cols.push(sub(trend.slice(0, 3), 'Q1'));
  cols.push(...trend.slice(3, 6)); cols.push(sub(trend.slice(3, 6), 'Q2'));
  cols.push(sub(trend.slice(0, 6), '상반기'));
  cols.push(...trend.slice(6, 9)); cols.push(sub(trend.slice(6, 9), 'Q3'));
  cols.push(...trend.slice(9, 12)); cols.push(sub(trend.slice(9, 12), 'Q4'));
  cols.push(sub(trend.slice(6, 12), '하반기'));
  return cols;
}

/** v3.20: 소계 컬럼 배경색 */
function subtotalColumnBg(label) {
  if (label === 'Q1' || label === 'Q2' || label === 'Q3' || label === 'Q4') return 'rgba(99,102,241,0.08)';
  if (label === '상반기' || label === '하반기') return 'rgba(245,158,11,0.10)';
  return undefined;
}

/* ──────────────────────────────────────────────────────────
   v3.17.4 — sales_rep 집계 매핑 헬퍼
   원칙: 보고서/대시보드 집계는 그 고객 담당자(account.sales_rep) 기준
         (transaction의 sales_rep은 무시 — 본부장이 입력해도 그 고객 담당자로 카운팅)
   적용 위치: weeklyData break down, scoring.js, 통합 점수표 등
   사용: const rep = resolveActivityRep(activityOrTransaction, accountsArr);
   ────────────────────────────────────────────────────────── */
function resolveActivityRep(item, accounts) {
  if (!item) return '미배정';
  // account_id로 account 찾기 → 그 account의 sales_rep 우선 사용
  if (item.account_id && accounts) {
    const acc = accounts.find(a => a.id === item.account_id);
    if (acc && acc.sales_rep) return acc.sales_rep;
  }
  // fallback: customer_name으로 매칭 시도
  if (item.customer_name && accounts) {
    const acc = accounts.find(a =>
      (a.company_name || '').toLowerCase().trim() === (item.customer_name || '').toLowerCase().trim()
    );
    if (acc && acc.sales_rep) return acc.sales_rep;
  }
  // 그래도 없으면 transaction의 sales_rep (최후 fallback)
  return item.sales_rep || '미배정';
}

/* ── date range helpers ── */
/** 주차 범위 계산 (월~일 기준, offset=0 이번주, -1 지난주 등) */
function getWeekRangeByOffset(offset = 0) {
  const now = new Date();
  const day = now.getDay(); // 0=Sun
  const monday = new Date(now);
  monday.setDate(now.getDate() - (day === 0 ? 6 : day - 1) + (offset * 7));
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return {
    start: monday.toISOString().slice(0, 10),
    end: sunday.toISOString().slice(0, 10),
    monday,
    sunday,
  };
}
/** N월 N주차 라벨 */
function getWeekLabel(mondayDate) {
  const m = mondayDate.getMonth() + 1;
  const firstMon = new Date(mondayDate.getFullYear(), mondayDate.getMonth(), 1);
  const firstDay = firstMon.getDay();
  const firstMonday = firstDay <= 1 ? firstMon.getDate() + (1 - firstDay) : firstMon.getDate() + (8 - firstDay);
  const weekNum = Math.ceil(((mondayDate.getDate() - firstMonday) / 7) + 1);
  return `${m}월 ${weekNum > 0 ? weekNum : 1}주차`;
}
function getWeekRange() {
  return getWeekRangeByOffset(0);
}
function getMonthStr() {
  return new Date().toISOString().slice(0, 7);
}

/* ══════════════════════════════════════════════════════════════════
   Phase C v3.3 — 5페이지 스토리텔링 구조 (#13)
   페이지 구분 배너 (화면 + 인쇄 겸용)
   ══════════════════════════════════════════════════════════════════ */
function ChapterHeader({ page, total, title, subtitle, color = 'var(--accent)' }) {
  // Page 1은 리포트의 첫 섹션이므로 페이지 break 제외 (break 넣으면 앞에 빈 페이지 생김)
  return (
    <div className={page > 1 ? 'print-page-break' : ''} style={{ marginTop: page === 1 ? 0 : 20, marginBottom: 14 }}>
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 14px',
        background: `linear-gradient(135deg, ${color}, rgba(46,125,50,0.05))`,
        borderRadius: 8,
        borderLeft: `4px solid ${color}`,
      }}>
        <div style={{
          fontSize: 11,
          fontWeight: 700,
          padding: '3px 10px',
          background: color,
          color: '#fff',
          borderRadius: 12,
          whiteSpace: 'nowrap',
        }}>
          📖 Page {page} / {total}
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>{title}</div>
          {subtitle && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>{subtitle}</div>}
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════
   Phase C v3.3 — 팀별 TASK 섹션 (#14)
   team_tasks Firestore collection 활용
   ══════════════════════════════════════════════════════════════════ */
/* v3.21: ■ 5 안에 인라인 TASK 추가 폼 (다음달 계획 textarea 옆에서 바로 등록) */
function InlineTaskAddForm({ team, yearMonth, saveTeamTask, showToast }) {
  const [open, setOpen] = useState(false);
  const [content, setContent] = useState('');
  const [assignee, setAssignee] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [priority, setPriority] = useState('P2');
  const [taskType, setTaskType] = useState('quota_recovery');

  const handleAdd = () => {
    if (!content.trim()) {
      showToast?.('TASK 내용을 입력하세요', 'warning');
      return;
    }
    const nowIso = new Date().toISOString();
    const id = `task_${yearMonth}_${team}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    saveTeamTask({
      id, year_month: yearMonth, team,
      task_type: taskType,
      content: content.trim(),
      assignee, due_date: dueDate,
      priority, status: 'Open',
      created_at: nowIso, updated_at: nowIso,
    });
    showToast?.(`📌 TASK 등록: ${content.slice(0, 30)}`, 'success');
    setContent(''); setAssignee(''); setDueDate(''); setPriority('P2');
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        style={{ fontSize: 10, padding: '4px 10px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 3, cursor: 'pointer' }}
      >
        + TASK 추가
      </button>
    );
  }

  return (
    <div style={{ padding: 8, background: 'var(--bg)', border: '1px dashed var(--accent)', borderRadius: 4 }}>
      <div style={{ display: 'grid', gap: 4 }}>
        <input
          type="text"
          value={content}
          onChange={e => setContent(e.target.value)}
          placeholder="TASK 내용 (예: 5월 신규 기회 발굴)"
          style={{ fontSize: 11, padding: '4px 8px', border: '1px solid var(--border)', borderRadius: 3, width: '100%', boxSizing: 'border-box' }}
          autoFocus
        />
        <div style={{ display: 'flex', gap: 4 }}>
          <input
            type="text"
            value={assignee}
            onChange={e => setAssignee(e.target.value)}
            placeholder="담당자"
            style={{ flex: 1, fontSize: 11, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
          />
          <input
            type="date"
            value={dueDate}
            onChange={e => setDueDate(e.target.value)}
            style={{ fontSize: 11, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
          />
          <select
            value={priority}
            onChange={e => setPriority(e.target.value)}
            style={{ fontSize: 11, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
          >
            <option value="P1">P1 (긴급)</option>
            <option value="P2">P2 (주요)</option>
            <option value="P3">P3 (일반)</option>
          </select>
        </div>
        <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
          <button
            onClick={() => { setOpen(false); setContent(''); setAssignee(''); setDueDate(''); }}
            style={{ fontSize: 10, padding: '3px 8px', background: 'var(--bg2)', color: 'var(--text2)', border: '1px solid var(--border)', borderRadius: 3, cursor: 'pointer' }}
          >
            취소
          </button>
          <button
            onClick={handleAdd}
            style={{ fontSize: 10, padding: '3px 8px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 3, cursor: 'pointer' }}
          >
            등록
          </button>
        </div>
      </div>
    </div>
  );
}

function TeamTasksSection({ yearMonth, teamTasks, saveTeamTask, removeTeamTask, showToast }) {
  const [addingTeam, setAddingTeam] = useState(null); // '해외영업' | '국내영업' | '영업지원'
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({ task_type: 'quota_recovery', content: '', assignee: '', due_date: '', priority: 'P2', status: 'Open' });

  const resetForm = () => {
    setForm({ task_type: 'quota_recovery', content: '', assignee: '', due_date: '', priority: 'P2', status: 'Open' });
    setAddingTeam(null);
    setEditingId(null);
  };

  const handleSave = (team) => {
    if (!form.content.trim()) {
      showToast?.('내용을 입력하세요', 'error');
      return;
    }
    const now = new Date().toISOString();
    const id = editingId || `task_${yearMonth}_${team}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const task = {
      id,
      year_month: yearMonth,
      team,
      task_type: form.task_type,
      content: form.content.trim(),
      assignee: form.assignee.trim() || '',
      due_date: form.due_date || '',
      priority: form.priority,
      status: form.status,
      created_at: editingId ? (teamTasks.find(t => t.id === editingId)?.created_at || now) : now,
      updated_at: now,
    };
    saveTeamTask(task);
    showToast?.(editingId ? 'TASK 수정' : 'TASK 추가', 'success');
    resetForm();
  };

  const handleEdit = (task) => {
    setEditingId(task.id);
    setAddingTeam(task.team);
    setForm({
      task_type: task.task_type || 'quota_recovery',
      content: task.content || '',
      assignee: task.assignee || '',
      due_date: task.due_date || '',
      priority: task.priority || 'P2',
      status: task.status || 'Open',
    });
  };

  const handleDelete = (id) => {
    if (confirm('이 TASK를 삭제하시겠습니까?')) {
      removeTeamTask(id);
      showToast?.('TASK 삭제', 'success');
    }
  };

  const handleStatusToggle = (task) => {
    const nextStatus = task.status === 'Open' ? 'In Progress' : task.status === 'In Progress' ? 'Done' : 'Open';
    saveTeamTask({ ...task, status: nextStatus, updated_at: new Date().toISOString() });
  };

  const teams = [
    { key: '해외영업', label: '해외영업팀' },
    { key: '영업지원', label: 'BPU' },
    { key: '국내영업', label: '국내영업팀' },
  ];

  const tasksForMonth = (teamTasks || []).filter(t => t.year_month === yearMonth);
  const countByTeam = teams.reduce((acc, t) => {
    const list = tasksForMonth.filter(x => x.team === t.key);
    acc[t.key] = {
      total: list.length,
      open: list.filter(x => x.status === 'Open').length,
      inProgress: list.filter(x => x.status === 'In Progress').length,
      done: list.filter(x => x.status === 'Done').length,
    };
    return acc;
  }, {});

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span>■ 6. 팀별 월간 TASK</span>
        <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
          [{yearMonth} · 고정 5유형 + 자유 입력 · <strong style={{ color: '#d97706' }}>⭐ Priority는 영업본부장이 부여하는 지시 우선순위</strong> (Open 이슈의 자동 P1/P2/P3와 별개)]
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--text3)' }}>
          전체 {tasksForMonth.length}건 · Open {tasksForMonth.filter(t => t.status === 'Open').length} · 진행중 {tasksForMonth.filter(t => t.status === 'In Progress').length} · 완료 {tasksForMonth.filter(t => t.status === 'Done').length}
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12 }}>
        {teams.map(t => {
          const teamTasksList = tasksForMonth.filter(x => x.team === t.key);
          const c = countByTeam[t.key];
          return (
            <div key={t.key} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 10, background: 'var(--bg2)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)' }}>[{t.label}]</div>
                <div style={{ fontSize: 9, color: 'var(--text3)' }}>{c.total}건 · 완료 {c.done}</div>
                <button
                  className="btn btn-sm"
                  onClick={() => { resetForm(); setAddingTeam(t.key); }}
                  style={{ marginLeft: 'auto', fontSize: 10, padding: '2px 8px', background: 'var(--accent)', color: '#fff', borderRadius: 3, border: 'none', cursor: 'pointer' }}
                >
                  + TASK
                </button>
              </div>

              {/* 입력 폼 */}
              {addingTeam === t.key && (
                <div style={{ padding: 8, marginBottom: 8, background: 'var(--bg)', borderRadius: 4, border: '1px dashed var(--accent)' }}>
                  <div style={{ display: 'grid', gap: 4 }}>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <select
                        value={form.task_type}
                        onChange={e => setForm(f => ({ ...f, task_type: e.target.value }))}
                        style={{ flex: 1, fontSize: 11, padding: '3px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
                      >
                        {TASK_TYPES.map(tt => (
                          <option key={tt.key} value={tt.key}>{tt.icon} {tt.label}</option>
                        ))}
                      </select>
                      <select
                        value={form.priority}
                        onChange={e => setForm(f => ({ ...f, priority: e.target.value }))}
                        style={{ fontSize: 11, padding: '3px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
                      >
                        {TASK_PRIORITIES.map(p => (
                          <option key={p.key} value={p.key}>{p.key}</option>
                        ))}
                      </select>
                    </div>
                    <textarea
                      value={form.content}
                      onChange={e => setForm(f => ({ ...f, content: e.target.value }))}
                      placeholder="TASK 내용 (필수)"
                      rows={2}
                      style={{ fontSize: 11, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 3, resize: 'vertical' }}
                    />
                    <div style={{ display: 'flex', gap: 4 }}>
                      <input
                        type="text"
                        value={form.assignee}
                        onChange={e => setForm(f => ({ ...f, assignee: e.target.value }))}
                        placeholder="담당자"
                        style={{ flex: 1, fontSize: 11, padding: '3px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
                      />
                      <input
                        type="date"
                        value={form.due_date}
                        onChange={e => setForm(f => ({ ...f, due_date: e.target.value }))}
                        style={{ fontSize: 11, padding: '3px 6px', border: '1px solid var(--border)', borderRadius: 3 }}
                      />
                    </div>
                    <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                      <button
                        onClick={resetForm}
                        style={{ fontSize: 10, padding: '3px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 3, cursor: 'pointer' }}
                      >취소</button>
                      <button
                        onClick={() => handleSave(t.key)}
                        style={{ fontSize: 10, padding: '3px 10px', background: 'var(--accent)', color: '#fff', border: 'none', borderRadius: 3, cursor: 'pointer', fontWeight: 600 }}
                      >{editingId ? '수정' : '저장'}</button>
                    </div>
                  </div>
                </div>
              )}

              {/* TASK 리스트 */}
              {teamTasksList.length === 0 ? (
                <div style={{ padding: '10px 0', textAlign: 'center', fontSize: 11, color: 'var(--text3)' }}>
                  TASK 없음
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 5 }}>
                  {teamTasksList
                    .sort((a, b) => {
                      const prioOrder = { P1: 1, P2: 2, P3: 3 };
                      const statusOrder = { 'Open': 1, 'In Progress': 2, 'Done': 3 };
                      if (statusOrder[a.status] !== statusOrder[b.status]) return statusOrder[a.status] - statusOrder[b.status];
                      return (prioOrder[a.priority] || 4) - (prioOrder[b.priority] || 4);
                    })
                    .map(task => {
                      const tt = TASK_TYPES.find(x => x.key === task.task_type) || TASK_TYPES[4];
                      const ps = TASK_PRIORITIES.find(x => x.key === task.priority) || TASK_PRIORITIES[1];
                      const ss = TASK_STATUSES.find(x => x.key === task.status) || TASK_STATUSES[0];
                      const isDone = task.status === 'Done';
                      return (
                        <div key={task.id} style={{
                          padding: 6,
                          background: isDone ? 'rgba(22,163,74,0.05)' : 'var(--bg)',
                          borderRadius: 4,
                          borderLeft: `3px solid ${ps.color}`,
                          opacity: isDone ? 0.7 : 1,
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 2, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 10, fontWeight: 600 }}>{tt.icon} {tt.label}</span>
                            <span style={{ fontSize: 9, padding: '1px 4px', background: ps.color, color: '#fff', borderRadius: 2, fontWeight: 700 }}>{task.priority}</span>
                            <button
                              onClick={() => handleStatusToggle(task)}
                              style={{ fontSize: 9, padding: '1px 5px', background: ss.color, color: '#fff', border: 'none', borderRadius: 2, cursor: 'pointer', fontWeight: 600 }}
                              title="클릭으로 상태 순환: Open → In Progress → Done"
                            >{ss.label}</button>
                            <div style={{ marginLeft: 'auto', display: 'flex', gap: 2 }}>
                              <button
                                onClick={() => handleEdit(task)}
                                style={{ fontSize: 10, padding: '0 4px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)' }}
                                title="편집"
                              >✎</button>
                              <button
                                onClick={() => handleDelete(task.id)}
                                style={{ fontSize: 10, padding: '0 4px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--red)' }}
                                title="삭제"
                              >×</button>
                            </div>
                          </div>
                          <div style={{ fontSize: 11, marginBottom: 2, textDecoration: isDone ? 'line-through' : 'none' }}>{task.content}</div>
                          {(task.assignee || task.due_date) && (
                            <div style={{ fontSize: 10, color: 'var(--text3)', display: 'flex', gap: 8 }}>
                              {task.assignee && <span>👤 {task.assignee}</span>}
                              {task.due_date && <span>📅 {task.due_date}</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 8, padding: '4px 8px', background: 'var(--bg2)', borderRadius: 4 }}>
        ※ 고정 유형(🎯 수주만회 / 📋 계약갱신 / 🚀 신규딜 / 🔀 Cross-Selling / 📌 기타) + 자유 입력 · 상태 배지 클릭 시 Open → In Progress → Done 순환
      </div>
    </div>
  );
}

/* ── Reusable breakdown table component ── */
function BreakdownTable({ title, rows, periodLabel = '금주', showYtd = false, showAnnual = false }) {
  if (!rows || rows.length === 0) return null;
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{title}</div>
      <div className="table-wrap" style={{ maxHeight: 250 }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>구분</th>
              <th style={{ textAlign: 'right' }}>{periodLabel} 수주</th>
              {showYtd && <th style={{ textAlign: 'right' }}>YTD 실적</th>}
              {showAnnual && <th style={{ textAlign: 'right' }}>연간 목표</th>}
              {showAnnual && <th style={{ textAlign: 'right' }}>달성률</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.label}>
                <td style={{ fontWeight: 600 }}>{r.label}</td>
                <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtKRW(r.periodActual)}</td>
                {showYtd && <td style={{ textAlign: 'right' }}>{fmtKRW(r.ytdActual)}</td>}
                {showAnnual && <td style={{ textAlign: 'right', fontSize: 11 }}>{fmtKRW(r.annualTarget)}</td>}
                {showAnnual && (
                  <td style={{ textAlign: 'right' }}>
                    {r.annualTarget > 0
                      ? <span className={`score-badge ${pctColor(pct(r.ytdActual, r.annualTarget))}`}>{pct(r.ytdActual, r.annualTarget)}%</span>
                      : '-'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ── Monthly breakdown table with monthly target ── */
function MonthlyBreakdownTable({ title, rows }) {
  if (!rows || rows.length === 0) return null;
  // v3.8: 합계 행 (데이터 일관성 검증)
  const totals = rows.reduce((acc, r) => ({
    monthTarget: acc.monthTarget + (r.monthTarget || 0),
    monthActual: acc.monthActual + (r.monthActual || 0),
    ytdActual: acc.ytdActual + (r.ytdActual || 0),
    annualTarget: acc.annualTarget + (r.annualTarget || 0),
  }), { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 });
  const totalMonthPct = pct(totals.monthActual, totals.monthTarget);
  const totalAnnualPct = pct(totals.ytdActual, totals.annualTarget);
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{title}</div>
      <div className="table-wrap" style={{ maxHeight: 280 }}>
        <table className="data-table">
          <thead>
            <tr>
              <th>구분</th>
              <th style={{ textAlign: 'right' }}>당월 목표</th>
              <th style={{ textAlign: 'right' }}>당월 실적</th>
              <th style={{ textAlign: 'right' }}>당월 달성률</th>
              <th style={{ textAlign: 'right' }}>YTD 실적</th>
              <th style={{ textAlign: 'right' }}>연간 목표</th>
              <th style={{ textAlign: 'right' }}>연간 달성률</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const mp = pct(r.monthActual, r.monthTarget);
              const ap = pct(r.ytdActual, r.annualTarget);
              return (
                <tr key={r.label}>
                  <td style={{ fontWeight: 600 }}>{r.label}</td>
                  <td style={{ textAlign: 'right', fontSize: 11 }}>{fmtKRW(r.monthTarget)}</td>
                  <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtKRW(r.monthActual)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {r.monthTarget > 0
                      ? <span className={`score-badge ${pctColor(mp)}`}>{mp}%</span>
                      : '-'}
                  </td>
                  <td style={{ textAlign: 'right' }}>{fmtKRW(r.ytdActual)}</td>
                  <td style={{ textAlign: 'right', fontSize: 11 }}>{fmtKRW(r.annualTarget)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {r.annualTarget > 0
                      ? <span className={`score-badge ${pctColor(ap)}`}>{ap}%</span>
                      : '-'}
                  </td>
                </tr>
              );
            })}
            {/* v3.8: 합계 행 */}
            <tr style={{ background: 'var(--bg2)', fontWeight: 700, borderTop: '2px solid var(--border)' }}>
              <td>📊 합계</td>
              <td style={{ textAlign: 'right' }}>{fmtKRW(totals.monthTarget)}</td>
              <td style={{ textAlign: 'right' }}>{fmtKRW(totals.monthActual)}</td>
              <td style={{ textAlign: 'right' }}>
                {totals.monthTarget > 0
                  ? <span className={`score-badge ${pctColor(totalMonthPct)}`}>{totalMonthPct}%</span>
                  : '-'}
              </td>
              <td style={{ textAlign: 'right' }}>{fmtKRW(totals.ytdActual)}</td>
              <td style={{ textAlign: 'right' }}>{fmtKRW(totals.annualTarget)}</td>
              <td style={{ textAlign: 'right' }}>
                {totals.annualTarget > 0
                  ? <span className={`score-badge ${pctColor(totalAnnualPct)}`}>{totalAnnualPct}%</span>
                  : '-'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════════
   REPORT COMPONENT
   ═══════════════════════════════════════════════════════════════════ */
export default function Report() {
  const { accounts: accountsAll, activityLogs: rawActivityLogs, orders: ordersAll, sales: salesAll, forecasts, businessPlans, contracts, openIssues: rawOpenIssues, alarms, teamMembers, inactiveReps, setEditingAccount, appSettings, saveAppSetting, teamTasks, pipelineCustomers, saveTeamTask, removeTeamTask, teamActivities, teamProjects, showToast } = useAccount();

  // v3.32: 거래종료(inactive) 고객 — 모든 보고서 집계/표시에서 자동 제외
  //   accounts 자체를 필터해 내부 모든 useMemo가 자동 반영 (■1~■9, GAP, 미래예측 등)
  //   activityLogs / openIssues 도 inactive id 제외 (활동 집계 안전망)
  //   수주·매출 과거 실적(orders/sales)은 그대로 유지 — 이미 발생한 데이터 보존
  const inactiveAccountIds = useMemo(
    () => new Set((accountsAll || []).filter(a => a?.customer_category === 'inactive').map(a => a.id)),
    [accountsAll]
  );
  const accounts = useMemo(
    () => (accountsAll || []).filter(a => a?.customer_category !== 'inactive'),
    [accountsAll]
  );
  const activityLogs = useMemo(
    () => (rawActivityLogs || []).filter(l => !inactiveAccountIds.has(l.account_id)),
    [rawActivityLogs, inactiveAccountIds]
  );
  const openIssues = useMemo(
    () => (rawOpenIssues || []).filter(i => !inactiveAccountIds.has(i.account_id)),
    [rawOpenIssues, inactiveAccountIds]
  );

  // v3.18: 단일 집계 함수 (lib/aggregation.js) 사용 — 모든 화면 일관성 보장
  const orders = useMemo(() => filterValidOrders(ordersAll), [ordersAll]);
  const sales = useMemo(() => filterValidSales(salesAll), [salesAll]);

  // 전년도 수주 고객 Set (신규 vs 기타 판별용) — appSettings 우선, localStorage fallback
  const priorYearSet = useMemo(() => {
    if (appSettings?.priorYearCustomers && Array.isArray(appSettings.priorYearCustomers)) {
      return new Set(appSettings.priorYearCustomers);
    }
    return loadPriorYearCustomers();
  }, [appSettings]);

  // 유효 담당자 정렬 목록 (사업계획 + teamMembers + inactiveReps)
  const validReps = useMemo(
    () => getSortedValidReps({ businessPlans, teamMembers, inactiveReps }),
    [businessPlans, teamMembers, inactiveReps]
  );
  const validRepsSet = useMemo(() => new Set(validReps), [validReps]);
  const [tab, setTab] = useState('weekly');
  const [weekOffset, setWeekOffset] = useState(0);
  // 월 offset: 0=이번달, -1=전월 등. 스펙 기본값은 직전 완료 월(-1)
  const [monthOffset, setMonthOffset] = useState(-1);
  // Executive Summary (수동 입력, localStorage 저장)
  const [execSummary, setExecSummary] = useState({ msg1: '', msg2: '', msg3: '', status: '🟢', nextMonthFocus: '' });
  // 다음 달 사업 계획 (수동 입력, localStorage)
  const [nextMonthPlan, setNextMonthPlan] = useState({ overseas: '', domestic: '', support: '' });
  // v3.20: 주간 보고 — 수주/매출 예측액 (담당자 직접 입력, 주차별 Firestore 저장)
  const [weeklyForecast, setWeeklyForecast] = useState({ orders: {}, sales: {}, orders_notes: {}, sales_notes: {} });
  // v3.36: 주간 보고 — 다음 달 수주/매출 예상 (월말·월초 시점, 월별 Firestore 저장)
  const [nextMonthForecast, setNextMonthForecast] = useState({ orders: {}, sales: {}, notes: {} });
  // v3.21: Auto Executive Summary 사용자 override (월별 Firestore 저장)
  const [autoSummaryOverride, setAutoSummaryOverride] = useState({ lines: ['', '', '', ''], enabled: false });
  // 담당자별 실적 드릴다운 토글 (신규/기타 고객 리스트 펼침)
  const [repDrillOpen, setRepDrillOpen] = useState({}); // { [repKey]: boolean }
  const toggleRepDrill = (key) => setRepDrillOpen(prev => ({ ...prev, [key]: !prev[key] }));
  // v3.17 Phase C6: GAP Top 10 외 전체 펼치기
  const [gapExpanded, setGapExpanded] = useState({ shortfall: false, surplus: false });
  // v3.37: Page 2 섹션별 접힘 상태 (담당자별/품목별/대륙별 기본값: 접힘)
  const [collapsedSections, setCollapsedSections] = useState({ rep: true, product: true, region: true });
  const toggleSection = (key) => setCollapsedSections(p => ({ ...p, [key]: !p[key] }));

  /* ── Base data ── */
  // ⚠️ customer plan만 명시적으로 (team_sales와 product 제외)
  //   이전에 (p.type === 'customer' || !p.type) 로 필터해서 team_sales가 섞여 수주·매출 목표 동일 출력 버그
  const customerPlans = useMemo(() =>
    businessPlans.filter(p => p.year === CURRENT_YEAR && (p.type === 'customer' || !p.type)),
    [businessPlans]
  );
  const productPlans = useMemo(() =>
    businessPlans.filter(p => p.year === CURRENT_YEAR && p.type === 'product'),
    [businessPlans]
  );
  const hasPlan = customerPlans.length > 0;

  const planLookup = useMemo(() => {
    const byAccountId = {};
    const byName = {};
    customerPlans.forEach(p => {
      if (p.account_id) byAccountId[p.account_id] = p;
      if (p.customer_name) byName[p.customer_name.toLowerCase().trim()] = p;
    });
    return { byAccountId, byName };
  }, [customerPlans]);

  const findPlanForOrder = (o) => {
    return planLookup.byAccountId[o.account_id]
      || planLookup.byName[(o.customer_name || '').toLowerCase().trim()]
      || null;
  };

  const yearOrders = useMemo(() =>
    orders.filter(o => (o.order_date || '').startsWith(String(CURRENT_YEAR))),
    [orders]
  );

  /* ── Plan summary (shared) ── */
  const planSummary = useMemo(() => {
    if (!hasPlan) return null;
    const monthKey = String(CURRENT_MONTH).padStart(2, '0');

    const annualTarget = customerPlans.reduce((s, p) => s + (p.annual_target || 0), 0);
    let ytdTarget = 0;
    customerPlans.forEach(p => {
      for (let m = 1; m <= CURRENT_MONTH; m++) {
        ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
      }
    });
    const ytdActual = yearOrders.reduce((s, o) => s + (o.order_amount || 0), 0);

    const monthTarget = customerPlans.reduce((s, p) => s + (p.targets?.[monthKey] || 0), 0);
    const thisMonthStr = getMonthStr();
    const monthActual = orders.filter(o => (o.order_date || '').startsWith(thisMonthStr))
      .reduce((s, o) => s + (o.order_amount || 0), 0);

    // rep-level YTD
    // ⚠️ 담당자 분류 절대 규칙 (재발 방지):
    //   - 영업현황 o.sales_rep 그대로 쓰면 안 됨 (비유효 담당자 다수)
    //   - classifyForRepView로 사업계획 매칭 실패 시 국내기타/해외기타/국내신규/해외신규 버킷
    const byRep = {};
    const planByNameForPS = {};
    const planByAccountIdForPS = {};  // v3.9: 퍼지매칭 결과 활용
    customerPlans.forEach(p => {
      if (!p.customer_name) return;
      if (['해외기타', '직판영업', '국내 신규', '국내 기타'].includes(p.customer_name.trim())) return;
      planByNameForPS[p.customer_name.toLowerCase().trim()] = p;
      if (p.account_id && !planByAccountIdForPS[p.account_id]) {
        planByAccountIdForPS[p.account_id] = p;
      }
    });
    const priorSet = (appSettings?.priorYearCustomers && Array.isArray(appSettings.priorYearCustomers))
      ? new Set(appSettings.priorYearCustomers) : (typeof loadPriorYearCustomers === 'function' ? loadPriorYearCustomers() : new Set());
    // 초기화: 사업계획 담당자 + teamMembers + 4버킷
    customerPlans.forEach(p => {
      if (p.sales_rep && !['해외기타', '직판영업', '국내 신규', '국내 기타'].includes((p.customer_name || '').trim())) {
        if (!byRep[p.sales_rep]) byRep[p.sales_rep] = { ytdTarget: 0, ytdActual: 0, annualTarget: 0, monthTarget: 0, monthActual: 0 };
      }
    });
    (teamMembers || []).forEach(r => {
      if (!byRep[r]) byRep[r] = { ytdTarget: 0, ytdActual: 0, annualTarget: 0, monthTarget: 0, monthActual: 0 };
    });
    ['국내기타', '해외기타', '국내신규', '해외신규'].forEach(k => {
      if (!byRep[k]) byRep[k] = { ytdTarget: 0, ytdActual: 0, annualTarget: 0, monthTarget: 0, monthActual: 0 };
    });
    // 목표
    customerPlans.forEach(p => {
      const cname = (p.customer_name || '').trim();
      let rep;
      if (['해외기타', '국내 기타', '국내 신규', '직판영업'].includes(cname)) {
        if (cname === '해외기타') rep = '해외기타';
        else if (cname === '국내 기타') rep = '국내기타';
        else if (cname === '국내 신규') rep = '국내신규';
        else return; // 직판영업 bucket은 스킵
      } else {
        rep = p.sales_rep || '미배정';
      }
      if (!byRep[rep]) byRep[rep] = { ytdTarget: 0, ytdActual: 0, annualTarget: 0, monthTarget: 0, monthActual: 0 };
      byRep[rep].annualTarget += (p.annual_target || 0);
      byRep[rep].monthTarget += (p.targets?.[monthKey] || 0);
      for (let m = 1; m <= CURRENT_MONTH; m++) {
        byRep[rep].ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
      }
    });
    // 실적 — classifyForRepView로 버킷 자동 분류 (v3.9: account_id 매칭 포함)
    yearOrders.forEach(o => {
      const acc = o.account_id ? accounts.find(a => a.id === o.account_id)
        : accounts.find(a => (a.company_name || '').toLowerCase().trim() === (o.customer_name || '').toLowerCase().trim()) || null;
      const { rep } = classifyForRepView({
        account: acc,
        customerName: o.customer_name || acc?.company_name,
        planByName: planByNameForPS,
        planByAccountId: planByAccountIdForPS,
        priorSet,
      });
      if (!rep) return;
      if (!byRep[rep]) byRep[rep] = { ytdTarget: 0, ytdActual: 0, annualTarget: 0, monthTarget: 0, monthActual: 0 };
      byRep[rep].ytdActual += (o.order_amount || 0);
      if ((o.order_date || '').startsWith(thisMonthStr)) {
        byRep[rep].monthActual += (o.order_amount || 0);
      }
    });

    // account-level month plan vs actual
    const accountPlanVsActual = [];
    const planByCustomer = {};
    customerPlans.forEach(p => {
      const key = (p.customer_name || '').toLowerCase().trim();
      if (!planByCustomer[key]) planByCustomer[key] = { target: 0, ytdTarget: 0, name: p.customer_name, rep: p.sales_rep };
      planByCustomer[key].target += (p.targets?.[monthKey] || 0);
      for (let m = 1; m <= CURRENT_MONTH; m++) {
        planByCustomer[key].ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
      }
    });
    const monthOrders = orders.filter(o => (o.order_date || '').startsWith(thisMonthStr));
    Object.entries(planByCustomer).forEach(([key, { target, ytdTarget: yt, name, rep }]) => {
      const actual = monthOrders
        .filter(o => (o.customer_name || '').toLowerCase().trim() === key)
        .reduce((s, o) => s + (o.order_amount || 0), 0);
      const ytdAct = yearOrders
        .filter(o => (o.customer_name || '').toLowerCase().trim() === key)
        .reduce((s, o) => s + (o.order_amount || 0), 0);
      if (target > 0) {
        accountPlanVsActual.push({ key, name, rep, target, actual, ytdActual: ytdAct, pct: pct(actual, target) });
      }
    });
    accountPlanVsActual.sort((a, b) => b.target - a.target);

    return { annualTarget, ytdTarget, ytdActual, monthTarget, monthActual, byRep, accountPlanVsActual };
  }, [customerPlans, orders, yearOrders, hasPlan, planLookup, accounts, teamMembers, appSettings]);

  /* ── Category breakdown builder ── */
  const buildCategoryBreakdown = (periodOrders, periodLabel) => {
    // 1. By rep (plan-based)
    const repMap = {};
    if (hasPlan) {
      customerPlans.forEach(p => {
        const rep = p.sales_rep || '미배정';
        if (!repMap[rep]) repMap[rep] = { periodActual: 0, ytdActual: 0, annualTarget: p.annual_target || 0, monthTarget: 0 };
        else repMap[rep].annualTarget += (p.annual_target || 0);
      });
    }
    const tmSet = new Set(teamMembers);
    periodOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const rep = plan?.sales_rep || o.sales_rep || '기타';
      const validRep = tmSet.has(rep) ? rep : (repMap[rep] ? rep : '기타');
      if (!repMap[validRep]) repMap[validRep] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      repMap[validRep].periodActual += (o.order_amount || 0);
    });
    yearOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const rep = plan?.sales_rep || o.sales_rep || '기타';
      const validRep = tmSet.has(rep) ? rep : (repMap[rep] ? rep : '기타');
      if (!repMap[validRep]) repMap[validRep] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      repMap[validRep].ytdActual += (o.order_amount || 0);
    });
    const repRows = Object.entries(repMap)
      .filter(([, v]) => v.periodActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => b[1].annualTarget - a[1].annualTarget)
      .map(([label, v]) => ({ label, ...v }));

    // 2. By product (fuzzy match to productPlans)
    const prodMap = {};
    if (productPlans.length > 0) {
      productPlans.forEach(p => {
        const prod = p.product || '기타';
        if (!prodMap[prod]) prodMap[prod] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
        prodMap[prod].annualTarget += (p.annual_target || 0);
      });
    }
    const matchProduct = (cat) => {
      if (!cat) return null;
      const catLow = cat.toLowerCase();
      for (const prod of Object.keys(prodMap)) {
        const pLow = prod.toLowerCase();
        if (catLow.includes(pLow) || pLow.includes(catLow)) return prod;
      }
      return cat; // fallback to raw category
    };
    periodOrders.forEach(o => {
      const prod = matchProduct(o.product_category) || o.product_category || '기타';
      if (!prodMap[prod]) prodMap[prod] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      prodMap[prod].periodActual += (o.order_amount || 0);
    });
    yearOrders.forEach(o => {
      const prod = matchProduct(o.product_category) || o.product_category || '기타';
      if (!prodMap[prod]) prodMap[prod] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      prodMap[prod].ytdActual += (o.order_amount || 0);
    });
    const prodRows = Object.entries(prodMap)
      .filter(([, v]) => v.periodActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => b[1].annualTarget - a[1].annualTarget || b[1].ytdActual - a[1].ytdActual)
      .map(([label, v]) => ({ label, ...v }));

    // 3. By region (plan-based)
    const regMap = {};
    if (hasPlan) {
      customerPlans.forEach(p => {
        const reg = p.region || '기타';
        if (!regMap[reg]) regMap[reg] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
        regMap[reg].annualTarget += (p.annual_target || 0);
      });
    }
    periodOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const acc = accounts.find(a => a.id === o.account_id);
      const reg = plan?.region || o.region || acc?.region || '기타';
      if (!regMap[reg]) regMap[reg] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      regMap[reg].periodActual += (o.order_amount || 0);
    });
    yearOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const acc = accounts.find(a => a.id === o.account_id);
      const reg = plan?.region || o.region || acc?.region || '기타';
      if (!regMap[reg]) regMap[reg] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      regMap[reg].ytdActual += (o.order_amount || 0);
    });
    const regRows = Object.entries(regMap)
      .filter(([, v]) => v.periodActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => b[1].annualTarget - a[1].annualTarget || b[1].ytdActual - a[1].ytdActual)
      .map(([label, v]) => ({ label, ...v }));

    // 4. By biz_type
    const bizMap = {};
    if (hasPlan) {
      customerPlans.forEach(p => {
        const biz = p.biz_type || '기타';
        if (!bizMap[biz]) bizMap[biz] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
        bizMap[biz].annualTarget += (p.annual_target || 0);
      });
    }
    periodOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const acc = accounts.find(a => a.id === o.account_id);
      const biz = plan?.biz_type || acc?.business_type || '기타';
      if (!bizMap[biz]) bizMap[biz] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      bizMap[biz].periodActual += (o.order_amount || 0);
    });
    yearOrders.forEach(o => {
      const plan = findPlanForOrder(o);
      const acc = accounts.find(a => a.id === o.account_id);
      const biz = plan?.biz_type || acc?.business_type || '기타';
      if (!bizMap[biz]) bizMap[biz] = { periodActual: 0, ytdActual: 0, annualTarget: 0 };
      bizMap[biz].ytdActual += (o.order_amount || 0);
    });
    const bizRows = Object.entries(bizMap)
      .filter(([, v]) => v.periodActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => b[1].annualTarget - a[1].annualTarget || b[1].ytdActual - a[1].ytdActual)
      .map(([label, v]) => ({ label, ...v }));

    // v3.1: 고객유형별(typeRows) 제거 — 사업구분별(bizRows)과 중복, 사용처 없음

    return { repRows, prodRows, regRows, bizRows };
  };

  /* ══════════════════════════════
     WEEKLY DATA
     ══════════════════════════════ */
  const weeklyData = useMemo(() => {
    // v3.14.4: weekOffset 반영 — 이전/다음 주 보기 시 weeklyData도 갱신
    const { start, end } = getWeekRangeByOffset(weekOffset);
    const weekLogs = activityLogs.filter(l => (l.date || '') >= start && (l.date || '') <= end);
    // v3.15.2: 옵션 B — 일자 기반 필터로 복원 (ProMES 월 단위 집계라 주간 분리 의미 없음)
    //   ProMES는 일자가 YYYY-MM-01로 정규화 → 주간 범위에 거의 안 잡힘 → weekOrders 사실상 0건
    //   weeklyData.weekOrders는 카드/표에서 사용 안 함 (KPI에서 '금주 수주' 제거됨)
    const weekOrders = orders.filter(o => (o.order_date || '') >= start && (o.order_date || '') <= end);
    const weekOrderTotal = weekOrders.reduce((s, o) => s + (o.order_amount || 0), 0);

    // 담당자별 배정 고객수 (accounts.sales_rep 기준)
    const assignedCountByRep = {};
    teamMembers.forEach(t => { assignedCountByRep[t] = 0; });
    accounts.forEach(a => {
      if (a.sales_rep && assignedCountByRep[a.sales_rep] !== undefined) {
        assignedCountByRep[a.sales_rep]++;
      }
    });

    // Activity summary per rep (전원 표시, 활동 0이어도 유지)
    const repActivity = {};
    teamMembers.forEach(t => {
      repActivity[t] = {
        assignedCount: assignedCountByRep[t] || 0,
        contacts: 0, orderActivity: 0, crossSelling: 0, latestContent: '',
      };
    });
    weekLogs.forEach(l => {
      // v3.17.4: account.sales_rep 우선 매핑
      const rep = resolveActivityRep(l, accounts);
      if (!rep || !repActivity[rep]) return;
      repActivity[rep].contacts++;
      if (l.issue_type === '수주활동') repActivity[rep].orderActivity++;
      if (l.issue_type === '크로스셀링') repActivity[rep].crossSelling++;
      if (l.content && (!repActivity[rep].latestContent || (l.date || '') > (repActivity[rep]._latestDate || ''))) {
        repActivity[rep].latestContent = l.content.length > 40 ? l.content.slice(0, 40) + '...' : l.content;
        repActivity[rep]._latestDate = l.date;
      }
    });

    // Overdue issues (14+ days open)
    const overdueIssues = activityLogs
      .filter(l => l.status !== 'Closed' && daysSince(l.date) > 14)
      .map(l => {
        const account = accounts.find(a => a.id === l.account_id);
        return { ...l, company_name: account?.company_name || '?' };
      })
      .sort((a, b) => daysSince(a.date) - daysSince(b.date))
      .reverse();

    // Category breakdowns for this week
    const breakdown = buildCategoryBreakdown(weekOrders, '금주');

    return {
      weekStart: start,
      weekEnd: end,
      weekLogs,
      weekOrders,
      weekOrderTotal,
      weekOrderCount: weekOrders.length,
      weekActivityCount: weekLogs.length,
      openIssueCount: openIssues.length,
      repActivity,
      overdueIssues,
      breakdown,
      // v3.17.1: 담당자별 break down (헤드 KPI에 표시용)
      // v3.17.4: account.sales_rep 우선 매핑 (본부장 입력 시에도 그 고객 담당자로 카운팅)
      activitiesByRep: (() => {
        const byRep = {};
        weekLogs.forEach(l => {
          const rep = resolveActivityRep(l, accounts);
          byRep[rep] = (byRep[rep] || 0) + 1;
        });
        return Object.entries(byRep)
          .sort((a, b) => b[1] - a[1])
          .map(([rep, count]) => ({ rep, count }));
      })(),
      openIssuesByRep: (() => {
        const byRep = {};
        openIssues.forEach(l => {
          const rep = resolveActivityRep(l, accounts);
          byRep[rep] = (byRep[rep] || 0) + 1;
        });
        return Object.entries(byRep)
          .sort((a, b) => b[1] - a[1])
          .map(([rep, count]) => ({ rep, count }));
      })(),
    };
  }, [activityLogs, orders, accounts, openIssues, yearOrders, customerPlans, productPlans, planLookup, teamMembers, weekOffset]);

  /* ══════════════════════════════
     SECTION A — 매출·수주 현황 (팀별)
     ══════════════════════════════ */
  const sectionAData = useMemo(() => {
    const { start: wkStart, end: wkEnd, monday } = getWeekRangeByOffset(weekOffset);
    const wkMonth = monday.getMonth() + 1;
    const wkYear = monday.getFullYear();
    const monthStr = `${wkYear}-${String(wkMonth).padStart(2, '0')}`;
    const monthKey = String(wkMonth).padStart(2, '0');

    // 전주 끝 = 이번주 월요일 전날 (일요일)
    const prevWeekEnd = new Date(monday);
    prevWeekEnd.setDate(monday.getDate() - 1);
    const prevWeekEndStr = prevWeekEnd.toISOString().slice(0, 10);
    const monthStartStr = `${monthStr}-01`;

    // 주문 → 팀 매핑 함수 (region fallback으로 3사업부만, '기타' 제거)
    const getTeamForOrder = (o) => {
      const plan = findPlanForOrder(o);
      if (plan?.team && ['해외영업', '영업지원', '국내영업'].includes(plan.team)) {
        return plan.team;
      }
      // fallback: 고객 region 기반 국내/해외 판별
      const acc = o.account_id ? accounts.find(a => a.id === o.account_id) : null;
      const region = (o.region || acc?.region || '').trim();
      const domesticRegions = ['한국', '국내', 'Korea', 'Domestic'];
      if (domesticRegions.includes(region)) return '국내영업';
      // 한글 고객명이면 국내로 추정 (region 미확인 시)
      if (!region && /[가-힣]/.test(o.customer_name || acc?.company_name || '')) return '국내영업';
      return '해외영업';
    };

    // 당월 전체 주문 (ProMES는 월 첫째 날로 정규화되어 그대로 잡힘 — 월간 합계 정확)
    const monthOrders = orders.filter(o => (o.order_date || '').startsWith(monthStr));
    // v3.15.2: 일자 기반 필터로 복원 (옵션 B — 월 단위 운영)
    //   주간 표/KPI에서 thisWeek/prevCum 컬럼 제거됨, 이 데이터는 사용 안 함
    //   ProMES 일자가 YYYY-MM-01이라 주차 분리 시 거의 0건 (의도된 동작)
    const thisWeekOrders = monthOrders.filter(o => (o.order_date || '') >= wkStart && (o.order_date || '') <= wkEnd);
    const prevWeekEndExcl = (() => {
      const d = new Date(wkStart); d.setDate(d.getDate() - 1);
      return d.toISOString().slice(0, 10);
    })();
    const prevWeekOrders = monthOrders.filter(o => (o.order_date || '') >= monthStartStr && (o.order_date || '') < wkStart);

    // 팀별 집계
    const teamData = {};
    TEAM_ORDER.forEach(team => {
      teamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
    });
    teamData['기타'] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };

    // v3.14.3: monthCum은 monthOrders 직접 합산 (누적 amount 그대로 — baseline 영향 없음)
    //   prevCum/thisWeek는 expand의 delta (baseline 제외, 그 주 신규만)
    //   prevCum = monthCum - thisWeek로 자동 일관성
    //   이전 코드는 monthCum = prevCum + thisWeek로 계산해서 baseline 적용 시 0이 되는 버그
    monthOrders.forEach(o => {
      const team = getTeamForOrder(o);
      if (!teamData[team]) teamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
      teamData[team].monthCum += (o.order_amount || 0);
    });
    thisWeekOrders.forEach(o => {
      const team = getTeamForOrder(o);
      if (!teamData[team]) teamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
      teamData[team].thisWeek += (o.order_amount || 0);
    });
    // prevCum = monthCum - thisWeek (음수 방지)
    Object.values(teamData).forEach(d => {
      d.prevCum = Math.max(0, (d.monthCum || 0) - (d.thisWeek || 0));
    });

    // 당월 목표 (사업계획 팀별)
    customerPlans.forEach(p => {
      const team = p.team || '기타';
      if (!teamData[team]) teamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
      teamData[team].monthTarget += (p.targets?.[monthKey] || 0);
    });

    // 합계 행
    const total = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
    Object.values(teamData).forEach(d => {
      total.prevCum += d.prevCum;
      total.thisWeek += d.thisWeek;
      total.monthCum += d.monthCum;
      total.monthTarget += d.monthTarget;
    });

    // 표시할 팀 목록 (3사업부만; region fallback으로 '기타'는 발생 안 함)
    const displayTeams = [...TEAM_ORDER];

    // ══ 매출(Sales) 사업부별 집계 (B/L Date 기준, 해외/BPU/국내) ══
    // 매출 고객의 plan.team(수주팀) → 매출팀 매핑, region fallback으로 3사업부 통합
    const getSalesTeamForSale = (s) => {
      const plan = planLookup.byAccountId[s.account_id]
        || planLookup.byName[(s.customer_name || '').toLowerCase().trim()];
      const orderTeam = plan?.team;
      if (orderTeam && ORDER_TEAM_TO_SALES[orderTeam]) {
        return ORDER_TEAM_TO_SALES[orderTeam];
      }
      // fallback: region 기반
      const acc = s.account_id ? accounts.find(a => a.id === s.account_id) : null;
      const region = (s.region || acc?.region || '').trim();
      const domesticRegions = ['한국', '국내', 'Korea', 'Domestic'];
      if (domesticRegions.includes(region)) return '국내';
      if (!region && /[가-힣]/.test(s.customer_name || acc?.company_name || '')) return '국내';
      return '해외';
    };

    const monthSales = (sales || []).filter(s => (s.sale_date || '').startsWith(monthStr));
    // v3.15.2: 매출도 일자 기반 필터로 복원
    const thisWeekSales = monthSales.filter(s => (s.sale_date || '') >= wkStart && (s.sale_date || '') <= wkEnd);
    const prevWeekSales = monthSales.filter(s => (s.sale_date || '') >= monthStartStr && (s.sale_date || '') < wkStart);

    const salesTeamData = {};
    SALES_TEAM_ORDER.forEach(team => {
      salesTeamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
    });
    salesTeamData['기타'] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };

    // v3.14.3: 매출 monthCum도 monthSales 직접 합산
    monthSales.forEach(s => {
      const team = getSalesTeamForSale(s);
      if (!salesTeamData[team]) salesTeamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
      salesTeamData[team].monthCum += (s.sale_amount || 0);
    });
    thisWeekSales.forEach(s => {
      const team = getSalesTeamForSale(s);
      if (!salesTeamData[team]) salesTeamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
      salesTeamData[team].thisWeek += (s.sale_amount || 0);
    });
    // prevCum = monthCum - thisWeek
    Object.values(salesTeamData).forEach(d => {
      d.prevCum = Math.max(0, (d.monthCum || 0) - (d.thisWeek || 0));
    });
    // 매출 목표 우선순위:
    //   1순위: businessPlans의 type === 'team_sales' (사업계획 월별매출 시트에서 추출한 전용 매출목표)
    //   2순위 (Fallback): customerPlans의 수주 목표를 팀별로 집계해 매출목표로 사용
    //     → team_sales가 Import 안 됐더라도 "매출 목표 대비 실적"이 반드시 표시됨
    const teamSalesPlans = businessPlans.filter(p => p.type === 'team_sales' && p.year === wkYear);
    let salesTargetSource = 'none';
    if (teamSalesPlans.length > 0) {
      teamSalesPlans.forEach(p => {
        const team = p.team;
        if (!salesTeamData[team]) salesTeamData[team] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
        salesTeamData[team].monthTarget += (p.targets?.[monthKey] || 0);
      });
      salesTargetSource = 'team_sales';
    } else {
      // Fallback: 수주목표(customerPlans) → 팀별로 집계 (해외영업/영업지원/국내영업 → 해외/BPU/국내 매핑)
      customerPlans.forEach(p => {
        const orderTeam = p.team;
        const salesTeam = ORDER_TEAM_TO_SALES[orderTeam];
        if (!salesTeam) return;
        if (!salesTeamData[salesTeam]) salesTeamData[salesTeam] = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
        salesTeamData[salesTeam].monthTarget += (p.targets?.[monthKey] || 0);
      });
      salesTargetSource = 'fallback_order_target';
    }

    const salesTotal = { prevCum: 0, thisWeek: 0, monthCum: 0, monthTarget: 0 };
    Object.values(salesTeamData).forEach(d => {
      salesTotal.prevCum += d.prevCum;
      salesTotal.thisWeek += d.thisWeek;
      salesTotal.monthCum += d.monthCum;
      salesTotal.monthTarget += d.monthTarget;
    });
    const hasSalesData = (sales || []).length > 0;
    const hasSalesTarget = salesTotal.monthTarget > 0;

    // 매출 표시 팀 목록 (3사업부만, region fallback으로 '기타' 발생 안 함)
    const displaySalesTeams = [...SALES_TEAM_ORDER];

    // ── MTD 달성률 (수주 기준, 당월 단일) ──
    const mtdActual = total.monthCum;
    const mtdTarget = total.monthTarget;
    const mtdPct = mtdTarget > 0 ? Math.round((mtdActual / mtdTarget) * 100) : 0;

    // ── v3.15: YTD 진도율 (1~wkMonth 누적 vs 사업계획 월별 누적) ──
    // 사업계획의 1~wkMonth 월별 target 합산
    let ytdOrderTarget = 0;
    customerPlans.forEach(p => {
      if (!p.targets) return;
      for (let m = 1; m <= wkMonth; m++) {
        ytdOrderTarget += (p.targets[String(m).padStart(2, '0')] || 0);
      }
    });
    // 실적 = 1~wkMonth 사이 yearOrders 누적
    const ytdOrderActual = (orders || []).reduce((s, o) => {
      const dStr = (o.order_date || '');
      if (!dStr || dStr.slice(0, 4) !== String(wkYear)) return s;
      const mm = parseInt(dStr.slice(5, 7), 10);
      if (mm < 1 || mm > wkMonth) return s;
      return s + (o.order_amount || 0);
    }, 0);
    const ytdOrderShortage = Math.max(0, ytdOrderTarget - ytdOrderActual);
    const ytdOrderSurplus = Math.max(0, ytdOrderActual - ytdOrderTarget);
    const ytdOrderPct = ytdOrderTarget > 0 ? Math.round((ytdOrderActual / ytdOrderTarget) * 100) : 0;
    const ytdOrderStatus = ytdOrderTarget <= 0 ? 'no_target' : ytdOrderPct >= 100 ? 'on_track' : ytdOrderPct >= 80 ? 'caution' : 'behind';

    // 매출도 동일
    let ytdSalesTarget = 0;
    const teamSalesPlansYTD = (businessPlans || []).filter(p => p.type === 'team_sales' && p.year === wkYear);
    if (teamSalesPlansYTD.length > 0) {
      teamSalesPlansYTD.forEach(p => {
        if (!p.targets) return;
        for (let m = 1; m <= wkMonth; m++) {
          ytdSalesTarget += (p.targets[String(m).padStart(2, '0')] || 0);
        }
      });
    } else {
      // fallback: customerPlans
      ytdSalesTarget = ytdOrderTarget;
    }
    const ytdSalesActual = (sales || []).reduce((s, x) => {
      const dStr = (x.sale_date || '');
      if (!dStr || dStr.slice(0, 4) !== String(wkYear)) return s;
      const mm = parseInt(dStr.slice(5, 7), 10);
      if (mm < 1 || mm > wkMonth) return s;
      return s + (x.sale_amount || 0);
    }, 0);
    const ytdSalesShortage = Math.max(0, ytdSalesTarget - ytdSalesActual);
    const ytdSalesSurplus = Math.max(0, ytdSalesActual - ytdSalesTarget);
    const ytdSalesPct = ytdSalesTarget > 0 ? Math.round((ytdSalesActual / ytdSalesTarget) * 100) : 0;
    const ytdSalesStatus = ytdSalesTarget <= 0 ? 'no_target' : ytdSalesPct >= 100 ? 'on_track' : ytdSalesPct >= 80 ? 'caution' : 'behind';

    // ── 담당자별 주간 실적 (신 분류 체계) ──
    const planByNameWk = {};
    const planByAccountIdWk = {};  // v3.9
    customerPlans.forEach(p => {
      if (!p.customer_name) return;
      const bucketNames = ['해외기타', '직판영업', '국내 신규', '국내 기타'];
      if (bucketNames.includes(p.customer_name.trim())) return;
      planByNameWk[p.customer_name.toLowerCase().trim()] = p;
      if (p.account_id && !planByAccountIdWk[p.account_id]) {
        planByAccountIdWk[p.account_id] = p;
      }
    });
    const classifyTxWk = (tx) => {
      const acc = tx.account_id ? accounts.find(a => a.id === tx.account_id)
        : accounts.find(a => (a.company_name || '').toLowerCase().trim() === (tx.customer_name || '').toLowerCase().trim()) || null;
      return classifyForRepView({
        account: acc,
        customerName: tx.customer_name || acc?.company_name,
        planByName: planByNameWk,
        planByAccountId: planByAccountIdWk,
        priorSet: priorYearSet,
      });
    };
    const weekRepMap = {};
    const initWkKeys = new Set();
    customerPlans.forEach(p => { if (p.sales_rep && !['해외기타', '직판영업', '국내 신규', '국내 기타'].includes((p.customer_name || '').trim())) initWkKeys.add(p.sales_rep); });
    teamMembers.forEach(r => initWkKeys.add(r));
    ['국내기타', '해외기타', '국내신규', '해외신규'].forEach(k => initWkKeys.add(k));
    initWkKeys.forEach(k => { weekRepMap[k] = { monthTarget: 0, weekActual: 0, monthActual: 0, monthCum: 0 }; });

    // 월 목표 (해당 담당자 plans + 버킷 플랜 월 목표)
    customerPlans.forEach(p => {
      const name = (p.customer_name || '').trim();
      if (['해외기타', '국내 기타', '국내 신규', '직판영업'].includes(name)) {
        let key = null;
        if (name === '해외기타') key = '해외기타';
        else if (name === '국내 기타') key = '국내기타';
        else if (name === '국내 신규') key = '국내신규';
        if (key && weekRepMap[key]) weekRepMap[key].monthTarget += (p.targets?.[monthKey] || 0);
        return;
      }
      const rep = p.sales_rep || '미배정';
      if (!weekRepMap[rep]) weekRepMap[rep] = { monthTarget: 0, weekActual: 0, monthActual: 0 };
      weekRepMap[rep].monthTarget += (p.targets?.[monthKey] || 0);
    });
    // 금주 수주
    thisWeekOrders.forEach(o => {
      const { rep } = classifyTxWk(o);
      if (!rep || !weekRepMap[rep]) weekRepMap[rep] = weekRepMap[rep] || { monthTarget: 0, weekActual: 0, monthActual: 0 };
      weekRepMap[rep].weekActual += (o.order_amount || 0);
    });
    // 당월 누적 수주 (전주 + 금주)
    monthOrders.forEach(o => {
      const { rep } = classifyTxWk(o);
      if (!rep || !weekRepMap[rep]) weekRepMap[rep] = weekRepMap[rep] || { monthTarget: 0, weekActual: 0, monthActual: 0 };
      weekRepMap[rep].monthActual += (o.order_amount || 0);
    });
    const weekRepRows = Object.entries(weekRepMap)
      .filter(([k, v]) => v.monthTarget > 0 || v.monthActual > 0 || v.weekActual > 0)
      .sort((a, b) => {
        const pa = a[1].monthTarget > 0 ? a[1].monthActual / a[1].monthTarget : -1;
        const pb = b[1].monthTarget > 0 ? b[1].monthActual / b[1].monthTarget : -1;
        if (pa !== pb) return pb - pa;
        return b[1].monthActual - a[1].monthActual;
      })
      .map(([label, v]) => ({
        label, ...v,
        isBucket: ['국내기타', '해외기타', '국내신규', '해외신규'].includes(label),
        isNew: label.endsWith('신규'),
      }));

    // 주간용 신규/기타 상세 리스트 (월 누적 기준)
    const wkNewDetails = { 국내신규: [], 해외신규: [] };
    const wkEtcDetails = { 국내기타: [], 해외기타: [] };
    monthOrders.forEach(o => {
      const { rep, bucket } = classifyTxWk(o);
      if (bucket !== 'new' && bucket !== 'etc') return;
      const target = bucket === 'new' ? wkNewDetails : wkEtcDetails;
      if (!target[rep]) target[rep] = [];
      const existing = target[rep].find(x => x.name === o.customer_name);
      if (existing) { existing.amount += (o.order_amount || 0); existing.orderCount++; }
      else target[rep].push({ name: o.customer_name, amount: o.order_amount || 0, orderCount: 1, accountId: o.account_id || null });
    });
    Object.keys(wkNewDetails).forEach(k => wkNewDetails[k].sort((a, b) => b.amount - a.amount));
    Object.keys(wkEtcDetails).forEach(k => wkEtcDetails[k].sort((a, b) => b.amount - a.amount));

    // ── 분기별 진행 현황 (Q1~Q4) — v3.30: 사업부(해외/BPU/국내) breakdown 추가 ──
    //   집계 기준은 ■ 1 (수주) / ■ 1-2 (매출)와 동일 헬퍼 사용 → 합계 정확히 일치
    const TEAM_ORDER_3 = ['해외영업', '영업지원', '국내영업'];
    const SALES_TEAM_3 = ['해외', 'BPU', '국내'];
    const quarterData = [1, 2, 3, 4].map(q => {
      const startMonth = (q - 1) * 3 + 1;
      const endMonth = q * 3;
      let target = 0;
      let actual = 0;
      const byTeam = {};
      TEAM_ORDER_3.forEach(t => { byTeam[t] = { target: 0, actual: 0 }; });
      for (let m = startMonth; m <= endMonth; m++) {
        const mKey = String(m).padStart(2, '0');
        customerPlans.forEach(p => {
          const tgt = p.targets?.[mKey] || 0;
          target += tgt;
          if (TEAM_ORDER_3.includes(p.team)) byTeam[p.team].target += tgt;
        });
        const mPrefix = `${wkYear}-${mKey}`;
        orders.forEach(o => {
          if ((o.order_date || '').startsWith(mPrefix)) {
            const amt = o.order_amount || 0;
            actual += amt;
            const t = getTeamForOrder(o);
            if (byTeam[t]) byTeam[t].actual += amt;
          }
        });
      }
      Object.keys(byTeam).forEach(t => {
        byTeam[t].achieveRate = byTeam[t].target > 0 ? Math.round((byTeam[t].actual / byTeam[t].target) * 100) : 0;
      });
      // 분기 상태 판단
      const currentQ = Math.ceil(wkMonth / 3);
      let status = 'future';
      if (q < currentQ) status = 'done';
      else if (q === currentQ) status = 'active';
      return {
        q, target, actual,
        achieveRate: target > 0 ? Math.round((actual / target) * 100) : 0,
        status,
        label: `Q${q}`,
        byTeam,
      };
    });

    // v3.27: 매출 분기별 진행 현황 (목표: team_sales 우선 / 없으면 customerPlans fallback, 실적: sales)
    // v3.30: 사업부별 breakdown(해외/BPU/국내) 추가
    const teamSalesPlansQ = businessPlans.filter(p => p.type === 'team_sales' && p.year === wkYear);
    const salesQuarterData = [1, 2, 3, 4].map(q => {
      const startMonth = (q - 1) * 3 + 1;
      const endMonth = q * 3;
      let target = 0;
      let actual = 0;
      const byTeam = {};
      SALES_TEAM_3.forEach(t => { byTeam[t] = { target: 0, actual: 0 }; });
      for (let m = startMonth; m <= endMonth; m++) {
        const mKey = String(m).padStart(2, '0');
        if (teamSalesPlansQ.length > 0) {
          teamSalesPlansQ.forEach(p => {
            const tgt = p.targets?.[mKey] || 0;
            target += tgt;
            if (byTeam[p.team]) byTeam[p.team].target += tgt;
          });
        } else {
          customerPlans.forEach(p => {
            const tgt = p.targets?.[mKey] || 0;
            target += tgt;
            const st = ORDER_TEAM_TO_SALES[p.team];
            if (st && byTeam[st]) byTeam[st].target += tgt;
          });
        }
        const mPrefix = `${wkYear}-${mKey}`;
        sales.forEach(s => {
          if ((s.sale_date || '').startsWith(mPrefix)) {
            const amt = s.sale_amount || 0;
            actual += amt;
            const t = getSalesTeamForSale(s);
            if (byTeam[t]) byTeam[t].actual += amt;
          }
        });
      }
      Object.keys(byTeam).forEach(t => {
        byTeam[t].achieveRate = byTeam[t].target > 0 ? Math.round((byTeam[t].actual / byTeam[t].target) * 100) : 0;
      });
      const currentQ = Math.ceil(wkMonth / 3);
      let status = 'future';
      if (q < currentQ) status = 'done';
      else if (q === currentQ) status = 'active';
      return {
        q, target, actual,
        achieveRate: target > 0 ? Math.round((actual / target) * 100) : 0,
        status,
        label: `Q${q}`,
        byTeam,
      };
    });

    return {
      wkStart, wkEnd, monday,
      weekLabel: getWeekLabel(monday),
      monthStr,
      teamData,
      displayTeams,
      total,
      salesTeamData, salesTotal, hasSalesData, hasSalesTarget, displaySalesTeams, salesTargetSource,
      mtdActual, mtdTarget, mtdPct,
      // v3.15: YTD 진도율 (1~wkMonth 누적 vs 사업계획 월별 누적)
      ytdOrderTarget, ytdOrderActual, ytdOrderShortage, ytdOrderSurplus, ytdOrderPct, ytdOrderStatus,
      ytdSalesTarget, ytdSalesActual, ytdSalesShortage, ytdSalesSurplus, ytdSalesPct, ytdSalesStatus,
      quarterData,
      salesQuarterData,
      weekRepRows, wkNewDetails, wkEtcDetails,
    };
  }, [orders, sales, customerPlans, businessPlans, weekOffset, planLookup, accounts, teamMembers, priorYearSet]);

  /* ══════════════════════════════
     SECTION B — 이슈사항 자동 집계
     ══════════════════════════════ */
  // 이슈 유형 → 리포트 카테고리 매핑
  const ISSUE_CATEGORY_MAP = {
    '수주활동': '영업이슈', '가격협의': '영업이슈', '입찰': '영업이슈', '계약갱신': '영업이슈', '영업미팅': '영업이슈',
    '샘플요청': '고객지원', '규제·인증': '고객지원',
    '품질클레임': '품질이슈', 'VOC수집': '품질이슈',
  };
  const ISSUE_CAT_ORDER = ['영업이슈', '고객지원', '품질이슈', '기타'];
  const ISSUE_CAT_LABELS = {
    '영업이슈': '영업이슈 (수주관련)', '고객지원': '고객지원 (유관부서 협조필요)',
    '품질이슈': '품질이슈', '기타': '기타',
  };
  const TEAM_SHORT = { '해외영업': '해외', '영업지원': '지원', '국내영업': '국내' };

  // account → team 매핑 함수
  const getTeamForAccount = (accountId) => {
    const plan = planLookup.byAccountId[accountId];
    if (plan?.team) return plan.team;
    const acc = accounts.find(a => a.id === accountId);
    if (acc) {
      const namePlan = planLookup.byName[(acc.company_name || '').toLowerCase().trim()];
      if (namePlan?.team) return namePlan.team;
      // v3.14.1: isDomestic 사용 — 한글명/병원 키워드/한국 region/country 모두 국내로 분류
      // (이전: region === '한국'만 체크 → 분당서울대 등 한국 병원이 region 정보 부정확 시 해외로 빠짐)
      if (isDomestic(acc)) return '국내영업';
    }
    return '해외영업';
  };

  /* ══════════════════════════════
     팀별 통합 블록 데이터
     각 팀별로: 금주활동 / 주요이슈 / Open이슈 / 차주계획 / 리스크
     ══════════════════════════════ */
  const teamBlocksData = useMemo(() => {
    const { wkStart, wkEnd, monday } = sectionAData;
    const nextMonday = new Date(monday);
    nextMonday.setDate(monday.getDate() + 7);
    const nextSunday = new Date(nextMonday);
    nextSunday.setDate(nextMonday.getDate() + 6);
    const nStart = nextMonday.toISOString().slice(0, 10);
    const nEnd = nextSunday.toISOString().slice(0, 10);
    const now = new Date();

    // v3.17 Phase B2: 전주 범위 계산
    const prevSunday = new Date(monday); prevSunday.setDate(monday.getDate() - 1);
    const prevMonday = new Date(prevSunday); prevMonday.setDate(prevSunday.getDate() - 6);
    const pStart = prevMonday.toISOString().slice(0, 10);
    const pEnd = prevSunday.toISOString().slice(0, 10);

    // 팀별 빈 구조 초기화
    const blocks = {};
    TEAM_ORDER.forEach(t => {
      blocks[t] = {
        team: t,
        display: TEAM_DISPLAY[t] || t,
        activity: { contacts: 0, orderActivity: 0, crossSelling: 0, sampleRequest: 0, priceNegotiation: 0 },
        majorIssues: [],         // 금주 발생 + priority ≥ 2 (주요/긴급)
        normalActivities: [],    // v3.14.1: 금주 일반 활동 (priority < 2) — UI 펼치기 토글용
        crossDeptIssues: [],     // v3.17 Phase B1: 금주 발생 + cross_dept_share=true (타부서 공유/협조 필요)
        weeklyReportItems: [],   // v3.50: weekly_report=true 체크된 활동 (주간보고 자동 반영)
        openIssues: [],    // 누적 미해결, 우선순위별 그룹핑
        nextActions: [],   // 차주 예정 + 금주 미완료 이월
        prevWeekActions: { completed: [], missed: [] },  // v3.17 Phase B2: 전주 due_date 활동 이행 점검
        risks: {
          reorderSoon: [],
          contractExpiring: [],
          overdue: [],
          managedWithPlan: [],   // v3.17 Phase B3: 회복 계획 있음 (BOWA UK 같은 사례 — 리스크 아님)
        },
      };
    });

    // ── 금주 활동 집계 ──
    const weekLogs = activityLogs.filter(l => (l.date || '') >= wkStart && (l.date || '') <= wkEnd);
    weekLogs.forEach(l => {
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      blocks[team].activity.contacts++;
      if (l.issue_type === '수주활동') blocks[team].activity.orderActivity++;
      if (l.issue_type === '크로스셀링') blocks[team].activity.crossSelling++;
      if (l.issue_type === '샘플요청') blocks[team].activity.sampleRequest++;
      if (l.issue_type === '가격협의') blocks[team].activity.priceNegotiation++;
    });

    // ── 주요 이슈 (금주 발생 + priority ≥ 2) ──
    // v3.14.1: 일반 활동(priority < 2)도 normalActivities로 별도 수집 → UI 펼치기 토글
    // v3.17 Phase B1: cross_dept_share=true는 crossDeptIssues로 추가 수집 (중복 가능)
    weekLogs.forEach(l => {
      const priority = l.priority ?? 1;
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      const acc = accounts.find(a => a.id === l.account_id);
      const entry = {
        id: l.id,
        company: acc?.company_name || '?',
        accountId: l.account_id,
        content: l.content || '-',
        issueType: l.issue_type,
        status: l.status || 'Open',
        priority,
        date: l.date,
        rep: resolveActivityRep(l, accounts),
        crossDeptShare: !!l.cross_dept_share,
        recoveryPlanDate: l.recovery_plan_date || '',
        recoveryPlanAmount: l.recovery_plan_amount || 0,
        recoveryPlanNote: l.recovery_plan_note || '',
      };
      if (priority >= 2) {
        blocks[team].majorIssues.push(entry);
      } else {
        if (!blocks[team].normalActivities) blocks[team].normalActivities = [];
        blocks[team].normalActivities.push(entry);
      }
      // v3.17 Phase B1: 타부서 공유 이슈 별도 수집 (priority 무관)
      if (l.cross_dept_share) {
        blocks[team].crossDeptIssues.push(entry);
      }
      // v3.50: 주간보고 포함 항목 별도 수집
      if (l.weekly_report) {
        blocks[team].weeklyReportItems.push(entry);
      }
    });
    // 긴급 먼저
    Object.values(blocks).forEach(b => {
      b.majorIssues.sort((a, b2) => (b2.priority - a.priority) || (b2.date || '').localeCompare(a.date || ''));
      if (b.normalActivities) b.normalActivities.sort((a, b2) => (b2.date || '').localeCompare(a.date || ''));
      if (b.crossDeptIssues) b.crossDeptIssues.sort((a, b2) => (b2.priority - a.priority) || (b2.date || '').localeCompare(a.date || ''));
      if (b.weeklyReportItems) b.weeklyReportItems.sort((a, b2) => (b2.date || '').localeCompare(a.date || ''));
    });

    // ── Open 이슈 (누적, 고객별 그룹핑 + 우선순위) ──
    const openLogs = activityLogs.filter(l => l.status !== 'Closed');
    // 고객별 묶기
    const byTeamAndCustomer = {};
    openLogs.forEach(l => {
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      const acc = accounts.find(a => a.id === l.account_id);
      const company = acc?.company_name || '?';
      const key = `${team}||${company}`;
      if (!byTeamAndCustomer[key]) {
        byTeamAndCustomer[key] = {
          team, company, accountId: l.account_id, account: acc,
          issues: [], maxDaysOpen: 0, hasQuality: false, priorityMax: 0,
          strategicTier: acc?.strategic_tier || null,
        };
      }
      const daysOpen = daysSince(l.date);
      byTeamAndCustomer[key].issues.push({
        id: l.id,
        issueType: l.issue_type,
        content: l.content || '-',
        status: l.status || 'Open',
        priority: l.priority ?? 1,
        date: l.date,
        daysOpen,
        rep: resolveActivityRep(l, accounts),
      });
      if (daysOpen > byTeamAndCustomer[key].maxDaysOpen) byTeamAndCustomer[key].maxDaysOpen = daysOpen;
      if (l.issue_type === '품질클레임') byTeamAndCustomer[key].hasQuality = true;
      const prio = l.priority ?? 1;
      if (prio > byTeamAndCustomer[key].priorityMax) byTeamAndCustomer[key].priorityMax = prio;
    });

    // 우선순위 자동 산정 + 팀별 배분
    Object.values(byTeamAndCustomer).forEach(cu => {
      // P1 긴급: priority 3 있음 OR 14일 초과 + (A/B 등급 or 품질클레임) OR 5건 이상
      // P2 주의: 7일+ 이슈 있거나 2건 이상 OR priority 2
      // P3 관리: 그 외
      const isABTier = cu.strategicTier === 'A' || cu.strategicTier === 'B';
      let p = 'P3';
      if (cu.priorityMax >= 3 || cu.hasQuality || (cu.maxDaysOpen > 14 && isABTier) || cu.issues.length >= 5) p = 'P1';
      else if (cu.priorityMax >= 2 || cu.maxDaysOpen > 7 || cu.issues.length >= 2) p = 'P2';
      cu.priority = p;
      // 이슈 정렬
      cu.issues.sort((a, b) => (b.priority - a.priority) || b.daysOpen - a.daysOpen);
      if (blocks[cu.team]) blocks[cu.team].openIssues.push(cu);
    });
    // 팀별로 우선순위 순 정렬
    Object.values(blocks).forEach(b => {
      const order = { P1: 0, P2: 1, P3: 2 };
      b.openIssues.sort((a, b2) => (order[a.priority] - order[b2.priority]) || b2.maxDaysOpen - a.maxDaysOpen);
    });

    // ── 차주 계획 (다음주 due_date + 금주 미완료 이월) ──
    const actionsMap = new Map();
    activityLogs.forEach(l => {
      if (l.status === 'Closed') return;
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      const acc = accounts.find(a => a.id === l.account_id);
      // v3.46: next_actions 배열 + 구형 next_action/due_date 하위호환
      const logActions = l.next_actions?.length
        ? l.next_actions
        : (l.next_action ? [{ text: l.next_action, date: l.due_date || '' }] : []);
      if (logActions.length === 0) {
        // 액션 없는 경우 — 금주 발생 Open 이슈만 이월로 표시
        const isThisWeekOpen = (l.date || '') >= wkStart && (l.date || '') <= wkEnd;
        if (!isThisWeekOpen) return;
        const key = l.id + '_noaction';
        if (!actionsMap.has(key)) {
          actionsMap.set(key, {
            team, company: acc?.company_name || '?', accountId: l.account_id,
            action: `[${l.issue_type}] ${l.content || '-'}`,
            dueDate: '-', rep: resolveActivityRep(l, accounts),
            isCarryover: true, daysOpen: daysSince(l.date), status: l.status,
          });
        }
        return;
      }
      logActions.forEach((a, idx) => {
        const inNextWeek = a.text && a.date && a.date >= nStart && a.date <= nEnd;
        const isOverdue = a.date && a.date <= wkEnd;
        if (!inNextWeek && !isOverdue) return;
        const key = l.id + '_' + idx;
        if (actionsMap.has(key)) return;
        actionsMap.set(key, {
          team, company: acc?.company_name || '?', accountId: l.account_id,
          action: a.text || `[${l.issue_type}] ${l.content || '-'}`,
          dueDate: a.date || '-',
          rep: resolveActivityRep(l, accounts),
          isCarryover: !inNextWeek,
          daysOpen: daysSince(l.date),
          status: l.status,
        });
      });
    });
    Array.from(actionsMap.values()).forEach(a => {
      if (blocks[a.team]) blocks[a.team].nextActions.push(a);
    });
    Object.values(blocks).forEach(b => {
      b.nextActions.sort((a, b2) => {
        if (a.isCarryover !== b2.isCarryover) return a.isCarryover ? -1 : 1;
        return (a.dueDate || '').localeCompare(b2.dueDate || '');
      });
    });

    // ── v3.17 Phase B2: 전주 계획 이행 점검 ──
    activityLogs.forEach(l => {
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      const acc = accounts.find(a => a.id === l.account_id);
      // v3.46: next_actions 배열 + 구형 하위호환
      const logActions = l.next_actions?.length
        ? l.next_actions
        : (l.next_action ? [{ text: l.next_action, date: l.due_date || '' }] : []);
      logActions.forEach((a, idx) => {
        if (!a.date || a.date < pStart || a.date > pEnd) return;
        const entry = {
          id: l.id + '_' + idx,
          company: acc?.company_name || '?',
          accountId: l.account_id,
          action: a.text || `[${l.issue_type}] ${l.content || '-'}`,
          dueDate: a.date,
          rep: resolveActivityRep(l, accounts),
          status: l.status || 'Open',
          resolutionDate: l.resolution_date || l.closed_at || '',
          completed: l.status === 'Closed' || !!l.resolution_date,
        };
        if (entry.completed) {
          blocks[team].prevWeekActions.completed.push(entry);
        } else {
          blocks[team].prevWeekActions.missed.push(entry);
        }
      });
    });
    // 담당자별 이행률 계산
    Object.values(blocks).forEach(b => {
      const all = [...b.prevWeekActions.completed, ...b.prevWeekActions.missed];
      const byRep = {};
      all.forEach(a => {
        if (!byRep[a.rep]) byRep[a.rep] = { total: 0, completed: 0 };
        byRep[a.rep].total++;
        if (a.completed) byRep[a.rep].completed++;
      });
      b.prevWeekActions.byRep = Object.entries(byRep).map(([rep, v]) => ({
        rep,
        total: v.total,
        completed: v.completed,
        rate: v.total > 0 ? Math.round((v.completed / v.total) * 100) : 0,
      })).sort((a, b2) => b2.rate - a.rate || b2.total - a.total);
      b.prevWeekActions.totalCount = all.length;
      b.prevWeekActions.completedCount = b.prevWeekActions.completed.length;
      b.prevWeekActions.missedCount = b.prevWeekActions.missed.length;
      b.prevWeekActions.completionRate = all.length > 0
        ? Math.round((b.prevWeekActions.completed.length / all.length) * 100) : null;
    });

    // ── 리스크 (재구매 임박 + 계약만료 임박 + 14일+ 미해결) ──
    // 재구매 임박: alarms에서 수집 + 팀 분배
    (alarms || []).filter(a => a.type === 'reorder' && a.level === 'danger').forEach(al => {
      const team = getTeamForAccount(al.account?.id);
      if (!blocks[team]) return;
      blocks[team].risks.reorderSoon.push({
        company: al.account?.company_name || '?', msg: al.msg, source: al.source,
        accountId: al.account?.id,
      });
    });
    // 계약 만료 D-60 이내
    (contracts || []).forEach(c => {
      if (!c.contract_expiry) return;
      const daysLeft = Math.ceil((new Date(c.contract_expiry) - now) / 86400000);
      if (daysLeft <= 60 && daysLeft > 0) {
        const team = getTeamForAccount(c.account_id);
        if (!blocks[team]) return;
        const acc = accounts.find(a => a.id === c.account_id);
        blocks[team].risks.contractExpiring.push({
          company: acc?.company_name || '?',
          product: c.product_category, daysLeft, expiry: c.contract_expiry,
          accountId: c.account_id,
        });
      }
    });
    // 14일+ 미해결 — v3.17 Phase B3: 회복 계획 유무로 2개 카테고리 분리
    // managedWithPlan = recovery_plan_date 또는 due_date가 미래에 있는 경우 → 모니터링
    // overdue = 위 둘 다 없거나 모두 과거 → 실질 리스크
    const todayStr = now.toISOString().slice(0, 10);
    openLogs.forEach(l => {
      const d = daysSince(l.date);
      if (d <= 14) return;
      const team = getTeamForAccount(l.account_id);
      if (!blocks[team]) return;
      const acc = accounts.find(a => a.id === l.account_id);
      // v3.17 Phase B4 base: recovery_plan_date 또는 due_date가 오늘 이후면 회복 계획 있음
      const recoveryDate = l.recovery_plan_date && l.recovery_plan_date >= todayStr ? l.recovery_plan_date : '';
      const futureDue = l.due_date && l.due_date >= todayStr ? l.due_date : '';
      const planDate = recoveryDate || futureDue;
      const entry = {
        company: acc?.company_name || '?',
        issueType: l.issue_type,
        daysOpen: d,
        accountId: l.account_id,
        // v3.17 Phase B3 추가 필드
        recoveryDate,
        futureDue,
        planDate,
        recoveryAmount: l.recovery_plan_amount || 0,
        recoveryNote: l.recovery_plan_note || '',
        rep: resolveActivityRep(l, accounts),
      };
      if (planDate) {
        blocks[team].risks.managedWithPlan.push(entry);
      } else {
        blocks[team].risks.overdue.push(entry);
      }
    });
    Object.values(blocks).forEach(b => {
      b.risks.reorderSoon.sort((a, c) => (a.company || '').localeCompare(b.company || ''));
      b.risks.contractExpiring.sort((a, c) => a.daysLeft - c.daysLeft);
      b.risks.overdue.sort((a, c) => c.daysOpen - a.daysOpen);
      if (b.risks.managedWithPlan) {
        b.risks.managedWithPlan.sort((a, c) => (a.planDate || '').localeCompare(c.planDate || ''));
      }
    });

    return { blocks, nextWeekLabel: `${nStart} ~ ${nEnd}` };
  }, [sectionAData, activityLogs, accounts, contracts, alarms, planLookup]);

  // 레거시 유지용 (기존 섹션 B/C 참조 호환)
  const sectionBData = useMemo(() => {
    const { wkStart, wkEnd } = sectionAData;
    const weekLogs = activityLogs.filter(l => (l.date || '') >= wkStart && (l.date || '') <= wkEnd);
    return { totalCount: weekLogs.length };
  }, [sectionAData, activityLogs]);

  /* ══════════════════════════════
     SECTION C — 다음 주 예정 액션
     ══════════════════════════════ */
  const sectionCData = useMemo(() => {
    const { monday, wkStart, wkEnd } = sectionAData;
    const nextMonday = new Date(monday);
    nextMonday.setDate(monday.getDate() + 7);
    const nextSunday = new Date(nextMonday);
    nextSunday.setDate(nextMonday.getDate() + 6);
    const nStart = nextMonday.toISOString().slice(0, 10);
    const nEnd = nextSunday.toISOString().slice(0, 10);

    const actionsMap = new Map(); // 중복 제거용 (id 기준)

    // ① 다음 주 due_date 액션 (정상 예정)
    activityLogs
      .filter(l => l.next_action && l.status !== 'Closed' && l.due_date && l.due_date >= nStart && l.due_date <= nEnd)
      .forEach(l => {
        const acc = accounts.find(a => a.id === l.account_id);
        const team = getTeamForAccount(l.account_id);
        actionsMap.set(l.id, {
          teamShort: TEAM_SHORT[team] || team,
          company: acc?.company_name || '?',
          action: l.next_action,
          dueDate: l.due_date,
          rep: resolveActivityRep(l, accounts),
          isCarryover: false,
          status: l.status || 'Open',
        });
      });

    // ② 금주에 등록되었으나 Closed되지 않은 이슈 → 자동 이월
    activityLogs
      .filter(l => {
        if (l.status === 'Closed') return false;
        // 금주 범위에 기록된 이슈
        const inThisWeek = (l.date || '') >= wkStart && (l.date || '') <= wkEnd;
        // 또는 due_date가 지났거나 이번주까지인데 미해결
        const overdueOrThisWeek = l.due_date && l.due_date <= wkEnd;
        return inThisWeek || overdueOrThisWeek;
      })
      .forEach(l => {
        if (actionsMap.has(l.id)) return; // 이미 있으면 스킵
        const acc = accounts.find(a => a.id === l.account_id);
        const team = getTeamForAccount(l.account_id);
        actionsMap.set(l.id, {
          teamShort: TEAM_SHORT[team] || team,
          company: acc?.company_name || '?',
          action: l.next_action || `[${l.issue_type}] ${l.content || '-'}`,
          dueDate: l.due_date || '-',
          rep: resolveActivityRep(l, accounts),
          isCarryover: true,
          status: l.status || 'Open',
          daysOpen: daysSince(l.date),
        });
      });

    const actions = Array.from(actionsMap.values())
      .sort((a, b) => {
        // 이월 먼저, 그 다음 due_date 순
        if (a.isCarryover !== b.isCarryover) return a.isCarryover ? -1 : 1;
        return (a.dueDate || '').localeCompare(b.dueDate || '');
      });

    // 재구매 임박 고객 (D-14 이내) — 소스별 그룹핑
    const reorderAll = alarms.filter(a => a.type === 'reorder' && a.level === 'danger');
    const reorderBySource = {
      fcst: reorderAll.filter(a => a.source === 'fcst').slice(0, 5),
      plan: reorderAll.filter(a => a.source === 'plan').slice(0, 5),
      trend: reorderAll.filter(a => a.source === 'trend').slice(0, 5),
    };
    const reorderAlarms = reorderAll.slice(0, 10); // 레거시 호환

    const carryoverCount = actions.filter(a => a.isCarryover).length;

    return { actions, carryoverCount, nextWeekLabel: `${nStart} ~ ${nEnd}`, reorderAlarms, reorderBySource };
  }, [sectionAData, activityLogs, accounts, alarms, planLookup]);

  /* ══════════════════════════════════════════════════════
     MONTHLY REPORT DATA (스펙 기반, monthOffset 반응)
     ══════════════════════════════════════════════════════ */
  const monthlyReportData = useMemo(() => {
    // 선택된 월 계산
    const baseDate = new Date();
    baseDate.setDate(1);
    baseDate.setMonth(baseDate.getMonth() + monthOffset);
    const selYear = baseDate.getFullYear();
    const selMonth = baseDate.getMonth() + 1;
    const selMonthStr = `${selYear}-${String(selMonth).padStart(2, '0')}`;
    const selMonthKey = String(selMonth).padStart(2, '0');
    const prevYearMonthStr = `${selYear - 1}-${selMonthKey}`;

    // 전월 계산
    const prevDate = new Date(baseDate);
    prevDate.setMonth(prevDate.getMonth() - 1);
    const prevMonthStr = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;

    // ── 섹션 B-1: 월별 추이 (수주 + 매출, 1~12월) ──
    // 매출 목표 Fallback: team_sales 없으면 customerPlans 수주목표 사용
    const teamSalesPlansTrend = businessPlans.filter(p => p.type === 'team_sales' && p.year === selYear);
    const useOrderTargetAsFallback = teamSalesPlansTrend.length === 0;
    const monthlyTrend = [];
    const salesMonthlyTrend = [];
    for (let m = 1; m <= 12; m++) {
      const mKey = String(m).padStart(2, '0');
      const thisYearMonth = `${selYear}-${mKey}`;
      const prevYearMonth = `${selYear - 1}-${mKey}`;

      const actual = orders
        .filter(o => (o.order_date || '').startsWith(thisYearMonth))
        .reduce((s, o) => s + (o.order_amount || 0), 0);

      const prevYearActual = orders
        .filter(o => (o.order_date || '').startsWith(prevYearMonth))
        .reduce((s, o) => s + (o.order_amount || 0), 0);

      const target = customerPlans.reduce((s, p) => s + (p.targets?.[mKey] || 0), 0);

      // 매출 (B/L Date 기준)
      const salesActual = (sales || [])
        .filter(s => (s.sale_date || '').startsWith(thisYearMonth))
        .reduce((sum, s) => sum + (s.sale_amount || 0), 0);
      const salesPrevYearActual = (sales || [])
        .filter(s => (s.sale_date || '').startsWith(prevYearMonth))
        .reduce((sum, s) => sum + (s.sale_amount || 0), 0);
      // 매출 목표: team_sales 있으면 우선, 없으면 수주목표 fallback
      const salesTarget = useOrderTargetAsFallback
        ? target
        : teamSalesPlansTrend.reduce((s, p) => s + (p.targets?.[mKey] || 0), 0);

      salesMonthlyTrend.push({
        month: m,
        prevYearActual: salesPrevYearActual,
        target: salesTarget,
        actual: salesActual,
        yoyPct: salesPrevYearActual > 0 ? Math.round((salesActual / salesPrevYearActual) * 100) : 0,
        targetPct: salesTarget > 0 ? Math.round((salesActual / salesTarget) * 100) : 0,
      });

      monthlyTrend.push({
        month: m,
        prevYearActual,
        target,
        actual,
        yoyPct: prevYearActual > 0 ? Math.round((actual / prevYearActual) * 100) : 0,
        targetPct: target > 0 ? Math.round((actual / target) * 100) : 0,
      });
    }
    const trendTotal = monthlyTrend.reduce((acc, t) => ({
      prevYearActual: acc.prevYearActual + t.prevYearActual,
      target: acc.target + t.target,
      actual: acc.actual + t.actual,
    }), { prevYearActual: 0, target: 0, actual: 0 });

    const salesTrendTotal = salesMonthlyTrend.reduce((acc, t) => ({
      prevYearActual: acc.prevYearActual + t.prevYearActual,
      target: acc.target + t.target,
      actual: acc.actual + t.actual,
    }), { prevYearActual: 0, target: 0, actual: 0 });
    const hasSalesData = (sales || []).length > 0;

    // ── 섹션 B-2: 팀별 실적 ──
    const monthOrders = orders.filter(o => (o.order_date || '').startsWith(selMonthStr));
    const prevYearMonthOrders = orders.filter(o => (o.order_date || '').startsWith(prevYearMonthStr));

    const getTeamForOrderLocal = (o) => {
      const plan = findPlanForOrder(o);
      return plan?.team || '기타';
    };

    const teamMonthly = {};
    TEAM_ORDER.forEach(t => { teamMonthly[t] = { target: 0, actual: 0, prevYearActual: 0 }; });
    teamMonthly['기타'] = { target: 0, actual: 0, prevYearActual: 0 };

    customerPlans.forEach(p => {
      const team = p.team || '기타';
      if (!teamMonthly[team]) teamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
      teamMonthly[team].target += (p.targets?.[selMonthKey] || 0);
    });
    monthOrders.forEach(o => {
      const team = getTeamForOrderLocal(o);
      if (!teamMonthly[team]) teamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
      teamMonthly[team].actual += (o.order_amount || 0);
    });
    prevYearMonthOrders.forEach(o => {
      const team = getTeamForOrderLocal(o);
      if (!teamMonthly[team]) teamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
      teamMonthly[team].prevYearActual += (o.order_amount || 0);
    });

    // v3.20: 팀별 YTD 집계 (selYear 1월~selMonth)
    const teamYtd = {};
    TEAM_ORDER.forEach(t => { teamYtd[t] = { ytdTarget: 0, ytdActual: 0 }; });
    teamYtd['기타'] = { ytdTarget: 0, ytdActual: 0 };
    customerPlans.forEach(p => {
      const team = p.team || '기타';
      if (!teamYtd[team]) teamYtd[team] = { ytdTarget: 0, ytdActual: 0 };
      for (let m = 1; m <= selMonth; m++) {
        const key = String(m).padStart(2, '0');
        teamYtd[team].ytdTarget += (p.targets?.[key] || 0);
      }
    });
    const ytdOrdersForTeam = orders.filter(o => {
      const d = o.order_date || '';
      if (!d.startsWith(String(selYear) + '-')) return false;
      const m = parseInt(d.slice(5, 7), 10);
      return m >= 1 && m <= selMonth;
    });
    ytdOrdersForTeam.forEach(o => {
      const team = getTeamForOrderLocal(o);
      if (!teamYtd[team]) teamYtd[team] = { ytdTarget: 0, ytdActual: 0 };
      teamYtd[team].ytdActual += (o.order_amount || 0);
    });

    const teamRows = TEAM_ORDER.map(t => {
      const m = teamMonthly[t];
      const y = teamYtd[t] || { ytdTarget: 0, ytdActual: 0 };
      return {
        team: t, display: TEAM_DISPLAY[t] || t, ...m,
        ytdTarget: y.ytdTarget,
        ytdActual: y.ytdActual,
        achieveRate: m.target > 0 ? Math.round((m.actual / m.target) * 100) : 0,
        yoyRate: m.prevYearActual > 0 ? Math.round((m.actual / m.prevYearActual) * 100) : 0,
        monthGap: m.target - m.actual,
        ytdAchieveRate: y.ytdTarget > 0 ? Math.round((y.ytdActual / y.ytdTarget) * 100) : 0,
        ytdGap: y.ytdTarget - y.ytdActual,
      };
    });
    const teamTotal = teamRows.reduce((acc, r) => ({
      target: acc.target + r.target, actual: acc.actual + r.actual, prevYearActual: acc.prevYearActual + r.prevYearActual,
      ytdTarget: acc.ytdTarget + r.ytdTarget, ytdActual: acc.ytdActual + r.ytdActual,
    }), { target: 0, actual: 0, prevYearActual: 0, ytdTarget: 0, ytdActual: 0 });

    // ── B-2 매출 팀별 ──
    const getTeamForSaleLocal = (s) => {
      const plan = planLookup.byAccountId[s.account_id] || planLookup.byName[(s.customer_name || '').toLowerCase().trim()];
      return plan?.team || '기타';
    };
    const monthSales = (sales || []).filter(s => (s.sale_date || '').startsWith(selMonthStr));
    const prevYearMonthSales = (sales || []).filter(s => (s.sale_date || '').startsWith(prevYearMonthStr));

    // 매출 사업부 매핑: 고객 plan.team(수주) → 매출팀(해외/BPU/국내)
    const getSalesTeamForSaleLocal = (s) => {
      const plan = planLookup.byAccountId[s.account_id] || planLookup.byName[(s.customer_name || '').toLowerCase().trim()];
      const orderTeam = plan?.team;
      return ORDER_TEAM_TO_SALES[orderTeam] || '기타';
    };

    const salesTeamMonthly = {};
    SALES_TEAM_ORDER.forEach(t => { salesTeamMonthly[t] = { target: 0, actual: 0, prevYearActual: 0 }; });
    // 매출 목표: team_sales 있으면 사용, 없으면 customerPlans(수주목표) fallback
    const teamSalesPlansM = businessPlans.filter(p => p.type === 'team_sales' && p.year === selYear);
    const salesTargetSourceM = teamSalesPlansM.length > 0 ? 'team_sales' : 'fallback_order_target';
    if (teamSalesPlansM.length > 0) {
      teamSalesPlansM.forEach(p => {
        const team = p.team;
        if (!salesTeamMonthly[team]) salesTeamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
        salesTeamMonthly[team].target += (p.targets?.[selMonthKey] || 0);
      });
    } else {
      // Fallback: 수주목표를 팀별로 집계
      customerPlans.forEach(p => {
        const orderTeam = p.team;
        const salesTeam = ORDER_TEAM_TO_SALES[orderTeam];
        if (!salesTeam) return;
        if (!salesTeamMonthly[salesTeam]) salesTeamMonthly[salesTeam] = { target: 0, actual: 0, prevYearActual: 0 };
        salesTeamMonthly[salesTeam].target += (p.targets?.[selMonthKey] || 0);
      });
    }
    monthSales.forEach(s => {
      const team = getSalesTeamForSaleLocal(s);
      if (!salesTeamMonthly[team]) salesTeamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
      salesTeamMonthly[team].actual += (s.sale_amount || 0);
    });
    prevYearMonthSales.forEach(s => {
      const team = getSalesTeamForSaleLocal(s);
      if (!salesTeamMonthly[team]) salesTeamMonthly[team] = { target: 0, actual: 0, prevYearActual: 0 };
      salesTeamMonthly[team].prevYearActual += (s.sale_amount || 0);
    });
    const salesTeamRows = SALES_TEAM_ORDER.map(t => ({
      team: t, display: SALES_TEAM_DISPLAY[t] || t, ...salesTeamMonthly[t],
      achieveRate: salesTeamMonthly[t].target > 0 ? Math.round((salesTeamMonthly[t].actual / salesTeamMonthly[t].target) * 100) : 0,
      yoyRate: salesTeamMonthly[t].prevYearActual > 0 ? Math.round((salesTeamMonthly[t].actual / salesTeamMonthly[t].prevYearActual) * 100) : 0,
    }));
    const salesTeamTotal = salesTeamRows.reduce((acc, r) => ({
      target: acc.target + r.target, actual: acc.actual + r.actual, prevYearActual: acc.prevYearActual + r.prevYearActual,
    }), { target: 0, actual: 0, prevYearActual: 0 });

    // ── 섹션 C: 팀별 월간 활동 분석 ──
    const monthStart = `${selMonthStr}-01`;
    const monthEnd = `${selMonthStr}-31`;
    const monthLogs = activityLogs.filter(l => (l.date || '') >= monthStart && (l.date || '') <= monthEnd);

    const getTeamForAccountLocal = (accountId) => {
      const plan = planLookup.byAccountId[accountId];
      if (plan?.team) return plan.team;
      const acc = accounts.find(a => a.id === accountId);
      if (acc) {
        const namePlan = planLookup.byName[(acc.company_name || '').toLowerCase().trim()];
        if (namePlan?.team) return namePlan.team;
        // v3.14.1: isDomestic 사용 (한글명/병원/한국 region/country 통합)
        if (isDomestic(acc)) return '국내영업';
      }
      return '해외영업';
    };

    const teamActivity = {};
    TEAM_ORDER.forEach(t => {
      teamActivity[t] = {
        display: TEAM_DISPLAY[t] || t,
        total: 0, newContract: 0, crossSelling: 0, openIssues: 0,
        contactedAccounts: new Set(),
        majorIssues: [],
        // v3.20: 항목별 상세 리스트 (각 수치 클릭 시 펼쳐서 표시)
        newContractList: [],
        crossSellingList: [],
        openIssuesList: [],
        contactedList: [],
        allLogs: [],
      };
    });
    monthLogs.forEach(l => {
      const team = getTeamForAccountLocal(l.account_id);
      if (!teamActivity[team]) return;
      teamActivity[team].total++;
      const acc = accounts.find(a => a.id === l.account_id);
      const itemDetail = {
        id: l.id,
        company: acc?.company_name || l.customer_name || '?',
        accountId: l.account_id,
        date: l.date || l.created_at || '',
        type: l.issue_type || '',
        content: l.content || '',
        status: l.status || '',
        rep: l.sales_rep || acc?.sales_rep || '',
        account: acc,
      };
      teamActivity[team].allLogs.push(itemDetail);
      if (l.issue_type === '계약갱신') {
        teamActivity[team].newContract++;
        teamActivity[team].newContractList.push(itemDetail);
      }
      if (l.issue_type === '크로스셀링') {
        teamActivity[team].crossSelling++;
        teamActivity[team].crossSellingList.push(itemDetail);
      }
      if (l.status !== 'Closed') {
        teamActivity[team].openIssues++;
        teamActivity[team].openIssuesList.push(itemDetail);
        // 영업이슈/고객지원/품질이슈에 해당하면 주요이슈로
        if (['수주활동', '가격협의', '품질클레임', '샘플요청', '규제·인증'].includes(l.issue_type)) {
          teamActivity[team].majorIssues.push({
            company: acc?.company_name || '?',
            type: l.issue_type,
            content: l.content || '',
          });
        }
      }
      teamActivity[team].contactedAccounts.add(l.account_id);
    });
    // Set을 count로 변환 + 컨택 회사 목록도 보관
    Object.values(teamActivity).forEach(t => {
      t.contactedCount = t.contactedAccounts.size;
      // 회사명 + accountId 목록 (사용자 클릭 → 카드 열기)
      t.contactedList = [...t.contactedAccounts].map(aid => {
        const acc = accounts.find(a => a.id === aid);
        return { accountId: aid, company: acc?.company_name || '?' };
      });
      delete t.contactedAccounts;
      t.majorIssues = t.majorIssues.slice(0, 5);
    });

    // ── 섹션 D: 주요 거래처별 실적 (상위 10사) ──
    const accountMonthMap = {};
    monthOrders.forEach(o => {
      const key = o.account_id || o.customer_name;
      if (!accountMonthMap[key]) accountMonthMap[key] = { name: o.customer_name, thisMonth: 0, lastMonth: 0 };
      accountMonthMap[key].thisMonth += (o.order_amount || 0);
    });
    orders.filter(o => (o.order_date || '').startsWith(prevMonthStr)).forEach(o => {
      const key = o.account_id || o.customer_name;
      if (!accountMonthMap[key]) accountMonthMap[key] = { name: o.customer_name, thisMonth: 0, lastMonth: 0 };
      accountMonthMap[key].lastMonth += (o.order_amount || 0);
    });
    const topAccounts = Object.values(accountMonthMap)
      .filter(a => a.thisMonth > 0)
      .sort((a, b) => b.thisMonth - a.thisMonth)
      .slice(0, 10)
      .map(a => ({
        ...a,
        changeRate: a.lastMonth > 0 ? Math.round(((a.thisMonth - a.lastMonth) / a.lastMonth) * 100) : null,
      }));

    // ── 고객별 당월 실적 (목표 설정된 모든 고객, 실적 0 포함, 달성률 오름차순) ──
    const planByCustomerM = {};
    customerPlans.forEach(p => {
      if (!p.customer_name) return;
      // 버킷 플랜 제외 (실제 고객만)
      const bucketNames = ['해외기타', '직판영업', '국내 신규', '국내 기타'];
      if (bucketNames.includes(p.customer_name.trim())) return;
      const key = p.customer_name.toLowerCase().trim();
      if (!planByCustomerM[key]) planByCustomerM[key] = {
        key, name: p.customer_name, rep: p.sales_rep || '미배정',
        accountId: p.account_id || null,
        monthTarget: 0, ytdTarget: 0,
      };
      planByCustomerM[key].monthTarget += (p.targets?.[selMonthKey] || 0);
      for (let m = 1; m <= selMonth; m++) {
        planByCustomerM[key].ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
      }
    });
    // 실제 주문 조인
    const ytdOrdersForMonth = orders.filter(o => {
      const d = o.order_date || '';
      if (!d.startsWith(String(selYear))) return false;
      const m = parseInt(d.slice(5, 7), 10);
      return m >= 1 && m <= selMonth;
    });
    Object.values(planByCustomerM).forEach(p => {
      // v3.8.1: account_id 매칭도 추가 (customer_name만으로는 누락 발생)
      // - plan.account_id가 있으면 그 account의 모든 수주를 매칭
      // - 또는 customer_name 정확 일치
      const matchOrder = (o) => {
        if (p.accountId && o.account_id === p.accountId) return true;
        return (o.customer_name || '').toLowerCase().trim() === p.key;
      };
      p.monthActual = monthOrders.filter(matchOrder).reduce((s, o) => s + (o.order_amount || 0), 0);
      p.ytdActual = ytdOrdersForMonth.filter(matchOrder).reduce((s, o) => s + (o.order_amount || 0), 0);
      p.monthPct = p.monthTarget > 0 ? Math.round((p.monthActual / p.monthTarget) * 100) : 0;
      p.ytdPct = p.ytdTarget > 0 ? Math.round((p.ytdActual / p.ytdTarget) * 100) : 0;
      p.monthGap = p.monthTarget - p.monthActual;
      p.ytdGap = p.ytdTarget - p.ytdActual;
    });
    // v3.8.1: 목표 0 이지만 actual 있는 plan도 포함 (합계 일치 보장)
    const monthlyByCustomer = Object.values(planByCustomerM)
      .filter(p => p.monthTarget > 0 || p.ytdTarget > 0 || p.ytdActual > 0)
      .sort((a, b) => b.monthPct - a.monthPct);

    // ══════════════════════════════════════════════════════
    // 담당자별 월간 실적 (신 분류 체계) — 사업계획 담당자 + 국내기타/해외기타/국내신규/해외신규
    // ══════════════════════════════════════════════════════
    // v3.9: classifyForRepView가 account_id 매칭 내장 — 직접 사용
    const planByNameForRep = {};
    const planByAccountIdForRep = {};
    customerPlans.forEach(p => {
      if (!p.customer_name) return;
      const bucketNames = ['해외기타', '직판영업', '국내 신규', '국내 기타'];
      if (bucketNames.includes(p.customer_name.trim())) return;
      planByNameForRep[p.customer_name.toLowerCase().trim()] = p;
      if (p.account_id && !planByAccountIdForRep[p.account_id]) {
        planByAccountIdForRep[p.account_id] = p;
      }
    });
    const classifyTxRep = (tx) => {
      const acc = tx.account_id ? accounts.find(a => a.id === tx.account_id)
        : accounts.find(a => (a.company_name || '').toLowerCase().trim() === (tx.customer_name || '').toLowerCase().trim()) || null;
      return classifyForRepView({
        account: acc,
        customerName: tx.customer_name || acc?.company_name,
        planByName: planByNameForRep,
        planByAccountId: planByAccountIdForRep,  // v3.9: 퍼지매칭 결과 활용
        priorSet: priorYearSet,
      });
    };

    const repMapMR = {};
    const initRepKeysMR = new Set();
    customerPlans.forEach(p => {
      if (p.sales_rep && !['해외기타', '직판영업', '국내 신규', '국내 기타'].includes((p.customer_name || '').trim())) {
        initRepKeysMR.add(p.sales_rep);
      }
    });
    (teamMembers || []).forEach(r => initRepKeysMR.add(r));
    ['국내기타', '해외기타', '국내신규', '해외신규'].forEach(k => initRepKeysMR.add(k));
    initRepKeysMR.forEach(k => {
      repMapMR[k] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
    });

    customerPlans.forEach(p => {
      const name = (p.customer_name || '').trim();
      if (['해외기타', '국내 기타', '국내 신규', '직판영업'].includes(name)) {
        let key = null;
        if (name === '해외기타') key = '해외기타';
        else if (name === '국내 기타') key = '국내기타';
        else if (name === '국내 신규') key = '국내신규';
        if (key && repMapMR[key]) {
          repMapMR[key].monthTarget += (p.targets?.[selMonthKey] || 0);
          repMapMR[key].annualTarget += (p.annual_target || 0);
        }
        return;
      }
      const rep = p.sales_rep || '미배정';
      if (!repMapMR[rep]) repMapMR[rep] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
      repMapMR[rep].monthTarget += (p.targets?.[selMonthKey] || 0);
      repMapMR[rep].annualTarget += (p.annual_target || 0);
    });

    monthOrders.forEach(o => {
      const { rep } = classifyTxRep(o);
      if (!rep) return;
      if (!repMapMR[rep]) repMapMR[rep] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
      repMapMR[rep].monthActual += (o.order_amount || 0);
    });
    const ytdMonthOrdersMR = orders.filter(o => {
      const d = o.order_date || '';
      if (!d.startsWith(String(selYear))) return false;
      const m = parseInt(d.slice(5, 7), 10);
      return m >= 1 && m <= selMonth;
    });
    ytdMonthOrdersMR.forEach(o => {
      const { rep } = classifyTxRep(o);
      if (!rep) return;
      if (!repMapMR[rep]) repMapMR[rep] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
      repMapMR[rep].ytdActual += (o.order_amount || 0);
    });

    const repMonthRows = Object.entries(repMapMR)
      .filter(([, v]) => v.monthTarget > 0 || v.monthActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => {
        const pa = a[1].monthTarget > 0 ? a[1].monthActual / a[1].monthTarget : -1;
        const pb = b[1].monthTarget > 0 ? b[1].monthActual / b[1].monthTarget : -1;
        if (pa !== pb) return pb - pa;
        return b[1].monthActual - a[1].monthActual;
      })
      .map(([label, v]) => ({
        label, ...v,
        isBucket: ['국내기타', '해외기타', '국내신규', '해외신규'].includes(label),
        isNew: label.endsWith('신규'),
      }));

    const newCustomerDetails = { 국내신규: [], 해외신규: [] };
    const etcCustomerDetails = { 국내기타: [], 해외기타: [] };
    ytdMonthOrdersMR.forEach(o => {
      const { rep, bucket } = classifyTxRep(o);
      if (bucket !== 'new' && bucket !== 'etc') return;
      const target = bucket === 'new' ? newCustomerDetails : etcCustomerDetails;
      if (!target[rep]) target[rep] = [];
      const existing = target[rep].find(x => x.name === o.customer_name);
      if (existing) { existing.amount += (o.order_amount || 0); existing.orderCount++; }
      else target[rep].push({ name: o.customer_name, amount: o.order_amount || 0, orderCount: 1, accountId: o.account_id || null });
    });

    // ══════════════════════════════════════════════════════
    // v3.17 Phase C5: 품목별 + 대륙별 분석 (당월 + YTD)
    // 7개 대륙: 북미 / 유럽 / 중남미 / 아시아 / 중동 / 아프리카 / CIS / 한국 (국내)
    // ══════════════════════════════════════════════════════
    const productMonthRows = (() => {
      const map = {};
      // 사업계획 product 목표
      const productPlansForMonth = businessPlans.filter(p => p.type === 'product' && p.year === selYear);
      productPlansForMonth.forEach(p => {
        const key = p.product || '기타';
        if (!map[key]) map[key] = { product: key, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[key].annualTarget += (p.annual_target || 0);
        map[key].monthTarget += (p.targets?.[selMonthKey] || 0);
        for (let m = 1; m <= selMonth; m++) {
          map[key].ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
        }
      });
      // 실적 — 당월
      monthOrders.forEach(o => {
        const product = (o.product_category || '').trim() || '기타';
        if (!map[product]) map[product] = { product, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[product].monthActual += (o.order_amount || 0);
      });
      // YTD 실적
      ytdMonthOrdersMR.forEach(o => {
        const product = (o.product_category || '').trim() || '기타';
        if (!map[product]) map[product] = { product, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[product].ytdActual += (o.order_amount || 0);
      });
      return Object.values(map)
        .filter(r => r.monthTarget > 0 || r.annualTarget > 0 || r.monthActual > 0 || r.ytdActual > 0)
        .sort((a, b) => (b.annualTarget || 0) - (a.annualTarget || 0));
    })();

    // 대륙별 — 7개 + 한국(국내)
    const CONTINENT_MAP = {
      '북미': '북미', 'N.America': '북미', 'North America': '북미', 'NA': '북미',
      '유럽': '유럽', 'Europe': '유럽', 'EU': '유럽',
      '중남미': '중남미', 'Latin America': '중남미', 'L.America': '중남미', 'S.America': '중남미', 'LATAM': '중남미',
      '아시아': '아시아', 'Asia': '아시아', 'Oceania': '아시아',
      '중동': '중동', 'Middle East': '중동', 'M.E.': '중동', 'M.E': '중동',
      '아프리카': '아프리카', 'Africa': '아프리카',
      'CIS': 'CIS',
      '한국': '한국', '국내': '한국', 'Korea': '한국', 'Domestic': '한국',
    };
    const continentOrder = ['북미', '유럽', '중남미', '아시아', '중동', '아프리카', 'CIS', '한국'];
    const getContinent = (region) => CONTINENT_MAP[(region || '').trim()] || '기타';

    // ══════════════════════════════════════════════════════
    // v3.17 Phase E: 품목별 미래 예측 (대표이사 요구사항)
    //   각 품목별:
    //     - 현재 (YTD 실적 + 진도)
    //     - 진행 중 영업활동 (FCST + 크로스셀링 + 계약분할 + GAP 회복)
    //     - 미래 예측 시나리오 3가지 (낙관/현실/비관)
    //     - 연말 예상 합계 + 권장 액션 자동 생성
    // ══════════════════════════════════════════════════════
    const productFutureForecast = (() => {
      const productPlansHere = (businessPlans || []).filter(p => p.type === 'product' && p.year === selYear);
      if (productPlansHere.length === 0) return [];

      // 품목별 분석
      const results = productPlansHere.map(pp => {
        const product = pp.product || '기타';
        const annualTarget = pp.annual_target || 0;
        // YTD 목표 (1~selMonth)
        let ytdTarget = 0;
        if (pp.targets) {
          for (let m = 1; m <= selMonth; m++) {
            ytdTarget += (pp.targets[String(m).padStart(2, '0')] || 0);
          }
        }
        // YTD 실적 (orders의 product_category 매칭)
        const ytdActual = (orders || []).reduce((s, o) => {
          if (!o.order_date || !o.order_date.startsWith(String(selYear))) return s;
          const mm = parseInt(o.order_date.slice(5, 7), 10);
          if (mm < 1 || mm > selMonth) return s;
          const cat = (o.product_category || '').toLowerCase();
          const pLower = product.toLowerCase();
          if (cat.includes(pLower) || pLower.includes(cat) || cat === pLower) {
            return s + (o.order_amount || 0);
          }
          return s;
        }, 0);
        // 잔여 목표 (selMonth+1 ~ 12월)
        let remainingTarget = 0;
        if (pp.targets) {
          for (let m = selMonth + 1; m <= 12; m++) {
            remainingTarget += (pp.targets[String(m).padStart(2, '0')] || 0);
          }
        }
        // 진행 중 영업활동 (선택월 이후만)
        // ① FCST
        let fcstFuture = 0;
        (forecasts || []).forEach(f => {
          if (f.year !== selYear) return;
          const fm = f.order_month?.length === 7 ? parseInt(f.order_month.slice(5, 7), 10) : parseInt(f.order_month || 0, 10);
          if (fm <= selMonth) return;
          const cat = (f.product_category || '').toLowerCase();
          if (cat && (cat.includes(product.toLowerCase()) || product.toLowerCase().includes(cat))) {
            fcstFuture += (f.forecast_amount || f.amount || 0);
          } else if (!cat) {
            // category 없으면 전 품목 분배 시뮬레이션 — 무시
          }
        });
        // ② 크로스셀링 (gap.opportunities + cross_selling 탭) — v3.28: cross_selling 탭 누락 수정
        let crossExpected = 0, crossWeighted = 0;
        (accounts || []).forEach(a => {
          // (a) GAP 분석 탭의 기회 파이프라인 (account.gap.opportunities[])
          const opps = a.gap?.opportunities || [];
          opps.forEach(o => {
            if (!o.expected_date) return;
            const oMonth = parseInt(o.expected_date.slice(5, 7), 10);
            const oYear = parseInt(o.expected_date.slice(0, 4), 10);
            if (oYear !== selYear || oMonth <= selMonth) return;
            const oProd = (o.product || '').toLowerCase();
            if (!oProd || !(oProd.includes(product.toLowerCase()) || product.toLowerCase().includes(oProd))) return;
            const amt = parseFloat(o.amount) || 0;
            const prob = parseFloat(o.probability) || 50;
            crossExpected += amt;
            crossWeighted += amt * (prob / 100);
          });
          // (b) v3.28: 크로스셀링 탭 (account.cross_selling[]) — ERBE 등 영업이 직접 입력한 기회
          const csItems = a.cross_selling || [];
          csItems.forEach(c => {
            if (c.status === '수주완료' || c.status === 'closed' || c.status === 'won' || c.status === '중단') return;
            const expDate = c.expected_date || c.target_date || '';
            if (!expDate) return;
            const cMonth = parseInt(expDate.slice(5, 7), 10);
            const cYear = parseInt(expDate.slice(0, 4), 10);
            if (cYear !== selYear || cMonth <= selMonth) return;
            const cProd = (c.product || c.product_category || c.product_name || '').toLowerCase();
            if (!cProd || !(cProd.includes(product.toLowerCase()) || product.toLowerCase().includes(cProd))) return;
            const amt = parseFloat(c.expected_amount || c.amount) || 0;
            const prob = parseFloat(c.probability) || 50;
            crossExpected += amt;
            crossWeighted += amt * (prob / 100);
          });
        });
        // ③ 계약 분할
        let contractFuture = 0;
        (contracts || []).forEach(c => {
          if (!c.delivery_schedule) return;
          const cProd = (c.product_category || '').toLowerCase();
          if (!cProd || !(cProd.includes(product.toLowerCase()) || product.toLowerCase().includes(cProd))) return;
          c.delivery_schedule.forEach(d => {
            if (!d.date) return;
            const dYear = parseInt(d.date.slice(0, 4), 10);
            const dMonth = parseInt(d.date.slice(5, 7), 10);
            if (dYear !== selYear || dMonth <= selMonth) return;
            contractFuture += (c.unit_price || 0) * (parseInt(d.qty) || 0);
          });
        });
        // ④ GAP 회복 계획
        let recoveryFuture = 0;
        (activityLogs || []).forEach(l => {
          if (!l.recovery_plan_date) return;
          const lYear = parseInt(l.recovery_plan_date.slice(0, 4), 10);
          const lMonth = parseInt(l.recovery_plan_date.slice(5, 7), 10);
          if (lYear !== selYear || lMonth <= selMonth) return;
          if (l.status === 'Closed') return;
          // 품목 매칭 (있을 경우)
          const lProd = (l.product_category || '').toLowerCase();
          if (lProd && !(lProd.includes(product.toLowerCase()) || product.toLowerCase().includes(lProd))) return;
          recoveryFuture += parseFloat(l.recovery_plan_amount) || 0;
        });

        // 시나리오 — v3.29: 남은 사업계획 50%를 기본 바닥으로 포함
        //   예측 = YTD실적 + 남은 사업계획×50% + 영업활동
        //   (활동 미입력 품목이 전부 '위험'으로 뜨던 문제 해결)
        const planBase = remainingTarget * 0.5;
        const optimistic = ytdActual + planBase + fcstFuture + crossExpected + contractFuture + recoveryFuture;
        const realistic = ytdActual + planBase + (fcstFuture * 0.8) + crossWeighted + (contractFuture * 0.9) + (recoveryFuture * 0.7);
        const pessimistic = ytdActual + planBase + (fcstFuture * 0.5);

        const ytdPct = ytdTarget > 0 ? Math.round((ytdActual / ytdTarget) * 100) : 0;
        const optimisticPct = annualTarget > 0 ? Math.round((optimistic / annualTarget) * 100) : 0;
        const realisticPct = annualTarget > 0 ? Math.round((realistic / annualTarget) * 100) : 0;
        const pessimisticPct = annualTarget > 0 ? Math.round((pessimistic / annualTarget) * 100) : 0;

        // 권장 액션 자동 생성
        const actions = [];
        if (annualTarget > 0) {
          const remainingShortfall = annualTarget - realistic;
          if (realisticPct < 100 && remainingShortfall > 0) {
            actions.push(`현실 시나리오로는 연말까지 ${fmtKRW(remainingShortfall)} 부족 → 신규 영업 또는 기존 고객 확대 필요`);
          }
          if (fcstFuture < remainingTarget * 0.5) {
            actions.push(`잔여 목표 대비 FCST가 50% 미만 — 담당자에게 FCST 입력 강화 요청`);
          }
          if (crossExpected === 0) {
            actions.push(`크로스셀링 진행 건수 0 — 신규 기회 발굴 필요`);
          }
          if (optimisticPct < 100) {
            actions.push(`낙관 시나리오로도 연간 목표 미달 — 사업 계획 재검토 또는 신규 전략 수립 필요`);
          }
        }

        return {
          product, annualTarget, ytdTarget, ytdActual, ytdPct,
          remainingTarget,
          activeSources: {
            fcstFuture, crossExpected, crossWeighted, contractFuture, recoveryFuture,
          },
          scenarios: {
            optimistic, realistic, pessimistic,
            optimisticPct, realisticPct, pessimisticPct,
          },
          actions,
        };
      });

      return results.sort((a, b) => (b.annualTarget || 0) - (a.annualTarget || 0));
    })();

    const continentMonthRows = (() => {
      const map = {};
      continentOrder.forEach(c => { map[c] = { continent: c, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 }; });
      // 사업계획 region
      customerPlans.forEach(p => {
        const cont = getContinent(p.region || '');
        if (!map[cont]) map[cont] = { continent: cont, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[cont].annualTarget += (p.annual_target || 0);
        map[cont].monthTarget += (p.targets?.[selMonthKey] || 0);
        for (let m = 1; m <= selMonth; m++) {
          map[cont].ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
        }
      });
      // 실적 — order의 region 또는 plan region 우선
      monthOrders.forEach(o => {
        const plan = findPlanForOrder(o);
        const cont = getContinent(plan?.region || o.region || '');
        if (!map[cont]) map[cont] = { continent: cont, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[cont].monthActual += (o.order_amount || 0);
      });
      ytdMonthOrdersMR.forEach(o => {
        const plan = findPlanForOrder(o);
        const cont = getContinent(plan?.region || o.region || '');
        if (!map[cont]) map[cont] = { continent: cont, monthTarget: 0, ytdTarget: 0, annualTarget: 0, monthActual: 0, ytdActual: 0 };
        map[cont].ytdActual += (o.order_amount || 0);
      });
      return Object.values(map)
        .filter(r => r.monthTarget > 0 || r.annualTarget > 0 || r.monthActual > 0 || r.ytdActual > 0);
    })();
    Object.keys(newCustomerDetails).forEach(k => newCustomerDetails[k].sort((a, b) => b.amount - a.amount));
    Object.keys(etcCustomerDetails).forEach(k => etcCustomerDetails[k].sort((a, b) => b.amount - a.amount));

    // ══════════════════════════════════════════════════════
    // GAP 심층 분석 — 미달/초과 고객 상위 N사 + 고객카드 전체 맥락 통합
    // ══════════════════════════════════════════════════════
    const gapDeepAnalysis = (() => {
      // YTD 기준 목표 있는 고객만
      const candidates = Object.values(planByCustomerM).filter(p => p.ytdTarget > 0);
      if (candidates.length === 0) return { shortfall: [], surplus: [] };

      const buildContext = (p) => {
        const account = accounts.find(a => a.id === p.accountId) ||
          accounts.find(a => (a.company_name || '').toLowerCase().trim() === p.key);

        // FCST Catch-up: 고객의 향후 FCST 합계
        // v3.17.4: 6개 데이터 소스 모두 통합 (Erbe 사례 근본 해소)
        //   ① forecasts — FCST 탭
        //   ② account.gap.opportunities — GAP 분석 탭 기회 파이프라인
        //   ③ account.cross_selling — 크로스셀링 탭
        //   ④ contracts.delivery_schedule — 가격·계약 탭 분할 발주
        //   ⑤ activityLogs.recovery_plan — Activity Log 회복 계획
        //   ⑥ businessPlans monthly targets — 차월 이후
        // 사용자가 어느 탭에 입력하든 모두 GAP 회복 계산에 반영됨
        const acctForecasts = (forecasts || []).filter(f =>
          (f.account_id === account?.id || (f.customer_name || '').toLowerCase().trim() === p.key)
          && f.year === selYear
        );
        let fcstFutureTotal = 0;
        let fcstLastMonth = null;
        const futureSources = []; // 추적용: 어디서 얼마 가져왔는지

        // ① FCST 탭
        acctForecasts.forEach(f => {
          if (!f.order_month) return;
          const mNum = f.order_month.length === 7
            ? parseInt(f.order_month.slice(5, 7), 10)
            : parseInt(f.order_month, 10);
          if (mNum > selMonth && mNum <= 12) {
            const amt = (f.forecast_amount || f.amount || 0);
            fcstFutureTotal += amt;
            if (!fcstLastMonth || mNum > fcstLastMonth) fcstLastMonth = mNum;
            if (amt > 0) futureSources.push({ source: 'FCST', month: mNum, amount: amt });
          }
        });

        // ② GAP 기회 파이프라인 (account.gap.opportunities)
        const gapOpps = account?.gap?.opportunities || [];
        gapOpps.forEach(o => {
          if (!o.expected_date) return;
          const expY = parseInt(o.expected_date.slice(0, 4), 10);
          const expM = parseInt(o.expected_date.slice(5, 7), 10);
          if (expY !== selYear || expM <= selMonth) return;
          const amt = parseFloat(o.amount) || 0;
          const prob = parseFloat(o.probability) || 50;
          const weighted = amt * (prob / 100);
          fcstFutureTotal += weighted;
          if (!fcstLastMonth || expM > fcstLastMonth) fcstLastMonth = expM;
          if (weighted > 0) futureSources.push({ source: 'GAP 기회', month: expM, amount: weighted, probability: prob });
        });

        // ③ 크로스셀링 탭 (account.cross_selling)
        const csList = account?.cross_selling || [];
        csList.forEach(cs => {
          if (cs.status === '수주완료' || cs.status === 'closed' || cs.status === '중단' || cs.status === 'lost') return;
          const expDate = cs.expected_date || cs.target_date || '';
          if (!expDate) return;
          const expY = parseInt(expDate.slice(0, 4), 10);
          const expM = parseInt(expDate.slice(5, 7), 10);
          if (expY !== selYear || expM <= selMonth) return;
          const amt = parseFloat(cs.expected_amount || cs.amount) || 0;
          const prob = parseFloat(cs.probability) || 50;
          const weighted = amt * (prob / 100);
          fcstFutureTotal += weighted;
          if (!fcstLastMonth || expM > fcstLastMonth) fcstLastMonth = expM;
          if (weighted > 0) futureSources.push({ source: '크로스셀링', month: expM, amount: weighted, probability: prob });
        });

        // ④ 계약 분할 발주 (contracts.delivery_schedule)
        const acctContracts = (contracts || []).filter(c => c.account_id === account?.id);
        acctContracts.forEach(c => {
          (c.delivery_schedule || []).forEach(d => {
            if (!d.date) return;
            const dY = parseInt(d.date.slice(0, 4), 10);
            const dM = parseInt(d.date.slice(5, 7), 10);
            if (dY !== selYear || dM <= selMonth) return;
            const amt = (c.unit_price || 0) * (parseInt(d.qty) || 0);
            if (amt <= 0) return;
            // 계약 분할 신뢰도 90%
            const weighted = amt * 0.9;
            fcstFutureTotal += weighted;
            if (!fcstLastMonth || dM > fcstLastMonth) fcstLastMonth = dM;
            futureSources.push({ source: '계약 분할', month: dM, amount: weighted });
          });
        });

        // ⑤ Activity Log recovery_plan
        const recoveryLogs = (activityLogs || []).filter(l =>
          l.account_id === account?.id &&
          l.recovery_plan_date &&
          l.status !== 'Closed'
        );
        recoveryLogs.forEach(l => {
          const rY = parseInt(l.recovery_plan_date.slice(0, 4), 10);
          const rM = parseInt(l.recovery_plan_date.slice(5, 7), 10);
          if (rY !== selYear || rM <= selMonth) return;
          const amt = parseFloat(l.recovery_plan_amount) || 0;
          if (amt <= 0) return;
          // 회복 계획 신뢰도 70%
          const weighted = amt * 0.7;
          fcstFutureTotal += weighted;
          if (!fcstLastMonth || rM > fcstLastMonth) fcstLastMonth = rM;
          futureSources.push({ source: 'GAP 회복', month: rM, amount: weighted });
        });
        // (⑥ businessPlans monthly targets는 catch-up에 직접 미포함 — 이미 ytdTarget에 반영)

        // Gap catch-up 여부 판단
        let catchUpComment = null;
        if (p.ytdGap > 0 && fcstFutureTotal > 0) {
          const projected = p.ytdActual + fcstFutureTotal;
          const annualGoal = account ? customerPlans
            .filter(cp => cp.account_id === account.id || (cp.customer_name || '').toLowerCase().trim() === p.key)
            .reduce((s, cp) => s + (cp.annual_target || 0), 0) : 0;
          if (fcstFutureTotal >= p.ytdGap) {
            catchUpComment = {
              type: 'full', month: fcstLastMonth,
              text: `${fcstLastMonth}월 FCST 반영 시 YTD Gap ${fmtKRW(p.ytdGap)} 전액 회복 예상`,
            };
          } else if (annualGoal > 0) {
            const projectedRate = Math.round((projected / annualGoal) * 100);
            catchUpComment = {
              type: 'partial', projectedRate,
              text: `FCST 반영 시 연간 달성률 ${projectedRate}% 예상 (Gap 일부 회복)`,
            };
          }
        }

        // Activity Log 최근 3개월 GAP 관련 이슈
        const threeMonthsAgo = new Date(selYear, selMonth - 3, 1).toISOString().slice(0, 10);
        const gapIssueTypes = ['수주활동', '가격협의', '입찰', '품질클레임', '샘플요청', '계약갱신'];
        const recentIssues = (activityLogs || [])
          .filter(l => l.account_id === account?.id && (l.date || '') >= threeMonthsAgo && gapIssueTypes.includes(l.issue_type))
          .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
          .slice(0, 5);

        // 계약 만료 임박
        const expiringContracts = (contracts || [])
          .filter(c => c.account_id === account?.id && c.contract_expiry)
          .map(c => {
            const daysLeft = Math.ceil((new Date(c.contract_expiry) - new Date()) / 86400000);
            return { ...c, daysLeft };
          })
          .filter(c => c.daysLeft > 0 && c.daysLeft <= 90);

        // 수주 트렌드 (전년 동기 대비)
        const prevYearYtd = (orders || []).filter(o => {
          const d = o.order_date || '';
          if (!d.startsWith(String(selYear - 1))) return false;
          const m = parseInt(d.slice(5, 7), 10);
          if (m < 1 || m > selMonth) return false;
          return o.account_id === account?.id || (o.customer_name || '').toLowerCase().trim() === p.key;
        }).reduce((s, o) => s + (o.order_amount || 0), 0);
        const yoyGrowth = prevYearYtd > 0
          ? Math.round(((p.ytdActual - prevYearYtd) / prevYearYtd) * 100)
          : null;

        // Cross-selling 진행 기회
        const csOpportunities = (account?.cross_selling || []).filter(cs => cs.status !== '중단' && cs.status !== '수주완료');

        const gap = account?.gap_analysis || {};

        return {
          ...p,
          account,
          gap,
          catchUpComment,
          recentIssues,
          expiringContracts,
          prevYearYtd,
          yoyGrowth,
          csOpportunities,
          fcstFutureTotal,
          // v3.17.4: 6개 소스별 분해 (추적용)
          futureSources,
        };
      };

      // v3.7: 전체 미달/초과 합계 + 상위 N (상세) 분리
      // 이전: Top10/Top5만 반환하여 합계가 misleading하게 사용됨
      const allShortfallCandidates = candidates
        .filter(p => p.ytdPct < 90 && p.ytdGap > 0)
        .sort((a, b) => b.ytdGap - a.ytdGap);
      const allSurplusCandidates = candidates
        .filter(p => p.ytdPct > 110 && p.ytdGap < 0)
        .sort((a, b) => a.ytdGap - b.ytdGap);

      // 전체 합계 (요약 박스 / Executive Summary에서 사용)
      const allShortfallSum = allShortfallCandidates.reduce((s, p) => s + (p.ytdGap || 0), 0);
      const allSurplusSum = allShortfallCandidates.length > 0
        ? allSurplusCandidates.reduce((s, p) => s + Math.abs(p.ytdGap || 0), 0)
        : 0;

      // 정상(90~110%) 카운트
      const normalCount = candidates.filter(p => p.ytdTarget > 0 && p.ytdPct >= 90 && p.ytdPct <= 110).length;

      // 상세 분석용: Top 10 미달 + Top 5 초과 (buildContext 적용 — 무거운 연산)
      const shortfall = allShortfallCandidates.slice(0, 10).map(buildContext);
      const surplus = allSurplusCandidates.slice(0, 5).map(buildContext);

      return {
        shortfall,            // Top 10 (상세 표시용)
        surplus,              // Top 5 (상세 표시용)
        allShortfall: allShortfallCandidates,  // 전체 미달 리스트 (raw)
        allSurplus: allSurplusCandidates,      // 전체 초과 리스트 (raw)
        allShortfallCount: allShortfallCandidates.length,
        allSurplusCount: allSurplusCandidates.length,
        allShortfallSum,      // 전체 미달 합계
        allSurplusSum,        // 전체 초과 합계
        normalCount,          // 정상(90~110%) 카운트
      };
    })();

    // ── 섹션 E: 재구매/계약 만료 임박 ──
    const now = new Date();
    const nextMonthDate = new Date(selYear, selMonth, 0); // 선택월 말일
    nextMonthDate.setDate(nextMonthDate.getDate() + 30);
    const reorderSoon = alarms
      .filter(a => a.type === 'reorder')
      .slice(0, 10);
    const contractExpiringSoon = [];
    contracts.forEach(c => {
      if (!c.contract_expiry) return;
      const daysLeft = Math.ceil((new Date(c.contract_expiry) - now) / 86400000);
      if (daysLeft <= 60 && daysLeft > 0) {
        const acc = accounts.find(a => a.id === c.account_id);
        contractExpiringSoon.push({
          company: acc?.company_name || '?',
          product: c.product_category,
          expiry: c.contract_expiry,
          daysLeft,
        });
      }
    });
    contractExpiringSoon.sort((a, b) => a.daysLeft - b.daysLeft);

    // ── KPI 계산: 당월 + YTD ──
    // YTD = 1월~선택월까지 누적
    const ytdOrderActual = monthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.actual, 0);
    const ytdOrderTarget = monthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.target, 0);
    const ytdOrderPrevYear = monthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.prevYearActual, 0);

    const ytdSalesActual = salesMonthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.actual, 0);
    const ytdSalesTarget = salesMonthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.target, 0);
    const ytdSalesPrevYear = salesMonthlyTrend
      .filter(t => t.month <= selMonth)
      .reduce((s, t) => s + t.prevYearActual, 0);

    const monthOrderActual = monthlyTrend.find(t => t.month === selMonth)?.actual || 0;
    const monthOrderTarget = monthlyTrend.find(t => t.month === selMonth)?.target || 0;
    const monthOrderPrevYear = monthlyTrend.find(t => t.month === selMonth)?.prevYearActual || 0;

    const monthSalesActual = salesMonthlyTrend.find(t => t.month === selMonth)?.actual || 0;
    const monthSalesTarget = salesMonthlyTrend.find(t => t.month === selMonth)?.target || 0;
    const monthSalesPrevYear = salesMonthlyTrend.find(t => t.month === selMonth)?.prevYearActual || 0;

    const kpi = {
      order: {
        mtdActual: monthOrderActual, mtdTarget: monthOrderTarget, mtdPrevYear: monthOrderPrevYear,
        mtdPct: monthOrderTarget > 0 ? Math.round((monthOrderActual / monthOrderTarget) * 100) : 0,
        mtdYoyPct: monthOrderPrevYear > 0 ? Math.round((monthOrderActual / monthOrderPrevYear) * 100) : 0,
        ytdActual: ytdOrderActual, ytdTarget: ytdOrderTarget, ytdPrevYear: ytdOrderPrevYear,
        ytdPct: ytdOrderTarget > 0 ? Math.round((ytdOrderActual / ytdOrderTarget) * 100) : 0,
        ytdYoyPct: ytdOrderPrevYear > 0 ? Math.round((ytdOrderActual / ytdOrderPrevYear) * 100) : 0,
      },
      sales: {
        mtdActual: monthSalesActual, mtdTarget: monthSalesTarget, mtdPrevYear: monthSalesPrevYear,
        mtdPct: monthSalesTarget > 0 ? Math.round((monthSalesActual / monthSalesTarget) * 100) : 0,
        mtdYoyPct: monthSalesPrevYear > 0 ? Math.round((monthSalesActual / monthSalesPrevYear) * 100) : 0,
        ytdActual: ytdSalesActual, ytdTarget: ytdSalesTarget, ytdPrevYear: ytdSalesPrevYear,
        ytdPct: ytdSalesTarget > 0 ? Math.round((ytdSalesActual / ytdSalesTarget) * 100) : 0,
        ytdYoyPct: ytdSalesPrevYear > 0 ? Math.round((ytdSalesActual / ytdSalesPrevYear) * 100) : 0,
      },
    };

    // ══════════════════════════════════════════════════════
    // Phase B v3.2 — 차월 수주 파이프라인 (신뢰도 가중)
    // v3.19: 6 source 통합 (reorderSoon + cross_selling + gap.opportunities
    //                       + delivery_schedule + recovery_plan)
    //   ERBE 등 크로스셀링 탭 업데이트가 즉시 차월 파이프라인에 반영됨
    //   threeMonthForecast(3개월 예측)와 동일한 source 사용
    // ══════════════════════════════════════════════════════
    const monthlyPipeline = (() => {
      // 신뢰도: FCST 80% / 사업계획 60% / 트렌드 40% /
      //         크로스셀링 50%(확률가중 별도) / 계약분할 90% / 회복계획 70%
      const CONFIDENCE = { fcst: 80, plan: 60, trend: 40, cross: 50, gap: 50, contract: 90, recovery: 70 };

      // 차월(다음 달) YYYY-MM 키
      const nextMonth = selMonth === 12 ? 1 : selMonth + 1;
      const nextYear = selMonth === 12 ? selYear + 1 : selYear;
      const nextYM = `${nextYear}-${String(nextMonth).padStart(2, '0')}`;

      // ── ① reorderSoon 기반 항목 (기존: fcst/plan/trend) ──
      const enriched = reorderSoon.map(a => {
        const acc = a.account || {};
        const src = a.source || 'other';
        let amount = 0;

        if (src === 'fcst') {
          const acctForecasts = (forecasts || []).filter(f => f.account_id === acc.id && f.year === selYear);
          const future = acctForecasts.filter(f => {
            if (!f.order_month) return false;
            const m = f.order_month.length === 7 ? parseInt(f.order_month.slice(5, 7), 10) : parseInt(f.order_month, 10);
            return m > selMonth;
          });
          if (future.length > 0) {
            amount = future.reduce((s, f) => s + (f.amount || 0), 0);
          }
        }

        if (src === 'plan') {
          if (nextMonth <= 12 || selMonth === 12) {
            const nextKey = String(nextMonth).padStart(2, '0');
            const planForAcc = customerPlans.filter(p => p.account_id === acc.id);
            amount = planForAcc.reduce((s, p) => s + (p.targets?.[nextKey] || 0), 0);
          }
        }

        if (src === 'trend') {
          const acctOrders = orders.filter(o => o.account_id === acc.id && o.order_date);
          if (acctOrders.length > 0) {
            const sum = acctOrders.reduce((s, o) => s + (o.order_amount || 0), 0);
            amount = Math.round(sum / acctOrders.length);
          }
        }

        const confidence = CONFIDENCE[src] || 30;
        const weighted = Math.round(amount * confidence / 100);
        return { ...a, source: src, amount, confidence, weighted };
      });

      // ── ② v3.19: 크로스셀링 탭 (account.cross_selling[]) 차월 예상 항목 ──
      //   ERBE 등 영업이 크로스셀링 탭에 입력한 데이터가 자동 반영
      (accounts || []).forEach(a => {
        const items = a.cross_selling || [];
        items.forEach(c => {
          if (c.status === '수주완료' || c.status === 'closed' || c.status === 'won' || c.status === '중단') return;
          const expDate = c.expected_date || c.target_date || '';
          if (!expDate || expDate.slice(0, 7) !== nextYM) return;
          const amount = parseFloat(c.expected_amount || c.amount) || 0;
          if (amount <= 0) return;
          const prob = parseFloat(c.probability) || 50;
          const weighted = Math.round(amount * prob / 100);
          enriched.push({
            account: a,
            accountId: a.id,
            customer: a.company_name,
            rep: a.sales_rep || '',
            source: 'cross',
            msg: `🤝 크로스셀링 [${c.product || c.product_category || c.product_name || '미지정'}] 예상월(${nextYM}) · 확률 ${prob}%`,
            amount,
            confidence: prob,
            weighted,
            expectedDate: expDate,
          });
        });
      });

      // ── ③ v3.19: GAP 분석 탭의 기회 파이프라인 (account.gap.opportunities[]) 차월 항목 ──
      (accounts || []).forEach(a => {
        const opps = a.gap?.opportunities || [];
        opps.forEach(o => {
          if (!o.expected_date) return;
          if (o.expected_date.slice(0, 7) !== nextYM) return;
          const amount = parseFloat(o.amount) || 0;
          if (amount <= 0) return;
          const prob = parseFloat(o.probability) || 50;
          const weighted = Math.round(amount * prob / 100);
          enriched.push({
            account: a,
            accountId: a.id,
            customer: a.company_name,
            rep: a.sales_rep || '',
            source: 'gap',
            msg: `📉 GAP 기회 [${o.product || o.description || '기회'}] 예상월(${nextYM}) · 확률 ${prob}%`,
            amount,
            confidence: prob,
            weighted,
            expectedDate: o.expected_date,
          });
        });
      });

      // ── ④ v3.19: 계약 분할 발주 (price_contracts.delivery_schedule[]) 차월 항목 ──
      (contracts || []).forEach(c => {
        (c.delivery_schedule || []).forEach(d => {
          if (!d.date) return;
          if (d.date.slice(0, 7) !== nextYM) return;
          const unitPrice = c.unit_price || 0;
          const qty = parseInt(d.qty) || 0;
          const amount = unitPrice * qty;
          if (amount <= 0) return;
          const acc = (accounts || []).find(a => a.id === c.account_id);
          const weighted = Math.round(amount * CONFIDENCE.contract / 100);
          enriched.push({
            account: acc || { id: c.account_id, company_name: c.customer_name || '' },
            accountId: c.account_id,
            customer: acc?.company_name || c.customer_name || '',
            rep: acc?.sales_rep || '',
            source: 'contract',
            msg: `📑 계약분할 [${c.product || c.product_name || ''}] 예정일(${d.date}) · 수량 ${qty}`,
            amount,
            confidence: CONFIDENCE.contract,
            weighted,
            expectedDate: d.date,
          });
        });
      });

      // ── ⑤ v3.19: GAP 회복 계획 (activity_logs.recovery_plan_date 차월) ──
      (activityLogs || []).forEach(l => {
        if (!l.recovery_plan_date) return;
        if (l.recovery_plan_date.slice(0, 7) !== nextYM) return;
        if (l.status === 'Closed') return;
        const amount = parseFloat(l.recovery_plan_amount) || 0;
        if (amount <= 0) return;
        const acc = (accounts || []).find(a => a.id === l.account_id);
        const weighted = Math.round(amount * CONFIDENCE.recovery / 100);
        enriched.push({
          account: acc || { id: l.account_id, company_name: l.customer_name || '' },
          accountId: l.account_id,
          customer: acc?.company_name || l.customer_name || '',
          rep: acc?.sales_rep || l.sales_rep || '',
          source: 'recovery',
          msg: `🛟 회복계획 [${(l.recovery_plan_note || l.content || '').slice(0, 30)}] 예정일(${l.recovery_plan_date})`,
          amount,
          confidence: CONFIDENCE.recovery,
          weighted,
          expectedDate: l.recovery_plan_date,
        });
      });

      // 우선순위: 가중금액 높은 순
      enriched.sort((a, b) => b.weighted - a.weighted);

      // P1 (상위 금액 50%), P2, P3
      const total = enriched.reduce((s, x) => s + x.weighted, 0);
      let cumulative = 0;
      enriched.forEach(item => {
        cumulative += item.weighted;
        if (total > 0 && cumulative <= total * 0.5) item.priority = 'P1';
        else if (total > 0 && cumulative <= total * 0.8) item.priority = 'P2';
        else item.priority = 'P3';
      });

      const totalExpected = enriched.reduce((s, x) => s + x.amount, 0);
      const totalWeighted = enriched.reduce((s, x) => s + x.weighted, 0);

      // source별 집계 (UI 표시용)
      const bySource = {};
      enriched.forEach(it => {
        const k = it.source || 'other';
        if (!bySource[k]) bySource[k] = { count: 0, amount: 0, weighted: 0 };
        bySource[k].count++;
        bySource[k].amount += it.amount || 0;
        bySource[k].weighted += it.weighted || 0;
      });

      return { items: enriched, totalExpected, totalWeighted, bySource, nextYM };
    })();

    // ══════════════════════════════════════════════════════
    // v3.17 Phase C1: 3개월 수주 예측 (차월 / +2개월 / +3개월)
    //   영업이 3개월 선행 활동하는 만큼 3개월치 예측을 산출
    //   각 월별로 데이터 소스 통합:
    //     - 사업계획 월 target × 60% (신뢰도)
    //     - FCST forecasts.amount × 80%
    //     - 크로스셀링 expected_amount × 50% (확률 가중 별도)
    //     - 계약 분할 delivery_schedule × 90%
    //     - GAP 회복 계획 (Activity Log recovery_plan_amount) × 70%
    // ══════════════════════════════════════════════════════
    const threeMonthForecast = (() => {
      const months = [];
      for (let i = 1; i <= 3; i++) {
        let y = selYear, m = selMonth + i;
        if (m > 12) { y += 1; m -= 12; }
        const monthKey = String(m).padStart(2, '0');
        const yearMonth = `${y}-${monthKey}`;

        // ① 사업계획 — 그 월의 target 합산 (신뢰도 60%)
        const planSum = customerPlans.reduce((s, p) => {
          return s + (p.year === y ? (p.targets?.[monthKey] || 0) : 0);
        }, 0);

        // ② FCST — order_month가 그 월인 forecasts (신뢰도 80%)
        const fcstSum = (forecasts || []).reduce((s, f) => {
          if (f.year !== y) return s;
          const fm = f.order_month?.length === 7 ? f.order_month.slice(5, 7) : String(f.order_month || '').padStart(2, '0');
          if (fm !== monthKey) return s;
          return s + (f.forecast_amount || f.amount || 0);
        }, 0);

        // ③ 크로스셀링 — v3.17.4: 두 데이터 소스 모두 사용 (Erbe 사례 근본 해소)
        //    (a) account.gap.opportunities — GAP 분석 탭에서 입력
        //    (b) account.cross_selling[] — 크로스셀링 탭에서 입력
        // 사용자가 어느 탭에 입력하든 모두 반영됨
        let crossSum = 0;
        let crossProbWeighted = 0;
        (accounts || []).forEach(a => {
          // (a) GAP 기회 파이프라인
          const opps = a.gap?.opportunities || [];
          opps.forEach(o => {
            if (!o.expected_date) return;
            if (o.expected_date.slice(0, 7) !== yearMonth) return;
            const amt = parseFloat(o.amount) || 0;
            const prob = parseFloat(o.probability) || 50;
            crossSum += amt;
            crossProbWeighted += amt * (prob / 100);
          });
          // (b) 크로스셀링 탭
          const crossItems = a.cross_selling || [];
          crossItems.forEach(c => {
            // 진행상태 필터 — 수주완료 제외 (이미 완료된 건은 미래 예측에서 제외)
            if (c.status === '수주완료' || c.status === 'closed' || c.status === 'won') return;
            // 예상 일자 — c.expected_date 또는 c.target_date
            const expDate = c.expected_date || c.target_date || '';
            if (!expDate || expDate.slice(0, 7) !== yearMonth) return;
            const amt = parseFloat(c.expected_amount || c.amount) || 0;
            const prob = parseFloat(c.probability) || 50;
            crossSum += amt;
            crossProbWeighted += amt * (prob / 100);
          });
        });

        // ④ 계약 분할 스케줄 (contracts.delivery_schedule) 중 그 월
        let contractSum = 0;
        (contracts || []).forEach(c => {
          (c.delivery_schedule || []).forEach(d => {
            if (!d.date) return;
            if (d.date.slice(0, 7) !== yearMonth) return;
            const unitPrice = c.unit_price || 0;
            const qty = parseInt(d.qty) || 0;
            // 통화는 일단 무시 (KRW 가정 — 다른 통화면 환산 필요)
            contractSum += unitPrice * qty;
          });
        });

        // ⑤ GAP 회복 계획 — activity_logs.recovery_plan_date가 그 월
        let recoverySum = 0;
        (activityLogs || []).forEach(l => {
          if (!l.recovery_plan_date) return;
          if (l.recovery_plan_date.slice(0, 7) !== yearMonth) return;
          if (l.status === 'Closed') return;
          recoverySum += parseFloat(l.recovery_plan_amount) || 0;
        });

        // 가중 합계 (신뢰도 적용)
        const CONFIDENCE = { plan: 0.6, fcst: 0.8, cross: 0.5, contract: 0.9, recovery: 0.7 };
        const sources = [
          { name: 'plan', label: '사업계획', amount: planSum, weighted: Math.round(planSum * CONFIDENCE.plan), confidence: 60 },
          { name: 'fcst', label: 'FCST', amount: fcstSum, weighted: Math.round(fcstSum * CONFIDENCE.fcst), confidence: 80 },
          { name: 'cross', label: '크로스셀링(확률가중)', amount: crossSum, weighted: Math.round(crossProbWeighted), confidence: 50 },
          { name: 'contract', label: '계약 분할', amount: contractSum, weighted: Math.round(contractSum * CONFIDENCE.contract), confidence: 90 },
          { name: 'recovery', label: 'GAP 회복계획', amount: recoverySum, weighted: Math.round(recoverySum * CONFIDENCE.recovery), confidence: 70 },
        ];
        const totalExpected = sources.reduce((s, x) => s + x.amount, 0);
        const totalWeighted = sources.reduce((s, x) => s + x.weighted, 0);

        // 그 월의 사업계획 target도 별도 보관 (목표 대비 비교)
        const monthTarget = planSum;

        months.push({
          yearMonth, year: y, month: m, monthKey,
          monthLabel: `${m}월`,
          sources, totalExpected, totalWeighted, monthTarget,
          gapToTarget: monthTarget - totalWeighted,
        });
      }
      return months;
    })();

    // ══════════════════════════════════════════════════════
    // v3.7: GAP 요약 — 전체 합계 기준으로 수정 (Top10/5는 상세 표시용)
    // 이전 버그: Top10 + Top5 부분합을 "Net Gap"으로 misleading 표시
    // 수정: 전체 미달/초과 합계 사용 + Top N은 별도 표시
    // ══════════════════════════════════════════════════════
    const gapSummary = (() => {
      const allShort = gapDeepAnalysis.allShortfall || [];
      const allSurplus = gapDeepAnalysis.allSurplus || [];

      // 전체 합계 (사실)
      const totalShortGap = gapDeepAnalysis.allShortfallSum || 0;
      const totalSurplusGap = gapDeepAnalysis.allSurplusSum || 0;
      const netGap = totalShortGap - totalSurplusGap;

      // 표시용 Top N (상세 분석)
      const topShortGap = (gapDeepAnalysis.shortfall || []).reduce((s, c) => s + (c.ytdGap || 0), 0);
      const topSurplusGap = (gapDeepAnalysis.surplus || []).reduce((s, c) => s + (Math.abs(c.ytdGap) || 0), 0);

      // 원인 빈도 집계 (전체 미달 고객 기준)
      const causeFreq = {};
      allShort.forEach(c => {
        const acc = accounts.find(a => a.id === c.accountId);
        const gap = acc?.gap_analysis || {};
        (gap.causes || []).forEach(k => {
          causeFreq[k] = (causeFreq[k] || 0) + 1;
        });
      });
      const topCauses = Object.entries(causeFreq)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, n]) => {
          const meta = GAP_CAUSES.find(g => g.key === k);
          return { key: k, count: n, label: meta?.label || k, icon: meta?.icon || '' };
        });

      // FCST catch-up 금액 (Top 10 미달만 — buildContext 적용된 것)
      const catchUpTotal = (gapDeepAnalysis.shortfall || []).reduce((s, c) => s + (c.fcstFutureTotal || 0), 0);

      return {
        // 전체 (요약 표시용)
        shortCount: allShort.length,
        surplusCount: allSurplus.length,
        totalShortGap,
        totalSurplusGap,
        netGap,
        normalCount: gapDeepAnalysis.normalCount || 0,
        // Top N (상세 표시용)
        topShortCount: (gapDeepAnalysis.shortfall || []).length,
        topSurplusCount: (gapDeepAnalysis.surplus || []).length,
        topShortGap,
        topSurplusGap,
        // 부가
        topCauses,
        catchUpTotal,
      };
    })();

    // ══════════════════════════════════════════════════════
    // Phase B v3.2 — 팀별 GAP 원인 통합 (#4)
    // ══════════════════════════════════════════════════════
    const teamGapCauses = {};
    TEAM_ORDER.forEach(team => {
      teamGapCauses[team] = { display: TEAM_DISPLAY[team], shortCount: 0, shortGap: 0, causes: {} };
    });
    gapDeepAnalysis.shortfall.forEach(c => {
      const rep = c.rep || '';
      // rep → team 매핑: 사업계획에서 찾기
      const plan = customerPlans.find(p => p.sales_rep === rep);
      const team = plan?.team || (rep && accounts.find(a => a.id === c.accountId)?.team) || '';
      const teamKey = TEAM_ORDER.includes(team) ? team
                    : (rep === '국내영업' ? '국내영업' : null);
      // fallback: region 기반 추정
      let finalTeam = teamKey;
      if (!finalTeam) {
        const acc = c.account;
        const region = acc?.region || '';
        if (region.includes('해외') || region === 'Asia' || region === 'Europe' || region === 'N.America' || region === 'Latin America' || region === 'Middle East' || region === 'Africa' || region === 'CIS') {
          finalTeam = '해외영업';
        } else if (region.includes('국내') || region === 'Korea') {
          finalTeam = '국내영업';
        }
      }
      if (!finalTeam || !teamGapCauses[finalTeam]) return;
      teamGapCauses[finalTeam].shortCount++;
      teamGapCauses[finalTeam].shortGap += (c.ytdGap || 0);
      (c.gap?.causes || []).forEach(k => {
        teamGapCauses[finalTeam].causes[k] = (teamGapCauses[finalTeam].causes[k] || 0) + 1;
      });
    });
    // top 2 원인 정렬
    Object.keys(teamGapCauses).forEach(team => {
      const tc = teamGapCauses[team];
      tc.topCauses = Object.entries(tc.causes)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([k, n]) => {
          const meta = GAP_CAUSES.find(g => g.key === k);
          return { key: k, count: n, label: meta?.label || k, icon: meta?.icon || '' };
        });
    });

    // ══════════════════════════════════════════════════════
    // v3.17 Phase C3: 원인별 GAP 고객+금액 별도 표시
    //   (사용자 요구: 가중치 X — 원인별 고객 리스트와 그 고객별 GAP 금액 그대로 표시)
    //   중복은 인정 (한 고객이 여러 원인 선택 시 모든 원인에 등장)
    //   별도 분석: cause_detail 미입력 고객 (GAP 분석 미실시) 카운트
    // ══════════════════════════════════════════════════════
    const gapByCause = (() => {
      // 미달 고객만 대상 (gapDeepAnalysis의 allShortfall 활용)
      const allShort = gapDeepAnalysis.allShortfall || [];

      // 원인별 그룹화: { causeKey: [{ company, gap, ... }, ...] }
      const byCause = {};
      // cause_detail 누락 (GAP 분석 미실시) 카운트
      const missingDetail = [];

      allShort.forEach(c => {
        // v3.50: gap_cause_history에서 보고 월 항목 우선 사용 (없으면 live 상태 fallback)
        const ymKey = `${selYear}-${String(selMonth).padStart(2, '0')}`;
        const histEntry = (c.gap?.gap_cause_history || []).findLast?.(h => h.year_month === ymKey) ||
          (c.gap?.gap_cause_history || []).filter(h => h.year_month === ymKey).pop();
        const causes = histEntry?.causes?.length ? histEntry.causes : (c.gap?.causes || []);
        const detail = (histEntry?.cause_detail || c.gap?.cause_detail || '').trim();
        if (causes.length > 0 && !detail) {
          missingDetail.push({
            name: c.name || c.company_name,
            accountId: c.account_id || c.accountId,
            ytdGap: c.ytdGap || 0,
            causes,
          });
        }
        causes.forEach(k => {
          if (!byCause[k]) byCause[k] = [];
          byCause[k].push({
            name: c.name || c.company_name,
            accountId: c.account_id || c.accountId,
            ytdGap: c.ytdGap || 0,
            ytdTarget: c.ytdTarget || 0,
            ytdActual: c.ytdActual || 0,
            sales_rep: c.sales_rep || '',
            cause_detail: detail,
            // 그 고객이 가진 모든 원인 (참고용 — 중복 인지)
            allCauses: causes,
          });
        });
      });

      // cause 정렬 + 메타데이터 추가
      const causeRows = Object.entries(byCause).map(([k, customers]) => {
        const meta = GAP_CAUSES.find(g => g.key === k);
        const totalGap = customers.reduce((s, c) => s + (c.ytdGap || 0), 0);
        // 금액 큰 순 정렬
        customers.sort((a, b) => (a.ytdGap || 0) - (b.ytdGap || 0)); // ytdGap이 음수라 작은 순=절대값 큰 순
        return {
          key: k,
          label: meta?.label || k,
          icon: meta?.icon || '',
          customerCount: customers.length,
          totalGap,
          customers,
        };
      }).sort((a, b) => a.totalGap - b.totalGap); // 음수라 작은 순 = 절대값 큰 순

      return {
        causes: causeRows,
        missingDetail,
        missingDetailCount: missingDetail.length,
        shortfallTotal: allShort.length,
      };
    })();

    // ══════════════════════════════════════════════════════
    // Phase B v3.2 — Executive Summary 자동 생성 (#1)
    // ══════════════════════════════════════════════════════
    const autoExecSummary = (() => {
      const lines = [];

      // Line 1: 당월 성과 (수주 + 매출)
      const orderStatus = kpi.order.mtdPct >= 100 ? '🟢 달성' : kpi.order.mtdPct >= 80 ? '🟡 근접' : '🔴 미달';
      const salesStatus = kpi.sales.mtdPct >= 100 ? '🟢 달성' : kpi.sales.mtdPct >= 80 ? '🟡 근접' : '🔴 미달';
      lines.push(`당월 수주 ${kpi.order.mtdPct}%(${orderStatus}) · 매출 ${kpi.sales.mtdPct}%(${salesStatus}) · YTD 수주 ${kpi.order.ytdPct}% / 매출 ${kpi.sales.ytdPct}%`);

      // Line 2: 전년대비
      if (kpi.order.mtdPrevYear > 0 || kpi.sales.mtdPrevYear > 0) {
        const orderYoy = kpi.order.mtdPrevYear > 0 ? Math.round(((kpi.order.mtdActual - kpi.order.mtdPrevYear) / kpi.order.mtdPrevYear) * 100) : null;
        const salesYoy = kpi.sales.mtdPrevYear > 0 ? Math.round(((kpi.sales.mtdActual - kpi.sales.mtdPrevYear) / kpi.sales.mtdPrevYear) * 100) : null;
        lines.push(`전년 동월대비 수주 ${orderYoy !== null ? (orderYoy >= 0 ? '+' : '') + orderYoy + '%' : '-'} · 매출 ${salesYoy !== null ? (salesYoy >= 0 ? '+' : '') + salesYoy + '%' : '-'}`);
      }

      // Line 3: 미달/초과 분포 (v3.7: 전체 기준 + Net Gap = 실제 합계 기준)
      // 합계 차이 (사업계획 target vs 영업현황 actual)
      const ytdNetDiff = kpi.order.ytdActual - kpi.order.ytdTarget;
      const distParts = [];
      if (gapSummary.shortCount > 0 || gapSummary.surplusCount > 0) {
        distParts.push(`미달 ${gapSummary.shortCount}사(-${fmtKRW(gapSummary.totalShortGap)})`);
        distParts.push(`초과 ${gapSummary.surplusCount}사(+${fmtKRW(gapSummary.totalSurplusGap)})`);
        distParts.push(`정상 ${gapSummary.normalCount}사`);
        distParts.push(`전체 합계 ${ytdNetDiff >= 0 ? '+' : '-'}${fmtKRW(Math.abs(ytdNetDiff))}`);
      }
      if (distParts.length > 0) {
        lines.push(`고객별 분포: ${distParts.join(' · ')}`);
      }

      // Line 4: 주요 리스크
      const riskParts = [];
      if (contractExpiringSoon.length > 0) {
        riskParts.push(`계약만료 D-60 ${contractExpiringSoon.length}건`);
      }
      const overdueCnt = (activityLogs || []).filter(l => l.status !== 'Closed' && daysSince(l.date) > 14).length;
      if (overdueCnt > 0) {
        riskParts.push(`14일+ 미해결 ${overdueCnt}건`);
      }
      if (gapSummary.shortCount > 0 && gapSummary.totalShortGap > 100000000) {
        // 미달 1억 이상이면 리스크에도 표시
        const top1 = (gapSummary.allShort && gapSummary.allShort[0]) || (gapDeepAnalysis.shortfall && gapDeepAnalysis.shortfall[0]);
        const topName = top1?.name || '';
        if (topName) {
          riskParts.push(`최대 미달 ${topName}(-${fmtKRW(top1.ytdGap)})`);
        }
      }
      if (riskParts.length > 0) {
        lines.push(`주요 리스크: ${riskParts.join(' · ')}`);
      }

      // Line 4: 다음 달 기회
      const oppParts = [];
      // v3.29: 차월 파이프라인 제거에 따라 자동요약의 차월 파이프라인 기회 항목도 제외
      if (gapSummary.catchUpTotal > 0) {
        oppParts.push(`FCST catch-up 잠재 ${fmtKRW(gapSummary.catchUpTotal)}`);
      }
      if (oppParts.length > 0) {
        lines.push(`기회: ${oppParts.join(' · ')}`);
      }

      // 자동 종합 판단
      let autoStatus = '🟡 주의';
      if (kpi.order.mtdPct >= 100 && kpi.sales.mtdPct >= 100) autoStatus = '🟢 순조';
      else if (kpi.order.mtdPct < 80 || kpi.sales.mtdPct < 80 || gapSummary.shortCount >= 5) autoStatus = '🔴 위기';

      return { lines, autoStatus };
    })();

    // ══════════════════════════════════════════════════════
    // Phase C v3.2 — Pipeline CRM 신규 딜 하이라이트 (#15)
    // Pipeline CRM의 `customers` collection에서 Closing/Proposal/Evaluation 단계 최근 활성 딜
    // ══════════════════════════════════════════════════════
    const pipelineHighlights = (() => {
      // v3.17 Phase C2: Pipeline CRM 데이터 fetch 진단 + 매칭 완화
      //   기존 문제: 사용자 보고 "Pipeline CRM에서 데이터 못 끌고 옴"
      //   원인 가능성: (a) Pipeline CRM 데이터에 활성 단계 없음 (b) stage 표기 다름 (c) 권한
      //   수정: 단계 매칭 완화 (case insensitive, 한국어 대응) + 진단 정보 반환
      const totalPipeline = (pipelineCustomers || []).length;
      if (totalPipeline === 0) {
        return { items: [], totalPipeline: 0, activeCount: 0, _note: 'Pipeline CRM 데이터 없음 (Firestore customers 컬렉션 비어있거나 권한 문제)' };
      }
      // 활성 단계: 영문 + 한국어 대응 + case insensitive
      const isActiveStage = (stage) => {
        if (!stage) return false;
        const s = String(stage).trim().toLowerCase();
        return ['proposal', 'evaluation', 'closing', '제안', '검토', '클로징', '계약진행'].some(k => s.includes(k));
      };
      const items = pipelineCustomers
        .filter(c => isActiveStage(c.stage))
        .map(c => ({
          id: c.id,
          company: c.company_name || c.name || '?',
          stage: c.stage,
          amount: c.expected_amount || c.deal_amount || c.amount || 0,
          probability: c.probability || c.close_probability || 0,
          closeDate: c.close_date || c.expected_close_date || c.target_date || '',
          product: c.product || c.product_category || '',
          sales_rep: c.sales_rep || c.owner || '',
          updated: c.updated_at || c.updatedAt || '',
        }))
        .sort((a, b) => (b.amount || 0) - (a.amount || 0))
        .slice(0, 10);
      return { items, totalPipeline, activeCount: items.length };
    })();

    // v3.17.5: 이번 달 = 지난 달에 등록한 TASK 이행 점검
    //   year_month=this월의 team_tasks가 = 지난 달에 다음달 계획으로 등록한 TASK들
    //   이번 달 보고서에서 그 TASK들의 이행률 자동 계산
    const thisMonthTasksFromPrev = (teamTasks || []).filter(t => t.year_month === selMonthStr);
    const planExecutionByTeam = {};
    ['해외영업', '영업지원', '국내영업'].forEach(team => {
      const tasks = thisMonthTasksFromPrev.filter(t => t.team === team);
      const total = tasks.length;
      const done = tasks.filter(t => t.status === 'Done').length;
      const inProgress = tasks.filter(t => t.status === 'In Progress').length;
      const open = tasks.filter(t => t.status === 'Open').length;
      planExecutionByTeam[team] = {
        team,
        tasks,
        total,
        done,
        inProgress,
        open,
        rate: total > 0 ? Math.round((done / total) * 100) : null,
      };
    });
    const totalPlanned = thisMonthTasksFromPrev.length;
    const totalDone = thisMonthTasksFromPrev.filter(t => t.status === 'Done').length;
    const overallExecutionRate = totalPlanned > 0 ? Math.round((totalDone / totalPlanned) * 100) : null;

    // v3.21: 기회 파이프라인 (모든 미래) — 사용자 요청: ERBE 등 모든 cross_selling 표시
    // 차월 한정 monthlyPipeline과 별개로, 오늘 이후 모든 미래 cross_selling/gap.opportunities/recovery_plan 수집
    const allOpportunities = (() => {
      const today = new Date();
      today.setDate(today.getDate() - 1);
      const todayStr = today.toISOString().slice(0, 10);
      const items = [];
      (accounts || []).forEach(a => {
        // ① 크로스셀링 탭 (account.cross_selling[])
        (a.cross_selling || []).forEach(c => {
          if (c.status === '수주완료' || c.status === 'closed' || c.status === 'won' || c.status === '중단') return;
          const expDate = c.expected_date || c.target_date || '';
          if (expDate && expDate < todayStr) return; // 과거 제외
          const amount = parseFloat(c.expected_amount || c.amount) || 0;
          if (amount <= 0) return;
          const prob = parseFloat(c.probability) || 50;
          items.push({
            source: 'cross',
            account: a,
            accountId: a.id,
            customer: a.company_name,
            rep: a.sales_rep || '',
            product: c.product || c.product_category || c.product_name || '',
            amount,
            probability: prob,
            weighted: Math.round(amount * prob / 100),
            expectedDate: expDate || '미정',
            status: c.status || 'open',
            msg: `🤝 ${c.product || c.product_category || c.product_name || ''} · 확률 ${prob}%${expDate ? ` · 예정 ${expDate}` : ''}`,
          });
        });
        // ② GAP 기회 (account.gap.opportunities[])
        (a.gap?.opportunities || []).forEach(o => {
          if (o.expected_date && o.expected_date < todayStr) return;
          const amount = parseFloat(o.amount) || 0;
          if (amount <= 0) return;
          const prob = parseFloat(o.probability) || 50;
          items.push({
            source: 'gap',
            account: a,
            accountId: a.id,
            customer: a.company_name,
            rep: a.sales_rep || '',
            product: o.product || o.description || '',
            amount,
            probability: prob,
            weighted: Math.round(amount * prob / 100),
            expectedDate: o.expected_date || '미정',
            msg: `📉 ${o.product || o.description || 'GAP 기회'} · 확률 ${prob}%${o.expected_date ? ` · 예정 ${o.expected_date}` : ''}`,
          });
        });
      });
      // ③ 회복계획 (activity_logs.recovery_plan_*)
      (activityLogs || []).forEach(l => {
        if (!l.recovery_plan_date || l.recovery_plan_date < todayStr) return;
        if (l.status === 'Closed') return;
        const amount = parseFloat(l.recovery_plan_amount) || 0;
        if (amount <= 0) return;
        const acc = (accounts || []).find(a => a.id === l.account_id);
        items.push({
          source: 'recovery',
          account: acc || { id: l.account_id, company_name: l.customer_name || '' },
          accountId: l.account_id,
          customer: acc?.company_name || l.customer_name || '',
          rep: acc?.sales_rep || l.sales_rep || '',
          product: '',
          amount,
          probability: 70,
          weighted: Math.round(amount * 0.7),
          expectedDate: l.recovery_plan_date,
          msg: `🛟 회복계획 · 예정 ${l.recovery_plan_date}`,
        });
      });
      return items.sort((a, b) => b.weighted - a.weighted);
    })();

    // v3.34: 보고서 인사이트 (Loss Reason / Activity ROI / FCST 정확도)
    const lossReasonData = analyzeLossReasons(accounts, businessPlans, ordersAll, selYear);
    const activityOutcomeData = analyzeActivityOutcomes(activityLogs, selMonthStr);
    const fcstAccuracyData = analyzeForecastAccuracy(forecasts, ordersAll, accounts, 6);

    return {
      selYear, selMonth, selMonthStr, selMonthKey,
      monthLabel: `${selYear}년 ${selMonth}월`,
      lossReasonData, activityOutcomeData, fcstAccuracyData,
      // v3.17.5: 다음달 계획 이행 추적
      planExecution: {
        byTeam: planExecutionByTeam,
        totalPlanned,
        totalDone,
        overallExecutionRate,
        tasks: thisMonthTasksFromPrev,
      },
      monthlyTrend, trendTotal,
      salesMonthlyTrend, salesTrendTotal, hasSalesData, salesTargetSource: salesTargetSourceM,
      teamRows, teamTotal,
      salesTeamRows, salesTeamTotal,
      teamActivity,
      topAccounts,
      monthlyByCustomer,
      repMonthRows,
      newCustomerDetails, etcCustomerDetails,
      gapDeepAnalysis,
      kpi,
      reorderSoon, contractExpiringSoon,
      // Phase B/C v3.2
      monthlyPipeline,
      // v3.17 Phase C1: 3개월 수주 예측
      threeMonthForecast,
      // v3.17 Phase C3: 원인별 GAP 고객+금액 분해
      gapByCause,
      // v3.17 Phase C5: 품목별 + 대륙별 분석
      productMonthRows,
      continentMonthRows,
      // v3.17 Phase E: 품목별 미래 예측 (대표이사 요구사항)
      productFutureForecast,
      gapSummary,
      teamGapCauses,
      autoExecSummary,
      pipelineHighlights,
      // v3.21: 모든 미래 cross_selling/gap.opportunities/recovery 기회 (ERBE 등 반영)
      allOpportunities,
      monthOrders, monthSales, // for Excel raw
    };
  }, [monthOffset, orders, sales, customerPlans, businessPlans, activityLogs, accounts, contracts, forecasts, alarms, planLookup, teamMembers, priorYearSet, pipelineCustomers, teamTasks]);

  /* ══════════════════════════════════════════════════════
     v3.4: Executive Summary / 다음 달 계획 — Firestore 이전
     - 이전: localStorage (해당 브라우저에서만 보임, 손실 위험)
     - 이후: app_settings 컬렉션 (여러 PC/브라우저 공유, 안전)
     ══════════════════════════════════════════════════════ */
  const execSummaryKey = `exec_summary_${monthlyReportData.selMonthStr}`;
  const nextMonthPlanKey = `next_month_plan_${monthlyReportData.selMonthStr}`;

  // Firestore (appSettings) 값으로부터 현재 월 상태 동기화
  useEffect(() => {
    const savedExec = appSettings?.[execSummaryKey];
    setExecSummary(savedExec && typeof savedExec === 'object'
      ? savedExec
      : { msg1: '', msg2: '', msg3: '', status: '🟢', nextMonthFocus: '' });
    const savedPlan = appSettings?.[nextMonthPlanKey];
    setNextMonthPlan(savedPlan && typeof savedPlan === 'object'
      ? savedPlan
      : { overseas: '', domestic: '', support: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthlyReportData.selMonthStr, appSettings[execSummaryKey], appSettings[nextMonthPlanKey]]);

  // 일회성 마이그레이션: 기존 localStorage 값이 있으면 Firestore로 이관 (여러 PC 공유 가능하게)
  useEffect(() => {
    if (!saveAppSetting) return;
    const localExecKey = `bioprotech_account_crm_exec_summary_${monthlyReportData.selMonthStr}`;
    const localPlanKey = `bioprotech_account_crm_next_month_plan_${monthlyReportData.selMonthStr}`;
    try {
      const savedExec = localStorage.getItem(localExecKey);
      if (savedExec && !appSettings?.[execSummaryKey]) {
        const parsed = JSON.parse(savedExec);
        if (parsed && typeof parsed === 'object') {
          saveAppSetting(execSummaryKey, parsed);
          localStorage.removeItem(localExecKey); // 이관 후 삭제
        }
      }
    } catch {}
    try {
      const savedPlan = localStorage.getItem(localPlanKey);
      if (savedPlan && !appSettings?.[nextMonthPlanKey]) {
        const parsed = JSON.parse(savedPlan);
        if (parsed && typeof parsed === 'object') {
          saveAppSetting(nextMonthPlanKey, parsed);
          localStorage.removeItem(localPlanKey);
        }
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthlyReportData.selMonthStr]);

  // 디바운싱 타이머 (타이핑 즉시 Firestore 쓰기 방지)
  const execSaveTimer = useRef(null);
  const planSaveTimer = useRef(null);

  const saveExecSummary = (updates) => {
    const next = { ...execSummary, ...updates };
    setExecSummary(next); // 즉시 UI 반영
    if (execSaveTimer.current) clearTimeout(execSaveTimer.current);
    execSaveTimer.current = setTimeout(() => {
      if (saveAppSetting) saveAppSetting(execSummaryKey, next);
    }, 500);
  };
  const saveNextMonthPlan = (updates) => {
    const next = { ...nextMonthPlan, ...updates };
    setNextMonthPlan(next);
    if (planSaveTimer.current) clearTimeout(planSaveTimer.current);
    planSaveTimer.current = setTimeout(() => {
      if (saveAppSetting) saveAppSetting(nextMonthPlanKey, next);
    }, 500);
  };

  /* ══════════════════════════════
     v3.20: 주간 예측액 (수주/매출) — 주차별 Firestore 저장
     ══════════════════════════════ */
  const weeklyForecastKey = `weekly_forecast_${weeklyData.weekStart}`;
  useEffect(() => {
    const saved = appSettings?.[weeklyForecastKey];
    setWeeklyForecast(saved && typeof saved === 'object'
      ? { orders: saved.orders || {}, sales: saved.sales || {}, orders_notes: saved.orders_notes || {}, sales_notes: saved.sales_notes || {} }
      : { orders: {}, sales: {}, orders_notes: {}, sales_notes: {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weeklyData.weekStart, appSettings[weeklyForecastKey]]);

  // v3.21: Auto Summary override 로드/저장
  const autoSummaryOverrideKey = `auto_summary_override_${monthlyReportData.selMonthStr}`;
  useEffect(() => {
    const saved = appSettings?.[autoSummaryOverrideKey];
    if (saved && typeof saved === 'object') {
      setAutoSummaryOverride({
        lines: Array.isArray(saved.lines) ? saved.lines : ['', '', '', ''],
        enabled: !!saved.enabled,
      });
    } else {
      setAutoSummaryOverride({ lines: ['', '', '', ''], enabled: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthlyReportData.selMonthStr, appSettings[autoSummaryOverrideKey]]);

  const asoSaveTimer = useRef(null);
  const updateAutoSummaryOverride = (next) => {
    setAutoSummaryOverride(next);
    if (asoSaveTimer.current) clearTimeout(asoSaveTimer.current);
    asoSaveTimer.current = setTimeout(() => {
      if (saveAppSetting) saveAppSetting(autoSummaryOverrideKey, next);
    }, 500);
  };

  const wfSaveTimer = useRef(null);
  const updateWeeklyForecast = (type, team, value) => {
    // type: 'orders' | 'sales' | 'orders_notes' | 'sales_notes'; team: 팀 키; value: 사용자 입력 문자열
    const next = {
      orders: { ...(weeklyForecast.orders || {}) },
      sales: { ...(weeklyForecast.sales || {}) },
      orders_notes: { ...(weeklyForecast.orders_notes || {}) },
      sales_notes: { ...(weeklyForecast.sales_notes || {}) },
    };
    next[type][team] = value;
    setWeeklyForecast(next);
    if (wfSaveTimer.current) clearTimeout(wfSaveTimer.current);
    wfSaveTimer.current = setTimeout(() => {
      if (saveAppSetting) saveAppSetting(weeklyForecastKey, next);
    }, 600);
  };

  /* ── v3.36: 다음 달 수주/매출 예상 — 월별 Firestore 저장 (월말·월초 시점 주간보고 포함) ── */
  // key는 다음 달 기준 (예: 5월 말 주간보고 → next_month_forecast_2026-06)
  const nmForecastYM = (() => {
    const m = sectionAData.wkMonth; const y = sectionAData.wkYear;
    const nm = m === 12 ? 1 : m + 1; const ny = m === 12 ? y + 1 : y;
    return `${ny}-${String(nm).padStart(2, '0')}`;
  })();
  const nmForecastKey = `next_month_forecast_${nmForecastYM}`;
  useEffect(() => {
    const saved = appSettings?.[nmForecastKey];
    setNextMonthForecast(saved && typeof saved === 'object'
      ? { orders: saved.orders || {}, sales: saved.sales || {}, notes: saved.notes || {} }
      : { orders: {}, sales: {}, notes: {} });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nmForecastKey, appSettings[nmForecastKey]]);

  const nmSaveTimer = useRef(null);
  const updateNextMonthForecast = (type, team, value) => {
    const next = {
      orders: { ...(nextMonthForecast.orders || {}) },
      sales: { ...(nextMonthForecast.sales || {}) },
      notes: { ...(nextMonthForecast.notes || {}) },
    };
    next[type][team] = value;
    setNextMonthForecast(next);
    if (nmSaveTimer.current) clearTimeout(nmSaveTimer.current);
    nmSaveTimer.current = setTimeout(() => {
      if (saveAppSetting) saveAppSetting(nmForecastKey, next);
    }, 600);
  };
  // 표시 조건: 이번 주 시작일이 15일 이상(월 후반) OR 이미 입력된 데이터가 있으면 표시
  const showNextMonthForecast = (() => {
    const day = parseInt((sectionAData.wkStart || '').slice(8, 10), 10) || 0;
    const hasData = Object.values(nextMonthForecast.orders || {}).some(v => v) ||
                    Object.values(nextMonthForecast.sales || {}).some(v => v);
    return day >= 15 || hasData;
  })();

  /* ══════════════════════════════
     MONTHLY DATA
     ══════════════════════════════ */
  const monthlyData = useMemo(() => {
    const thisMonthStr = getMonthStr();
    const monthKey = String(CURRENT_MONTH).padStart(2, '0');
    const monthOrders = orders.filter(o => (o.order_date || '').startsWith(thisMonthStr));
    const monthTotal = monthOrders.reduce((s, o) => s + (o.order_amount || 0), 0);

    // Category breakdowns for this month
    const breakdown = buildCategoryBreakdown(monthOrders, '당월');

    // Monthly breakdown rows with month target
    const buildMonthlyRows = (periodOrders, planSource, keyFn, targetKeyFn) => {
      const map = {};
      // targets from plans
      if (hasPlan) {
        planSource.forEach(p => {
          const key = keyFn(p);
          if (!map[key]) map[key] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
          map[key].annualTarget += (p.annual_target || 0);
          map[key].monthTarget += (p.targets?.[monthKey] || 0);
        });
      }
      periodOrders.forEach(o => {
        const key = targetKeyFn(o);
        if (!map[key]) map[key] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
        map[key].monthActual += (o.order_amount || 0);
      });
      yearOrders.forEach(o => {
        const key = targetKeyFn(o);
        if (!map[key]) map[key] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
        map[key].ytdActual += (o.order_amount || 0);
      });
      return Object.entries(map)
        .filter(([, v]) => v.monthTarget > 0 || v.monthActual > 0 || v.ytdActual > 0)
        .sort((a, b) => {
          // 달성률 높은 순 (목표 있는 것만 의미있음)
          const pa = a[1].monthTarget > 0 ? a[1].monthActual / a[1].monthTarget : -1;
          const pb = b[1].monthTarget > 0 ? b[1].monthActual / b[1].monthTarget : -1;
          if (pa !== pb) return pb - pa;
          return b[1].monthActual - a[1].monthActual;
        })
        .map(([label, v]) => ({ label, ...v }));
    };

    // Rep breakdown with month targets
    // ⚠️ 담당자 분류 절대 규칙 (재발 방지):
    //   - 주문/매출의 sales_rep을 그대로 쓰면 안 됨 (영업현황에 Lijian/Milena/이다은 등 비유효 rep 다수 존재)
    //   - 반드시 classifyForRepView() 사용 → 사업계획 매칭 失 시 국내기타/해외기타/국내신규/해외신규 버킷
    //   - 참고: src/lib/customerClassification.js, src/lib/salesReps.js
    const planByNameForMonthlyData = {};
    const planByAccountIdForMonthlyData = {};  // v3.9
    customerPlans.forEach(p => {
      if (!p.customer_name) return;
      if (['해외기타', '직판영업', '국내 신규', '국내 기타'].includes(p.customer_name.trim())) return;
      planByNameForMonthlyData[p.customer_name.toLowerCase().trim()] = p;
      if (p.account_id && !planByAccountIdForMonthlyData[p.account_id]) {
        planByAccountIdForMonthlyData[p.account_id] = p;
      }
    });
    const classifyForRepMD = (tx) => {
      const acc = tx.account_id ? accounts.find(a => a.id === tx.account_id)
        : accounts.find(a => (a.company_name || '').toLowerCase().trim() === (tx.customer_name || '').toLowerCase().trim()) || null;
      return classifyForRepView({
        account: acc,
        customerName: tx.customer_name || acc?.company_name,
        planByName: planByNameForMonthlyData,
        planByAccountId: planByAccountIdForMonthlyData,
        priorSet: priorYearSet,
      });
    };

    const repMapMD = {};
    // 사업계획 담당자 + teamMembers 초기화
    customerPlans.forEach(p => {
      if (p.sales_rep && !['해외기타', '직판영업', '국내 신규', '국내 기타'].includes((p.customer_name || '').trim())) {
        if (!repMapMD[p.sales_rep]) repMapMD[p.sales_rep] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
      }
    });
    (teamMembers || []).forEach(r => {
      if (!repMapMD[r]) repMapMD[r] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
    });
    ['국내기타', '해외기타', '국내신규', '해외신규'].forEach(k => {
      if (!repMapMD[k]) repMapMD[k] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
    });
    // 목표 (사업계획 담당자 + 버킷 플랜)
    customerPlans.forEach(p => {
      const name = (p.customer_name || '').trim();
      if (['해외기타', '국내 기타', '국내 신규', '직판영업'].includes(name)) {
        let key = null;
        if (name === '해외기타') key = '해외기타';
        else if (name === '국내 기타') key = '국내기타';
        else if (name === '국내 신규') key = '국내신규';
        if (key && repMapMD[key]) {
          repMapMD[key].monthTarget += (p.targets?.[monthKey] || 0);
          repMapMD[key].annualTarget += (p.annual_target || 0);
        }
        return;
      }
      const rep = p.sales_rep || '미배정';
      if (!repMapMD[rep]) repMapMD[rep] = { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 };
      repMapMD[rep].monthTarget += (p.targets?.[monthKey] || 0);
      repMapMD[rep].annualTarget += (p.annual_target || 0);
    });
    // 실적 (classifyForRepView로 버킷 자동 분류)
    monthOrders.forEach(o => {
      const { rep } = classifyForRepMD(o);
      if (!rep || !repMapMD[rep]) return;
      repMapMD[rep].monthActual += (o.order_amount || 0);
    });
    yearOrders.forEach(o => {
      const { rep } = classifyForRepMD(o);
      if (!rep || !repMapMD[rep]) return;
      repMapMD[rep].ytdActual += (o.order_amount || 0);
    });
    const repMonthRows = Object.entries(repMapMD)
      .filter(([, v]) => v.monthTarget > 0 || v.monthActual > 0 || v.ytdActual > 0 || v.annualTarget > 0)
      .sort((a, b) => {
        const pa = a[1].monthTarget > 0 ? a[1].monthActual / a[1].monthTarget : -1;
        const pb = b[1].monthTarget > 0 ? b[1].monthActual / b[1].monthTarget : -1;
        if (pa !== pb) return pb - pa;
        return b[1].monthActual - a[1].monthActual;
      })
      .map(([label, v]) => ({ label, ...v }));

    // Product breakdown with month targets
    const prodMonthRows = buildMonthlyRows(
      monthOrders, productPlans,
      p => p.product || '기타',
      o => {
        const cat = (o.product_category || '').toLowerCase();
        if (!cat) return '기타';
        for (const pp of productPlans) {
          const pLow = (pp.product || '').toLowerCase();
          if (cat.includes(pLow) || pLow.includes(cat)) return pp.product;
        }
        return o.product_category || '기타';
      }
    );

    // Region breakdown with month targets
    const regMonthRows = buildMonthlyRows(
      monthOrders, customerPlans,
      p => p.region || '기타',
      o => { const plan = findPlanForOrder(o); const acc = accounts.find(a => a.id === o.account_id); return plan?.region || o.region || acc?.region || '기타'; }
    );

    // BizType breakdown with month targets
    const bizMonthRows = buildMonthlyRows(
      monthOrders, customerPlans,
      p => p.biz_type || '기타',
      o => { const plan = findPlanForOrder(o); const acc = accounts.find(a => a.id === o.account_id); return plan?.biz_type || acc?.business_type || '기타'; }
    );

    // v3.1: typeMonthRows 제거 — bizMonthRows와 중복, 사용처 없음

    // Cross-selling aggregation from all accounts
    const csStats = { '미접촉': { count: 0, amount: 0 }, '제안중': { count: 0, amount: 0 }, '샘플진행': { count: 0, amount: 0 }, '수주완료': { count: 0, amount: 0 } };
    const csTopOpps = [];
    accounts.forEach(a => {
      const items = a.cross_selling || [];
      items.forEach(item => {
        if (item.status === '중단') return;
        const st = item.status || '미접촉';
        if (csStats[st]) {
          csStats[st].count++;
          csStats[st].amount += (Number(item.potential_amount) || 0);
        }
        if (st !== '수주완료' && (Number(item.potential_amount) || 0) > 0) {
          csTopOpps.push({
            company: a.company_name,
            product: item.target_product,
            status: item.status,
            amount: Number(item.potential_amount) || 0,
          });
        }
      });
    });
    csTopOpps.sort((a, b) => b.amount - a.amount);

    // FCST vs Actual for current month
    const fcstVsActual = [];
    forecasts.filter(f => f.year === CURRENT_YEAR).forEach(f => {
      // match forecasts that cover current month
      const curQ = Math.ceil(CURRENT_MONTH / 3);
      const fPeriod = f.period || '';
      const fQ = fPeriod === 'Q1' ? 1 : fPeriod === 'Q2' ? 2 : fPeriod === 'Q3' ? 3 : fPeriod === 'Q4' ? 4 : 0;
      if (fQ !== curQ) return;

      const periodOrders = orders.filter(o => {
        if (!o.order_date) return false;
        const y = parseInt(o.order_date.slice(0, 4));
        if (y !== f.year) return false;
        const m = parseInt(o.order_date.slice(5, 7));
        if (fPeriod === 'Q1') return m >= 1 && m <= 3;
        if (fPeriod === 'Q2') return m >= 4 && m <= 6;
        if (fPeriod === 'Q3') return m >= 7 && m <= 9;
        if (fPeriod === 'Q4') return m >= 10 && m <= 12;
        return false;
      });
      const actual = periodOrders.reduce((s, o) => s + (o.order_amount || 0), 0);
      const account = accounts.find(a => a.id === f.account_id);
      fcstVsActual.push({
        company_name: account?.company_name || f.customer_name || '?',
        forecast: f.forecast_amount || 0,
        actual,
        diff: actual - (f.forecast_amount || 0),
        period: f.period,
        note: actual === 0 ? '실적 없음' : actual >= (f.forecast_amount || 0) ? '목표 초과' : '목표 미달',
      });
    });
    fcstVsActual.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));

    return {
      thisMonthStr,
      monthTotal,
      monthOrders,
      repMonthRows,
      prodMonthRows,
      regMonthRows,
      bizMonthRows,
      csStats,
      csTopOpps,
      fcstVsActual,
    };
  }, [accounts, orders, yearOrders, forecasts, customerPlans, productPlans, planLookup, hasPlan]);

  /* ── Deep GAP Analysis Data ── */
  const gapAnalysisData = useMemo(() => {
    if (!hasPlan) return null;
    const monthKey = String(CURRENT_MONTH).padStart(2, '0');
    const yearStr = String(CURRENT_YEAR);

    // 1. 고객별 Gap 계산 + gap_analysis 데이터 수집
    const customerGaps = [];
    const planByCustomer = {};
    customerPlans.forEach(p => {
      const key = (p.customer_name || '').toLowerCase().trim();
      if (!planByCustomer[key]) planByCustomer[key] = { plans: [], name: p.customer_name, rep: p.sales_rep };
      planByCustomer[key].plans.push(p);
    });

    Object.entries(planByCustomer).forEach(([key, { plans, name, rep }]) => {
      let ytdTarget = 0;
      plans.forEach(p => {
        for (let m = 1; m <= CURRENT_MONTH; m++) {
          ytdTarget += (p.targets?.[String(m).padStart(2, '0')] || 0);
        }
      });
      const annualTarget = plans.reduce((s, p) => s + (p.annual_target || 0), 0);
      const ytdActual = yearOrders
        .filter(o => (o.customer_name || '').toLowerCase().trim() === key || plans.some(p => p.account_id && p.account_id === o.account_id))
        .reduce((s, o) => s + (o.order_amount || 0), 0);
      const ytdGap = ytdActual - ytdTarget;
      const account = accounts.find(a => (a.company_name || '').toLowerCase().trim() === key) ||
                       accounts.find(a => plans.some(p => p.account_id === a.id));

      customerGaps.push({
        name, rep, key,
        annualTarget, ytdTarget, ytdActual, ytdGap,
        achieveRate: ytdTarget > 0 ? Math.round((ytdActual / ytdTarget) * 100) : (ytdActual > 0 ? 999 : 0),
        account,
        gapAnalysis: account?.gap_analysis || {},
        score: account?.intelligence?.total_score || 0,
      });
    });

    // 2. Gap 원인별 집계
    // v3.17.4: customersWithGap 배열 추가 — 각 업체별 GAP 금액 (괄호 표시용)
    const causeAgg = {};
    GAP_CAUSES.forEach(c => {
      causeAgg[c.key] = { ...c, count: 0, totalGap: 0, customers: [], customersWithGap: [] };
    });
    customerGaps.forEach(cg => {
      const causes = cg.gapAnalysis?.causes || [];
      causes.forEach(causeKey => {
        if (causeAgg[causeKey]) {
          const gapAbs = Math.abs(Math.min(0, cg.ytdGap));
          causeAgg[causeKey].count++;
          causeAgg[causeKey].totalGap += gapAbs;
          causeAgg[causeKey].customers.push(cg.name);
          causeAgg[causeKey].customersWithGap.push({
            name: cg.name,
            gap: gapAbs,
            rep: cg.rep,
            accountId: cg.account?.id,
            ytdActual: cg.ytdActual,
            ytdTarget: cg.ytdTarget,
            achieveRate: cg.achieveRate,
            cause_detail: cg.gapAnalysis?.cause_detail || '',
            allCauses: causes,
          });
        }
      });
    });
    // 각 원인 내에서 GAP 큰 순 정렬
    Object.values(causeAgg).forEach(c => {
      c.customersWithGap.sort((a, b) => b.gap - a.gap);
    });
    const causeRanking = Object.values(causeAgg)
      .filter(c => c.count > 0)
      .sort((a, b) => b.totalGap - a.totalGap || b.count - a.count);

    // 3. Gap 상위 미달 고객 (top 10)
    const topGapCustomers = [...customerGaps]
      .filter(c => c.ytdGap < 0)
      .sort((a, b) => a.ytdGap - b.ytdGap)
      .slice(0, 10);

    // 4. Intelligence Score 미비 항목 자동 추출
    const getMissingIntelligence = (account) => {
      if (!account?.intelligence?.categories) return [];
      const missing = [];
      SCORE_CATEGORIES.forEach(cat => {
        const catData = account.intelligence.categories[cat.key];
        if (!catData?.items) {
          missing.push({ category: cat.label, items: cat.items.map(i => i.label) });
          return;
        }
        const missingItems = cat.items.filter(it => !catData.items[it.key]).map(it => it.label);
        if (missingItems.length > 0) {
          missing.push({ category: cat.label, items: missingItems, weight: cat.weight });
        }
      });
      return missing.sort((a, b) => (b.weight || 0) - (a.weight || 0));
    };

    // 5. 기회 파이프라인 집계
    const allOpportunities = [];
    accounts.forEach(a => {
      const opps = a.gap_analysis?.opportunities || [];
      opps.forEach(opp => {
        allOpportunities.push({
          ...opp,
          company: a.company_name,
          rep: a.sales_rep,
        });
      });
    });
    const oppByType = {};
    OPPORTUNITY_TYPES.forEach(t => { oppByType[t.key] = { ...t, count: 0, totalAmount: 0, weightedAmount: 0 }; });
    allOpportunities.forEach(opp => {
      if (oppByType[opp.type]) {
        oppByType[opp.type].count++;
        oppByType[opp.type].totalAmount += (opp.amount || 0);
        oppByType[opp.type].weightedAmount += (opp.amount || 0) * (opp.probability || 0) / 100;
      }
    });
    const oppSummary = Object.values(oppByType).filter(o => o.count > 0);
    const totalOppWeighted = allOpportunities.reduce((s, o) => s + (o.amount || 0) * (o.probability || 0) / 100, 0);

    // 6. AM별 활동 품질 지표 — plan sales_rep 기준
    const amMetrics = {};
    const amReps = new Set();
    // teamMembers만 사용 (불필요한 담당자 제외)
    teamMembers.forEach(r => amReps.add(r));

    amReps.forEach(rep => {
      const repAccounts = accounts.filter(a => a.sales_rep === rep);
      const repPlans = customerPlans.filter(p => p.sales_rep === rep);
      if (repAccounts.length === 0 && repPlans.length === 0) return;

      const repLogs = activityLogs.filter(l => l.sales_rep === rep);
      const last90 = new Date(); last90.setDate(last90.getDate() - 90);
      const last90Str = last90.toISOString().slice(0, 10);
      const recentLogs = repLogs.filter(l => l.date >= last90Str);

      const avgScore = repAccounts.length > 0
        ? Math.round(repAccounts.reduce((s, a) => s + (a.intelligence?.total_score || 0), 0) / repAccounts.length)
        : 0;

      const actionPlans = repAccounts.map(a => a.gap_analysis?.action_plan || []).flat();
      const totalActions = actionPlans.filter(a => a.text?.trim()).length;
      const doneActions = actionPlans.filter(a => a.text?.trim() && a.done).length;

      const repGapCustomers = customerGaps.filter(c => c.rep === rep);
      const repYtdTarget = repGapCustomers.reduce((s, c) => s + c.ytdTarget, 0);
      const repYtdActual = repGapCustomers.reduce((s, c) => s + c.ytdActual, 0);

      amMetrics[rep] = {
        accountCount: Math.max(repAccounts.length, repPlans.length),
        contactCount90d: recentLogs.length,
        avgContactFreq: repAccounts.length > 0 ? (recentLogs.length / repAccounts.length).toFixed(1) : 0,
        avgScore,
        actionTotal: totalActions,
        actionDone: doneActions,
        actionRate: totalActions > 0 ? Math.round((doneActions / totalActions) * 100) : 0,
        ytdTarget: repYtdTarget,
        ytdActual: repYtdActual,
        achieveRate: repYtdTarget > 0 ? Math.round((repYtdActual / repYtdTarget) * 100) : 0,
        gapCauses: (() => {
          const causes = {};
          repAccounts.forEach(a => {
            (a.gap_analysis?.causes || []).forEach(c => { causes[c] = (causes[c] || 0) + 1; });
          });
          return Object.entries(causes).sort((a, b) => b[1] - a[1]).slice(0, 3);
        })(),
      };
    });

    return {
      customerGaps,
      causeRanking,
      topGapCustomers,
      getMissingIntelligence,
      allOpportunities,
      oppSummary,
      totalOppWeighted,
      amMetrics,
    };
  }, [accounts, activityLogs, yearOrders, customerPlans, hasPlan]);

  /* ══════════════════════════════
     EXCEL DOWNLOAD
     ══════════════════════════════ */
  const handleExcelDownload = async () => {
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.utils.book_new();

      if (tab === 'weekly') {
        const wkLabel = sectionAData.weekLabel;
        const wkShort = `${sectionAData.monday.getMonth() + 1}월${Math.ceil(sectionAData.monday.getDate() / 7)}W`;

        const rows = [
          ['영업본부 주간회의 보고자료', '', '', '', '', ''],
          [`${wkLabel} (${sectionAData.wkStart} ~ ${sectionAData.wkEnd})`, '', '', '', '', `출력일: ${new Date().toISOString().slice(0, 10)}`],
          [],
          // ── 섹션 A: 수주 현황 ──
          ['■ 1. 수주 현황', '', '', '', '', '[단위: 백만원 / %]'],
          ['구분', '전주 누적', '금주 신규', '당월 누적', '당월 목표', '달성률'],
          ...sectionAData.displayTeams.map(team => {
            const d = sectionAData.teamData[team];
            const rate = d.monthTarget > 0 ? `${pct(d.monthCum, d.monthTarget)}%` : '-';
            return [TEAM_DISPLAY[team] || team, Math.round(d.prevCum / 1e6), Math.round(d.thisWeek / 1e6), Math.round(d.monthCum / 1e6), Math.round(d.monthTarget / 1e6), rate];
          }),
          ['합계', Math.round(sectionAData.total.prevCum / 1e6), Math.round(sectionAData.total.thisWeek / 1e6), Math.round(sectionAData.total.monthCum / 1e6), Math.round(sectionAData.total.monthTarget / 1e6), sectionAData.total.monthTarget > 0 ? `${pct(sectionAData.total.monthCum, sectionAData.total.monthTarget)}%` : '-'],
          [],
          // ── 팀별 통합 블록 ──
          ...TEAM_ORDER.flatMap(teamKey => {
            const blk = teamBlocksData.blocks[teamKey];
            if (!blk) return [];
            const act = blk.activity;
            const rows = [
              [],
              [`■ [${blk.display}]`],
              [`📊 금주 활동`, `총 ${act.contacts}건 | 수주활동 ${act.orderActivity} | 가격협의 ${act.priceNegotiation} | 샘플요청 ${act.sampleRequest} | 크로스셀링 ${act.crossSelling}`],
              [],
              ['🔴 주요 이슈 (금주 발생, 🟡주요·🔴긴급)'],
            ];
            if (blk.majorIssues.length === 0) {
              rows.push(['', '없음']);
            } else {
              rows.push(['우선순위', '고객명', '유형', '내용', '담당', '상태', '날짜']);
              blk.majorIssues.forEach(iss => {
                rows.push([iss.priority === 3 ? '🔴 긴급' : '🟡 주요', iss.company, iss.issueType, iss.content, iss.rep, iss.status, iss.date]);
              });
            }
            rows.push([]);
            // v3.14.1: 일반 활동 (priority < 2) 포함
            if ((blk.normalActivities || []).length > 0) {
              rows.push([`🟢 일반 활동 (${blk.normalActivities.length}건)`]);
              rows.push(['', '고객명', '유형', '내용', '담당', '상태', '날짜']);
              blk.normalActivities.forEach(iss => {
                rows.push(['🟢 일반', iss.company, iss.issueType, iss.content, iss.rep, iss.status, iss.date]);
              });
              rows.push([]);
            }
            rows.push(['⏳ Open 이슈 (누적)']);
            if (blk.openIssues.length === 0) {
              rows.push(['', '없음']);
            } else {
              rows.push(['우선순위', '고객명', '등급', '이슈 건수', '최장 경과일', '주요 이슈']);
              blk.openIssues.forEach(cu => {
                const issueSummary = cu.issues.slice(0, 3).map(i => `[${i.issueType}] ${i.content.slice(0, 30)}`).join(' / ');
                rows.push([cu.priority, cu.company, cu.strategicTier || '-', cu.issues.length, cu.maxDaysOpen + '일', issueSummary]);
              });
            }
            rows.push([]);
            rows.push([`📅 차주 계획 (${teamBlocksData.nextWeekLabel})`]);
            if (blk.nextActions.length === 0) {
              rows.push(['', '예정된 액션 없음']);
            } else {
              rows.push(['구분', '고객명', '액션 내용', '담당', '기한']);
              blk.nextActions.forEach(a => {
                rows.push([a.isCarryover ? '이월' : '신규', a.company, a.action, a.rep, a.dueDate]);
              });
            }
            rows.push([]);
            rows.push(['⚠ 리스크']);
            if (blk.risks.reorderSoon.length > 0) {
              rows.push([`🔔 재구매 임박 ${blk.risks.reorderSoon.length}사`, blk.risks.reorderSoon.map(r => r.company).join(', ')]);
            }
            if (blk.risks.contractExpiring.length > 0) {
              rows.push([`📅 계약 만료 D-60 ${blk.risks.contractExpiring.length}건`, blk.risks.contractExpiring.map(c => `${c.company}(D-${c.daysLeft})`).join(', ')]);
            }
            if (blk.risks.overdue.length > 0) {
              rows.push([`⏰ 14일+ 미해결 ${blk.risks.overdue.length}건`, blk.risks.overdue.map(o => `${o.company}(${o.daysOpen}일)`).join(', ')]);
            }
            if (blk.risks.reorderSoon.length === 0 && blk.risks.contractExpiring.length === 0 && blk.risks.overdue.length === 0) {
              rows.push(['', '현재 리스크 없음']);
            }
            return rows;
          }),
          [],
          // ── 부록: 상세 실적 ──
          ['[부록] 금주 수주 상세'],
          ['고객명', '제품군', '수주금액', '담당자', '오더일'],
          ...weeklyData.weekOrders.map(o => {
            const acc = accounts.find(a => a.id === o.account_id);
            return [o.customer_name || acc?.company_name || '?', o.product_category || '', o.order_amount || 0, o.sales_rep || '', o.order_date || ''];
          }),
          ...(weeklyData.weekOrders.length === 0 ? [['', '', '금주 수주 없음', '', '']] : []),
          [],
          ['[부록] 담당자별 활동 요약'],
          ['담당자', '컨택건수', '수주활동', '크로스셀링', '주요 내용'],
          ...Object.entries(weeklyData.repActivity)
            .filter(([, v]) => v.contacts > 0)
            .map(([rep, v]) => [rep, v.contacts, v.orderActivity, v.crossSelling, v.latestContent]),
          [],
          ...(planSummary ? [
            ['[부록] 사업계획 YTD 진도'],
            ['담당자', 'YTD목표', 'YTD실적', '달성률'],
            ...Object.entries(planSummary.byRep)
              .filter(([, v]) => v.ytdTarget > 0 || v.ytdActual > 0)
              .map(([rep, v]) => [rep, v.ytdTarget, v.ytdActual, v.ytdTarget > 0 ? `${pct(v.ytdActual, v.ytdTarget)}%` : '-']),
          ] : []),
        ];
        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws['!cols'] = [{ wch: 28 }, { wch: 14 }, { wch: 28 }, { wch: 50 }, { wch: 10 }, { wch: 12 }];
        // 합계 행 강조 (merge 불가하므로 볼드 처리는 뷰어에서)
        XLSX.utils.book_append_sheet(wb, ws, `주간종합_(${wkShort})`);

      } else {
        const mR = monthlyReportData;
        const mmShort = `${mR.selMonth}월`;

        // ── Sheet 1: 매출-수주 Raw (값) ──
        const rawRows = [
          ['수주 Raw 데이터', `${mR.monthLabel} (${mR.monthOrders.length}건)`],
          [],
          ['수주번호', '오더일', '고객명', '담당자', '팀', '지역', '국가', '제품군', '수량', '단가', '수주금액', '통화', '상태'],
          ...mR.monthOrders.map(o => {
            const acc = accounts.find(a => a.id === o.account_id);
            const plan = findPlanForOrder(o);
            return [
              o.order_number || '', o.order_date || '', o.customer_name || acc?.company_name || '',
              o.sales_rep || '', plan?.team || '', o.region || '', o.country || '',
              o.product_category || '', o.quantity || 0, o.unit_price || 0, o.order_amount || 0,
              o.currency || 'KRW', o.status || '',
            ];
          }),
        ];
        const wsRaw = XLSX.utils.aoa_to_sheet(rawRows);
        wsRaw['!cols'] = [{ wch: 14 }, { wch: 12 }, { wch: 28 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 8 }, { wch: 10 }];
        XLSX.utils.book_append_sheet(wb, wsRaw, '매출-수주 Raw (값)');

        // ── Sheet 2: 월간종합_(MM월) ──
        const rows = [
          [`${mR.monthLabel} 영업본부 월간 보고`, '', '', '', '', '', '', '', '', '', '', '', '', ''],
          [`출력일: ${new Date().toISOString().slice(0, 10)}`],
          [],
          // ── 섹션 A: Executive Summary ──
          ['■ 0. 이번 달 핵심 요약', '', '', '', '', '', '', '', '', '', '', '', '', ''],
          ['핵심 메시지 1', execSummary.msg1 || ''],
          ['핵심 메시지 2', execSummary.msg2 || ''],
          ['핵심 메시지 3', execSummary.msg3 || ''],
          ['종합 판단', execSummary.status || ''],
          ['다음 달 집중 과제', execSummary.nextMonthFocus || ''],
          [],
          // ── 섹션 B-1: 월별 수주 실적 현황 ──
          ['■ 1. 수주현황 — 월별 실적', '', '', '', '', '', '', '', '', '', '', '', '', '[단위: 백만원]'],
          ['구분', ...mR.monthlyTrend.map(t => `${t.month}월`), '합계'],
          ['전년실적', ...mR.monthlyTrend.map(t => Math.round(t.prevYearActual / 1e6)), Math.round(mR.trendTotal.prevYearActual / 1e6)],
          ['목표', ...mR.monthlyTrend.map(t => Math.round(t.target / 1e6)), Math.round(mR.trendTotal.target / 1e6)],
          ['실적', ...mR.monthlyTrend.map(t => Math.round(t.actual / 1e6)), Math.round(mR.trendTotal.actual / 1e6)],
          ['전년대비(%)', ...mR.monthlyTrend.map(t => t.prevYearActual > 0 ? `${t.yoyPct}%` : '-'), mR.trendTotal.prevYearActual > 0 ? `${Math.round((mR.trendTotal.actual / mR.trendTotal.prevYearActual) * 100)}%` : '-'],
          ['목표대비(%)', ...mR.monthlyTrend.map(t => t.target > 0 ? `${t.targetPct}%` : '-'), mR.trendTotal.target > 0 ? `${Math.round((mR.trendTotal.actual / mR.trendTotal.target) * 100)}%` : '-'],
          [],
          // ── 섹션 B-2: 팀별 월간 실적 ──
          [`■ 2. 팀별 월간 실적 (${mR.monthLabel})`],
          ['팀', '목표', '실적', '달성률', '전년 동월', '전년대비'],
          ...mR.teamRows.map(r => [
            r.display,
            Math.round(r.target / 1e6),
            Math.round(r.actual / 1e6),
            r.target > 0 ? `${r.achieveRate}%` : '-',
            Math.round(r.prevYearActual / 1e6),
            r.prevYearActual > 0 ? `${r.yoyRate}%` : '-',
          ]),
          ['Total',
            Math.round(mR.teamTotal.target / 1e6),
            Math.round(mR.teamTotal.actual / 1e6),
            mR.teamTotal.target > 0 ? `${pct(mR.teamTotal.actual, mR.teamTotal.target)}%` : '-',
            Math.round(mR.teamTotal.prevYearActual / 1e6),
            mR.teamTotal.prevYearActual > 0 ? `${pct(mR.teamTotal.actual, mR.teamTotal.prevYearActual)}%` : '-',
          ],
          [],
          // ── 섹션 C: 팀별 월간 활동 분석 ──
          ['■ 3. 팀별 월간 활동 분석'],
          ['팀', '총 Activity', '신규 계약', 'Cross-selling', '미해결 이슈', '주요 고객 컨택'],
          ...TEAM_ORDER.map(team => {
            const t = mR.teamActivity[team];
            return [t.display, `${t.total}건`, `${t.newContract}건`, `${t.crossSelling}건`, `${t.openIssues}건`, `${t.contactedCount}사`];
          }),
          [],
          ['[팀별 주요 이슈]'],
          ...TEAM_ORDER.flatMap(team => {
            const t = mR.teamActivity[team];
            if (t.majorIssues.length === 0) return [[`[${t.display}]`, '없음']];
            return [
              [`[${t.display}]`, '', '', '', '', ''],
              ...t.majorIssues.map(iss => ['', iss.company, iss.type, iss.content]),
            ];
          }),
          [],
          // ── 섹션 D: 주요 거래처별 실적 ──
          ['■ 4. 주요 거래처별 수주 현황 (상위 10사)'],
          ['순위', '거래처명', '당월 수주', '전월 수주', '증감률'],
          ...mR.topAccounts.map((a, i) => [
            i + 1, a.name, Math.round(a.thisMonth / 1e6), Math.round(a.lastMonth / 1e6),
            a.changeRate === null ? '신규' : `${a.changeRate > 0 ? '+' : ''}${a.changeRate}%`,
          ]),
          [],
          // ── 섹션 E: 다음 달 사업 계획 ──
          ['■ 5. 다음 달 주요 계획'],
          ['[해외영업팀]', nextMonthPlan.overseas || ''],
          ['[국내영업팀]', nextMonthPlan.domestic || ''],
          ['[영업지원팀]', nextMonthPlan.support || ''],
          [],
          ...(mR.reorderSoon.length > 0 ? [
            ['※ 재구매 임박 고객 (D-30 이내)'],
            ...mR.reorderSoon.map(a => ['', a.account?.company_name || '', a.msg]),
            [],
          ] : []),
          ...(mR.contractExpiringSoon.length > 0 ? [
            ['※ 계약 만료 임박 (D-60 이내)'],
            ['', '고객명', '제품군', 'D-day', '만료일'],
            ...mR.contractExpiringSoon.map(c => ['', c.company, c.product, `D-${c.daysLeft}`, c.expiry]),
          ] : []),
        ];
        const ws = XLSX.utils.aoa_to_sheet(rows);
        ws['!cols'] = [{ wch: 22 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 15 }];
        XLSX.utils.book_append_sheet(wb, ws, `월간종합_(${mmShort})`);

        // Cross-Selling sheet
        if (monthlyData.csTopOpps?.length > 0) {
          const csRows = [
            ['Cross-Selling 현황'],
            [],
            ['상태', '건수', '금액'],
            ...Object.entries(monthlyData.csStats).map(([st, v]) => [st, v.count, v.amount]),
            [],
            ['[Top 기회]'],
            ['고객명', '타겟 제품', '상태', '예상 금액'],
            ...monthlyData.csTopOpps.slice(0, 15).map(o => [o.company, o.product, o.status, o.amount]),
          ];
          const wcs = XLSX.utils.aoa_to_sheet(csRows);
          wcs['!cols'] = [{ wch: 25 }, { wch: 15 }, { wch: 12 }, { wch: 18 }];
          XLSX.utils.book_append_sheet(wb, wcs, '크로스셀링');
        }

        // FCST vs Actual sheet
        if (monthlyData.fcstVsActual?.length > 0) {
          const fcstRows = [
            ['FCST vs Actual (당분기)'],
            [],
            ['고객명', '예측금액', '실적금액', '차이', '비고'],
            ...monthlyData.fcstVsActual.map(f => [f.company_name, f.forecast, f.actual, f.diff, f.note || '']),
          ];
          const wfc = XLSX.utils.aoa_to_sheet(fcstRows);
          wfc['!cols'] = [{ wch: 25 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 25 }];
          XLSX.utils.book_append_sheet(wb, wfc, 'FCST vs Actual');
        }

        // Deep GAP Analysis sheets
        if (gapAnalysisData) {
          // GAP-1: 원인분석 sheet
          const gapRows = [
            ['심층 Gap 분석 — 원인분석'],
            [],
            ['원인', '건수', '영향금액', '관련 고객'],
            ...gapAnalysisData.causeRanking.map(c => [
              `${c.icon} ${c.label}`, c.count, c.totalGap, c.customers.slice(0, 5).join(', ') + (c.customers.length > 5 ? ` 외 ${c.customers.length - 5}` : ''),
            ]),
          ];
          // GAP-2: 고객별 심층분석
          if (gapAnalysisData.topGapCustomers.length > 0) {
            gapRows.push([], [], ['[고객별 심층분석 — Gap 상위]']);
            gapRows.push(['고객명', '담당', 'YTD Gap', '달성률', 'Gap 원인', 'Score', '미비정보', '액션플랜']);
            gapAnalysisData.topGapCustomers.forEach(cg => {
              const causes = (cg.gapAnalysis?.causes || []).map(k => GAP_CAUSES.find(c => c.key === k)).filter(Boolean);
              const missingInfo = gapAnalysisData.getMissingIntelligence(cg.account);
              const actionPlan = (cg.gapAnalysis?.action_plan || []).filter(a => a.text?.trim());
              const actionDone = actionPlan.filter(a => a.done).length;
              gapRows.push([
                cg.name, cg.rep, cg.ytdGap, `${cg.achieveRate}%`,
                causes.map(c => c.label).join(', ') || '미분석',
                `${cg.score}%`,
                missingInfo.slice(0, 3).map(m => m.category).join(', ') || '완비',
                actionPlan.length > 0 ? `${actionDone}/${actionPlan.length} 완료` : '미설정',
              ]);
            });
          }
          const wg1 = XLSX.utils.aoa_to_sheet(gapRows);
          wg1['!cols'] = [{ wch: 25 }, { wch: 10 }, { wch: 18 }, { wch: 12 }, { wch: 25 }, { wch: 10 }, { wch: 25 }, { wch: 15 }];
          XLSX.utils.book_append_sheet(wb, wg1, 'Gap 원인·고객분석');

          // GAP-3: 기회 파이프라인 sheet
          if (gapAnalysisData.allOpportunities.length > 0) {
            const oppRows = [
              ['기회 파이프라인 (Gap 만회)', '', '', '', '가중합계:', gapAnalysisData.totalOppWeighted],
              [],
              ['[유형별 요약]'],
              ['유형', '건수', '총 금액', '가중 금액'],
              ...gapAnalysisData.oppSummary.map(o => [o.label, o.count, o.totalAmount, Math.round(o.weightedAmount)]),
              [],
              ['[주요 기회 상세]'],
              ['고객명', '유형', '품목', '예상금액', '확률', '가중금액', '예상시기'],
              ...gapAnalysisData.allOpportunities
                .sort((a, b) => (b.amount * b.probability) - (a.amount * a.probability))
                .slice(0, 20)
                .map(opp => {
                  const typeInfo = OPPORTUNITY_TYPES.find(t => t.key === opp.type);
                  return [opp.company, typeInfo?.label || opp.type, opp.product || '', opp.amount || 0, `${opp.probability || 0}%`, Math.round((opp.amount || 0) * (opp.probability || 0) / 100), opp.expected_date || ''];
                }),
            ];
            const wg2 = XLSX.utils.aoa_to_sheet(oppRows);
            wg2['!cols'] = [{ wch: 25 }, { wch: 15 }, { wch: 12 }, { wch: 18 }, { wch: 10 }, { wch: 18 }, { wch: 12 }];
            XLSX.utils.book_append_sheet(wb, wg2, '기회 파이프라인');
          }

          // GAP-4: AM별 활동 품질 sheet
          const amEntries = Object.entries(gapAnalysisData.amMetrics);
          if (amEntries.length > 0) {
            const amRows = [
              ['AM별 활동 품질 지표'],
              [],
              ['담당자', '고객수', '90일 컨택', '고객당 빈도', '평균 Score', 'YTD 달성률', '주요 Gap 원인'],
              ...amEntries
                .sort((a, b) => b[1].achieveRate - a[1].achieveRate)
                .map(([rep, m]) => [
                  rep, m.accountCount, `${m.contactCount90d}건`, m.avgContactFreq,
                  `${m.avgScore}%`,
                  m.ytdTarget > 0 ? `${m.achieveRate}%` : '-',
                  m.gapCauses.map(([k, cnt]) => {
                    const c = GAP_CAUSES.find(gc => gc.key === k);
                    return `${c?.label || k}(${cnt})`;
                  }).join(', ') || '-',
                ]),
            ];
            const wg3 = XLSX.utils.aoa_to_sheet(amRows);
            wg3['!cols'] = [{ wch: 12 }, { wch: 8 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 30 }];
            XLSX.utils.book_append_sheet(wb, wg3, 'AM 활동 품질');
          }
        }
      }

      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const fileName = tab === 'weekly'
        ? `영업본부_주간회의_보고자료_${sectionAData.weekLabel}_v1_${dateStr}.xlsx`
        : `월간자료_${monthlyReportData.selYear}년_${String(monthlyReportData.selMonth).padStart(2, '0')}월_영업본부_v1_${dateStr}.xlsx`;
      XLSX.writeFile(wb, fileName);
    } catch (err) {
      console.error('Excel 다운로드 실패:', err);
    }
  };

  // v3.17.5: Open 이슈를 다음달 계획 (team_task)으로 등록하는 헬퍼
  const registerAsNextMonthTask = (team, content, accountId, dueDate) => {
    if (!saveTeamTask) {
      showToast?.('TASK 저장 기능 사용 불가', 'error');
      return;
    }
    const now = new Date();
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const nextYM = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}`;
    const nowIso = new Date().toISOString();
    const task = {
      id: `task_${nextYM}_${team}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      year_month: nextYM,
      team,
      task_type: 'open_issue_followup',
      content: content || '(내용 미입력)',
      assignee: '',
      due_date: dueDate || '',
      priority: 'P2',
      status: 'Open',
      source_account_id: accountId || '',
      source: 'open_issue_register',
      created_at: nowIso,
      updated_at: nowIso,
    };
    saveTeamTask(task);
    showToast?.(`📌 ${nextYM} 계획에 등록됨: ${(content || '').slice(0, 30)}`, 'success');
  };

  // v3.17.2: PPT 다운로드 기능 제거 (사용자 요청 — 추후 보완 예정)
  //   pptxgenjs 의존성 + src/lib/pptExport.js 모듈은 보존 (재활성화 가능)

  /* ══════════════════════════════
     RENDER
     ══════════════════════════════ */
  // v3.18: 데이터 무결성 배너는 Settings로 이동 (사용자 요청)

  return (
    <div>
      {/* Tab bar + download */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 4 }}>
          <button className={`topbar-tab ${tab === 'weekly' ? 'active' : ''}`} onClick={() => setTab('weekly')}>주간 리포트</button>
          <button className={`topbar-tab ${tab === 'monthly' ? 'active' : ''}`} onClick={() => setTab('monthly')}>월간 리포트</button>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button className="btn btn-ghost" onClick={() => window.print()} style={{ fontSize: 11 }}>인쇄</button>
          <button className="btn btn-success" onClick={handleExcelDownload}>Excel 다운로드</button>
          {/* v3.17.2: PPT 다운로드 버튼 제거 — 추후 보완 예정 */}
        </div>
      </div>

      {/* Print header (hidden on screen) */}
      <div className="print-header" style={{ display: 'none' }}>
        <h1>Bio Protech 영업본부 {tab === 'weekly' ? '주간' : '월간'} 리포트</h1>
        <div className="print-subtitle">
          {tab === 'weekly' ? `${weeklyData.weekStart} ~ ${weeklyData.weekEnd}` : monthlyData.thisMonthStr}
          {' | '}출력일: {new Date().toISOString().slice(0, 10)}
        </div>
      </div>

      {/* ═══════════════════════════════════════════════
         WEEKLY REPORT
         ═══════════════════════════════════════════════ */}
      {tab === 'weekly' && (
        <div>
          {/* ── 주차 네비게이터 ── */}
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 16,
            marginBottom: 16, padding: '10px 0',
          }}>
            <button className="btn btn-ghost" onClick={() => setWeekOffset(w => w - 1)} style={{ fontSize: 13, padding: '6px 12px' }}>◀ 이전 주</button>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', minWidth: 200, textAlign: 'center' }}>
              {sectionAData.weekLabel} ({sectionAData.wkStart} ~ {sectionAData.wkEnd})
            </div>
            <button className="btn btn-ghost" onClick={() => setWeekOffset(w => w + 1)} style={{ fontSize: 13, padding: '6px 12px' }} disabled={weekOffset >= 0}>다음 주 ▶</button>
            {weekOffset !== 0 && (
              <button className="btn btn-ghost" onClick={() => setWeekOffset(0)} style={{ fontSize: 11, padding: '4px 8px', color: 'var(--text3)' }}>이번 주로</button>
            )}
          </div>

          {/* ── KPI 카드 (월간 MTD + YTD 진도) — v3.15.1: 주간 수주 제거 (ProMES는 월 단위 집계) ── */}
          <div className="kpi-grid" style={{ gridTemplateColumns: hasPlan ? 'repeat(4, 1fr)' : 'repeat(2, 1fr)', marginBottom: 16 }}>
            {/* v3.17.1: 금주 활동 — 담당자별 break down 헤드 표시 */}
            <div className="kpi">
              <div className="kpi-label">금주 활동</div>
              <div className="kpi-value">{weeklyData.weekActivityCount}</div>
              {(weeklyData.activitiesByRep || []).length > 0 ? (
                <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {weeklyData.activitiesByRep.map(({ rep, count }) => (
                    <span key={rep} style={{
                      fontSize: 9, padding: '1px 6px', borderRadius: 10,
                      background: 'rgba(46,125,50,0.08)', color: 'var(--text2)',
                      fontWeight: 600,
                    }}>
                      {rep} <strong style={{ color: 'var(--accent)' }}>{count}</strong>
                    </span>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 10, color: 'var(--text3)' }}>컨택건수</div>
              )}
            </div>
            {/* v3.17.1: Open 이슈 — 담당자별 break down */}
            <div className={`kpi ${weeklyData.openIssueCount > 0 ? 'red' : 'green'}`}>
              <div className="kpi-label">Open 이슈</div>
              <div className="kpi-value">{weeklyData.openIssueCount}</div>
              {(weeklyData.openIssuesByRep || []).length > 0 && (
                <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {weeklyData.openIssuesByRep.map(({ rep, count }) => (
                    <span key={rep} style={{
                      fontSize: 9, padding: '1px 6px', borderRadius: 10,
                      background: count >= 5 ? 'rgba(220,38,38,0.1)' : count >= 3 ? 'rgba(217,119,6,0.1)' : 'rgba(0,0,0,0.05)',
                      color: count >= 5 ? 'var(--red)' : count >= 3 ? '#d97706' : 'var(--text2)',
                      fontWeight: 600,
                    }}>
                      {rep} <strong>{count}</strong>
                    </span>
                  ))}
                </div>
              )}
            </div>
            {hasPlan && (
              <div className={`kpi ${pctColor(sectionAData.mtdPct)}`}>
                <div className="kpi-label">MTD 달성률 (당월)</div>
                <div className="kpi-value">{sectionAData.mtdPct}%</div>
                <div style={{ fontSize: 10, color: 'var(--text3)' }}>{fmtKRW(sectionAData.mtdActual)} / {fmtKRW(sectionAData.mtdTarget)}</div>
              </div>
            )}
            {hasPlan && (() => {
              // v3.15: YTD 진도율 카드 — 사업계획 월별 누적 vs 실적
              const s = sectionAData.ytdOrderStatus;
              const bgColor = s === 'on_track' ? 'green'
                : s === 'caution' ? 'yellow'
                : s === 'behind' ? 'red' : '';
              const statusLabel = s === 'on_track' ? '🟢 정상'
                : s === 'caution' ? '🟡 주의'
                : s === 'behind' ? '🔴 위험' : '목표 없음';
              return (
                <div className={`kpi ${bgColor}`}>
                  <div className="kpi-label">📈 YTD 진도 ({sectionAData.monday.getMonth() + 1}월)</div>
                  <div className="kpi-value" style={{ fontSize: 22 }}>{sectionAData.ytdOrderPct}%</div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', lineHeight: 1.4 }}>
                    <div>{statusLabel}</div>
                    <div>실적 {fmtKRW(sectionAData.ytdOrderActual)} / 목표 {fmtKRW(sectionAData.ytdOrderTarget)}</div>
                    {sectionAData.ytdOrderShortage > 0 && (
                      <div style={{ color: 'var(--red)', fontWeight: 700 }}>▼ {fmtKRW(sectionAData.ytdOrderShortage)}</div>
                    )}
                    {sectionAData.ytdOrderSurplus > 0 && (
                      <div style={{ color: 'var(--green, #16a34a)', fontWeight: 700 }}>▲ {fmtKRW(sectionAData.ytdOrderSurplus)}</div>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>

          {/* ══ 분기별 진행 현황 ══ */}
          {hasPlan && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>■ 분기별 진행 현황 ({sectionAData.monday.getFullYear()}년)</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[단위: 백만원 / %]</span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 80 }} rowSpan={2}>분기</th>
                      <th style={{ minWidth: 70 }} rowSpan={2}>사업부</th>
                      <th colSpan={3} style={{ textAlign: 'center', background: 'rgba(46,125,50,0.06)' }}>🆕 수주</th>
                      <th colSpan={3} style={{ textAlign: 'center', background: 'rgba(37,99,235,0.06)', borderLeft: '2px solid var(--border)' }}>💰 매출</th>
                      <th style={{ textAlign: 'left', paddingLeft: 12 }} rowSpan={2}>상태</th>
                    </tr>
                    <tr>
                      <th style={{ textAlign: 'right' }}>목표</th>
                      <th style={{ textAlign: 'right' }}>실적</th>
                      <th style={{ textAlign: 'right' }}>달성률</th>
                      <th style={{ textAlign: 'right', borderLeft: '2px solid var(--border)' }}>목표</th>
                      <th style={{ textAlign: 'right' }}>실적</th>
                      <th style={{ textAlign: 'right' }}>달성률</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      // v3.30: 사업부(해외/BPU/국내) sub-row 매핑
                      const BIZ = [
                        { label: '해외', orderKey: '해외영업', salesKey: '해외' },
                        { label: 'BPU', orderKey: '영업지원', salesKey: 'BPU' },
                        { label: '국내', orderKey: '국내영업', salesKey: '국내' },
                      ];
                      // 분기별 사업부 breakdown + 분기 소계
                      const quarterRows = sectionAData.quarterData.map((q, i) => {
                        const sq = sectionAData.salesQuarterData[i] || { target: 0, actual: 0, achieveRate: 0, byTeam: {} };
                        const statusLabel = q.status === 'done' ? '✅ 완료' : q.status === 'active' ? '🔵 진행중' : '⏸ 예정';
                        const statusColor = q.status === 'done' ? 'var(--text2)' : q.status === 'active' ? 'var(--accent)' : 'var(--text3)';
                        const qBg = q.status === 'active' ? 'rgba(46,125,50,0.04)' : 'transparent';
                        return (
                          <Fragment key={q.q}>
                            {BIZ.map((b, bi) => {
                              const od = q.byTeam?.[b.orderKey] || { target: 0, actual: 0, achieveRate: 0 };
                              const sd = sq.byTeam?.[b.salesKey] || { target: 0, actual: 0, achieveRate: 0 };
                              return (
                                <tr key={`q${q.q}-${b.label}`} style={{ background: qBg, fontSize: 11, color: 'var(--text2)' }}>
                                  {bi === 0 && (
                                    <td rowSpan={4} style={{ fontWeight: 600, color: q.status === 'active' ? 'var(--accent)' : undefined, verticalAlign: 'top', paddingTop: 8, borderTop: '2px solid var(--border)' }}>
                                      {q.label}
                                      <div style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                                        ({(q.q - 1) * 3 + 1}~{q.q * 3}월)
                                      </div>
                                    </td>
                                  )}
                                  <td style={{ paddingLeft: 12 }}>{b.label}</td>
                                  <td style={{ textAlign: 'right' }}>{fmtM(od.target)}</td>
                                  <td style={{ textAlign: 'right', color: od.actual > 0 ? 'var(--accent)' : 'var(--text3)' }}>{fmtM(od.actual)}</td>
                                  <td style={{ textAlign: 'right', ...achieveStyle(od.achieveRate) }}>
                                    {od.target > 0 ? `${od.achieveRate}%` : '-'}
                                  </td>
                                  <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)' }}>{fmtM(sd.target)}</td>
                                  <td style={{ textAlign: 'right', color: sd.actual > 0 ? '#2563eb' : 'var(--text3)' }}>{fmtM(sd.actual)}</td>
                                  <td style={{ textAlign: 'right', ...achieveStyle(sd.achieveRate) }}>
                                    {sd.target > 0 ? `${sd.achieveRate}%` : '-'}
                                  </td>
                                  {bi === 0 && (
                                    <td rowSpan={4} style={{ paddingLeft: 12, fontSize: 11, color: statusColor, fontWeight: 600, verticalAlign: 'top', paddingTop: 8, borderTop: '2px solid var(--border)' }}>
                                      {statusLabel}
                                    </td>
                                  )}
                                </tr>
                              );
                            })}
                            {/* 분기 소계 */}
                            <tr style={{ background: 'rgba(46,125,50,0.10)', fontWeight: 700, borderTop: '1px dashed var(--border)' }}>
                              <td style={{ paddingLeft: 12 }}>분기 소계</td>
                              <td style={{ textAlign: 'right' }}>{fmtM(q.target)}</td>
                              <td style={{ textAlign: 'right', color: q.actual > 0 ? 'var(--accent)' : 'var(--text3)' }}>{fmtM(q.actual)}</td>
                              <td style={{ textAlign: 'right', ...achieveStyle(q.achieveRate) }}>
                                {q.target > 0 ? `${q.achieveRate}%` : '-'}
                              </td>
                              <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)' }}>{fmtM(sq.target)}</td>
                              <td style={{ textAlign: 'right', color: sq.actual > 0 ? '#2563eb' : 'var(--text3)' }}>{fmtM(sq.actual)}</td>
                              <td style={{ textAlign: 'right', ...achieveStyle(sq.achieveRate) }}>
                                {sq.target > 0 ? `${sq.achieveRate}%` : '-'}
                              </td>
                            </tr>
                          </Fragment>
                        );
                      });
                      // 연간 합계 (사업부 sub-rows + 전체 합계)
                      const yearByOrder = {}; const yearBySales = {};
                      BIZ.forEach(b => {
                        yearByOrder[b.orderKey] = { target: 0, actual: 0 };
                        yearBySales[b.salesKey] = { target: 0, actual: 0 };
                      });
                      sectionAData.quarterData.forEach(q => {
                        BIZ.forEach(b => {
                          const od = q.byTeam?.[b.orderKey] || { target: 0, actual: 0 };
                          yearByOrder[b.orderKey].target += od.target;
                          yearByOrder[b.orderKey].actual += od.actual;
                        });
                      });
                      sectionAData.salesQuarterData.forEach(q => {
                        BIZ.forEach(b => {
                          const sd = q.byTeam?.[b.salesKey] || { target: 0, actual: 0 };
                          yearBySales[b.salesKey].target += sd.target;
                          yearBySales[b.salesKey].actual += sd.actual;
                        });
                      });
                      const t = sectionAData.quarterData.reduce((acc, q) => ({
                        target: acc.target + q.target, actual: acc.actual + q.actual,
                      }), { target: 0, actual: 0 });
                      const st = sectionAData.salesQuarterData.reduce((acc, q) => ({
                        target: acc.target + q.target, actual: acc.actual + q.actual,
                      }), { target: 0, actual: 0 });
                      const yearRows = (
                        <Fragment key="year-total">
                          {BIZ.map((b, bi) => {
                            const od = yearByOrder[b.orderKey];
                            const sd = yearBySales[b.salesKey];
                            const oRate = od.target > 0 ? Math.round((od.actual / od.target) * 100) : 0;
                            const sRate = sd.target > 0 ? Math.round((sd.actual / sd.target) * 100) : 0;
                            return (
                              <tr key={`year-${b.label}`} style={{ background: 'rgba(2,6,23,0.02)', fontSize: 11, color: 'var(--text2)' }}>
                                {bi === 0 && (
                                  <td rowSpan={4} style={{ fontWeight: 700, verticalAlign: 'top', paddingTop: 8, borderTop: '3px double var(--border)' }}>연간 합계</td>
                                )}
                                <td style={{ paddingLeft: 12 }}>{b.label}</td>
                                <td style={{ textAlign: 'right' }}>{fmtM(od.target)}</td>
                                <td style={{ textAlign: 'right', color: od.actual > 0 ? 'var(--accent)' : 'var(--text3)' }}>{fmtM(od.actual)}</td>
                                <td style={{ textAlign: 'right', ...achieveStyle(oRate) }}>
                                  {od.target > 0 ? `${oRate}%` : '-'}
                                </td>
                                <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)' }}>{fmtM(sd.target)}</td>
                                <td style={{ textAlign: 'right', color: sd.actual > 0 ? '#2563eb' : 'var(--text3)' }}>{fmtM(sd.actual)}</td>
                                <td style={{ textAlign: 'right', ...achieveStyle(sRate) }}>
                                  {sd.target > 0 ? `${sRate}%` : '-'}
                                </td>
                                {bi === 0 && <td rowSpan={4}></td>}
                              </tr>
                            );
                          })}
                          {/* 전체 합계 */}
                          <tr style={{ background: 'rgba(46,125,50,0.14)', fontWeight: 700, borderTop: '1px dashed var(--border)' }}>
                            <td style={{ paddingLeft: 12 }}>전체 합계</td>
                            <td style={{ textAlign: 'right' }}>{fmtM(t.target)}</td>
                            <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(t.actual)}</td>
                            <td style={{ textAlign: 'right', ...achieveStyle(pct(t.actual, t.target)) }}>
                              {t.target > 0 ? `${pct(t.actual, t.target)}%` : '-'}
                            </td>
                            <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)' }}>{fmtM(st.target)}</td>
                            <td style={{ textAlign: 'right', color: '#2563eb' }}>{fmtM(st.actual)}</td>
                            <td style={{ textAlign: 'right', ...achieveStyle(pct(st.actual, st.target)) }}>
                              {st.target > 0 ? `${pct(st.actual, st.target)}%` : '-'}
                            </td>
                          </tr>
                        </Fragment>
                      );
                      return [...quarterRows, yearRows];
                    })()}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ══ 섹션 A — 매출·수주 현황 ══ */}
          {hasPlan && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>■ 1. 수주 현황</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[단위: 백만원 / %]</span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 90 }}>구분</th>
                      <th style={{ textAlign: 'right' }}>당월 누적</th>
                      <th style={{ textAlign: 'right' }}>당월 목표</th>
                      <th style={{ textAlign: 'right' }}>달성률</th>
                      <th style={{ textAlign: 'right', minWidth: 100 }}>수주 예측 ✏️</th>
                      <th style={{ minWidth: 140 }}>비고 ✏️</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sectionAData.displayTeams.map(team => {
                      const d = sectionAData.teamData[team];
                      const rate = pct(d.monthCum, d.monthTarget);
                      return (
                        <tr key={team}>
                          <td style={{ fontWeight: 600 }}>{TEAM_DISPLAY[team] || team}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(d.monthCum)}</td>
                          <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtM(d.monthTarget)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(rate) }}>{d.monthTarget > 0 ? `${rate}%` : '-'}</td>
                          <td style={{ textAlign: 'right' }}>
                            <input
                              type="text"
                              value={weeklyForecast.orders?.[team] || ''}
                              onChange={(e) => updateWeeklyForecast('orders', team, e.target.value)}
                              placeholder="-"
                              style={{
                                width: 80, textAlign: 'right', fontSize: 12,
                                padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                                background: 'var(--bg)', color: 'var(--text)',
                              }}
                              title="해당 월 예측 수주액 — 본부장 직접 입력 (Firestore 자동 저장, 주차별)"
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={weeklyForecast.orders_notes?.[team] || ''}
                              onChange={(e) => updateWeeklyForecast('orders_notes', team, e.target.value)}
                              placeholder="이슈 메모"
                              style={{
                                width: '100%', minWidth: 130, fontSize: 12,
                                padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                                background: 'var(--bg)', color: 'var(--text)',
                              }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                    {/* 합계 행 */}
                    <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700 }}>
                      <td>합계</td>
                      <td style={{ textAlign: 'right' }}>{fmtM(sectionAData.total.monthCum)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtM(sectionAData.total.monthTarget)}</td>
                      <td style={{ textAlign: 'right', ...achieveStyle(pct(sectionAData.total.monthCum, sectionAData.total.monthTarget)) }}>
                        {sectionAData.total.monthTarget > 0 ? `${pct(sectionAData.total.monthCum, sectionAData.total.monthTarget)}%` : '-'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <input
                          type="text"
                          value={weeklyForecast.orders?.total || ''}
                          onChange={(e) => updateWeeklyForecast('orders', 'total', e.target.value)}
                          placeholder="-"
                          style={{
                            width: 80, textAlign: 'right', fontSize: 12, fontWeight: 700,
                            padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                            background: 'var(--bg)', color: 'var(--text)',
                          }}
                          title="합계 예측 수주액 — 직접 입력"
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={weeklyForecast.orders_notes?.total || ''}
                          onChange={(e) => updateWeeklyForecast('orders_notes', 'total', e.target.value)}
                          placeholder="이슈 메모"
                          style={{
                            width: '100%', minWidth: 130, fontSize: 12,
                            padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                            background: 'var(--bg)', color: 'var(--text)',
                          }}
                        />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                ※ ProMES는 월 단위 집계 · 수주 예측은 본부장 직접 입력 (주차별 Firestore 자동 저장) · 주차 이동 시 해당 주차 입력값 자동 불러옴
              </div>
            </div>
          )}

          {/* ══ 섹션 A-2 — 매출 현황 (B/L Date 기준, BEP·생산 CAPA 모니터링) ══ */}
          {hasPlan && sectionAData.hasSalesData && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>■ 1-2. 매출 현황</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[B/L Date 기준, 단위: 백만원 / %]</span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 110 }}>사업부</th>
                      <th style={{ textAlign: 'right' }}>당월 누적</th>
                      <th style={{ textAlign: 'right' }}>당월 목표</th>
                      <th style={{ textAlign: 'right' }}>달성률</th>
                      <th style={{ textAlign: 'right', minWidth: 100 }}>매출 예측 ✏️</th>
                      <th style={{ minWidth: 140 }}>비고 ✏️</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sectionAData.displaySalesTeams.map(team => {
                      const d = sectionAData.salesTeamData[team];
                      const rate = pct(d.monthCum, d.monthTarget);
                      return (
                        <tr key={team}>
                          <td style={{ fontWeight: 600 }}>{SALES_TEAM_DISPLAY[team] || team}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(d.monthCum)}</td>
                          <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtM(d.monthTarget)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(rate) }}>{d.monthTarget > 0 && d.monthCum > 0 ? `${rate}%` : '-'}</td>
                          <td style={{ textAlign: 'right' }}>
                            <input
                              type="text"
                              value={weeklyForecast.sales?.[team] || ''}
                              onChange={(e) => updateWeeklyForecast('sales', team, e.target.value)}
                              placeholder="-"
                              style={{
                                width: 80, textAlign: 'right', fontSize: 12,
                                padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                                background: 'var(--bg)', color: 'var(--text)',
                              }}
                              title="해당 월 예측 매출액 — 직접 입력"
                            />
                          </td>
                          <td>
                            <input
                              type="text"
                              value={weeklyForecast.sales_notes?.[team] || ''}
                              onChange={(e) => updateWeeklyForecast('sales_notes', team, e.target.value)}
                              placeholder="이슈 메모"
                              style={{
                                width: '100%', minWidth: 130, fontSize: 12,
                                padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                                background: 'var(--bg)', color: 'var(--text)',
                              }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                    {/* 합계 행 */}
                    <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700 }}>
                      <td>합계</td>
                      <td style={{ textAlign: 'right' }}>{fmtM(sectionAData.salesTotal.monthCum)}</td>
                      <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtM(sectionAData.salesTotal.monthTarget)}</td>
                      <td style={{ textAlign: 'right', ...achieveStyle(pct(sectionAData.salesTotal.monthCum, sectionAData.salesTotal.monthTarget)) }}>
                        {sectionAData.salesTotal.monthTarget > 0 && sectionAData.salesTotal.monthCum > 0 ? `${pct(sectionAData.salesTotal.monthCum, sectionAData.salesTotal.monthTarget)}%` : '-'}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <input
                          type="text"
                          value={weeklyForecast.sales?.total || ''}
                          onChange={(e) => updateWeeklyForecast('sales', 'total', e.target.value)}
                          placeholder="-"
                          style={{
                            width: 80, textAlign: 'right', fontSize: 12, fontWeight: 700,
                            padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                            background: 'var(--bg)', color: 'var(--text)',
                          }}
                          title="합계 예측 매출액 — 직접 입력"
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={weeklyForecast.sales_notes?.total || ''}
                          onChange={(e) => updateWeeklyForecast('sales_notes', 'total', e.target.value)}
                          placeholder="이슈 메모"
                          style={{
                            width: '100%', minWidth: 130, fontSize: 12,
                            padding: '2px 6px', border: '1px solid var(--border)', borderRadius: 4,
                            background: 'var(--bg)', color: 'var(--text)',
                          }}
                        />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                ※ 매출: Import S시트(B/L Date 기준, 매출금액 확정분) /
                {sectionAData.salesTargetSource === 'team_sales'
                  ? ' 목표: 사업계획 월별매출 시트(사업부별)'
                  : sectionAData.salesTargetSource === 'fallback_order_target'
                  ? <span style={{ color: '#d97706' }}> 목표: <strong>수주목표 기반 대체</strong> (사업계획 월별매출 시트 Import 시 별도 매출목표로 교체됨)</span>
                  : ' 매출 목표 없음'}
              </div>
            </div>
          )}

          {hasPlan && !sectionAData.hasSalesData && (
            <div style={{ marginBottom: 16, padding: '8px 12px', background: 'var(--bg2)', borderRadius: 6, fontSize: 11, color: 'var(--text3)' }}>
              ⚠ 매출(S시트) 데이터가 import되지 않았습니다. 설정 → 영업현황 Import에서 S시트를 포함한 파일을 업로드하세요.
            </div>
          )}

          {/* ══ 섹션 1-3 — 담당자별 당월 실적 (금주 시점, 신 분류 체계) ══ */}
          {sectionAData.weekRepRows && sectionAData.weekRepRows.length > 0 && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>■ 1-3. 담당자별 당월 수주 실적</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                  ({sectionAData.monthStr} 기준, 달성률 순, 단위: 백만원)
                </span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 110 }}>담당자 / 버킷</th>
                      <th style={{ textAlign: 'right' }}>당월 목표</th>
                      <th style={{ textAlign: 'right' }}>금주 신규</th>
                      <th style={{ textAlign: 'right' }}>당월 누적</th>
                      <th style={{ textAlign: 'right' }}>달성률</th>
                      <th style={{ textAlign: 'right' }}>Gap</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sectionAData.weekRepRows.map((r) => {
                      const gap = r.monthTarget - r.monthActual;
                      const monthPct = r.monthTarget > 0 ? Math.round((r.monthActual / r.monthTarget) * 100) : 0;
                      const details = r.isNew ? sectionAData.wkNewDetails[r.label] : sectionAData.wkEtcDetails[r.label];
                      const hasDrill = r.isBucket && details && details.length > 0;
                      const isOpen = repDrillOpen[`w-${r.label}`];
                      return (
                        <>
                          <tr key={r.label} style={{ background: r.isBucket ? 'var(--bg2)' : undefined }}>
                            <td style={{ fontWeight: 600 }}>
                              {hasDrill ? (
                                <button onClick={() => toggleRepDrill(`w-${r.label}`)}
                                  style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600, color: r.isNew ? '#2563eb' : 'var(--accent)', padding: 0 }}>
                                  {isOpen ? '▾' : '▸'} {r.label}
                                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400, marginLeft: 4 }}>({details.length}사)</span>
                                </button>
                              ) : (
                                <span style={{ color: r.isBucket ? (r.isNew ? '#2563eb' : 'var(--text2)') : undefined }}>{r.label}</span>
                              )}
                            </td>
                            <td style={{ textAlign: 'right' }}>{fmtM(r.monthTarget)}</td>
                            <td style={{ textAlign: 'right', fontWeight: 600, color: r.weekActual > 0 ? 'var(--accent)' : 'var(--text3)' }}>{fmtM(r.weekActual)}</td>
                            <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.monthActual)}</td>
                            <td style={{ textAlign: 'right', ...achieveStyle(monthPct) }}>{r.monthTarget > 0 ? `${monthPct}%` : '-'}</td>
                            <td style={{ textAlign: 'right', fontWeight: 600, color: gap > 0 ? 'var(--red)' : gap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                              {r.monthTarget === 0 && r.monthActual === 0 ? '-' : gap > 0 ? `-${fmtM(gap)}` : gap < 0 ? `+${fmtM(-gap)}` : '0'}
                            </td>
                          </tr>
                          {isOpen && hasDrill && (
                            <tr key={`${r.label}-wk-drill`}>
                              <td colSpan={6} style={{ padding: 8, background: r.isNew ? 'rgba(219,234,254,0.3)' : 'rgba(254,243,199,0.2)', borderTop: '1px dashed var(--border)' }}>
                                <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text2)', marginBottom: 6 }}>
                                  {r.isNew ? '🆕 신규 고객 상세 (전년도 수주 無)' : '📋 기타 고객 상세 (사업계획 외)'}
                                </div>
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 }}>
                                  {details.map((c, j) => (
                                    <div key={j} style={{ fontSize: 11, padding: '3px 6px', background: 'var(--bg)', borderRadius: 4 }}>
                                      <a href="#" onClick={(e) => { e.preventDefault(); if (c.accountId) { const acc = accounts.find(a => a.id === c.accountId); if (acc) setEditingAccount(acc); } }}
                                        style={{ color: c.accountId ? 'var(--accent)' : 'var(--text)', textDecoration: 'none', fontWeight: 600 }}>
                                        {c.name}
                                      </a>
                                      <span style={{ float: 'right', fontWeight: 600 }}>{fmtM(c.amount)}</span>
                                      <span style={{ fontSize: 9, color: 'var(--text3)', display: 'block' }}>{c.orderCount}건 (당월)</span>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                ※ 사업계획상 담당자 + 팀원으로 구성 · 계획 외 고객은 국내/해외 기타(전년도 수주 有) 또는 신규(전년도 수주 無)로 자동 분류 · ▸ 클릭 시 상세 펼치기
              </div>
            </div>
          )}

          {/* ══ 섹션 1-4 — 고객별 수주목표 진행 현황 (v3.25) ══ */}
          {/* 이번 달 수주목표가 있는 고객별: 목표 대비 실적(meet 여부) + 담당자 + 수주활동 정상 이행 점검 */}
          {(() => {
            const monthStr = sectionAData.monthStr;
            if (!monthStr) return null;
            const monthKey = monthStr.slice(5, 7);
            const plansWithTarget = customerPlans.filter(p => (p.targets?.[monthKey] || 0) > 0);
            if (plansWithTarget.length === 0) return null;
            const today = new Date();
            const rows = plansWithTarget.map(p => {
              const acc = accounts.find(a => a.id === p.account_id)
                || accounts.find(a => (a.company_name || '').toLowerCase().trim() === (p.customer_name || '').toLowerCase().trim());
              const accId = acc?.id || p.account_id;
              const target = p.targets[monthKey] || 0;
              const actual = orders
                .filter(o => o.account_id === accId && (o.order_date || '').startsWith(monthStr))
                .reduce((s, o) => s + (o.order_amount || 0), 0);
              const rate = target > 0 ? Math.round((actual / target) * 100) : 0;
              const rep = acc?.sales_rep || p.sales_rep || '미배정';
              const accActs = (activityLogs || []).filter(l => l.account_id === accId);
              const lastAct = accActs.slice().sort((a, b) =>
                (b.date || b.created_at || '').localeCompare(a.date || a.created_at || ''))[0];
              const lastActDate = lastAct ? (lastAct.date || lastAct.created_at || '').slice(0, 10) : '';
              const daysSince = lastActDate ? Math.floor((today - new Date(lastActDate)) / 86400000) : null;
              const openIssues = accActs.filter(l => l.status && l.status !== 'Closed').length;
              let statusColor, statusLabel;
              if (rate >= 100) { statusColor = 'var(--green, #16a34a)'; statusLabel = '✅ 달성'; }
              else if (daysSince !== null && daysSince <= 30) { statusColor = '#d97706'; statusLabel = '🟡 진행중'; }
              else { statusColor = 'var(--red)'; statusLabel = '🔴 점검필요'; }
              return { name: acc?.company_name || p.customer_name || '?', accId, acc, rep, target, actual, rate, openIssues, lastActDate, daysSince, statusColor, statusLabel };
            }).sort((a, b) => a.rate - b.rate);
            const totalTarget = rows.reduce((s, r) => s + r.target, 0);
            const totalActual = rows.reduce((s, r) => s + r.actual, 0);
            const totalPct = totalTarget > 0 ? Math.round((totalActual / totalTarget) * 100) : 0;
            const metCount = rows.filter(r => r.rate >= 100).length;
            const riskCount = rows.filter(r => r.statusLabel.includes('점검')).length;
            // v3.26: 사업계획 외 (목표 없는 고객의 당월 수주) — 전체 금액(■ 1)과 일치시킴
            const plannedAccIds = new Set(rows.map(r => r.accId).filter(Boolean));
            const etcByAcc = {};
            orders.filter(o => (o.order_date || '').startsWith(monthStr)).forEach(o => {
              if (o.account_id && plannedAccIds.has(o.account_id)) return; // 목표 보유 고객은 위에서 집계됨
              const key = o.account_id || o.customer_name || '?';
              if (!etcByAcc[key]) {
                const eacc = accounts.find(a => a.id === o.account_id);
                etcByAcc[key] = {
                  accId: o.account_id, acc: eacc,
                  name: eacc?.company_name || o.customer_name || '?',
                  rep: eacc?.sales_rep || o.sales_rep || '미배정',
                  actual: 0,
                };
              }
              etcByAcc[key].actual += o.order_amount || 0;
            });
            const etcRows = Object.values(etcByAcc).filter(e => e.actual > 0).sort((a, b) => b.actual - a.actual);
            const etcActual = etcRows.reduce((s, e) => s + e.actual, 0);
            const grandActual = totalActual + etcActual; // = ■ 1 전체 당월 수주
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>■ 1-4. 고객별 수주목표 진행 현황</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                    ({monthStr} 기준 · 목표 보유 {rows.length}사 · ✅ 달성 {metCount} · 🔴 점검필요 {riskCount} · 달성률 낮은 순 · 단위: 백만원)
                  </span>
                </div>
                <div className="table-wrap" style={{ maxHeight: 480 }}>
                  <table className="data-table" style={{ fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th style={{ minWidth: 140 }}>고객명</th>
                        <th>담당자</th>
                        <th style={{ textAlign: 'right' }}>당월 목표</th>
                        <th style={{ textAlign: 'right' }}>당월 실적</th>
                        <th style={{ textAlign: 'right' }}>달성률</th>
                        <th style={{ textAlign: 'center' }}>최근 활동</th>
                        <th style={{ textAlign: 'center' }}>Open</th>
                        <th style={{ textAlign: 'center' }}>상태</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={i} style={{ background: r.rate >= 100 ? 'rgba(34,197,94,0.04)' : r.statusLabel.includes('점검') ? 'rgba(220,38,38,0.04)' : undefined }}>
                          <td style={{ fontWeight: 600 }}>
                            {r.acc ? (
                              <a href="#" onClick={(e) => { e.preventDefault(); setEditingAccount(r.acc); }}
                                style={{ color: 'var(--accent)', textDecoration: 'none' }}>{r.name}</a>
                            ) : r.name}
                          </td>
                          <td style={{ color: 'var(--text2)' }}>{r.rep}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(r.target)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: r.actual > 0 ? 'var(--accent)' : 'var(--text3)' }}>{fmtM(r.actual)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(r.rate) }}>{r.rate}%</td>
                          <td style={{ textAlign: 'center', fontSize: 10, color: r.daysSince === null ? 'var(--red)' : r.daysSince > 30 ? 'var(--red)' : 'var(--text2)' }}>
                            {r.lastActDate ? `${r.lastActDate} (${r.daysSince}일)` : '없음'}
                          </td>
                          <td style={{ textAlign: 'center', fontWeight: 600, color: r.openIssues > 0 ? '#d97706' : 'var(--text3)' }}>{r.openIssues || '-'}</td>
                          <td style={{ textAlign: 'center', fontSize: 11, fontWeight: 600, color: r.statusColor, whiteSpace: 'nowrap' }}>{r.statusLabel}</td>
                        </tr>
                      ))}
                      {/* 사업계획 목표 고객 소계 */}
                      <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 600, fontSize: 11, background: 'rgba(46,125,50,0.04)' }}>
                        <td colSpan={2}>↳ 사업계획 목표 고객 소계 ({rows.length}사)</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(totalTarget)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(totalActual)}</td>
                        <td style={{ textAlign: 'right', ...achieveStyle(totalPct) }}>{totalPct}%</td>
                        <td colSpan={3}></td>
                      </tr>
                      {/* v3.26: 사업계획 외 (신규/기타) — 목표 없이 당월 수주 발생한 고객 */}
                      {etcRows.length > 0 && (
                        <tr style={{ background: 'rgba(217,119,6,0.08)', fontWeight: 700 }}>
                          <td colSpan={8} style={{ fontSize: 11, color: '#b45309' }}>
                            🪣 사업계획 외 (신규/기타) — 목표 없이 당월 수주 발생 {etcRows.length}사
                          </td>
                        </tr>
                      )}
                      {etcRows.map((e, i) => (
                        <tr key={`etc-${i}`} style={{ background: 'rgba(254,243,199,0.15)' }}>
                          <td style={{ fontWeight: 600 }}>
                            {e.acc ? (
                              <a href="#" onClick={(ev) => { ev.preventDefault(); setEditingAccount(e.acc); }}
                                style={{ color: '#b45309', textDecoration: 'none' }}>{e.name}</a>
                            ) : e.name}
                          </td>
                          <td style={{ color: 'var(--text2)' }}>{e.rep}</td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)' }}>-</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--accent)' }}>{fmtM(e.actual)}</td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)' }}>-</td>
                          <td colSpan={2}></td>
                          <td style={{ textAlign: 'center', fontSize: 11, color: '#b45309', whiteSpace: 'nowrap' }}>계획 외</td>
                        </tr>
                      ))}
                      {etcRows.length > 0 && (
                        <tr style={{ fontWeight: 600, fontSize: 11, background: 'rgba(217,119,6,0.04)' }}>
                          <td colSpan={2} style={{ paddingLeft: 16, color: 'var(--text2)' }}>↳ 사업계획 외 소계 ({etcRows.length}사)</td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)' }}>-</td>
                          <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(etcActual)}</td>
                          <td colSpan={4}></td>
                        </tr>
                      )}
                      {/* 전체 합계 (= ■ 1 수주 현황 합계와 일치) */}
                      <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700, background: 'var(--bg2)' }}>
                        <td colSpan={2}>📊 전체 합계 (목표 {rows.length}사 + 계획외 {etcRows.length}사)</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(totalTarget)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(grandActual)}</td>
                        <td colSpan={4}></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                  ※ 사업계획 목표 고객(목표 대비 진행) + 사업계획 외 신규/기타(목표 없이 수주 발생) 모두 포함 → <strong>전체 합계 = ■ 1 수주 현황 합계와 일치</strong> · 담당자 = 고객카드 담당자 · 상태: ✅ 달성(100%+) / 🟡 진행중(미달+30일내 활동) / 🔴 점검필요(미달+30일↑ 또는 활동없음) · 고객명 클릭 시 카드 열림
                </div>
              </div>
            );
          })()}

          {/* v3.36: ■ 1-5. 다음 달 수주/매출 예상 — 월말·월초 시점 주간보고 포함 */}
          {hasPlan && showNextMonthForecast && (
            <div className="card" style={{ marginBottom: 16, borderLeft: '3px solid #7c3aed' }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>■ 1-5. {nmForecastYM.slice(5, 7)}월 수주/매출 예상</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                  [월별 자동 저장 · 팀별 직접 입력 · 단위: 자유 입력(억원 등)]
                </span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 100 }}>구분</th>
                      <th style={{ textAlign: 'right', minWidth: 110 }}>수주 예상 ✏️</th>
                      <th style={{ textAlign: 'right', minWidth: 110 }}>매출 예상 ✏️</th>
                      <th style={{ minWidth: 140 }}>비고 ✏️</th>
                    </tr>
                  </thead>
                  <tbody>
                    {/* 수주팀(해외영업/영업지원/국내영업) & 매출사업부(해외/BPU/국내) 병렬 표시 */}
                    {(() => {
                      const orderTeams = sectionAData.displayTeams || [];
                      const salesTeams = sectionAData.displaySalesTeams || [];
                      const maxLen = Math.max(orderTeams.length, salesTeams.length);
                      const rows = [];
                      for (let i = 0; i < maxLen; i++) {
                        const ot = orderTeams[i];
                        const st = salesTeams[i];
                        rows.push(
                          <tr key={`nm-${i}`}>
                            <td style={{ fontWeight: 600, color: 'var(--text2)', fontSize: 11 }}>
                              {ot ? (TEAM_DISPLAY[ot] || ot) : ''}
                              {ot && st ? <span style={{ color: 'var(--border)', margin: '0 4px' }}>/</span> : null}
                              {st ? (SALES_TEAM_DISPLAY[st] || st) : ''}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              {ot ? (
                                <input
                                  type="text"
                                  value={nextMonthForecast.orders?.[ot] || ''}
                                  onChange={(e) => updateNextMonthForecast('orders', ot, e.target.value)}
                                  placeholder="-"
                                  style={{
                                    width: 90, textAlign: 'right', fontSize: 12,
                                    padding: '2px 6px', border: '1px solid #c4b5fd',
                                    borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                                  }}
                                />
                              ) : '-'}
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              {st ? (
                                <input
                                  type="text"
                                  value={nextMonthForecast.sales?.[st] || ''}
                                  onChange={(e) => updateNextMonthForecast('sales', st, e.target.value)}
                                  placeholder="-"
                                  style={{
                                    width: 90, textAlign: 'right', fontSize: 12,
                                    padding: '2px 6px', border: '1px solid #93c5fd',
                                    borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                                  }}
                                />
                              ) : '-'}
                            </td>
                            <td>
                              <input
                                type="text"
                                value={nextMonthForecast.notes?.[i] || ''}
                                onChange={(e) => updateNextMonthForecast('notes', i, e.target.value)}
                                placeholder="이슈 메모"
                                style={{
                                  width: '100%', minWidth: 130, fontSize: 12,
                                  padding: '2px 6px', border: '1px solid var(--border)',
                                  borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                                }}
                              />
                            </td>
                          </tr>
                        );
                      }
                      return rows;
                    })()}
                    {/* 합계 행 */}
                    <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700 }}>
                      <td>합계</td>
                      <td style={{ textAlign: 'right' }}>
                        <input
                          type="text"
                          value={nextMonthForecast.orders?.total || ''}
                          onChange={(e) => updateNextMonthForecast('orders', 'total', e.target.value)}
                          placeholder="-"
                          style={{
                            width: 90, textAlign: 'right', fontSize: 12, fontWeight: 700,
                            padding: '2px 6px', border: '1px solid #c4b5fd',
                            borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                          }}
                        />
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <input
                          type="text"
                          value={nextMonthForecast.sales?.total || ''}
                          onChange={(e) => updateNextMonthForecast('sales', 'total', e.target.value)}
                          placeholder="-"
                          style={{
                            width: 90, textAlign: 'right', fontSize: 12, fontWeight: 700,
                            padding: '2px 6px', border: '1px solid #93c5fd',
                            borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="text"
                          value={nextMonthForecast.notes?.total || ''}
                          onChange={(e) => updateNextMonthForecast('notes', 'total', e.target.value)}
                          placeholder="이슈 메모"
                          style={{
                            width: '100%', minWidth: 130, fontSize: 12,
                            padding: '2px 6px', border: '1px solid var(--border)',
                            borderRadius: 4, background: 'var(--bg)', color: 'var(--text)',
                          }}
                        />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                ※ 월이 넘어가는 시점 주간보고에 포함 · 15일 이상 주차에 자동 표시 · {nmForecastYM} 기준 저장 (다른 주차에서도 동일 값 유지)
              </div>
            </div>
          )}

          {/* v3.31: 📢 유관부서 공유 사항 (consolidated — team_activities + team_projects.updates 공유 항목) */}
          {(() => {
            const ws = sectionAData.wkStart;
            const we = sectionAData.wkEnd;
            const items = [];
            // ① team_activities 공유
            (teamActivities || []).forEach(a => {
              if (!a.share_with_teams || a.share_with_teams.length === 0) return;
              const d = a.date || '';
              if (d < ws || d > we) return;
              const prio = a.priority === 'urgent' ? { icon: '🔴', color: 'var(--red)' } : a.priority === 'major' ? { icon: '🟡', color: '#d97706' } : { icon: '🟢', color: 'var(--green, #16a34a)' };
              items.push({
                key: `a_${a.id}`, kind: '활동', source: a.team, share: a.share_with_teams, date: d,
                title: a.title, content: a.content, prio, badge: a.type,
              });
            });
            // ② team_projects.updates 공유
            (teamProjects || []).forEach(p => {
              (p.updates || []).forEach(u => {
                if (!u.share_with_teams || u.share_with_teams.length === 0) return;
                const d = u.date || '';
                if (d < ws || d > we) return;
                items.push({
                  key: `u_${p.id}_${u.id}`, kind: 'PJT', source: `🚀 ${p.project_name}`, share: u.share_with_teams, date: d,
                  title: u.content, content: '', prio: { icon: '🟦', color: '#1d4ed8' }, badge: p.owner_team,
                });
              });
            });
            items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
            if (items.length === 0) return null;
            return (
              <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid #1d4ed8', background: 'rgba(37,99,235,0.03)' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 14 }}>📢 유관부서 공유 사항 (이번 주)</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>— 팀 공통 활동 + 공통 PJT update 중 공유 필요 항목 자동 집계</span>
                  <span style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 8px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 4, fontWeight: 600 }}>{items.length}건</span>
                </div>
                <div style={{ display: 'grid', gap: 4 }}>
                  {items.map(it => (
                    <div key={it.key} style={{ fontSize: 11, padding: '4px 8px', background: '#fff', borderLeft: `3px solid ${it.prio.color}`, borderRadius: 3 }}>
                      <span style={{ color: it.prio.color, fontWeight: 700 }}>{it.prio.icon}</span>
                      <span style={{ marginLeft: 4, fontSize: 9, padding: '0 4px', background: it.kind === 'PJT' ? 'rgba(124,58,237,0.12)' : 'rgba(46,125,50,0.12)', color: it.kind === 'PJT' ? '#6d28d9' : 'var(--accent)', borderRadius: 2, fontWeight: 700 }}>{it.kind}</span>
                      <strong style={{ marginLeft: 4 }}>{it.source}</strong>
                      <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--text3)' }}>→ [{(it.share || []).join(' · ')}]</span>
                      <span style={{ marginLeft: 6 }}>{it.title}</span>
                      {it.content && <span style={{ marginLeft: 4, color: 'var(--text3)' }}>— {it.content.length > 60 ? it.content.slice(0, 60) + '…' : it.content}</span>}
                      <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>({it.date}{it.badge ? ` · ${it.badge}` : ''})</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* ══ 섹션 B — 팀별 통합 블록 (금주활동 / 주요이슈 / Open이슈 / 차주계획 / 리스크) ══ */}
          {TEAM_ORDER.map(teamKey => {
            const blk = teamBlocksData.blocks[teamKey];
            if (!blk) return null;
            const openIssueTotal = blk.openIssues.reduce((s, c) => s + c.issues.length, 0);
            const p1Count = blk.openIssues.filter(c => c.priority === 'P1').length;
            return (
              <div key={teamKey} className="card" style={{ marginBottom: 16, borderLeft: '4px solid var(--accent)' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 15 }}>■ [{blk.display}]</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                    활동 {blk.activity.contacts}건 · 주요이슈 {blk.majorIssues.length}건 · Open {openIssueTotal}건 ({blk.openIssues.length}사)
                    {p1Count > 0 && <span style={{ color: 'var(--red)', marginLeft: 4 }}>P1 {p1Count}사</span>}
                  </span>
                </div>

                {/* ── 금주 활동 ── */}
                <div style={{ padding: '8px 10px', background: 'var(--bg2)', borderRadius: 6, marginBottom: 10, fontSize: 11 }}>
                  <strong style={{ fontSize: 11 }}>📊 금주 활동:</strong>
                  <span style={{ marginLeft: 8 }}>총 {blk.activity.contacts}건</span>
                  {blk.activity.orderActivity > 0 && <span style={{ marginLeft: 6 }}>| 수주활동 {blk.activity.orderActivity}</span>}
                  {blk.activity.priceNegotiation > 0 && <span style={{ marginLeft: 6 }}>| 가격협의 {blk.activity.priceNegotiation}</span>}
                  {blk.activity.sampleRequest > 0 && <span style={{ marginLeft: 6 }}>| 샘플요청 {blk.activity.sampleRequest}</span>}
                  {blk.activity.crossSelling > 0 && <span style={{ marginLeft: 6 }}>| 크로스셀링 {blk.activity.crossSelling}</span>}
                </div>

                {/* v3.31: 공통 PJT 진행 (이번 주, team_projects — owner 또는 collaborator) */}
                {(() => {
                  const ws = sectionAData.wkStart;
                  const we = sectionAData.wkEnd;
                  const relevantProjects = (teamProjects || []).filter(p => {
                    if (p.status === 'done') return false;
                    return p.owner_team === teamKey || (p.collaborator_teams || []).includes(teamKey);
                  });
                  if (relevantProjects.length === 0) return null;
                  return (
                    <div style={{ marginBottom: 10, padding: '8px 10px', background: 'rgba(124,58,237,0.04)', border: '1px solid rgba(124,58,237,0.2)', borderRadius: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: '#6d28d9' }}>
                        🚀 공통 PJT 진행 ({relevantProjects.length}개)
                      </div>
                      <div style={{ display: 'grid', gap: 4 }}>
                        {relevantProjects.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')).map(p => {
                          const kpiPct = p.kpi_target > 0 ? Math.round((p.kpi_actual / p.kpi_target) * 100) : 0;
                          const kpiColor = kpiPct >= 100 ? 'var(--green, #16a34a)' : kpiPct >= 50 ? '#d97706' : 'var(--red)';
                          const wkUpdates = (p.updates || []).filter(u => (u.date || '') >= ws && (u.date || '') <= we);
                          const isOwner = p.owner_team === teamKey;
                          return (
                            <div key={p.id} style={{ fontSize: 11, padding: '4px 8px', background: '#fff', borderLeft: '2px solid #6d28d9', borderRadius: 3 }}>
                              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                                <strong>🚀 {p.project_name}</strong>
                                <span style={{ fontSize: 9, padding: '0 4px', background: 'var(--bg2)', borderRadius: 2, color: 'var(--text3)' }}>{isOwner ? '주관' : '협업'}</span>
                                {p.kpi_metric && (
                                  <span style={{ fontSize: 10, color: kpiColor, fontWeight: 600 }}>
                                    📊 {p.kpi_metric} {p.kpi_actual}/{p.kpi_target} ({kpiPct}%)
                                  </span>
                                )}
                                {(p.share_with_teams || []).length > 0 && (
                                  <span style={{ fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢 PJT공유</span>
                                )}
                              </div>
                              {wkUpdates.length > 0 ? (
                                <div style={{ marginTop: 3, display: 'grid', gap: 2 }}>
                                  {wkUpdates.map(u => (
                                    <div key={u.id} style={{ fontSize: 10, color: 'var(--text2)', paddingLeft: 8 }}>
                                      <span style={{ color: 'var(--text3)' }}>{u.date}:</span> {u.content}
                                      {(u.share_with_teams || []).length > 0 && (
                                        <span style={{ marginLeft: 4, fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢</span>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <div style={{ marginTop: 2, fontSize: 10, color: 'var(--text3)', paddingLeft: 8 }}>이번 주 update 없음</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* v3.31: 팀 공통 활동 (이번 주, team_activities) */}
                {(() => {
                  const ws = sectionAData.wkStart;
                  const we = sectionAData.wkEnd;
                  const items = (teamActivities || []).filter(a => a.team === teamKey && (a.date || '') >= ws && (a.date || '') <= we);
                  if (items.length === 0) return null;
                  return (
                    <div style={{ marginBottom: 10, padding: '8px 10px', background: 'rgba(46,125,50,0.04)', border: '1px solid rgba(46,125,50,0.2)', borderRadius: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: 'var(--accent)' }}>
                        📣 팀 공통 활동 ({items.length}건)
                      </div>
                      <div style={{ display: 'grid', gap: 3 }}>
                        {items.sort((a, b) => (b.date || '').localeCompare(a.date || '')).map(a => {
                          const prio = a.priority === 'urgent' ? { icon: '🔴', color: 'var(--red)' } : a.priority === 'major' ? { icon: '🟡', color: '#d97706' } : { icon: '🟢', color: 'var(--green, #16a34a)' };
                          const isShared = a.share_with_teams && a.share_with_teams.length > 0;
                          return (
                            <div key={a.id} style={{ fontSize: 11, padding: '3px 8px', background: '#fff', borderLeft: `2px solid ${prio.color}`, borderRadius: 3 }}>
                              <span style={{ color: prio.color, fontWeight: 700 }}>{prio.icon}</span>
                              <span style={{ marginLeft: 4, fontWeight: 600 }}>{a.title}</span>
                              <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--text3)' }}>[{a.type} · {a.date}]</span>
                              {isShared && <span style={{ marginLeft: 4, fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢 공유</span>}
                              {a.status === 'closed' && <span style={{ marginLeft: 4, fontSize: 9, color: 'var(--text3)' }}>[Closed]</span>}
                              {a.content && <div style={{ marginTop: 2, fontSize: 10, color: 'var(--text2)' }}>{a.content.length > 80 ? a.content.slice(0, 80) + '…' : a.content}</div>}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

                {/* ── v3.17 Phase B1: 타부서 공유 / 협조 필요 이슈 ── */}
                {(blk.crossDeptIssues || []).length > 0 && (
                  <div style={{ marginBottom: 10, padding: '8px 10px', background: 'rgba(37, 99, 235, 0.04)', border: '1px solid rgba(37, 99, 235, 0.25)', borderRadius: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: '#2563eb' }}>
                      🤝 유관부서 공유 / 협조 필요 ({blk.crossDeptIssues.length}건)
                      <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400, marginLeft: 6 }}>
                        — 영업본부 외 부서와 공유/협업 안건
                      </span>
                    </div>
                    <div style={{ display: 'grid', gap: 4 }}>
                      {blk.crossDeptIssues.map((iss, i) => (
                        <div key={i} style={{ fontSize: 11, padding: '4px 8px', background: '#fff', borderLeft: '3px solid #2563eb', borderRadius: 3 }}>
                          <span style={{ marginRight: 4, fontSize: 11 }}>🤝</span>
                          <strong>
                            {iss.accountId ? (
                              <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === iss.accountId); if (acc) setEditingAccount(acc); }}
                                style={{ color: '#2563eb', textDecoration: 'none' }}>{iss.company}</a>
                            ) : iss.company}
                          </strong>
                          <span style={{ marginLeft: 4, color: 'var(--text3)' }}>[{iss.issueType}]</span>
                          {iss.priority >= 2 && <span style={{ marginLeft: 4, fontSize: 10, color: iss.priority === 3 ? 'var(--red)' : '#d97706' }}>{iss.priority === 3 ? '🔴긴급' : '🟡주요'}</span>}
                          <span style={{ marginLeft: 4 }}>{iss.content.length > 80 ? iss.content.slice(0, 80) + '...' : iss.content}</span>
                          <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>— {iss.rep}, {iss.status}, {iss.date}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* ── v3.50: 주간보고 포함 항목 ── */}
                {(blk.weeklyReportItems || []).length > 0 && (
                  <div style={{ marginBottom: 10, padding: '8px 10px', background: 'rgba(46,125,50,0.04)', border: '1px solid rgba(46,125,50,0.25)', borderRadius: 6 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: 'var(--accent)' }}>
                      📋 주간보고 포함 활동 ({blk.weeklyReportItems.length}건)
                      <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400, marginLeft: 6 }}>
                        — 담당자가 직접 체크한 주요 보고 항목
                      </span>
                    </div>
                    <div style={{ display: 'grid', gap: 4 }}>
                      {blk.weeklyReportItems.map((iss, i) => (
                        <div key={i} style={{ fontSize: 11, padding: '4px 8px', background: 'rgba(46,125,50,0.06)', borderLeft: '3px solid var(--accent)', borderRadius: 3 }}>
                          <strong>
                            {iss.accountId ? (
                              <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === iss.accountId); if (acc) setEditingAccount(acc); }}
                                style={{ color: 'var(--accent)', textDecoration: 'none' }}>{iss.company}</a>
                            ) : iss.company}
                          </strong>
                          <span style={{ marginLeft: 4, color: 'var(--text3)' }}>[{iss.issueType}]</span>
                          <span style={{ marginLeft: 4 }}>{iss.content.length > 80 ? iss.content.slice(0, 80) + '...' : iss.content}</span>
                          <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>— {iss.rep}, {iss.date}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* ── v3.17 Phase B2: 전주 계획 이행 점검 ── */}
                {blk.prevWeekActions && blk.prevWeekActions.totalCount > 0 && (
                  <div style={{ marginBottom: 10, padding: '8px 10px', background: 'var(--bg2)', borderRadius: 6, border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: 'var(--text)' }}>
                      📋 전주 계획 이행 점검 ({blk.prevWeekActions.completedCount}/{blk.prevWeekActions.totalCount} = {blk.prevWeekActions.completionRate}%)
                    </div>
                    {/* 담당자별 이행률 */}
                    {(blk.prevWeekActions.byRep || []).length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                        {blk.prevWeekActions.byRep.map(r => (
                          <span key={r.rep} style={{
                            fontSize: 10, padding: '2px 8px', borderRadius: 10,
                            background: r.rate >= 80 ? 'rgba(22,163,74,0.1)' : r.rate >= 50 ? 'rgba(217,119,6,0.1)' : 'rgba(220,38,38,0.1)',
                            color: r.rate >= 80 ? 'var(--green, #16a34a)' : r.rate >= 50 ? '#d97706' : 'var(--red)',
                            fontWeight: 600,
                          }}>
                            {r.rep}: {r.completed}/{r.total} ({r.rate}%)
                          </span>
                        ))}
                      </div>
                    )}
                    {/* 미이행 리스트 */}
                    {blk.prevWeekActions.missed.length > 0 && (
                      <div style={{ marginTop: 4 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--red)', marginBottom: 4 }}>
                          ⚠ 미이행 {blk.prevWeekActions.missed.length}건
                        </div>
                        <div style={{ display: 'grid', gap: 3 }}>
                          {blk.prevWeekActions.missed.map((a, i) => (
                            <div key={i} style={{ fontSize: 11, padding: '3px 8px', background: 'rgba(220,38,38,0.04)', borderLeft: '2px solid var(--red)', borderRadius: 3 }}>
                              <strong>
                                {a.accountId ? (
                                  <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a2 => a2.id === a.accountId); if (acc) setEditingAccount(acc); }}
                                    style={{ color: 'var(--accent)', textDecoration: 'none' }}>{a.company}</a>
                                ) : a.company}
                              </strong>
                              <span style={{ marginLeft: 4 }}>{a.action.length > 80 ? a.action.slice(0, 80) + '...' : a.action}</span>
                              <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>— {a.rep}, 기한 {a.dueDate}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ── 주요 이슈 ── */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4, color: 'var(--red)' }}>🔴 주요 이슈 (금주 발생, 🟡주요·🔴긴급)</div>
                  {blk.majorIssues.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 8px' }}>— 해당 없음 (Activity Log에 중요도 🟡주요 이상 기록 시 자동 표시)</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 4 }}>
                      {blk.majorIssues.map((iss, i) => (
                        <div key={i} style={{ fontSize: 11, padding: '4px 8px', background: iss.priority === 3 ? 'rgba(220,38,38,.06)' : 'rgba(217,119,6,.06)', borderLeft: `3px solid ${iss.priority === 3 ? '#dc2626' : '#d97706'}`, borderRadius: 3 }}>
                          <span style={{ marginRight: 4 }}>{iss.priority === 3 ? '🔴' : '🟡'}</span>
                          <strong>
                            {iss.accountId ? (
                              <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === iss.accountId); if (acc) setEditingAccount(acc); }}
                                style={{ color: 'var(--accent)', textDecoration: 'none' }}>{iss.company}</a>
                            ) : iss.company}
                          </strong>
                          <span style={{ marginLeft: 4, color: 'var(--text3)' }}>[{iss.issueType}]</span>
                          <span style={{ marginLeft: 4 }}>{iss.content.length > 80 ? iss.content.slice(0, 80) + '...' : iss.content}</span>
                          <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>— {iss.rep}, {iss.status}, {iss.date}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* ── v3.14.1: 일반 활동 (priority 🟢일반) — 펼치기 토글 ── */}
                {(blk.normalActivities || []).length > 0 && (() => {
                  const normalKey = `n-${teamKey}-normal`;
                  const isOpen = repDrillOpen[normalKey];
                  return (
                    <div style={{ marginBottom: 10 }}>
                      <button
                        onClick={() => toggleRepDrill(normalKey)}
                        style={{ width: '100%', textAlign: 'left', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', padding: '6px 10px', fontSize: 12, fontWeight: 600 }}
                      >
                        <span style={{ marginRight: 4 }}>{isOpen ? '▾' : '▸'}</span>
                        🟢 일반 활동 {blk.normalActivities.length}건 보기
                        <span style={{ float: 'right', fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                          (priority = 일반)
                        </span>
                      </button>
                      {isOpen && (
                        <div style={{ display: 'grid', gap: 3, marginTop: 4, paddingLeft: 8 }}>
                          {blk.normalActivities.map((iss, i) => (
                            <div key={i} style={{ fontSize: 11, padding: '3px 8px', background: 'var(--bg)', borderLeft: '2px solid var(--text3)', borderRadius: 3 }}>
                              <span style={{ marginRight: 4 }}>🟢</span>
                              <strong>
                                {iss.accountId ? (
                                  <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === iss.accountId); if (acc) setEditingAccount(acc); }}
                                    style={{ color: 'var(--accent)', textDecoration: 'none' }}>{iss.company}</a>
                                ) : iss.company}
                              </strong>
                              <span style={{ marginLeft: 4, color: 'var(--text3)' }}>[{iss.issueType}]</span>
                              <span style={{ marginLeft: 4 }}>{iss.content.length > 80 ? iss.content.slice(0, 80) + '...' : iss.content}</span>
                              <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>— {iss.rep}, {iss.status}, {iss.date}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* ── Open 이슈 ── */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>⏳ Open 이슈 (누적 진행중, 고객별 우선순위)</div>
                  {blk.openIssues.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 8px' }}>진행 중인 이슈 없음</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 4 }}>
                      {blk.openIssues.slice(0, 15).map(cu => {
                        const pColor = cu.priority === 'P1' ? '#dc2626' : cu.priority === 'P2' ? '#d97706' : '#6b7280';
                        const pBg = cu.priority === 'P1' ? 'rgba(220,38,38,.06)' : cu.priority === 'P2' ? 'rgba(217,119,6,.04)' : 'var(--bg2)';
                        const isOpen = repDrillOpen[`o-${teamKey}-${cu.company}`];
                        return (
                          <div key={cu.company} style={{ background: pBg, borderLeft: `3px solid ${pColor}`, borderRadius: 3 }}>
                            <button onClick={() => toggleRepDrill(`o-${teamKey}-${cu.company}`)}
                              style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', padding: '4px 8px', fontSize: 11 }}>
                              <span style={{ fontWeight: 700, color: pColor, marginRight: 6 }}>[{cu.priority}]</span>
                              <strong>{cu.company}</strong>
                              {cu.strategicTier && <span style={{ marginLeft: 4, fontSize: 10, padding: '1px 4px', borderRadius: 3, background: 'var(--bg)' }}>{cu.strategicTier}</span>}
                              <span style={{ marginLeft: 6, color: 'var(--text2)' }}>
                                {cu.issues.length}건 / 최장 {cu.maxDaysOpen}일
                                {cu.hasQuality && <span style={{ color: 'var(--red)', marginLeft: 4 }}>⚠ 품질</span>}
                              </span>
                              <span style={{ float: 'right', color: 'var(--text3)', fontSize: 10 }}>{isOpen ? '▾' : '▸'}</span>
                            </button>
                            {isOpen && (
                              <div style={{ padding: '4px 14px 8px', fontSize: 10, color: 'var(--text2)' }}>
                                {cu.issues.map(iss => (
                                  <div key={iss.id} style={{ padding: '2px 0', display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <span style={{ flex: 1 }}>
                                      • [{iss.issueType}] {iss.content.length > 80 ? iss.content.slice(0, 80) + '…' : iss.content}
                                      <span style={{ marginLeft: 4, color: 'var(--text3)' }}>({iss.status}, {iss.daysOpen}일, {iss.rep})</span>
                                    </span>
                                    {/* v3.17.5: 다음달 계획 등록 버튼 */}
                                    <button
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        registerAsNextMonthTask(teamKey, `[${cu.company}] ${iss.content}`, cu.accountId, '');
                                      }}
                                      style={{ fontSize: 9, padding: '2px 6px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 3, cursor: 'pointer', whiteSpace: 'nowrap' }}
                                      title="다음달 계획 (team_task)에 자동 등록"
                                    >
                                      📌 다음달 계획
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {blk.openIssues.length > 15 && (
                        <div style={{ fontSize: 10, color: 'var(--text3)', textAlign: 'center', padding: 4 }}>... 외 {blk.openIssues.length - 15}사</div>
                      )}
                    </div>
                  )}
                </div>

                {/* ── 차주 계획 ── */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>📅 차주 계획 ({teamBlocksData.nextWeekLabel})</div>
                  {blk.nextActions.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 8px' }}>예정된 액션 없음</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 3 }}>
                      {blk.nextActions.slice(0, 10).map((a, i) => (
                        <div key={i} style={{ fontSize: 11, padding: '3px 8px', background: a.isCarryover ? '#fef2f2' : 'var(--bg)', borderRadius: 3 }}>
                          {a.isCarryover && <span style={{ fontSize: 9, color: '#fff', background: 'var(--red)', padding: '1px 4px', borderRadius: 3, marginRight: 4 }}>이월</span>}
                          <strong>{a.company}</strong>
                          <span style={{ marginLeft: 4 }}>— {a.action.length > 60 ? a.action.slice(0, 60) + '…' : a.action}</span>
                          <span style={{ marginLeft: 6, color: 'var(--text3)', fontSize: 10 }}>({a.rep}, 기한: {a.dueDate})</span>
                        </div>
                      ))}
                      {blk.nextActions.length > 10 && (
                        <div style={{ fontSize: 10, color: 'var(--text3)', textAlign: 'center', padding: 4 }}>... 외 {blk.nextActions.length - 10}건</div>
                      )}
                    </div>
                  )}
                </div>

                {/* ── 리스크 ── */}
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4, color: '#d97706' }}>⚠ 리스크</div>
                  {blk.risks.reorderSoon.length === 0 && blk.risks.contractExpiring.length === 0 && blk.risks.overdue.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text3)', padding: '4px 8px' }}>현재 리스크 없음</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 3, fontSize: 11 }}>
                      {blk.risks.reorderSoon.length > 0 && (
                        <div style={{ padding: '3px 8px', background: '#fef3c7', borderRadius: 3 }}>
                          <strong>🔔 재구매 임박 ({blk.risks.reorderSoon.length}사)</strong>:&nbsp;
                          <span style={{ color: 'var(--text2)' }}>
                            {blk.risks.reorderSoon.slice(0, 5).map(r => r.company).join(', ')}
                            {blk.risks.reorderSoon.length > 5 && ` 외 ${blk.risks.reorderSoon.length - 5}사`}
                          </span>
                        </div>
                      )}
                      {blk.risks.contractExpiring.length > 0 && (
                        <div style={{ padding: '3px 8px', background: '#fee2e2', borderRadius: 3 }}>
                          <strong>📅 계약 만료 D-60 ({blk.risks.contractExpiring.length}건)</strong>:&nbsp;
                          <span style={{ color: 'var(--text2)' }}>
                            {blk.risks.contractExpiring.slice(0, 5).map(c => `${c.company}(D-${c.daysLeft})`).join(', ')}
                            {blk.risks.contractExpiring.length > 5 && ` 외 ${blk.risks.contractExpiring.length - 5}건`}
                          </span>
                        </div>
                      )}
                      {blk.risks.overdue.length > 0 && (
                        <div style={{ padding: '3px 8px', background: 'rgba(220,38,38,.06)', borderRadius: 3, borderLeft: '3px solid var(--red)' }}>
                          <strong style={{ color: 'var(--red)' }}>🔴 리스크 ({blk.risks.overdue.length}건)</strong>
                          <span style={{ fontSize: 9, color: 'var(--text3)', marginLeft: 4 }}>회복 계획 없음 — 즉시 액션 필요</span>
                          :&nbsp;
                          <span style={{ color: 'var(--text2)' }}>
                            {blk.risks.overdue.slice(0, 5).map(o => `${o.company}(${o.daysOpen}일)`).join(', ')}
                            {blk.risks.overdue.length > 5 && ` 외 ${blk.risks.overdue.length - 5}건`}
                          </span>
                        </div>
                      )}
                      {/* v3.17 Phase B3: 회복 계획 있음 (모니터링) */}
                      {(blk.risks.managedWithPlan || []).length > 0 && (
                        <div style={{ padding: '3px 8px', background: 'rgba(217,119,6,.06)', borderRadius: 3, borderLeft: '3px solid #d97706' }}>
                          <strong style={{ color: '#d97706' }}>🟡 관리 중 ({blk.risks.managedWithPlan.length}건)</strong>
                          <span style={{ fontSize: 9, color: 'var(--text3)', marginLeft: 4 }}>회복 계획 있음 — 모니터링</span>
                          <div style={{ marginTop: 3, display: 'grid', gap: 2 }}>
                            {blk.risks.managedWithPlan.slice(0, 5).map((m, i) => (
                              <div key={i} style={{ fontSize: 10, color: 'var(--text2)' }}>
                                • <strong>{m.company}</strong>
                                {m.recoveryDate && <span> — 회복 예정 {m.recoveryDate}{m.recoveryAmount > 0 && ` (${fmtKRW(m.recoveryAmount)})`}</span>}
                                {!m.recoveryDate && m.futureDue && <span> — 처리 예정 {m.futureDue}</span>}
                                {m.recoveryNote && <span style={{ color: 'var(--text3)', marginLeft: 4 }}>· {m.recoveryNote.length > 50 ? m.recoveryNote.slice(0, 50) + '...' : m.recoveryNote}</span>}
                                <span style={{ color: 'var(--text3)', marginLeft: 4 }}>· {m.rep}</span>
                              </div>
                            ))}
                            {blk.risks.managedWithPlan.length > 5 && (
                              <div style={{ fontSize: 9, color: 'var(--text3)' }}>외 {blk.risks.managedWithPlan.length - 5}건</div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {/* ── v3.1: 상세 분석 섹션 전체 제거 (팀별 통합 블록으로 정보 충분, 월간과 중복 방지) ── */}
        </div>
      )}

      {/* ═══════════════════════════════════════════════
         MONTHLY REPORT
         ═══════════════════════════════════════════════ */}
      {tab === 'monthly' && (
        <div>
          {/* ── 월 네비게이터 ── */}
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 16,
            marginBottom: 16, padding: '10px 0',
          }}>
            <button className="btn btn-ghost" onClick={() => setMonthOffset(m => m - 1)} style={{ fontSize: 13, padding: '6px 12px' }}>◀ 이전 월</button>
            <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', minWidth: 180, textAlign: 'center' }}>
              {monthlyReportData.monthLabel}
            </div>
            <button className="btn btn-ghost" onClick={() => setMonthOffset(m => m + 1)} style={{ fontSize: 13, padding: '6px 12px' }} disabled={monthOffset >= 0}>다음 월 ▶</button>
            {monthOffset !== -1 && (
              <button className="btn btn-ghost" onClick={() => setMonthOffset(-1)} style={{ fontSize: 11, padding: '4px 8px', color: 'var(--text3)' }}>전월로</button>
            )}
          </div>

          {/* ══ Page 1 — Executive Summary ══ */}
          <ChapterHeader
            page={1}
            total={5}
            title="Page 1 — 전체 요약 & 실질 실적 (a · b)"
            subtitle="🤖 자동 요약 · ■ 0 이달 핵심 요약 (수정 가능) · KPI 4카드 (전년동기 대비)"
            color="#2e7d32"
          />

          {/* ══ v3.37: 결론 헤드라인 배너 — 가장 먼저 눈에 들어오는 핵심 메시지 ══ */}
          {(() => {
            const statusIcon = execSummary.status || monthlyReportData.autoExecSummary.autoStatus || '🟡';
            const isGreen = statusIcon.includes('🟢');
            const isRed = statusIcon.includes('🔴');
            const borderColor = isGreen ? 'rgba(22,163,74,0.5)' : isRed ? 'rgba(220,38,38,0.5)' : 'rgba(217,119,6,0.5)';
            const bgColor = isGreen
              ? 'linear-gradient(135deg, rgba(22,163,74,0.1), rgba(22,163,74,0.03))'
              : isRed
              ? 'linear-gradient(135deg, rgba(220,38,38,0.1), rgba(220,38,38,0.03))'
              : 'linear-gradient(135deg, rgba(217,119,6,0.1), rgba(217,119,6,0.03))';
            const msgs = [execSummary.msg1, execSummary.msg2, execSummary.msg3].filter(Boolean);
            const autoLines = monthlyReportData.autoExecSummary.lines || [];
            return (
              <div style={{ background: bgColor, border: `2px solid ${borderColor}`, borderRadius: 10, padding: '14px 18px', marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                  {/* 상태 아이콘 */}
                  <div style={{ fontSize: 48, lineHeight: 1, minWidth: 52 }}>{statusIcon.split(' ')[0]}</div>
                  {/* 핵심 메시지 */}
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>
                      {monthlyReportData.monthLabel} 영업 현황 — 핵심 메시지
                    </div>
                    {msgs.length > 0 ? msgs.map((msg, i) => (
                      <div key={i} style={{ fontSize: i === 0 ? 14 : 12, fontWeight: i === 0 ? 700 : 400, color: 'var(--text)', marginBottom: 4, lineHeight: 1.5 }}>
                        {['①', '②', '③'][i]} {msg}
                      </div>
                    )) : (
                      <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.6 }}>
                        {autoLines[0] && <div>{autoLines[0]}</div>}
                        {autoLines[2] && <div style={{ marginTop: 2, color: 'var(--text3)' }}>{autoLines[2]}</div>}
                      </div>
                    )}
                    {execSummary.nextMonthFocus && (
                      <div style={{ marginTop: 8, padding: '4px 10px', background: 'rgba(255,255,255,0.5)', borderRadius: 4, fontSize: 11, borderLeft: '3px solid var(--accent)' }}>
                        🎯 다음 달 집중: {execSummary.nextMonthFocus}
                      </div>
                    )}
                  </div>
                  {/* 빠른 KPI 3종 */}
                  <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                    {[
                      { label: '수주 MTD', val: monthlyReportData.kpi.order.mtdPct },
                      { label: '수주 YTD', val: monthlyReportData.kpi.order.ytdPct },
                      { label: '매출 YTD', val: monthlyReportData.kpi.sales.ytdPct },
                    ].map(({ label, val }) => {
                      const c = val >= 100 ? 'var(--green,#16a34a)' : val >= 80 ? '#d97706' : 'var(--red)';
                      return (
                        <div key={label} style={{ textAlign: 'center', padding: '8px 12px', background: 'rgba(255,255,255,0.55)', borderRadius: 8, minWidth: 68, border: '1px solid rgba(0,0,0,0.06)' }}>
                          <div style={{ fontSize: 9, color: 'var(--text3)', marginBottom: 2 }}>{label}</div>
                          <div style={{ fontSize: 22, fontWeight: 800, color: c, lineHeight: 1 }}>{val}%</div>
                          <div style={{ fontSize: 9, color: c, marginTop: 2 }}>
                            {val >= 100 ? '🟢 달성' : val >= 80 ? '🟡 근접' : '🔴 미달'}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
                {msgs.length === 0 && (
                  <div style={{ fontSize: 9, color: 'var(--text3)', marginTop: 6 }}>
                    ※ ■ 0. 이번 달 핵심 요약에서 메시지를 입력하면 위에 크게 표시됩니다
                  </div>
                )}
              </div>
            );
          })()}

          {/* ══ KPI 카드 — 당월 + YTD, 수주 + 매출 ══ */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, marginBottom: 16 }}>
            {/* 수주 MTD */}
            <div className={`kpi ${pctColor(monthlyReportData.kpi.order.mtdPct)}`} style={{ padding: 12 }}>
              <div className="kpi-label" style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>📦 수주 MTD 달성률</div>
              <div className="kpi-value" style={{ fontSize: 22, marginBottom: 4 }}>{monthlyReportData.kpi.order.mtdPct}%</div>
              <div style={{ fontSize: 10, color: 'var(--text3)' }}>
                {fmtKRW(monthlyReportData.kpi.order.mtdActual)} / {fmtKRW(monthlyReportData.kpi.order.mtdTarget)}
              </div>
              <div style={{ fontSize: 10, color: monthlyReportData.kpi.order.mtdYoyPct >= 100 ? 'var(--green, #16a34a)' : 'var(--red)', marginTop: 2 }}>
                전년 {monthlyReportData.kpi.order.mtdYoyPct > 0 ? `${monthlyReportData.kpi.order.mtdYoyPct}%` : '-'}
              </div>
            </div>
            {/* 수주 YTD */}
            <div className={`kpi ${pctColor(monthlyReportData.kpi.order.ytdPct)}`} style={{ padding: 12 }}>
              <div className="kpi-label" style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>📦 수주 YTD 진도</div>
              <div className="kpi-value" style={{ fontSize: 22, marginBottom: 4 }}>{monthlyReportData.kpi.order.ytdPct}%</div>
              <div style={{ fontSize: 10, color: 'var(--text3)' }}>
                {fmtKRW(monthlyReportData.kpi.order.ytdActual)} / {fmtKRW(monthlyReportData.kpi.order.ytdTarget)}
              </div>
              {/* v3.15: 진도 status + shortage */}
              <div style={{ fontSize: 10, fontWeight: 700, marginTop: 2,
                color: monthlyReportData.kpi.order.ytdPct >= 100 ? 'var(--green, #16a34a)'
                  : monthlyReportData.kpi.order.ytdPct >= 80 ? '#d97706' : 'var(--red)' }}>
                {monthlyReportData.kpi.order.ytdPct >= 100 ? '🟢 정상' : monthlyReportData.kpi.order.ytdPct >= 80 ? '🟡 주의' : '🔴 위험'}
                {monthlyReportData.kpi.order.ytdTarget > monthlyReportData.kpi.order.ytdActual && (
                  <span style={{ color: 'var(--red)', marginLeft: 4 }}>
                    ▼ {fmtKRW(monthlyReportData.kpi.order.ytdTarget - monthlyReportData.kpi.order.ytdActual)}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 10, color: monthlyReportData.kpi.order.ytdYoyPct >= 100 ? 'var(--green, #16a34a)' : 'var(--red)', marginTop: 2 }}>
                전년 {monthlyReportData.kpi.order.ytdYoyPct > 0 ? `${monthlyReportData.kpi.order.ytdYoyPct}%` : '-'}
              </div>
            </div>
            {/* 매출 MTD */}
            <div className={`kpi ${pctColor(monthlyReportData.kpi.sales.mtdPct)}`} style={{ padding: 12, background: 'rgba(59,130,246,0.05)' }}>
              <div className="kpi-label" style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>💰 매출 MTD 달성률</div>
              <div className="kpi-value" style={{ fontSize: 22, marginBottom: 4 }}>{monthlyReportData.kpi.sales.mtdPct}%</div>
              <div style={{ fontSize: 10, color: 'var(--text3)' }}>
                {fmtKRW(monthlyReportData.kpi.sales.mtdActual)} / {fmtKRW(monthlyReportData.kpi.sales.mtdTarget)}
              </div>
              <div style={{ fontSize: 10, color: monthlyReportData.kpi.sales.mtdYoyPct >= 100 ? 'var(--green, #16a34a)' : 'var(--red)', marginTop: 2 }}>
                전년 {monthlyReportData.kpi.sales.mtdYoyPct > 0 ? `${monthlyReportData.kpi.sales.mtdYoyPct}%` : '-'}
              </div>
            </div>
            {/* 매출 YTD */}
            <div className={`kpi ${pctColor(monthlyReportData.kpi.sales.ytdPct)}`} style={{ padding: 12, background: 'rgba(59,130,246,0.05)' }}>
              <div className="kpi-label" style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>💰 매출 YTD 진도</div>
              <div className="kpi-value" style={{ fontSize: 22, marginBottom: 4 }}>{monthlyReportData.kpi.sales.ytdPct}%</div>
              <div style={{ fontSize: 10, color: 'var(--text3)' }}>
                {fmtKRW(monthlyReportData.kpi.sales.ytdActual)} / {fmtKRW(monthlyReportData.kpi.sales.ytdTarget)}
              </div>
              {/* v3.15: 진도 status + shortage */}
              <div style={{ fontSize: 10, fontWeight: 700, marginTop: 2,
                color: monthlyReportData.kpi.sales.ytdPct >= 100 ? 'var(--green, #16a34a)'
                  : monthlyReportData.kpi.sales.ytdPct >= 80 ? '#d97706' : 'var(--red)' }}>
                {monthlyReportData.kpi.sales.ytdPct >= 100 ? '🟢 정상' : monthlyReportData.kpi.sales.ytdPct >= 80 ? '🟡 주의' : '🔴 위험'}
                {monthlyReportData.kpi.sales.ytdTarget > monthlyReportData.kpi.sales.ytdActual && (
                  <span style={{ color: 'var(--red)', marginLeft: 4 }}>
                    ▼ {fmtKRW(monthlyReportData.kpi.sales.ytdTarget - monthlyReportData.kpi.sales.ytdActual)}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 10, color: monthlyReportData.kpi.sales.ytdYoyPct >= 100 ? 'var(--green, #16a34a)' : 'var(--red)', marginTop: 2 }}>
                전년 {monthlyReportData.kpi.sales.ytdYoyPct > 0 ? `${monthlyReportData.kpi.sales.ytdYoyPct}%` : '-'}
              </div>
            </div>
          </div>

          {/* ══ 전년동기 대비 비교 요약 ══ */}
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title">■ 전년동기 대비 비교</div>
            <div className="table-wrap">
              <table className="data-table" style={{ fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={{ minWidth: 100 }}>구분</th>
                    <th style={{ textAlign: 'right' }}>전년 동월 실적</th>
                    <th style={{ textAlign: 'right' }}>당월 실적</th>
                    <th style={{ textAlign: 'right' }}>증감액</th>
                    <th style={{ textAlign: 'right' }}>증감률</th>
                    <th style={{ textAlign: 'right', paddingLeft: 12, borderLeft: '2px solid var(--border)' }}>전년 YTD</th>
                    <th style={{ textAlign: 'right' }}>당해 YTD</th>
                    <th style={{ textAlign: 'right' }}>YTD 증감액</th>
                    <th style={{ textAlign: 'right' }}>YTD 증감률</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: '📦 수주', k: monthlyReportData.kpi.order },
                    { label: '💰 매출', k: monthlyReportData.kpi.sales },
                  ].map((row, i) => {
                    const mtdDiff = row.k.mtdActual - row.k.mtdPrevYear;
                    const mtdGrowth = row.k.mtdPrevYear > 0 ? Math.round(((row.k.mtdActual - row.k.mtdPrevYear) / row.k.mtdPrevYear) * 100) : null;
                    const ytdDiff = row.k.ytdActual - row.k.ytdPrevYear;
                    const ytdGrowth = row.k.ytdPrevYear > 0 ? Math.round(((row.k.ytdActual - row.k.ytdPrevYear) / row.k.ytdPrevYear) * 100) : null;
                    const colorFor = (v) => v > 0 ? 'var(--green, #16a34a)' : v < 0 ? 'var(--red)' : 'var(--text2)';
                    return (
                      <tr key={i}>
                        <td style={{ fontWeight: 700 }}>{row.label}</td>
                        <td style={{ textAlign: 'right', color: 'var(--text3)' }}>{fmtM(row.k.mtdPrevYear)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(row.k.mtdActual)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 600, color: colorFor(mtdDiff) }}>
                          {mtdDiff >= 0 ? '+' : ''}{fmtM(mtdDiff)}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 600, color: colorFor(mtdDiff) }}>
                          {mtdGrowth === null ? '신규' : `${mtdGrowth >= 0 ? '+' : ''}${mtdGrowth}%`}
                        </td>
                        <td style={{ textAlign: 'right', color: 'var(--text3)', paddingLeft: 12, borderLeft: '2px solid var(--border)' }}>{fmtM(row.k.ytdPrevYear)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(row.k.ytdActual)}</td>
                        <td style={{ textAlign: 'right', fontWeight: 600, color: colorFor(ytdDiff) }}>
                          {ytdDiff >= 0 ? '+' : ''}{fmtM(ytdDiff)}
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 600, color: colorFor(ytdDiff) }}>
                          {ytdGrowth === null ? '신규' : `${ytdGrowth >= 0 ? '+' : ''}${ytdGrowth}%`}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
              ※ 수주: O시트(오더일 기준) / 매출: S시트(B/L Date 기준) · 단위: 백만원
            </div>
          </div>

          {/* ══ 섹션 A-0 — 자동 생성 요약 (v3.21: 사용자 수정 가능) ══ */}
          <div className="card" style={{ marginBottom: 16, background: 'linear-gradient(135deg, rgba(46,125,50,0.04), rgba(59,130,246,0.04))', border: '1px dashed var(--accent)' }}>
            <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>🤖 자동 생성 Executive Summary</span>
              <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                [KPI/GAP/파이프라인 기반 자동 집계 · <strong style={{ color: 'var(--accent)' }}>본부장 직접 수정 가능</strong>]
              </span>
              <label style={{ marginLeft: 'auto', fontSize: 11, display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoSummaryOverride.enabled}
                  onChange={(e) => updateAutoSummaryOverride({ ...autoSummaryOverride, enabled: e.target.checked })}
                />
                <span style={{ fontWeight: 600, color: autoSummaryOverride.enabled ? 'var(--accent)' : 'var(--text3)' }}>
                  수동 수정 모드
                </span>
              </label>
              <span style={{ fontSize: 13, fontWeight: 700 }}>{monthlyReportData.autoExecSummary.autoStatus}</span>
            </div>
            <div style={{ display: 'grid', gap: 6, fontSize: 12, lineHeight: 1.5 }}>
              {monthlyReportData.autoExecSummary.lines.map((line, i) => {
                const icon = i === 0 ? '📊' : i === 1 ? '📈' : i === 2 ? '⚠️' : '🎯';
                const overrideLine = autoSummaryOverride.lines?.[i] || '';
                if (autoSummaryOverride.enabled) {
                  return (
                    <div key={i} style={{ padding: '6px 10px', background: 'var(--bg)', borderRadius: 4, borderLeft: '3px solid var(--accent)', display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                      <strong style={{ color: 'var(--text2)', fontSize: 12, marginTop: 4 }}>{icon}</strong>
                      <textarea
                        value={overrideLine || line}
                        onChange={(e) => {
                          const nextLines = [...(autoSummaryOverride.lines || ['','','',''])];
                          nextLines[i] = e.target.value;
                          updateAutoSummaryOverride({ ...autoSummaryOverride, lines: nextLines });
                        }}
                        rows={Math.max(1, Math.ceil((overrideLine || line).length / 80))}
                        placeholder={`자동 생성: ${line}`}
                        style={{ flex: 1, fontSize: 12, padding: '4px 8px', border: '1px solid var(--border)', borderRadius: 3, resize: 'vertical', background: 'var(--bg)', color: 'var(--text)', lineHeight: 1.5 }}
                      />
                      {overrideLine && (
                        <button
                          onClick={() => {
                            const nextLines = [...(autoSummaryOverride.lines || ['','','',''])];
                            nextLines[i] = '';
                            updateAutoSummaryOverride({ ...autoSummaryOverride, lines: nextLines });
                          }}
                          title="자동 생성값으로 초기화"
                          style={{ fontSize: 10, padding: '2px 6px', background: 'var(--bg2)', color: 'var(--text2)', border: '1px solid var(--border)', borderRadius: 3, cursor: 'pointer', whiteSpace: 'nowrap', marginTop: 2 }}
                        >
                          ↺ 자동
                        </button>
                      )}
                    </div>
                  );
                }
                return (
                  <div key={i} style={{ padding: '4px 10px', background: 'var(--bg)', borderRadius: 4, borderLeft: '3px solid var(--accent)' }}>
                    <strong style={{ color: 'var(--text2)', fontSize: 10, marginRight: 6 }}>{icon}</strong>
                    {overrideLine || line}
                    {overrideLine && (
                      <span style={{ marginLeft: 6, fontSize: 9, padding: '1px 5px', background: 'var(--accent)', color: '#fff', borderRadius: 2, fontWeight: 600 }}>수정됨</span>
                    )}
                  </div>
                );
              })}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 8 }}>
              ※ 자동 수치 요약 · 수동 수정 모드 켜면 본부장이 직접 수정 가능 (월별 Firestore 저장) · 빈 칸으로 두면 자동 생성값 사용
            </div>
          </div>

          {/* ══ 섹션 A — Executive Summary (수동 입력) ══ */}
          <div className="card" style={{ marginBottom: 16, background: 'var(--bg2)' }}>
            <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>■ 0. 이번 달 핵심 요약</span>
              <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[영업본부장 직접 입력]</span>
            </div>
            <div style={{ display: 'grid', gap: 8 }}>
              {[1, 2, 3].map(i => {
                const key = `msg${i}`;
                return (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <label style={{ fontSize: 12, fontWeight: 600, minWidth: 90, color: 'var(--text2)' }}>핵심 메시지 {i}</label>
                    <input
                      type="text"
                      value={execSummary[key] || ''}
                      onChange={e => saveExecSummary({ [key]: e.target.value })}
                      placeholder={`핵심 메시지 ${i}을 입력하세요`}
                      style={{ flex: 1, padding: '6px 10px', fontSize: 12, border: '1px solid var(--border)', borderRadius: 4 }}
                    />
                  </div>
                );
              })}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <label style={{ fontSize: 12, fontWeight: 600, minWidth: 90, color: 'var(--text2)' }}>종합 판단</label>
                {['🟢 순조', '🟡 주의', '🔴 위기'].map(opt => {
                  const icon = opt.split(' ')[0];
                  return (
                    <button
                      key={opt}
                      onClick={() => saveExecSummary({ status: icon })}
                      className={`btn btn-sm ${execSummary.status === icon ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ fontSize: 12 }}
                    >{opt}</button>
                  );
                })}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                <label style={{ fontSize: 12, fontWeight: 600, minWidth: 90, color: 'var(--text2)', marginTop: 4 }}>다음 달 집중</label>
                <textarea
                  value={execSummary.nextMonthFocus || ''}
                  onChange={e => saveExecSummary({ nextMonthFocus: e.target.value })}
                  placeholder="다음 달 집중 과제를 입력하세요"
                  rows={2}
                  style={{ flex: 1, padding: '6px 10px', fontSize: 12, border: '1px solid var(--border)', borderRadius: 4, resize: 'vertical' }}
                />
              </div>
            </div>
          </div>

          {/* ══ Page 2 — Key Metrics ══ */}
          <ChapterHeader
            page={2}
            total={5}
            title="Page 2 — Key Metrics 통합 (c)"
            subtitle="월별 (분기·반기 소계) · 팀별 · 담당자별 · 고객별 · 품목별 · 대륙별 모두 한 곳"
            color="#0ea5e9"
          />

          {/* ══ 섹션 B-1 — 월별 수주 실적 현황 (v3.20: 분기·반기 소계 추가) ══ */}
          {(() => {
            const cols = buildMonthlyColumnsWithSubtotals(monthlyReportData.monthlyTrend);
            const tot = monthlyReportData.trendTotal;
            const subBg = subtotalColumnBg;
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>■ 1. 수주현황 — 월별 실적</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[단위: 백만원 / % · 분기·반기 소계 포함]</span>
                </div>
                <div className="table-wrap">
                  <table className="data-table" style={{ fontSize: 11 }}>
                    <thead>
                      <tr>
                        <th style={{ minWidth: 80, position: 'sticky', left: 0, background: 'var(--bg2)', zIndex: 1 }}>구분</th>
                        {cols.map((t, i) => (
                          <th
                            key={`h-${i}`}
                            style={{
                              textAlign: 'right',
                              minWidth: t.isSubtotal ? 60 : 55,
                              background: t.isSubtotal ? subBg(t.label) : (t.month === monthlyReportData.selMonth ? 'var(--accent-bg, #e0f2fe)' : undefined),
                              fontWeight: t.isSubtotal ? 700 : 400,
                            }}
                          >
                            {t.isSubtotal ? t.label : `${t.month}월`}
                          </th>
                        ))}
                        <th style={{ textAlign: 'right', minWidth: 65, fontWeight: 700 }}>합계</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>전년실적</td>
                        {cols.map((t, i) => (
                          <td key={`py-${i}`} style={{ textAlign: 'right', color: 'var(--text3)', background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                            {fmtM(t.prevYearActual)}
                          </td>
                        ))}
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(tot.prevYearActual)}</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>목표</td>
                        {cols.map((t, i) => (
                          <td key={`tg-${i}`} style={{ textAlign: 'right', background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                            {fmtM(t.target)}
                          </td>
                        ))}
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(tot.target)}</td>
                      </tr>
                      <tr style={{ background: 'var(--bg2)' }}>
                        <td style={{ fontWeight: 700, position: 'sticky', left: 0, background: 'var(--bg2)', zIndex: 1 }}>실적</td>
                        {cols.map((t, i) => (
                          <td key={`ac-${i}`} style={{ textAlign: 'right', fontWeight: t.isSubtotal ? 700 : 600, color: t.actual > 0 ? 'var(--accent)' : 'var(--text3)', background: t.isSubtotal ? subBg(t.label) : undefined }}>
                            {fmtM(t.actual)}
                          </td>
                        ))}
                        <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--accent)' }}>{fmtM(tot.actual)}</td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>전년대비</td>
                        {cols.map((t, i) => {
                          const pctVal = t.prevYearActual > 0 && t.actual > 0 ? Math.round((t.actual / t.prevYearActual) * 100) : 0;
                          return (
                            <td key={`yo-${i}`} style={{ textAlign: 'right', ...achieveStyle(pctVal), background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                              {t.prevYearActual > 0 && t.actual > 0 ? `${pctVal}%` : '-'}
                            </td>
                          );
                        })}
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>
                          {tot.prevYearActual > 0 ? `${Math.round((tot.actual / tot.prevYearActual) * 100)}%` : '-'}
                        </td>
                      </tr>
                      <tr>
                        <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>목표대비</td>
                        {cols.map((t, i) => {
                          const pctVal = t.target > 0 ? Math.round((t.actual / t.target) * 100) : 0;
                          return (
                            <td key={`tp-${i}`} style={{ textAlign: 'right', ...achieveStyle(pctVal), background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                              {t.target > 0 ? `${pctVal}%` : '-'}
                            </td>
                          );
                        })}
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>
                          {tot.target > 0 ? `${Math.round((tot.actual / tot.target) * 100)}%` : '-'}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                  ※ 분기 소계(Q1/Q2/Q3/Q4) · 반기 소계(상반기/하반기) 자동 계산. 기존 월별 데이터는 보존.
                </div>
              </div>
            );
          })()}

          {/* ══ 섹션 B-1-2 — 매출 현황 월별 실적 (B/L date 기준) ══ */}
          {monthlyReportData.hasSalesData && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>■ 1-2. 매출현황 — 월별 실적</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[B/L date 기준, 단위: 백만원]</span>
                {monthlyReportData.salesTargetSource === 'fallback_order_target' && (
                  <span style={{ fontSize: 10, color: '#d97706', fontWeight: 600, background: '#fef3c7', padding: '1px 6px', borderRadius: 4 }}>
                    목표: 수주목표 기반 대체
                  </span>
                )}
              </div>
              {(() => {
                const cols = buildMonthlyColumnsWithSubtotals(monthlyReportData.salesMonthlyTrend);
                const tot = monthlyReportData.salesTrendTotal;
                const subBg = subtotalColumnBg;
                return (
                  <div className="table-wrap">
                    <table className="data-table" style={{ fontSize: 11 }}>
                      <thead>
                        <tr>
                          <th style={{ minWidth: 80, position: 'sticky', left: 0, background: 'var(--bg2)', zIndex: 1 }}>구분</th>
                          {cols.map((t, i) => (
                            <th
                              key={`sh-${i}`}
                              style={{
                                textAlign: 'right',
                                minWidth: t.isSubtotal ? 60 : 55,
                                background: t.isSubtotal ? subBg(t.label) : (t.month === monthlyReportData.selMonth ? '#dbeafe' : undefined),
                                fontWeight: t.isSubtotal ? 700 : 400,
                              }}
                            >
                              {t.isSubtotal ? t.label : `${t.month}월`}
                            </th>
                          ))}
                          <th style={{ textAlign: 'right', minWidth: 65, fontWeight: 700 }}>합계</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>전년실적</td>
                          {cols.map((t, i) => (
                            <td key={`spy-${i}`} style={{ textAlign: 'right', color: 'var(--text3)', background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                              {fmtM(t.prevYearActual)}
                            </td>
                          ))}
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(tot.prevYearActual)}</td>
                        </tr>
                        <tr>
                          <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>목표</td>
                          {cols.map((t, i) => (
                            <td key={`stg-${i}`} style={{ textAlign: 'right', background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                              {fmtM(t.target)}
                            </td>
                          ))}
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(tot.target)}</td>
                        </tr>
                        <tr style={{ background: 'var(--bg2)' }}>
                          <td style={{ fontWeight: 700, position: 'sticky', left: 0, background: 'var(--bg2)', zIndex: 1 }}>실적</td>
                          {cols.map((t, i) => (
                            <td key={`sac-${i}`} style={{ textAlign: 'right', fontWeight: t.isSubtotal ? 700 : 600, color: t.actual > 0 ? '#2563eb' : 'var(--text3)', background: t.isSubtotal ? subBg(t.label) : undefined }}>
                              {fmtM(t.actual)}
                            </td>
                          ))}
                          <td style={{ textAlign: 'right', fontWeight: 700, color: '#2563eb' }}>{fmtM(tot.actual)}</td>
                        </tr>
                        <tr>
                          <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>전년대비</td>
                          {cols.map((t, i) => {
                            const pctVal = t.prevYearActual > 0 && t.actual > 0 ? Math.round((t.actual / t.prevYearActual) * 100) : 0;
                            return (
                              <td key={`syo-${i}`} style={{ textAlign: 'right', ...achieveStyle(pctVal), background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                                {t.prevYearActual > 0 && t.actual > 0 ? `${pctVal}%` : '-'}
                              </td>
                            );
                          })}
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>
                            {tot.prevYearActual > 0 ? `${Math.round((tot.actual / tot.prevYearActual) * 100)}%` : '-'}
                          </td>
                        </tr>
                        <tr>
                          <td style={{ fontWeight: 600, color: 'var(--text2)', position: 'sticky', left: 0, background: 'var(--bg)', zIndex: 1 }}>목표대비</td>
                          {cols.map((t, i) => {
                            const pctVal = t.target > 0 && t.actual > 0 ? Math.round((t.actual / t.target) * 100) : 0;
                            return (
                              <td key={`stp-${i}`} style={{ textAlign: 'right', ...achieveStyle(pctVal), background: t.isSubtotal ? subBg(t.label) : undefined, fontWeight: t.isSubtotal ? 700 : 400 }}>
                                {t.target > 0 && t.actual > 0 ? `${pctVal}%` : '-'}
                              </td>
                            );
                          })}
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>
                            {tot.target > 0 && tot.actual > 0 ? `${Math.round((tot.actual / tot.target) * 100)}%` : '-'}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}

          {/* ══ 섹션 B-2 — 팀별 월간 실적 (v3.20: 9컬럼 통일) ══ */}
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span>■ 2. 팀별 월간 실적</span>
              <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>[{monthlyReportData.monthLabel} · YTD 1~{monthlyReportData.selMonth}월 · 단위: 백만원 / %]</span>
            </div>
            <div className="table-wrap">
              <table className="data-table" style={{ fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={{ minWidth: 100 }}>담당 (팀)</th>
                    <th style={{ textAlign: 'right' }}>당월 목표</th>
                    <th style={{ textAlign: 'right' }}>당월 실적</th>
                    <th style={{ textAlign: 'right' }}>달성률</th>
                    <th style={{ textAlign: 'right' }}>Gap</th>
                    <th style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>YTD 목표</th>
                    <th style={{ textAlign: 'right' }}>YTD 실적</th>
                    <th style={{ textAlign: 'right' }}>YTD 달성률</th>
                    <th style={{ textAlign: 'right' }}>YTD Gap</th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyReportData.teamRows.map(r => (
                    <tr key={r.team}>
                      <td style={{ fontWeight: 600 }}>{r.display}</td>
                      <td style={{ textAlign: 'right' }}>{fmtM(r.target)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--accent)' }}>{fmtM(r.actual)}</td>
                      <td style={{ textAlign: 'right', ...achieveStyle(r.achieveRate) }}>{r.target > 0 ? `${r.achieveRate}%` : '-'}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600, color: r.monthGap > 0 ? 'var(--red)' : r.monthGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                        {r.target > 0 ? (r.monthGap > 0 ? `-${fmtM(r.monthGap)}` : r.monthGap < 0 ? `+${fmtM(-r.monthGap)}` : '0') : '-'}
                      </td>
                      <td style={{ textAlign: 'right', color: 'var(--text3)', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(r.ytdTarget)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.ytdActual)}</td>
                      <td style={{ textAlign: 'right', ...achieveStyle(r.ytdAchieveRate) }}>{r.ytdTarget > 0 ? `${r.ytdAchieveRate}%` : '-'}</td>
                      <td style={{ textAlign: 'right', fontWeight: 600, color: r.ytdGap > 0 ? 'var(--red)' : r.ytdGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                        {r.ytdTarget > 0 ? (r.ytdGap > 0 ? `-${fmtM(r.ytdGap)}` : r.ytdGap < 0 ? `+${fmtM(-r.ytdGap)}` : '0') : '-'}
                      </td>
                    </tr>
                  ))}
                  <tr style={{ borderTop: '2px solid var(--border)', fontWeight: 700, background: 'var(--bg2)' }}>
                    <td>합계</td>
                    <td style={{ textAlign: 'right' }}>{fmtM(monthlyReportData.teamTotal.target)}</td>
                    <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(monthlyReportData.teamTotal.actual)}</td>
                    <td style={{ textAlign: 'right', ...achieveStyle(pct(monthlyReportData.teamTotal.actual, monthlyReportData.teamTotal.target)) }}>
                      {monthlyReportData.teamTotal.target > 0 ? `${pct(monthlyReportData.teamTotal.actual, monthlyReportData.teamTotal.target)}%` : '-'}
                    </td>
                    {(() => {
                      const totMonthGap = monthlyReportData.teamTotal.target - monthlyReportData.teamTotal.actual;
                      const totYtdGap = monthlyReportData.teamTotal.ytdTarget - monthlyReportData.teamTotal.ytdActual;
                      const ytdPct = monthlyReportData.teamTotal.ytdTarget > 0 ? Math.round((monthlyReportData.teamTotal.ytdActual / monthlyReportData.teamTotal.ytdTarget) * 100) : 0;
                      return (
                        <>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: totMonthGap > 0 ? 'var(--red)' : totMonthGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                            {monthlyReportData.teamTotal.target > 0 ? (totMonthGap > 0 ? `-${fmtM(totMonthGap)}` : totMonthGap < 0 ? `+${fmtM(-totMonthGap)}` : '0') : '-'}
                          </td>
                          <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(monthlyReportData.teamTotal.ytdTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(monthlyReportData.teamTotal.ytdActual)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(ytdPct) }}>
                            {monthlyReportData.teamTotal.ytdTarget > 0 ? `${ytdPct}%` : '-'}
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: totYtdGap > 0 ? 'var(--red)' : totYtdGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                            {monthlyReportData.teamTotal.ytdTarget > 0 ? (totYtdGap > 0 ? `-${fmtM(totYtdGap)}` : totYtdGap < 0 ? `+${fmtM(-totYtdGap)}` : '0') : '-'}
                          </td>
                        </>
                      );
                    })()}
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* [v3.1 제거] 섹션 2-2 팀별 월간 매출 — 매출은 1-2 월별 추이 + KPI 카드로 충분 */}

          {/* ══ 섹션 2-3 — 담당자별 월간 수주 실적 (v3.8: 사업계획 매칭 담당자만, 버킷은 4-2로 이동) ══ */}
          {monthlyReportData.repMonthRows.length > 0 && (() => {
            // 사업계획 매칭 담당자만 (버킷 제외)
            const planRepRows = monthlyReportData.repMonthRows.filter(r => !r.isBucket);
            // 합계
            const tot = planRepRows.reduce((acc, r) => ({
              monthTarget: acc.monthTarget + (r.monthTarget || 0),
              monthActual: acc.monthActual + (r.monthActual || 0),
              ytdActual: acc.ytdActual + (r.ytdActual || 0),
              annualTarget: acc.annualTarget + (r.annualTarget || 0),
            }), { monthTarget: 0, monthActual: 0, ytdActual: 0, annualTarget: 0 });
            const totGap = tot.monthTarget - tot.monthActual;
            const totMonthPct = tot.monthTarget > 0 ? Math.round((tot.monthActual / tot.monthTarget) * 100) : 0;
            const totAnnualPct = tot.annualTarget > 0 ? Math.round((tot.ytdActual / tot.annualTarget) * 100) : 0;
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>■ 2-3. 담당자별 월간 수주 실적</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                    (사업계획 매칭 담당자만 · 단위: 백만원 · 버킷(국내/해외 기타·신규)은 ■4-2 고객별로 이동)
                  </span>
                  <button onClick={() => toggleSection('rep')} style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                    {collapsedSections.rep ? '▶ 펼치기' : '▼ 접기'}
                  </button>
                </div>
                <div className="table-wrap" style={{ display: collapsedSections.rep ? 'none' : undefined }}>
                  <table className="data-table" style={{ fontSize: 12 }}>
                    <thead>
                      <tr>
                        <th style={{ minWidth: 110 }}>담당자</th>
                        <th style={{ textAlign: 'right' }}>당월 목표</th>
                        <th style={{ textAlign: 'right' }}>당월 실적</th>
                        <th style={{ textAlign: 'right' }}>달성률</th>
                        <th style={{ textAlign: 'right' }}>Gap</th>
                        <th style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>YTD 실적</th>
                        <th style={{ textAlign: 'right' }}>연간 목표</th>
                        <th style={{ textAlign: 'right' }}>연간 달성률</th>
                      </tr>
                    </thead>
                    <tbody>
                      {planRepRows.map((r) => {
                        const gap = r.monthTarget - r.monthActual;
                        const annualPct = r.annualTarget > 0 ? Math.round((r.ytdActual / r.annualTarget) * 100) : 0;
                        const monthPct = r.monthTarget > 0 ? Math.round((r.monthActual / r.monthTarget) * 100) : 0;
                        return (
                          <tr key={r.label}>
                            <td style={{ fontWeight: 600 }}>{r.label}</td>
                            <td style={{ textAlign: 'right' }}>{fmtM(r.monthTarget)}</td>
                            <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--accent)' }}>{fmtM(r.monthActual)}</td>
                            <td style={{ textAlign: 'right', ...achieveStyle(monthPct) }}>{r.monthTarget > 0 ? `${monthPct}%` : '-'}</td>
                            <td style={{ textAlign: 'right', fontWeight: 600, color: gap > 0 ? 'var(--red)' : gap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                              {r.monthTarget === 0 && r.monthActual === 0 ? '-' : gap > 0 ? `-${fmtM(gap)}` : gap < 0 ? `+${fmtM(-gap)}` : '0'}
                            </td>
                            <td style={{ textAlign: 'right', fontWeight: 600, borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(r.ytdActual)}</td>
                            <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtM(r.annualTarget)}</td>
                            <td style={{ textAlign: 'right', ...achieveStyle(annualPct) }}>{r.annualTarget > 0 ? `${annualPct}%` : '-'}</td>
                          </tr>
                        );
                      })}
                      {/* v3.8: 합계 행 */}
                      <tr style={{ background: 'var(--bg2)', fontWeight: 700, borderTop: '2px solid var(--border)' }}>
                        <td>📊 합계 (담당자별)</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(tot.monthTarget)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(tot.monthActual)}</td>
                        <td style={{ textAlign: 'right', ...achieveStyle(totMonthPct) }}>{tot.monthTarget > 0 ? `${totMonthPct}%` : '-'}</td>
                        <td style={{ textAlign: 'right', color: totGap > 0 ? 'var(--red)' : totGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                          {totGap > 0 ? `-${fmtM(totGap)}` : totGap < 0 ? `+${fmtM(-totGap)}` : '0'}
                        </td>
                        <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(tot.ytdActual)}</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(tot.annualTarget)}</td>
                        <td style={{ textAlign: 'right', ...achieveStyle(totAnnualPct) }}>{tot.annualTarget > 0 ? `${totAnnualPct}%` : '-'}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                  ※ 사업계획에 등록된 담당자(개별 고객) 실적만 표시 · 사업계획 외 고객(국내/해외 기타·신규)은 ■4-2 고객별 표 하단에서 확인
                </div>
              </div>
            );
          })()}

          {/* v3.20: 품목별 분석 (Page 5 → Page 2 이동, 사용자 요청 — 모든 Key Metrics 한 곳에) */}
          {(monthlyReportData.productMonthRows || []).length > 0 && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span>■ 8. 품목별 실적 분석</span>
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                  — 사업계획 product 목표 vs 실제 수주 (단위: 백만원)
                </span>
                <button onClick={() => toggleSection('product')} style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  {collapsedSections.product ? '▶ 펼치기' : '▼ 접기'}
                </button>
              </div>
              <div className="table-wrap" style={{ display: collapsedSections.product ? 'none' : undefined }}>
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th>품목</th>
                      <th style={{ textAlign: 'right' }}>연간 목표</th>
                      <th style={{ textAlign: 'right' }}>당월 목표</th>
                      <th style={{ textAlign: 'right' }}>당월 실적</th>
                      <th style={{ textAlign: 'right' }}>당월 달성</th>
                      <th style={{ textAlign: 'right' }}>YTD 목표</th>
                      <th style={{ textAlign: 'right' }}>YTD 실적</th>
                      <th style={{ textAlign: 'right' }}>YTD 진도</th>
                      <th style={{ textAlign: 'right' }}>Shortage</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monthlyReportData.productMonthRows.map(r => {
                      const mpct = r.monthTarget > 0 ? Math.round((r.monthActual / r.monthTarget) * 100) : 0;
                      const ypct = r.ytdTarget > 0 ? Math.round((r.ytdActual / r.ytdTarget) * 100) : 0;
                      const short = Math.max(0, (r.ytdTarget || 0) - (r.ytdActual || 0));
                      return (
                        <tr key={r.product}>
                          <td style={{ fontWeight: 600 }}>{r.product}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(r.annualTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(r.monthTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.monthActual)}</td>
                          <td style={{ textAlign: 'right', color: mpct >= 100 ? 'var(--green, #16a34a)' : mpct >= 80 ? '#d97706' : 'var(--red)' }}>
                            {r.monthTarget > 0 ? `${mpct}%` : '-'}
                          </td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)' }}>{fmtM(r.ytdTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.ytdActual)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: ypct >= 100 ? 'var(--green, #16a34a)' : ypct >= 80 ? '#d97706' : 'var(--red)' }}>
                            {r.ytdTarget > 0 ? `${ypct}%` : '-'}
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: short > 0 ? 'var(--red)' : 'var(--text3)' }}>
                            {short > 0 ? `▼ ${fmtM(short)}` : '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* v3.20: ■ 4-2 고객별 당월 수주 실적 (Page 3 → Page 2 이동, 사용자 요청) */}
          {(monthlyReportData.monthlyByCustomer.length > 0 || monthlyReportData.repMonthRows.some(r => r.isBucket)) && (() => {
            const matchedRows = monthlyReportData.monthlyByCustomer || [];
            const bucketRows = monthlyReportData.repMonthRows.filter(r => r.isBucket);
            const matchedSum = matchedRows.reduce((acc, p) => ({
              monthTarget: acc.monthTarget + (p.monthTarget || 0),
              monthActual: acc.monthActual + (p.monthActual || 0),
              ytdTarget: acc.ytdTarget + (p.ytdTarget || 0),
              ytdActual: acc.ytdActual + (p.ytdActual || 0),
            }), { monthTarget: 0, monthActual: 0, ytdTarget: 0, ytdActual: 0 });
            const bucketSum = bucketRows.reduce((acc, r) => ({
              monthTarget: acc.monthTarget + (r.monthTarget || 0),
              monthActual: acc.monthActual + (r.monthActual || 0),
              ytdTarget: acc.ytdTarget + (r.annualTarget || 0),
              ytdActual: acc.ytdActual + (r.ytdActual || 0),
            }), { monthTarget: 0, monthActual: 0, ytdTarget: 0, ytdActual: 0 });
            const grandTotal = {
              monthTarget: matchedSum.monthTarget + bucketSum.monthTarget,
              monthActual: matchedSum.monthActual + bucketSum.monthActual,
              ytdTarget: matchedSum.ytdTarget + bucketSum.ytdTarget,
              ytdActual: matchedSum.ytdActual + bucketSum.ytdActual,
            };
            const totMonthPct = grandTotal.monthTarget > 0 ? Math.round((grandTotal.monthActual / grandTotal.monthTarget) * 100) : 0;
            const totYtdPct = grandTotal.ytdTarget > 0 ? Math.round((grandTotal.ytdActual / grandTotal.ytdTarget) * 100) : 0;
            const totMonthGap = grandTotal.monthTarget - grandTotal.monthActual;
            const totYtdGap = grandTotal.ytdTarget - grandTotal.ytdActual;
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span>■ 4-2. 고객별 당월 수주 실적</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                    (사업계획 매칭 {matchedRows.length}사 + 사업계획 외 4개 카테고리 · 단위: 백만원)
                  </span>
                </div>
                <div className="table-wrap" style={{ maxHeight: 600 }}>
                  <table className="data-table" style={{ fontSize: 11 }}>
                    <thead>
                      <tr>
                        <th>거래처명 / 카테고리</th>
                        <th>담당</th>
                        <th style={{ textAlign: 'right' }}>당월 목표</th>
                        <th style={{ textAlign: 'right' }}>당월 실적</th>
                        <th style={{ textAlign: 'right' }}>달성률</th>
                        <th style={{ textAlign: 'right' }}>Gap</th>
                        <th style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>YTD 목표</th>
                        <th style={{ textAlign: 'right' }}>YTD 실적</th>
                        <th style={{ textAlign: 'right' }}>YTD 달성률</th>
                        <th style={{ textAlign: 'right' }}>YTD Gap</th>
                      </tr>
                    </thead>
                    <tbody>
                      {matchedRows.length > 0 && (
                        <tr style={{ background: 'rgba(46,125,50,0.06)', fontWeight: 700 }}>
                          <td colSpan={10} style={{ fontSize: 11, color: 'var(--accent)' }}>
                            📋 사업계획 매칭 고객 ({matchedRows.length}사)
                          </td>
                        </tr>
                      )}
                      {matchedRows.map((p, i) => (
                        <tr key={`m-${i}`} style={{ background: p.monthPct < 80 ? 'rgba(254, 226, 226, 0.3)' : undefined }}>
                          <td style={{ fontWeight: 600 }}>
                            {p.accountId ? (
                              <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === p.accountId); if (acc) setEditingAccount(acc); }}
                                style={{ color: 'var(--accent)', textDecoration: 'none' }}>{p.name}</a>
                            ) : p.name}
                          </td>
                          <td style={{ color: 'var(--text2)' }}>{p.rep}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(p.monthTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: p.monthActual > 0 ? 'var(--accent)' : 'var(--red)' }}>{fmtM(p.monthActual)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(p.monthPct) }}>{p.monthPct}%</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: p.monthGap > 0 ? 'var(--red)' : p.monthGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                            {p.monthGap > 0 ? `-${fmtM(p.monthGap)}` : p.monthGap < 0 ? `+${fmtM(-p.monthGap)}` : '0'}
                          </td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(p.ytdTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(p.ytdActual)}</td>
                          <td style={{ textAlign: 'right', ...achieveStyle(p.ytdPct) }}>{p.ytdPct}%</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: p.ytdGap > 0 ? 'var(--red)' : p.ytdGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                            {p.ytdGap > 0 ? `-${fmtM(p.ytdGap)}` : p.ytdGap < 0 ? `+${fmtM(-p.ytdGap)}` : '0'}
                          </td>
                        </tr>
                      ))}
                      {matchedRows.length > 0 && (
                        <tr style={{ background: 'rgba(46,125,50,0.04)', fontWeight: 600, fontSize: 11 }}>
                          <td colSpan={2} style={{ paddingLeft: 16, color: 'var(--text2)' }}>↳ 소계 (사업계획 매칭)</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(matchedSum.monthTarget)}</td>
                          <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(matchedSum.monthActual)}</td>
                          <td style={{ textAlign: 'right' }}>{matchedSum.monthTarget > 0 ? `${Math.round((matchedSum.monthActual / matchedSum.monthTarget) * 100)}%` : '-'}</td>
                          <td></td>
                          <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12, color: 'var(--text3)' }}>{fmtM(matchedSum.ytdTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(matchedSum.ytdActual)}</td>
                          <td style={{ textAlign: 'right' }}>{matchedSum.ytdTarget > 0 ? `${Math.round((matchedSum.ytdActual / matchedSum.ytdTarget) * 100)}%` : '-'}</td>
                          <td></td>
                        </tr>
                      )}
                      {bucketRows.length > 0 && (
                        <tr style={{ background: 'rgba(217,119,6,0.06)', fontWeight: 700 }}>
                          <td colSpan={10} style={{ fontSize: 11, color: '#b45309' }}>
                            🪣 사업계획 외 (4개 카테고리)
                          </td>
                        </tr>
                      )}
                      {bucketRows.map((r) => {
                        const detailList = r.isNew ? monthlyReportData.newCustomerDetails[r.label] : monthlyReportData.etcCustomerDetails[r.label];
                        const hasDrill = detailList?.length > 0;
                        const isOpen = repDrillOpen[`m-${r.label}`];
                        const monthGap = r.monthTarget - r.monthActual;
                        const monthPct = r.monthTarget > 0 ? Math.round((r.monthActual / r.monthTarget) * 100) : 0;
                        const ytdPct = r.annualTarget > 0 ? Math.round((r.ytdActual / r.annualTarget) * 100) : 0;
                        const ytdGap = r.annualTarget - r.ytdActual;
                        return (
                          <Fragment key={r.label}>
                            <tr style={{ background: 'rgba(254,243,199,0.15)' }}>
                              <td style={{ fontWeight: 600 }}>
                                {hasDrill ? (
                                  <button onClick={() => toggleRepDrill(`m-${r.label}`)}
                                    style={{ background: 'none', border: 'none', cursor: 'pointer', fontWeight: 600, color: r.isNew ? '#2563eb' : '#b45309', padding: 0, fontSize: 11 }}>
                                    {isOpen ? '▾' : '▸'} 🪣 {r.label}
                                    <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400, marginLeft: 4 }}>
                                      ({detailList.length}사)
                                    </span>
                                  </button>
                                ) : (
                                  <span style={{ color: r.isNew ? '#2563eb' : '#b45309' }}>🪣 {r.label}</span>
                                )}
                              </td>
                              <td style={{ color: 'var(--text3)' }}>-</td>
                              <td style={{ textAlign: 'right' }}>{r.monthTarget > 0 ? fmtM(r.monthTarget) : '-'}</td>
                              <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--accent)' }}>{fmtM(r.monthActual)}</td>
                              <td style={{ textAlign: 'right' }}>{r.monthTarget > 0 ? `${monthPct}%` : '-'}</td>
                              <td style={{ textAlign: 'right', color: 'var(--text3)' }}>
                                {r.monthTarget > 0 ? (monthGap > 0 ? `-${fmtM(monthGap)}` : `+${fmtM(-monthGap)}`) : '-'}
                              </td>
                              <td style={{ textAlign: 'right', color: 'var(--text3)', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>
                                {r.annualTarget > 0 ? fmtM(r.annualTarget) : '-'}
                              </td>
                              <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.ytdActual)}</td>
                              <td style={{ textAlign: 'right' }}>{r.annualTarget > 0 ? `${ytdPct}%` : '-'}</td>
                              <td style={{ textAlign: 'right', color: 'var(--text3)' }}>
                                {r.annualTarget > 0 ? (ytdGap > 0 ? `-${fmtM(ytdGap)}` : `+${fmtM(-ytdGap)}`) : '-'}
                              </td>
                            </tr>
                            {isOpen && hasDrill && (
                              <tr>
                                <td colSpan={10} style={{ padding: 8, background: r.isNew ? 'rgba(219,234,254,0.3)' : 'rgba(254,243,199,0.2)', borderTop: '1px dashed var(--border)' }}>
                                  <div style={{ fontSize: 10, fontWeight: 600, color: 'var(--text2)', marginBottom: 6 }}>
                                    {r.isNew ? '🆕 신규 고객 상세 (전년도 수주 無)' : '📋 기타 고객 상세 (사업계획 외)'} — {detailList.length}사
                                  </div>
                                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 6 }}>
                                    {detailList.map((c, j) => (
                                      <div key={j} style={{ fontSize: 11, padding: '3px 6px', background: 'var(--bg)', borderRadius: 4 }}>
                                        <a href="#" onClick={(e) => { e.preventDefault(); if (c.accountId) { const acc = accounts.find(a => a.id === c.accountId); if (acc) setEditingAccount(acc); } }}
                                          style={{ color: c.accountId ? 'var(--accent)' : 'var(--text)', textDecoration: 'none', fontWeight: 600 }}>
                                          {c.name}
                                        </a>
                                        <span style={{ float: 'right', fontWeight: 600 }}>{fmtM(c.amount)}</span>
                                        <span style={{ fontSize: 9, color: 'var(--text3)', display: 'block' }}>{c.orderCount}건 (YTD)</span>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                      {bucketRows.length > 0 && (
                        <tr style={{ background: 'rgba(217,119,6,0.04)', fontWeight: 600, fontSize: 11 }}>
                          <td colSpan={2} style={{ paddingLeft: 16, color: 'var(--text2)' }}>↳ 소계 (사업계획 외)</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(bucketSum.monthTarget)}</td>
                          <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(bucketSum.monthActual)}</td>
                          <td></td>
                          <td></td>
                          <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12, color: 'var(--text3)' }}>{fmtM(bucketSum.ytdTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(bucketSum.ytdActual)}</td>
                          <td></td>
                          <td></td>
                        </tr>
                      )}
                      <tr style={{ background: 'var(--bg2)', fontWeight: 700, borderTop: '2px solid var(--border)', fontSize: 12 }}>
                        <td colSpan={2}>📊 전체 합계 (매칭 + 사업계획 외)</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(grandTotal.monthTarget)}</td>
                        <td style={{ textAlign: 'right', color: 'var(--accent)' }}>{fmtM(grandTotal.monthActual)}</td>
                        <td style={{ textAlign: 'right', ...achieveStyle(totMonthPct) }}>{grandTotal.monthTarget > 0 ? `${totMonthPct}%` : '-'}</td>
                        <td style={{ textAlign: 'right', color: totMonthGap > 0 ? 'var(--red)' : totMonthGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                          {grandTotal.monthTarget > 0 ? (totMonthGap > 0 ? `-${fmtM(totMonthGap)}` : `+${fmtM(-totMonthGap)}`) : '-'}
                        </td>
                        <td style={{ textAlign: 'right', borderLeft: '2px solid var(--border)', paddingLeft: 12 }}>{fmtM(grandTotal.ytdTarget)}</td>
                        <td style={{ textAlign: 'right' }}>{fmtM(grandTotal.ytdActual)}</td>
                        <td style={{ textAlign: 'right', ...achieveStyle(totYtdPct) }}>{grandTotal.ytdTarget > 0 ? `${totYtdPct}%` : '-'}</td>
                        <td style={{ textAlign: 'right', color: totYtdGap > 0 ? 'var(--red)' : totYtdGap < 0 ? 'var(--green, #16a34a)' : 'var(--text2)' }}>
                          {grandTotal.ytdTarget > 0 ? (totYtdGap > 0 ? `-${fmtM(totYtdGap)}` : `+${fmtM(-totYtdGap)}`) : '-'}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6 }}>
                  ※ 사업계획 매칭 고객은 plan target 대비 실적 표시 · 사업계획 외 4개 카테고리는 ▸ 클릭 시 개별 고객 펼침 ·
                  YTD 합계는 다른 분류표(담당자별/품목별 등)와 일치해야 함
                </div>
              </div>
            );
          })()}

          {/* v3.20: 대륙별 분석 (Page 5 → Page 2 이동) */}
          {(monthlyReportData.continentMonthRows || []).length > 0 && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span>■ 9. 대륙별 실적 분석</span>
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                  — 7개 대륙 (북미/유럽/중남미/아시아/중동/아프리카/CIS) + 한국, 단위: 백만원
                </span>
                <button onClick={() => toggleSection('region')} style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  {collapsedSections.region ? '▶ 펼치기' : '▼ 접기'}
                </button>
              </div>
              <div className="table-wrap" style={{ display: collapsedSections.region ? 'none' : undefined }}>
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th>대륙</th>
                      <th style={{ textAlign: 'right' }}>연간 목표</th>
                      <th style={{ textAlign: 'right' }}>당월 목표</th>
                      <th style={{ textAlign: 'right' }}>당월 실적</th>
                      <th style={{ textAlign: 'right' }}>당월 달성</th>
                      <th style={{ textAlign: 'right' }}>YTD 목표</th>
                      <th style={{ textAlign: 'right' }}>YTD 실적</th>
                      <th style={{ textAlign: 'right' }}>YTD 진도</th>
                      <th style={{ textAlign: 'right' }}>Shortage</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monthlyReportData.continentMonthRows.map(r => {
                      const mpct = r.monthTarget > 0 ? Math.round((r.monthActual / r.monthTarget) * 100) : 0;
                      const ypct = r.ytdTarget > 0 ? Math.round((r.ytdActual / r.ytdTarget) * 100) : 0;
                      const short = Math.max(0, (r.ytdTarget || 0) - (r.ytdActual || 0));
                      return (
                        <tr key={r.continent}>
                          <td style={{ fontWeight: 600 }}>{r.continent}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(r.annualTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtM(r.monthTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.monthActual)}</td>
                          <td style={{ textAlign: 'right', color: mpct >= 100 ? 'var(--green, #16a34a)' : mpct >= 80 ? '#d97706' : 'var(--red)' }}>
                            {r.monthTarget > 0 ? `${mpct}%` : '-'}
                          </td>
                          <td style={{ textAlign: 'right', color: 'var(--text3)' }}>{fmtM(r.ytdTarget)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{fmtM(r.ytdActual)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: ypct >= 100 ? 'var(--green, #16a34a)' : ypct >= 80 ? '#d97706' : 'var(--red)' }}>
                            {r.ytdTarget > 0 ? `${ypct}%` : '-'}
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: short > 0 ? 'var(--red)' : 'var(--text3)' }}>
                            {short > 0 ? `▼ ${fmtM(short)}` : '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ══ Page 3 — Strategic Analysis ══ */}
          <ChapterHeader
            page={3}
            total={5}
            title="Page 3 — 팀별 활동 & GAP 분석 (d · e)"
            subtitle="d. 팀별 활동 상세 · e. GAP 심층 분석 통합 (고객별 + 원인별 나란히)"
            color="#d97706"
          />

          {/* v3.31: 📢 유관부서 공유 사항 — 이번 달 (월간) (activities + PJT updates 통합) */}
          {(() => {
            const ym = monthlyReportData.selMonthStr;
            const items = [];
            (teamActivities || []).forEach(a => {
              if (!a.share_with_teams || a.share_with_teams.length === 0) return;
              if (!(a.date || '').startsWith(ym)) return;
              const prio = a.priority === 'urgent' ? { icon: '🔴', color: 'var(--red)' } : a.priority === 'major' ? { icon: '🟡', color: '#d97706' } : { icon: '🟢', color: 'var(--green, #16a34a)' };
              items.push({ key: `a_${a.id}`, kind: '활동', source: a.team, share: a.share_with_teams, date: a.date, title: a.title, content: a.content, prio, badge: a.type });
            });
            (teamProjects || []).forEach(p => {
              (p.updates || []).forEach(u => {
                if (!u.share_with_teams || u.share_with_teams.length === 0) return;
                if (!(u.date || '').startsWith(ym)) return;
                items.push({ key: `u_${p.id}_${u.id}`, kind: 'PJT', source: `🚀 ${p.project_name}`, share: u.share_with_teams, date: u.date, title: u.content, content: '', prio: { icon: '🟦', color: '#1d4ed8' }, badge: p.owner_team });
              });
            });
            items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
            if (items.length === 0) return null;
            return (
              <div className="card" style={{ marginBottom: 12, borderLeft: '4px solid #1d4ed8', background: 'rgba(37,99,235,0.03)' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 14 }}>📢 유관부서 공유 사항 ({monthlyReportData.selYear}년 {monthlyReportData.selMonth}월)</span>
                  <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>— 팀 공통 활동 + 공통 PJT update 중 공유 필요 항목 자동 집계</span>
                  <span style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 8px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 4, fontWeight: 600 }}>{items.length}건</span>
                </div>
                <div style={{ display: 'grid', gap: 4 }}>
                  {items.map(it => (
                    <div key={it.key} style={{ fontSize: 11, padding: '4px 8px', background: '#fff', borderLeft: `3px solid ${it.prio.color}`, borderRadius: 3 }}>
                      <span style={{ color: it.prio.color, fontWeight: 700 }}>{it.prio.icon}</span>
                      <span style={{ marginLeft: 4, fontSize: 9, padding: '0 4px', background: it.kind === 'PJT' ? 'rgba(124,58,237,0.12)' : 'rgba(46,125,50,0.12)', color: it.kind === 'PJT' ? '#6d28d9' : 'var(--accent)', borderRadius: 2, fontWeight: 700 }}>{it.kind}</span>
                      <strong style={{ marginLeft: 4 }}>{it.source}</strong>
                      <span style={{ marginLeft: 4, fontSize: 10, color: 'var(--text3)' }}>→ [{(it.share || []).join(' · ')}]</span>
                      <span style={{ marginLeft: 6 }}>{it.title}</span>
                      {it.content && <span style={{ marginLeft: 4, color: 'var(--text3)' }}>— {it.content.length > 60 ? it.content.slice(0, 60) + '…' : it.content}</span>}
                      <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text3)' }}>({it.date}{it.badge ? ` · ${it.badge}` : ''})</span>
                    </div>
                  ))}
                </div>
              </div>
            );
          })()}

          {/* ══ 섹션 C — 팀별 월간 활동 분석 (v3.21: 항상 표시 + 의미있는 항목만) ══ */}
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
              <span>■ 3. 팀별 월간 활동 분석</span>
              <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                — 신규 계약 / 크로스셀링 / 미해결 이슈 상세 (어느 고객의 어떤 건인지 항상 표시)
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', gap: 12 }}>
              {TEAM_ORDER.map(team => {
                const t = monthlyReportData.teamActivity[team];
                // v3.21: 의미있는 3개 항목만 (주요고객컨택·하단 GAP원인·주요이슈 TOP 제거)
                const sections = [
                  { key: 'newContract',  label: '🆕 신규 계약 체결',  count: t.newContract,  list: t.newContractList,  emptyHint: '이번 달 신규 계약 없음' },
                  { key: 'crossSelling', label: '🤝 크로스셀링',       count: t.crossSelling, list: t.crossSellingList, emptyHint: '이번 달 크로스셀링 활동 없음' },
                  { key: 'openIssues',   label: '🔴 미해결 이슈',      count: t.openIssues,   list: t.openIssuesList,   emptyHint: '미해결 이슈 없음', isRed: true },
                ];
                return (
                  <div key={team} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 12, background: 'var(--bg2)' }}>
                    <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10, color: 'var(--accent)', display: 'flex', alignItems: 'baseline', gap: 8 }}>
                      <span>[{t.display}]</span>
                      <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>총 Activity {t.total}건</span>
                    </div>
                    {sections.map(s => (
                      <div key={s.key} style={{ marginBottom: 10, paddingBottom: 8, borderBottom: '1px dashed var(--border)' }}>
                        <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4, color: s.isRed && s.count > 0 ? 'var(--red)' : 'var(--text2)' }}>
                          {s.label}
                          <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700 }}>{s.count}건</span>
                        </div>
                        {s.count === 0 ? (
                          <div style={{ fontSize: 10, color: 'var(--text3)', padding: '2px 4px' }}>{s.emptyHint}</div>
                        ) : (
                          <div style={{ display: 'grid', gap: 3 }}>
                            {s.list.slice(0, 12).map((it, i) => {
                              const acc = accounts.find(a => a.id === it.accountId);
                              return (
                                <div key={i} style={{ fontSize: 10, padding: '3px 6px', background: 'var(--bg)', borderRadius: 3, borderLeft: `2px solid ${s.isRed ? 'var(--red)' : 'var(--accent)'}` }}>
                                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, flexWrap: 'wrap' }}>
                                    <a
                                      href="#"
                                      onClick={(e) => { e.preventDefault(); if (acc) setEditingAccount(acc); }}
                                      style={{ fontWeight: 700, color: 'var(--accent)', textDecoration: 'none' }}
                                    >
                                      {it.company}
                                    </a>
                                    {it.type && <span style={{ fontSize: 9, padding: '0 4px', background: 'var(--bg2)', borderRadius: 2, color: 'var(--text3)' }}>{it.type}</span>}
                                    {it.date && <span style={{ fontSize: 9, color: 'var(--text3)' }}>{it.date.slice(0, 10)}</span>}
                                    {it.rep && <span style={{ fontSize: 9, color: 'var(--text3)' }}>· {it.rep}</span>}
                                  </div>
                                  {it.content && (
                                    <div style={{ marginTop: 2, color: 'var(--text2)', fontSize: 10 }}>
                                      {it.content.length > 80 ? it.content.slice(0, 80) + '…' : it.content}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                            {s.list.length > 12 && (
                              <div style={{ fontSize: 9, color: 'var(--text3)', textAlign: 'center', padding: 2 }}>
                                ... 외 {s.list.length - 12}건
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                    {/* v3.31: 공통 PJT 진행 (이번 달, team_projects — owner 또는 collaborator) */}
                    {(() => {
                      const ym = monthlyReportData.selMonthStr;
                      const relevantProjects = (teamProjects || []).filter(p => {
                        if (p.status === 'done') return false;
                        return p.owner_team === team || (p.collaborator_teams || []).includes(team);
                      });
                      return (
                        <div style={{ marginBottom: 10, paddingBottom: 8, borderBottom: '1px dashed var(--border)' }}>
                          <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4, color: '#6d28d9' }}>
                            🚀 공통 PJT 진행
                            <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700 }}>{relevantProjects.length}개</span>
                          </div>
                          {relevantProjects.length === 0 ? (
                            <div style={{ fontSize: 10, color: 'var(--text3)', padding: '2px 4px' }}>이번 달 관련 공통 PJT 없음</div>
                          ) : (
                            <div style={{ display: 'grid', gap: 3 }}>
                              {relevantProjects.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')).map(p => {
                                const kpiPct = p.kpi_target > 0 ? Math.round((p.kpi_actual / p.kpi_target) * 100) : 0;
                                const kpiColor = kpiPct >= 100 ? 'var(--green, #16a34a)' : kpiPct >= 50 ? '#d97706' : 'var(--red)';
                                const monthUpdates = (p.updates || []).filter(u => (u.date || '').startsWith(ym));
                                const isOwner = p.owner_team === team;
                                return (
                                  <div key={p.id} style={{ fontSize: 10, padding: '3px 6px', background: 'var(--bg)', borderRadius: 3, borderLeft: '2px solid #6d28d9' }}>
                                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, flexWrap: 'wrap' }}>
                                      <strong>🚀 {p.project_name}</strong>
                                      <span style={{ fontSize: 9, padding: '0 4px', background: 'var(--bg2)', borderRadius: 2, color: 'var(--text3)' }}>{isOwner ? '주관' : '협업'}</span>
                                      {p.kpi_metric && (
                                        <span style={{ fontSize: 9, color: kpiColor, fontWeight: 600 }}>
                                          📊 {p.kpi_metric} {p.kpi_actual}/{p.kpi_target} ({kpiPct}%)
                                        </span>
                                      )}
                                      <span style={{ fontSize: 9, color: 'var(--text3)' }}>· 이달 update {monthUpdates.length}건</span>
                                      {(p.share_with_teams || []).length > 0 && (
                                        <span style={{ fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢 PJT공유</span>
                                      )}
                                    </div>
                                    {monthUpdates.length > 0 && (
                                      <div style={{ marginTop: 2, paddingLeft: 8, display: 'grid', gap: 1 }}>
                                        {monthUpdates.slice(0, 5).map(u => (
                                          <div key={u.id} style={{ fontSize: 10, color: 'var(--text2)' }}>
                                            <span style={{ color: 'var(--text3)' }}>{u.date}:</span> {u.content.length > 70 ? u.content.slice(0, 70) + '…' : u.content}
                                            {(u.share_with_teams || []).length > 0 && (
                                              <span style={{ marginLeft: 4, fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢</span>
                                            )}
                                          </div>
                                        ))}
                                        {monthUpdates.length > 5 && (
                                          <div style={{ fontSize: 9, color: 'var(--text3)' }}>... 외 {monthUpdates.length - 5}건</div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    {/* v3.31: 팀 공통 활동 (이번 달, team_activities) */}
                    {(() => {
                      const ym = monthlyReportData.selMonthStr;
                      const items = (teamActivities || []).filter(a => a.team === team && (a.date || '').startsWith(ym));
                      return (
                        <div style={{ marginBottom: 4 }}>
                          <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4, color: 'var(--text2)' }}>
                            📣 팀 공통 활동
                            <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700 }}>{items.length}건</span>
                          </div>
                          {items.length === 0 ? (
                            <div style={{ fontSize: 10, color: 'var(--text3)', padding: '2px 4px' }}>이번 달 팀 공통 활동 없음</div>
                          ) : (
                            <div style={{ display: 'grid', gap: 3 }}>
                              {items.sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 12).map((a) => {
                                const prio = a.priority === 'urgent' ? { icon: '🔴', color: 'var(--red)' } : a.priority === 'major' ? { icon: '🟡', color: '#d97706' } : { icon: '🟢', color: 'var(--green, #16a34a)' };
                                const isShared = a.share_with_teams && a.share_with_teams.length > 0;
                                return (
                                  <div key={a.id} style={{ fontSize: 10, padding: '3px 6px', background: 'var(--bg)', borderRadius: 3, borderLeft: `2px solid ${prio.color}` }}>
                                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, flexWrap: 'wrap' }}>
                                      <span style={{ color: prio.color, fontWeight: 700 }}>{prio.icon}</span>
                                      <span style={{ fontWeight: 600 }}>{a.title}</span>
                                      <span style={{ fontSize: 9, padding: '0 4px', background: 'var(--bg2)', borderRadius: 2, color: 'var(--text3)' }}>{a.type}</span>
                                      <span style={{ fontSize: 9, color: 'var(--text3)' }}>{a.date}</span>
                                      {isShared && <span style={{ fontSize: 9, padding: '0 4px', background: 'rgba(37,99,235,0.12)', color: '#1d4ed8', borderRadius: 2, fontWeight: 600 }}>📢 공유</span>}
                                      {a.status === 'closed' && <span style={{ fontSize: 9, color: 'var(--text3)' }}>[Closed]</span>}
                                    </div>
                                    {a.content && (
                                      <div style={{ marginTop: 2, color: 'var(--text2)', fontSize: 10 }}>
                                        {a.content.length > 80 ? a.content.slice(0, 80) + '…' : a.content}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                              {items.length > 12 && (
                                <div style={{ fontSize: 9, color: 'var(--text3)', textAlign: 'center', padding: 2 }}>
                                  ... 외 {items.length - 12}건
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          </div>

          {/* [v3.1 제거] 섹션 4 Top 10 거래처 (전월비교) — 시즌성 고객은 의미 없음, GAP 심층분석으로 통합 */}

          {/* v3.47: ■ 3-1. 전체 F-up 활동 이력 (사업부별) */}
          {(() => {
            const hasAny = TEAM_ORDER.some(t => (monthlyReportData.teamActivity[t]?.allLogs || []).length > 0);
            if (!hasAny) return null;
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                  <span>■ 3-1. 전체 F-up 활동 이력</span>
                  <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                    — {monthlyReportData.monthLabel} 사업부별 · 담당자별 전체 고객 접촉 이력
                  </span>
                </div>
                {TEAM_ORDER.map(team => {
                  const logs = monthlyReportData.teamActivity[team]?.allLogs || [];
                  if (!logs.length) return null;
                  // 담당자별 그룹핑
                  const byRep = {};
                  logs.forEach(l => {
                    const r = l.rep || '미배정';
                    if (!byRep[r]) byRep[r] = [];
                    byRep[r].push(l);
                  });
                  const teamDisplay = monthlyReportData.teamActivity[team]?.display || team;
                  return (
                    <div key={team} style={{ marginBottom: 16 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--accent)', marginBottom: 8, paddingBottom: 4, borderBottom: '2px solid var(--accent)', display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span>[{teamDisplay}]</span>
                        <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text3)' }}>총 {logs.length}건</span>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 10 }}>
                        {Object.entries(byRep).sort((a, b) => b[1].length - a[1].length).map(([rep, repLogs]) => (
                          <div key={rep} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 10, background: 'var(--bg2)' }}>
                            <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, color: 'var(--text2)', display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span>{rep}</span>
                              <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>{repLogs.length}건</span>
                            </div>
                            {repLogs.sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 20).map((l, i) => (
                              <div key={i} style={{ fontSize: 10, padding: '3px 6px', borderLeft: '2px solid var(--border)', marginBottom: 3, cursor: 'pointer', background: 'var(--bg)', borderRadius: '0 3px 3px 0' }}
                                onClick={() => { if (l.account) setEditingAccount(l.account); }}>
                                <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, flexWrap: 'wrap' }}>
                                  <span style={{ fontWeight: 700, color: 'var(--accent)' }}>{l.company}</span>
                                  {l.type && <span style={{ fontSize: 9, padding: '0 3px', background: 'var(--bg3)', borderRadius: 2, color: 'var(--text3)' }}>{l.type}</span>}
                                  <span style={{ fontSize: 9, color: 'var(--text3)', marginLeft: 'auto' }}>{l.date}</span>
                                  {l.status && l.status !== 'Closed' && <span style={{ fontSize: 9, color: 'var(--amber)', fontWeight: 600 }}>Open</span>}
                                </div>
                                {l.content && (
                                  <div style={{ marginTop: 1, color: 'var(--text2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                    {l.content.slice(0, 60)}{l.content.length > 60 ? '…' : ''}
                                  </div>
                                )}
                              </div>
                            ))}
                            {repLogs.length > 20 && (
                              <div style={{ fontSize: 9, color: 'var(--text3)', textAlign: 'center', marginTop: 4 }}>... 외 {repLogs.length - 20}건</div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* v3.20: ■ 4-2 고객별 당월 수주 실적은 Page 2로 이동됨 */}

          {/* ══ 섹션 4-3/4-4 — 초과달성 / 미달 고객 분석 (v3.47 재편) ══ */}
          {(monthlyReportData.gapDeepAnalysis.shortfall.length > 0 || monthlyReportData.gapDeepAnalysis.surplus.length > 0) && (
            <div className="card" style={{ marginBottom: 16 }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span>■ 4-3 / 4-4. 고객별 GAP 심층 분석</span>
                <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                  (4-3 초과달성 {monthlyReportData.gapDeepAnalysis.surplus.length}사 · 4-4 미달 {monthlyReportData.gapDeepAnalysis.shortfall.length}사 · 고객카드 전체 맥락 통합)
                </span>
              </div>

              {/* v3.7 GAP 요약 박스 — 전체 vs Top 명확히 구분 + 합계 일치 */}
              {(() => {
                const g = monthlyReportData.gapSummary;
                const k = monthlyReportData.kpi;
                const ytdNet = k.order.ytdActual - k.order.ytdTarget; // 실제 합계 차이 (사실)
                return (
                  <div style={{ marginBottom: 16, padding: 12, background: 'linear-gradient(135deg, rgba(220,38,38,0.04), rgba(22,163,74,0.04))', borderRadius: 8, border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text2)', marginBottom: 8 }}>📊 GAP 요약 — 전체 기준 (사업계획 매칭 고객)</div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
                      {/* 미달 전체 */}
                      <div style={{ padding: 10, background: 'rgba(254,226,226,0.3)', borderRadius: 6, borderLeft: '3px solid var(--red)' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--red)', marginBottom: 2 }}>🔴 미달 (전체)</div>
                        <div style={{ fontSize: 18, fontWeight: 700 }}>{g.shortCount}사</div>
                        <div style={{ fontSize: 11, color: 'var(--red)', fontWeight: 600 }}>−{fmtKRW(g.totalShortGap)}</div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', marginTop: 2 }}>※ 아래 상세 Top {g.topShortCount}만 표시</div>
                      </div>
                      {/* 초과 전체 */}
                      <div style={{ padding: 10, background: 'rgba(220,252,231,0.3)', borderRadius: 6, borderLeft: '3px solid var(--green, #16a34a)' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--green, #16a34a)', marginBottom: 2 }}>🟢 초과 (전체)</div>
                        <div style={{ fontSize: 18, fontWeight: 700 }}>{g.surplusCount}사</div>
                        <div style={{ fontSize: 11, color: 'var(--green, #16a34a)', fontWeight: 600 }}>+{fmtKRW(g.totalSurplusGap)}</div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', marginTop: 2 }}>※ 아래 상세 Top {g.topSurplusCount}만 표시</div>
                      </div>
                      {/* 정상 */}
                      <div style={{ padding: 10, background: 'var(--bg)', borderRadius: 6, borderLeft: '3px solid var(--text3)' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text2)', marginBottom: 2 }}>⚪ 정상 (90~110%)</div>
                        <div style={{ fontSize: 18, fontWeight: 700 }}>{g.normalCount}사</div>
                        <div style={{ fontSize: 11, color: 'var(--text3)' }}>차이 무시 가능</div>
                      </div>
                      {/* 진짜 합계 차이 (사업계획 vs 영업현황) */}
                      <div style={{ padding: 10, background: ytdNet >= 0 ? 'rgba(22,163,74,0.06)' : 'rgba(220,38,38,0.06)', borderRadius: 6, borderLeft: `3px solid ${ytdNet >= 0 ? 'var(--green, #16a34a)' : 'var(--red)'}`, gridColumn: 'span 1' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text2)', marginBottom: 2 }}>🎯 YTD 합계 차이</div>
                        <div style={{ fontSize: 18, fontWeight: 700, color: ytdNet >= 0 ? 'var(--green, #16a34a)' : 'var(--red)' }}>
                          {ytdNet >= 0 ? '+' : '-'}{fmtKRW(Math.abs(ytdNet))}
                        </div>
                        <div style={{ fontSize: 9, color: 'var(--text3)' }}>{k.order.ytdPct}% (실적 {fmtKRW(k.order.ytdActual)} / 목표 {fmtKRW(k.order.ytdTarget)})</div>
                      </div>
                    </div>
                    {/* 사업계획 외 신규/기타 효과 (사용자 요청 — 합계가 모순처럼 보이는 이유) */}
                    {Math.abs((g.totalShortGap - g.totalSurplusGap) - (-ytdNet)) > 100000000 && (
                      <div style={{ marginTop: 10, padding: '8px 10px', background: 'rgba(217,119,6,0.06)', borderRadius: 6, borderLeft: '3px solid #d97706' }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: '#b45309', marginBottom: 4 }}>⚠ 사업계획 매칭 고객 net Gap vs 합계 차이 — 차이의 원인</div>
                        <div style={{ fontSize: 11, color: 'var(--text2)' }}>
                          매칭 고객 Net: <strong>{(g.totalShortGap - g.totalSurplusGap) >= 0 ? '-' : '+'}{fmtKRW(Math.abs(g.totalShortGap - g.totalSurplusGap))}</strong> · 합계 YTD 차이: <strong>{ytdNet >= 0 ? '+' : '-'}{fmtKRW(Math.abs(ytdNet))}</strong>
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 2 }}>
                          → 차액 <strong>{fmtKRW(Math.abs(ytdNet - (-(g.totalShortGap - g.totalSurplusGap))))}</strong>은 사업계획 외 (신규/기타) 수주 또는 버킷 plan 차이에서 발생.
                          정확한 분해는 ⚙ 설정 → 🔬 정합성 진단 참고.
                        </div>
                      </div>
                    )}
                    {/* FCST Catch-up & 원인 */}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                      {g.catchUpTotal > 0 && (
                        <div style={{ padding: '6px 12px', background: 'rgba(37,99,235,0.08)', borderRadius: 6, borderLeft: '3px solid #2563eb', fontSize: 11 }}>
                          📈 FCST 잠재 회복 <strong>{fmtKRW(g.catchUpTotal)}</strong> (Top {g.topShortCount} 미달 기준)
                        </div>
                      )}
                    </div>
                    {/* 주요 원인 TOP3 */}
                    {g.topCauses.length > 0 && (
                      <div style={{ marginTop: 10, padding: '8px 10px', background: 'var(--bg)', borderRadius: 6 }}>
                        <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>🔍 미달 주요 원인 TOP {g.topCauses.length}</div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {g.topCauses.map((c, i) => (
                            <span key={c.key} style={{ fontSize: 11, padding: '3px 10px', background: 'rgba(220,38,38,0.08)', color: 'var(--red)', borderRadius: 12, fontWeight: 600 }}>
                              #{i + 1} {c.icon} {c.label} <strong>({c.count}건)</strong>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* ■ 4-4. 미달 고객 분석 */}
              {monthlyReportData.gapDeepAnalysis.shortfall.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--red)', marginBottom: 10, padding: '6px 10px', background: 'rgba(254,226,226,0.4)', borderRadius: 6, borderLeft: '4px solid var(--red)' }}>
                    ■ 4-4. 미달 고객 분석 · 원인 및 대책
                  </div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--red)', marginBottom: 8, paddingBottom: 4, borderBottom: '2px solid rgba(220,38,38,.3)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>🔴 미달 고객 — 상세 분석 {gapExpanded.shortfall ? `전체 ${monthlyReportData.gapDeepAnalysis.allShortfallCount}사` : `Top ${monthlyReportData.gapDeepAnalysis.shortfall.length}`}</span>
                    <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text2)', marginLeft: 8 }}>
                      (전체 미달 {monthlyReportData.gapSummary.shortCount}사 · −{fmtKRW(monthlyReportData.gapSummary.totalShortGap)} 중 상위 Gap 순)
                    </span>
                    {/* v3.17 Phase C6: 전체 보기 토글 */}
                    {monthlyReportData.gapDeepAnalysis.allShortfallCount > monthlyReportData.gapDeepAnalysis.shortfall.length && (
                      <button
                        onClick={() => setGapExpanded(p => ({ ...p, shortfall: !p.shortfall }))}
                        style={{ marginLeft: 'auto', fontSize: 11, padding: '4px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', fontWeight: 600, color: 'var(--accent)' }}
                      >
                        {gapExpanded.shortfall ? '▲ Top 10만 보기' : `▼ 전체 ${monthlyReportData.gapDeepAnalysis.allShortfallCount}사 보기`}
                      </button>
                    )}
                  </div>
                  {/* v3.17 Phase C6: 펼침 모드는 단순 표 (raw 데이터, 상세 분석 X) */}
                  {gapExpanded.shortfall && (
                    <div style={{ marginBottom: 12, padding: 10, background: 'var(--bg2)', borderRadius: 6 }}>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 6 }}>
                        전체 미달 고객 리스트 (raw — 상세 GAP 분석은 Top 10에 한정. 카드형 분석을 보려면 토글 접기)
                      </div>
                      <div className="table-wrap" style={{ maxHeight: 400 }}>
                        <table className="data-table" style={{ fontSize: 11 }}>
                          <thead>
                            <tr>
                              <th>고객</th>
                              <th style={{ textAlign: 'right' }}>YTD 목표</th>
                              <th style={{ textAlign: 'right' }}>YTD 실적</th>
                              <th style={{ textAlign: 'right' }}>GAP</th>
                              <th>담당</th>
                            </tr>
                          </thead>
                          <tbody>
                            {monthlyReportData.gapDeepAnalysis.allShortfall.map((c, i) => {
                              const acc = c.account || accounts.find(a => a.id === c.account_id);
                              return (
                                <tr key={i}>
                                  <td style={{ fontWeight: 600 }}>
                                    {acc ? (
                                      <a href="#" onClick={(e) => { e.preventDefault(); setEditingAccount(acc); }}
                                        style={{ color: 'var(--accent)', textDecoration: 'none' }}>{c.name || acc.company_name}</a>
                                    ) : (c.name || c.company_name || '?')}
                                  </td>
                                  <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdTarget || 0)}</td>
                                  <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdActual || 0)}</td>
                                  <td style={{ textAlign: 'right', color: 'var(--red)', fontWeight: 600 }}>▼ {fmtKRW(Math.abs(c.ytdGap || 0))}</td>
                                  <td style={{ fontSize: 10 }}>{c.sales_rep || c.rep || '-'}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  <div style={{ display: 'grid', gap: 10 }}>
                    {monthlyReportData.gapDeepAnalysis.shortfall.map((c, i) => (
                      <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, background: 'rgba(254,226,226,0.2)' }}>
                        {/* 헤더 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed var(--border)', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 700 }}>
                            <a href="#" onClick={(e) => { e.preventDefault(); if (c.account) setEditingAccount(c.account); }}
                              style={{ color: 'var(--accent)', textDecoration: 'none' }}>{c.name}</a>
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text2)' }}>({c.rep})</span>
                          {c.account?.strategic_tier && (
                            <span style={{ fontSize: 10, padding: '2px 6px', background: 'var(--bg2)', borderRadius: 4, fontWeight: 600 }}>
                              {c.account.strategic_tier}
                            </span>
                          )}
                          <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, color: 'var(--red)' }}>
                            YTD {c.ytdPct}% | Gap -{fmtKRW(c.ytdGap)}
                          </span>
                          {c.yoyGrowth !== null && (
                            <span style={{ fontSize: 10, color: c.yoyGrowth >= 0 ? 'var(--green, #16a34a)' : 'var(--red)', fontWeight: 600 }}>
                              YoY {c.yoyGrowth > 0 ? '+' : ''}{c.yoyGrowth}%
                            </span>
                          )}
                        </div>

                        {/* GAP 분석 내용 */}
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, fontSize: 11 }}>
                          <div>
                            <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text2)', marginBottom: 4 }}>📌 GAP 분석</div>
                            {c.gap.causes && c.gap.causes.length > 0 ? (
                              <div style={{ marginBottom: 4 }}>
                                <strong>원인:</strong> {c.gap.causes.map(k => {
                                  const cause = GAP_CAUSES.find(g => g.key === k);
                                  return cause ? `${cause.icon} ${cause.label}` : k;
                                }).join(', ')}
                              </div>
                            ) : <div style={{ color: 'var(--text3)', marginBottom: 4 }}>원인 미설정</div>}
                            {c.gap.cause_detail && (
                              <div style={{ marginBottom: 4, padding: 4, background: 'var(--bg)', borderRadius: 4 }}>
                                <strong>상세:</strong> {c.gap.cause_detail}
                              </div>
                            )}
                            {c.gap.countermeasure && (
                              <div style={{ padding: 4, background: 'rgba(220,38,38,.06)', borderRadius: 4, borderLeft: '3px solid var(--red)' }}>
                                <strong style={{ color: 'var(--red)' }}>⚠ 대책:</strong> {c.gap.countermeasure}
                              </div>
                            )}
                            {c.gap.competition_notes && (
                              <div style={{ marginTop: 4, fontSize: 10, color: 'var(--text2)' }}>
                                🏁 경쟁: {c.gap.competition_notes}
                              </div>
                            )}
                            {c.gap.opportunities && c.gap.opportunities.length > 0 && (
                              <div style={{ marginTop: 4, fontSize: 10 }}>
                                🔗 Gap 만회 기회 {c.gap.opportunities.length}건 ({fmtKRW(c.gap.opportunities.reduce((s, o) => s + (o.amount || 0) * (o.probability || 0) / 100, 0))} 가중)
                              </div>
                            )}
                          </div>

                          <div>
                            <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text2)', marginBottom: 4 }}>📊 연관 정보</div>
                            {c.catchUpComment && (
                              <div style={{ marginBottom: 4, padding: 4, background: 'rgba(37,99,235,.08)', borderRadius: 4, borderLeft: '3px solid #2563eb' }}>
                                <strong style={{ color: '#2563eb' }}>📈 FCST:</strong> {c.catchUpComment.text}
                              </div>
                            )}
                            {c.account?.current_context && (
                              <div style={{ marginBottom: 4, fontSize: 10 }}>
                                📝 컨텍스트: {c.account.current_context.slice(0, 80)}{c.account.current_context.length > 80 ? '…' : ''}
                              </div>
                            )}
                            {c.recentIssues.length > 0 && (
                              <div style={{ marginBottom: 4, fontSize: 10 }}>
                                📞 최근 3개월 이슈 ({c.recentIssues.length}):
                                <div style={{ marginTop: 2 }}>
                                  {c.recentIssues.slice(0, 3).map((l, j) => (
                                    <div key={j} style={{ paddingLeft: 4, color: 'var(--text2)' }}>
                                      • [{l.issue_type}] {l.date} — {l.status}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                            {c.expiringContracts.length > 0 && (
                              <div style={{ marginBottom: 4, fontSize: 10, color: '#d97706' }}>
                                📅 계약 만료 임박: {c.expiringContracts.map(x => `${x.product_category}(D-${x.daysLeft})`).join(', ')}
                              </div>
                            )}
                            {c.csOpportunities.length > 0 && (
                              <div style={{ fontSize: 10 }}>
                                🔗 Cross-selling: {c.csOpportunities.length}건 진행
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* ■ 4-3. 초과달성 고객 */}
              {monthlyReportData.gapDeepAnalysis.surplus.length > 0 && (
                <div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--green, #16a34a)', marginBottom: 10, marginTop: 4, padding: '6px 10px', background: 'rgba(220,252,231,0.3)', borderRadius: 6, borderLeft: '4px solid var(--green, #16a34a)' }}>
                    ■ 4-3. 초과달성 고객 분석
                  </div>
                  <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--green, #16a34a)', marginBottom: 8, paddingBottom: 4, borderBottom: '2px solid rgba(22,163,74,.3)', display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>🟢 초과 달성 고객 — 상세 분석 {gapExpanded.surplus ? `전체 ${monthlyReportData.gapDeepAnalysis.allSurplusCount}사` : `Top ${monthlyReportData.gapDeepAnalysis.surplus.length}`}</span>
                    <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text2)', marginLeft: 8 }}>
                      (전체 초과 {monthlyReportData.gapSummary.surplusCount}사 · +{fmtKRW(monthlyReportData.gapSummary.totalSurplusGap)} 중 상위 초과 순)
                    </span>
                    {/* v3.20: 전체 보기 토글 — 미달과 동일 패턴 */}
                    {monthlyReportData.gapDeepAnalysis.allSurplusCount > monthlyReportData.gapDeepAnalysis.surplus.length && (
                      <button
                        onClick={() => setGapExpanded(p => ({ ...p, surplus: !p.surplus }))}
                        style={{ marginLeft: 'auto', fontSize: 11, padding: '4px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', fontWeight: 600, color: 'var(--green, #16a34a)' }}
                      >
                        {gapExpanded.surplus ? '▲ Top 5만 보기' : `▼ 전체 ${monthlyReportData.gapDeepAnalysis.allSurplusCount}사 보기`}
                      </button>
                    )}
                  </div>
                  {/* 펼침 모드: 전체 초과 raw 표 */}
                  {gapExpanded.surplus && (
                    <div style={{ marginBottom: 12, padding: 10, background: 'var(--bg2)', borderRadius: 6 }}>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 6 }}>
                        전체 초과 고객 리스트 (raw — 상세 분석은 Top 5에 한정. 카드형 분석을 보려면 토글 접기)
                      </div>
                      <div className="table-wrap" style={{ maxHeight: 400 }}>
                        <table className="data-table" style={{ fontSize: 11 }}>
                          <thead>
                            <tr>
                              <th>고객</th>
                              <th style={{ textAlign: 'right' }}>YTD 목표</th>
                              <th style={{ textAlign: 'right' }}>YTD 실적</th>
                              <th style={{ textAlign: 'right' }}>초과</th>
                              <th>담당</th>
                            </tr>
                          </thead>
                          <tbody>
                            {monthlyReportData.gapDeepAnalysis.allSurplus.map((c, i) => {
                              const acc = c.account || accounts.find(a => a.id === c.account_id);
                              return (
                                <tr key={i}>
                                  <td style={{ fontWeight: 600 }}>
                                    {acc ? (
                                      <a href="#" onClick={(e) => { e.preventDefault(); setEditingAccount(acc); }}
                                        style={{ color: 'var(--accent)', textDecoration: 'none' }}>{c.name || acc.company_name}</a>
                                    ) : (c.name || c.company_name || '?')}
                                  </td>
                                  <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdTarget || 0)}</td>
                                  <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdActual || 0)}</td>
                                  <td style={{ textAlign: 'right', color: 'var(--green, #16a34a)', fontWeight: 600 }}>▲ {fmtKRW(Math.abs(c.ytdGap || 0))}</td>
                                  <td style={{ fontSize: 10 }}>{c.sales_rep || c.rep || '-'}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  <div style={{ display: 'grid', gap: 10 }}>
                    {monthlyReportData.gapDeepAnalysis.surplus.map((c, i) => (
                      <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, background: 'rgba(220,252,231,0.2)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, paddingBottom: 8, borderBottom: '1px dashed var(--border)', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 700 }}>
                            <a href="#" onClick={(e) => { e.preventDefault(); if (c.account) setEditingAccount(c.account); }}
                              style={{ color: 'var(--accent)', textDecoration: 'none' }}>{c.name}</a>
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text2)' }}>({c.rep})</span>
                          <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, color: 'var(--green, #16a34a)' }}>
                            YTD {c.ytdPct}% | 초과 +{fmtKRW(-c.ytdGap)}
                          </span>
                          {c.yoyGrowth !== null && (
                            <span style={{ fontSize: 10, color: c.yoyGrowth >= 0 ? 'var(--green, #16a34a)' : 'var(--red)', fontWeight: 600 }}>
                              YoY {c.yoyGrowth > 0 ? '+' : ''}{c.yoyGrowth}%
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11 }}>
                          {c.gap.cause_detail && (
                            <div style={{ marginBottom: 4 }}>
                              <strong>✅ 초과 원인:</strong> {c.gap.cause_detail}
                            </div>
                          )}
                          {c.gap.countermeasure && (
                            <div style={{ marginBottom: 4, padding: 4, background: 'rgba(22,163,74,.06)', borderRadius: 4, borderLeft: '3px solid var(--green, #16a34a)' }}>
                              <strong style={{ color: 'var(--green, #16a34a)' }}>🚀 지속 발전:</strong> {c.gap.countermeasure}
                            </div>
                          )}
                          {!c.gap.cause_detail && !c.gap.countermeasure && (
                            <div style={{ color: 'var(--text3)', fontSize: 10 }}>
                              ⚠ 초과 달성 원인 미기록 — 고객카드 GAP 분석 탭에서 기록 필요
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              )}

              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 10, padding: '6px 10px', background: 'var(--bg2)', borderRadius: 4 }}>
                ※ 고객명 클릭 시 상세 카드 열림 · FCST catch-up 코멘트는 향후 FCST 합계가 Gap을 만회할 수 있을 때 자동 생성 · 전년 동기 대비 증감률 포함
              </div>

              {/* v3.21: 4-3b GAP 원인별 분석 — 같은 카드 안에 sub-section으로 통합 (사용자 요청) */}
              {monthlyReportData.gapByCause && monthlyReportData.gapByCause.causes.length > 0 && (
                <div style={{ marginTop: 20, paddingTop: 16, borderTop: '2px dashed rgba(220,38,38,0.4)' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: 'var(--red)' }}>
                    ▼ 4-3b. 위 미달 고객들을 원인별로 재분류
                    <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)', marginLeft: 6 }}>
                      (미달 {monthlyReportData.gapByCause.shortfallTotal}사 · 한 고객이 다수 원인에 동시 등장 가능)
                    </span>
                  </div>

                  {/* cause_detail 누락 경고 */}
                  {monthlyReportData.gapByCause.missingDetailCount > 0 && (
                    <div style={{ padding: '8px 12px', background: 'rgba(220,38,38,0.06)', borderRadius: 4, marginBottom: 10, fontSize: 11, color: 'var(--red)' }}>
                      ⚠ <strong>GAP 분석 미실시 (cause_detail 미입력)</strong>: {monthlyReportData.gapByCause.missingDetailCount}사
                      <span style={{ marginLeft: 8, color: 'var(--text3)' }}>
                        — 원인은 선택했으나 상세 설명을 입력하지 않은 고객. 담당자 점수 시스템 3-4에 감점 반영
                      </span>
                      <div style={{ marginTop: 4, fontSize: 10, color: 'var(--text2)' }}>
                        대상: {monthlyReportData.gapByCause.missingDetail.slice(0, 10).map(m => m.name).join(', ')}
                        {monthlyReportData.gapByCause.missingDetail.length > 10 && ` 외 ${monthlyReportData.gapByCause.missingDetail.length - 10}사`}
                      </div>
                    </div>
                  )}

                  <div className="table-wrap" style={{ maxHeight: 600 }}>
                    {monthlyReportData.gapByCause.causes.map(cause => (
                      <div key={cause.key} style={{ marginBottom: 12, border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
                        <div style={{ padding: '8px 12px', background: 'var(--bg2)', display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 14 }}>{cause.icon}</span>
                          <strong style={{ fontSize: 12 }}>{cause.label}</strong>
                          <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text2)' }}>
                            {cause.customerCount}사 · 합계 GAP <strong style={{ color: 'var(--red)' }}>{fmtKRW(Math.abs(cause.totalGap))}</strong>
                          </span>
                        </div>
                        <table className="data-table" style={{ fontSize: 11 }}>
                          <thead>
                            <tr>
                              <th>고객</th>
                              <th style={{ textAlign: 'right' }}>YTD 목표</th>
                              <th style={{ textAlign: 'right' }}>YTD 실적</th>
                              <th style={{ textAlign: 'right' }}>GAP</th>
                              <th style={{ textAlign: 'left' }}>다른 원인 (중복)</th>
                              <th>담당자</th>
                              <th>상세입력</th>
                            </tr>
                          </thead>
                          <tbody>
                            {cause.customers.slice(0, 5).map((c, i) => (
                              <tr key={i}>
                                <td style={{ fontWeight: 600 }}>
                                  {c.accountId ? (
                                    <a href="#" onClick={(e) => { e.preventDefault(); const acc = accounts.find(a => a.id === c.accountId); if (acc) setEditingAccount(acc); }}
                                      style={{ color: 'var(--accent)', textDecoration: 'none' }}>{c.name}</a>
                                  ) : c.name}
                                </td>
                                <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdTarget)}</td>
                                <td style={{ textAlign: 'right' }}>{fmtKRW(c.ytdActual)}</td>
                                <td style={{ textAlign: 'right', color: 'var(--red)', fontWeight: 600 }}>▼ {fmtKRW(Math.abs(c.ytdGap))}</td>
                                <td style={{ fontSize: 10, color: 'var(--text3)' }}>
                                  {(c.allCauses || []).filter(k => k !== cause.key).map(k => {
                                    const m = GAP_CAUSES.find(g => g.key === k);
                                    return m?.label || k;
                                  }).join(', ') || '-'}
                                </td>
                                <td style={{ fontSize: 10 }}>{c.sales_rep || '-'}</td>
                                <td>
                                  {c.cause_detail
                                    ? <span style={{ color: 'var(--green, #16a34a)' }}>✅</span>
                                    : <span style={{ color: 'var(--red)', fontWeight: 600 }} title="cause_detail 미입력">⚠ 미입력</span>}
                                </td>
                              </tr>
                            ))}
                            {cause.customers.length > 5 && (
                              <tr>
                                <td colSpan={7} style={{ fontSize: 10, color: 'var(--text3)', textAlign: 'center', padding: 4 }}>
                                  ... 외 {cause.customers.length - 5}사 (합계 GAP에 반영됨)
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '4px 8px', background: 'var(--bg2)', borderRadius: 4 }}>
                    ※ "다른 원인 (중복)" 컬럼: 같은 고객이 다른 원인 카테고리에도 등장한다는 의미.
                    <strong>합계 GAP은 각 원인별 그대로 표시되므로 전체 GAP 총합과 일치하지 않을 수 있음.</strong>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* v3.21: 별도 4-3b 카드 제거 — 위 4-3 카드 안 sub-section으로 통합 */}

          {/* v3.34: ■ 4-4 미달 원인 분석 (Loss Reason — 명세 P0) */}
          {(() => {
            const lr = monthlyReportData.lossReasonData;
            if (!lr || lr.totalUnder === 0) return null;
            const catMeta = {
              demand_down: { icon: '📉', label: '수요 감소' }, competition: { icon: '⚔️', label: '경쟁 이탈' },
              price_barrier: { icon: '💰', label: '가격 장벽' }, channel_issue: { icon: '🔗', label: '채널 문제' },
              regulation: { icon: '📋', label: '인증/규제' }, relationship: { icon: '🤝', label: '관계 약화' },
              timing: { icon: '⏰', label: '시점 차이' }, internal: { icon: '🏭', label: '내부 이슈' },
            };
            const lossColor = lr.inputRate >= 80 ? 'var(--green, #16a34a)' : lr.inputRate >= 50 ? '#d97706' : 'var(--red)';
            return (
              <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid var(--red)' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <span>■ 4-4. 미달 원인 분석 (Loss Reason)</span>
                  <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>— 80% 미달 고객의 원인·회복가능성·경쟁사 (명세 P0)</span>
                  <span style={{ marginLeft: 'auto', fontSize: 12, fontWeight: 700, color: lossColor }}>
                    입력률 {lr.inputRate}% ({lr.filled}/{lr.totalUnder}사)
                  </span>
                </div>
                {/* 카테고리별 + 회복가능성 분포 */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 10 }}>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>원인 카테고리별 미달 고객 수</div>
                    <div style={{ display: 'grid', gap: 2 }}>
                      {Object.entries(lr.byCategory).sort((a, b) => b[1] - a[1]).map(([cat, cnt]) => (
                        <div key={cat} style={{ fontSize: 11, display: 'flex', justifyContent: 'space-between', padding: '2px 6px', background: 'var(--bg2)', borderRadius: 3 }}>
                          <span>{catMeta[cat]?.icon || ''} {catMeta[cat]?.label || cat}</span>
                          <strong>{cnt}사</strong>
                        </div>
                      ))}
                      {Object.keys(lr.byCategory).length === 0 && <div style={{ fontSize: 10, color: 'var(--text3)' }}>입력된 원인 없음</div>}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>회복 가능성</div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <span style={{ fontSize: 11, padding: '4px 10px', background: 'rgba(22,163,74,0.1)', color: 'var(--green, #16a34a)', borderRadius: 4, fontWeight: 600 }}>🟢 HIGH {lr.byRecov.HIGH || 0}</span>
                      <span style={{ fontSize: 11, padding: '4px 10px', background: 'rgba(217,119,6,0.1)', color: '#d97706', borderRadius: 4, fontWeight: 600 }}>🟡 MEDIUM {lr.byRecov.MEDIUM || 0}</span>
                      <span style={{ fontSize: 11, padding: '4px 10px', background: 'rgba(220,38,38,0.1)', color: 'var(--red)', borderRadius: 4, fontWeight: 600 }}>🔴 LOW {lr.byRecov.LOW || 0}</span>
                    </div>
                    {Object.keys(lr.byCompetitor).length > 0 && (
                      <div style={{ marginTop: 8 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>경쟁 이탈 — 경쟁사별</div>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {Object.entries(lr.byCompetitor).sort((a, b) => b[1] - a[1]).map(([comp, cnt]) => (
                            <span key={comp} style={{ fontSize: 11, padding: '2px 8px', background: 'rgba(124,58,237,0.1)', color: '#6d28d9', borderRadius: 4, fontWeight: 600 }}>{comp} {cnt}건</span>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                {/* 미달 고객 상세 표 */}
                <div className="table-wrap" style={{ maxHeight: 300 }}>
                  <table className="data-table" style={{ fontSize: 11 }}>
                    <thead>
                      <tr>
                        <th>고객사</th><th>담당</th><th style={{ textAlign: 'right' }}>달성률</th><th style={{ textAlign: 'right' }}>Gap</th>
                        <th>원인</th><th>회복</th><th>경쟁사</th><th>입력</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lr.underTargetAccounts.map(x => (
                        <tr key={x.account.id}>
                          <td style={{ fontWeight: 600 }}>
                            <a href="#" onClick={(e) => { e.preventDefault(); setEditingAccount(x.account); }} style={{ color: 'var(--accent)', textDecoration: 'none' }}>{x.account.company_name}</a>
                          </td>
                          <td>{x.account.sales_rep || '-'}</td>
                          <td style={{ textAlign: 'right', color: 'var(--red)', fontWeight: 600 }}>{Math.round(x.achieveRate * 100)}%</td>
                          <td style={{ textAlign: 'right', color: 'var(--red)' }}>{fmtKRW(x.ytdGap)}</td>
                          <td style={{ fontSize: 10 }}>{x.causes.map(c => catMeta[c]?.label || c).join(', ') || '-'}</td>
                          <td style={{ fontSize: 10, fontWeight: 600, color: x.recoverability === 'HIGH' ? 'var(--green, #16a34a)' : x.recoverability === 'MEDIUM' ? '#d97706' : x.recoverability === 'LOW' ? 'var(--red)' : 'var(--text3)' }}>{x.recoverability || '-'}</td>
                          <td style={{ fontSize: 10 }}>{x.competitor_name || '-'}</td>
                          <td style={{ textAlign: 'center' }}>{x.fullyFilled ? '✅' : '⚠'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '6px 10px', background: 'var(--bg2)', borderRadius: 4 }}>
                  ※ 미달 원인·회복가능성은 고객카드 → GAP 분석 탭에서 입력. 입력률 100% 목표 (명세서 P0). ⚠ = 미입력 항목 있음
                </div>
              </div>
            );
          })()}

          {/* v3.34: ■ 4-5 활동 → 수주 ROI (명세 P2) */}
          {(() => {
            const ao = monthlyReportData.activityOutcomeData;
            if (!ao || ao.totalTagged === 0) return null;
            return (
              <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid var(--accent)' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <span>■ 4-5. 활동 → 수주 ROI</span>
                  <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>— 이번 달 outcome 태깅 활동 {ao.totalTagged}건 (명세 P2)</span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>활동 유형별 ROI (WON 비율)</div>
                    <div style={{ display: 'grid', gap: 2 }}>
                      {Object.entries(ao.roiByType).sort((a, b) => b[1].roi - a[1].roi).map(([type, r]) => (
                        <div key={type} style={{ fontSize: 11, display: 'flex', justifyContent: 'space-between', padding: '2px 6px', background: 'var(--bg2)', borderRadius: 3 }}>
                          <span>{type}</span>
                          <span>WON {r.won}/{r.total} = <strong style={{ color: r.roi >= 30 ? 'var(--green, #16a34a)' : r.roi >= 10 ? '#d97706' : 'var(--red)' }}>{r.roi}%</strong></span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>담당자별 활동 ROI</div>
                    <div style={{ display: 'grid', gap: 2 }}>
                      {Object.entries(ao.byRep).sort((a, b) => b[1].roi - a[1].roi).map(([rep, r]) => (
                        <div key={rep} style={{ fontSize: 11, display: 'flex', justifyContent: 'space-between', padding: '2px 6px', background: 'var(--bg2)', borderRadius: 3 }}>
                          <span>{rep}</span>
                          <span>WON {r.won}/{r.total} = <strong style={{ color: r.roi >= 30 ? 'var(--green, #16a34a)' : r.roi >= 10 ? '#d97706' : 'var(--red)' }}>{r.roi}%</strong></span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '6px 10px', background: 'var(--bg2)', borderRadius: 4 }}>
                  ※ 고객카드 → Activity 탭에서 활동 추가 시 "활동 결과(outcome)" 선택하면 자동 집계
                </div>
              </div>
            );
          })()}

          {/* ══ Page 4 — Next Month Actions ══ */}
          <ChapterHeader
            page={4}
            total={5}
            title="Page 4 — Next Plan & 미래 예측 (f · g · h · i)"
            subtitle="f. 다음달 계획(■ 6 TASK 통합) · g. 차월 수주 파이프라인 · h. 3개월 예측 · i. 기회 파이프라인 (GAP 메우기)"
            color="#7c3aed"
          />

          {/* v3.17.5: 이번 달 = 지난 달 입력 계획 이행 점검 */}
          {monthlyReportData.planExecution && monthlyReportData.planExecution.totalPlanned > 0 && (
            <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid #2563eb' }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span>■ 4-4. 이번 달 계획 이행 점검</span>
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                  — 지난 달 보고서에서 입력한 "다음 달 계획 TASK" {monthlyReportData.planExecution.totalPlanned}건 중 {monthlyReportData.planExecution.totalDone}건 완료 ({monthlyReportData.planExecution.overallExecutionRate}%)
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 12 }}>
                {Object.values(monthlyReportData.planExecution.byTeam).map(p => {
                  if (p.total === 0) return null;
                  const rateColor = p.rate >= 80 ? 'var(--green, #16a34a)' : p.rate >= 50 ? '#d97706' : 'var(--red)';
                  return (
                    <div key={p.team} style={{ padding: '10px 12px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg2)' }}>
                      <div style={{ fontSize: 11, fontWeight: 700, marginBottom: 4 }}>{p.team}</div>
                      <div style={{ fontSize: 18, fontWeight: 800, color: rateColor }}>{p.rate}%</div>
                      <div style={{ fontSize: 10, color: 'var(--text3)' }}>
                        완료 {p.done} / 진행 {p.inProgress} / 미시작 {p.open} (총 {p.total})
                      </div>
                    </div>
                  );
                })}
              </div>
              {/* 미이행 (Open) TASK 리스트 */}
              {monthlyReportData.planExecution.tasks.filter(t => t.status !== 'Done').length > 0 && (
                <details>
                  <summary style={{ cursor: 'pointer', fontSize: 11, fontWeight: 600, color: 'var(--text2)' }}>
                    ⚠ 미이행 TASK {monthlyReportData.planExecution.tasks.filter(t => t.status !== 'Done').length}건 보기
                  </summary>
                  <div style={{ marginTop: 8, display: 'grid', gap: 4 }}>
                    {monthlyReportData.planExecution.tasks.filter(t => t.status !== 'Done').map(t => {
                      const statusColor = t.status === 'In Progress' ? '#d97706' : 'var(--red)';
                      return (
                        <div key={t.id} style={{ fontSize: 11, padding: '4px 8px', background: 'rgba(220,38,38,0.04)', borderLeft: `3px solid ${statusColor}`, borderRadius: 3 }}>
                          <strong>[{t.team}]</strong>{' '}
                          <span style={{ fontSize: 10, padding: '1px 5px', background: statusColor, color: '#fff', borderRadius: 3 }}>
                            {t.status === 'In Progress' ? '진행중' : '미시작'}
                          </span>
                          {' '}{t.content}
                          {t.assignee && <span style={{ fontSize: 10, color: 'var(--text3)' }}> — {t.assignee}</span>}
                          {t.due_date && <span style={{ fontSize: 10, color: 'var(--text3)' }}> · 기한 {t.due_date}</span>}
                        </div>
                      );
                    })}
                  </div>
                </details>
              )}
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '4px 8px', background: 'var(--bg2)', borderRadius: 4 }}>
                ※ TASK는 ■ 6. 팀별 월간 TASK 섹션에서 상태 변경 (Open → In Progress → Done)
              </div>
            </div>
          )}

          {/* v3.21: ■ 5 다음달 주요 계획 + TASK 인라인 통합 (사용자 요청: 계획→TASK 자연 흐름) */}
          {(() => {
            // 다음 달 yearMonth
            const nextMonthDate = new Date(monthlyReportData.selYear, monthlyReportData.selMonth, 1);
            const nextYM = `${nextMonthDate.getFullYear()}-${String(nextMonthDate.getMonth() + 1).padStart(2, '0')}`;
            const teamsPlan = [
              { key: 'overseas', label: '해외영업팀', taskTeam: '해외영업' },
              { key: 'support',  label: 'BPU',         taskTeam: '영업지원' },
              { key: 'domestic', label: '국내영업팀', taskTeam: '국내영업' },
            ];
            return (
              <div className="card" style={{ marginBottom: 16 }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                  <span>■ 5. 다음 달 주요 계획 & TASK</span>
                  <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                    — {nextYM} 기준 · 팀별 계획 메모 + 그에 따른 TASK 등록 (계획→TASK 자연 흐름)
                  </span>
                </div>
                <div style={{ display: 'grid', gap: 12 }}>
                  {teamsPlan.map(t => {
                    const teamNextTasks = (teamTasks || []).filter(tk => tk.year_month === nextYM && tk.team === t.taskTeam);
                    return (
                      <div key={t.key} style={{ border: '1px solid var(--border)', borderRadius: 6, padding: 10, background: 'var(--bg2)' }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent)', marginBottom: 6 }}>
                          [{t.label}]
                          <span style={{ fontSize: 9, fontWeight: 400, color: 'var(--text3)', marginLeft: 6 }}>
                            다음달 TASK {teamNextTasks.length}건
                            {teamNextTasks.length > 0 && ` (완료 ${teamNextTasks.filter(x => x.status === 'Done').length} · 진행 ${teamNextTasks.filter(x => x.status === 'In Progress').length} · 미시작 ${teamNextTasks.filter(x => x.status === 'Open').length})`}
                          </span>
                        </div>
                        {/* 1) 다음달 계획 textarea */}
                        <textarea
                          value={nextMonthPlan[t.key] || ''}
                          onChange={e => saveNextMonthPlan({ [t.key]: e.target.value })}
                          placeholder={`${t.label} 다음 달 주요 계획 (자유 메모)`}
                          rows={2}
                          style={{ width: '100%', padding: '6px 10px', fontSize: 12, border: '1px solid var(--border)', borderRadius: 4, resize: 'vertical', marginBottom: 6, boxSizing: 'border-box' }}
                        />
                        {/* 2) 그 팀의 다음달 TASK 리스트 */}
                        {teamNextTasks.length > 0 && (
                          <div style={{ marginBottom: 6 }}>
                            {teamNextTasks
                              .sort((a, b) => {
                                const sa = a.status === 'Done' ? 2 : a.status === 'In Progress' ? 1 : 0;
                                const sb = b.status === 'Done' ? 2 : b.status === 'In Progress' ? 1 : 0;
                                if (sa !== sb) return sa - sb;
                                return (a.priority || 'P3').localeCompare(b.priority || 'P3');
                              })
                              .map(tk => {
                                const statusColor = tk.status === 'Done' ? '#16a34a' : tk.status === 'In Progress' ? '#d97706' : 'var(--red)';
                                const statusIcon = tk.status === 'Done' ? '✅' : tk.status === 'In Progress' ? '🟡' : '🔴';
                                const prio = tk.priority || 'P3';
                                const prioColor = prio === 'P1' ? 'var(--red)' : prio === 'P2' ? '#d97706' : '#6b7280';
                                return (
                                  <div key={tk.id} style={{ fontSize: 11, padding: '4px 6px', background: 'var(--bg)', borderRadius: 3, marginBottom: 3, display: 'flex', alignItems: 'center', gap: 6 }}>
                                    <span style={{ fontSize: 9, padding: '0 4px', borderRadius: 2, background: prioColor, color: '#fff', fontWeight: 700 }}>{prio}</span>
                                    <span style={{ fontSize: 10 }}>{statusIcon}</span>
                                    <span style={{ flex: 1 }}>{tk.content}</span>
                                    {tk.assignee && <span style={{ fontSize: 9, color: 'var(--text3)' }}>· {tk.assignee}</span>}
                                    {tk.due_date && <span style={{ fontSize: 9, color: 'var(--text3)' }}>· 기한 {tk.due_date}</span>}
                                    <button
                                      onClick={() => {
                                        const next = tk.status === 'Open' ? 'In Progress' : tk.status === 'In Progress' ? 'Done' : 'Open';
                                        saveTeamTask({ ...tk, status: next, updated_at: new Date().toISOString() });
                                      }}
                                      style={{ fontSize: 9, padding: '1px 6px', background: statusColor, color: '#fff', border: 'none', borderRadius: 2, cursor: 'pointer' }}
                                      title="상태 변경 (Open → 진행 → 완료 → 다시 Open)"
                                    >
                                      {tk.status === 'Open' ? '▶' : tk.status === 'In Progress' ? '✓' : '↺'}
                                    </button>
                                    <button
                                      onClick={() => {
                                        if (confirm('이 TASK를 삭제하시겠습니까?')) {
                                          removeTeamTask(tk.id);
                                          showToast?.('TASK 삭제됨', 'success');
                                        }
                                      }}
                                      style={{ fontSize: 9, padding: '1px 5px', background: 'transparent', color: 'var(--red)', border: '1px solid var(--red)', borderRadius: 2, cursor: 'pointer' }}
                                    >
                                      ✕
                                    </button>
                                  </div>
                                );
                              })}
                          </div>
                        )}
                        {/* 3) + TASK 추가 인라인 폼 */}
                        <InlineTaskAddForm team={t.taskTeam} yearMonth={nextYM} saveTeamTask={saveTeamTask} showToast={showToast} />
                      </div>
                    );
                  })}
                </div>
                {/* 4) 계약 만료 임박 */}
                {monthlyReportData.contractExpiringSoon.length > 0 && (
                  <div style={{ padding: '8px 0', marginTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, fontWeight: 600, color: '#d97706', marginBottom: 6 }}>🟡 계약 만료 임박 (D-60 이내)</div>
                    {monthlyReportData.contractExpiringSoon.map((c, i) => (
                      <div key={i} style={{ fontSize: 11, padding: '2px 0', color: 'var(--text2)' }}>
                        • <strong>{c.company}</strong> — {c.product} / D-{c.daysLeft} ({c.expiry})
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {/* v3.29: ■ 5-1 차월 수주 파이프라인 제거 — 3개월 예측(■ 5-2)의 M+1과 수치가 불일치하여
              혼선을 주던 문제 → 차월 금액은 ■ 5-2 의 M+1 단일 기준으로 통일. (monthlyPipeline 계산 로직은
              코드에 남아있으나 더 이상 화면에 렌더링하지 않음) */}

          {/* v3.17 Phase C1: 3개월 수주 예측 (영업 3개월 선행 활동 가시화) */}
          {(monthlyReportData.threeMonthForecast || []).length > 0 && (
            <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid var(--accent)' }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span>■ 5-2. 3개월 수주 예측 (M+1 / M+2 / M+3)</span>
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                  — 영업이 3개월 선행 활동하는 만큼 차월 외 +2, +3개월 예측치 산출
                </span>
              </div>
              <div className="table-wrap">
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th style={{ minWidth: 80 }}>월</th>
                      <th style={{ textAlign: 'right' }}>사업계획 목표</th>
                      <th style={{ textAlign: 'right' }}>FCST (80%)</th>
                      <th style={{ textAlign: 'right' }}>사업계획 (60%)</th>
                      <th style={{ textAlign: 'right' }}>크로스셀링 (확률)</th>
                      <th style={{ textAlign: 'right' }}>계약분할 (90%)</th>
                      <th style={{ textAlign: 'right' }}>GAP회복 (70%)</th>
                      <th style={{ textAlign: 'right' }}>가중 합계</th>
                      <th style={{ textAlign: 'right' }}>vs 목표</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monthlyReportData.threeMonthForecast.map(m => {
                      const fcstSrc = m.sources.find(s => s.name === 'fcst');
                      const planSrc = m.sources.find(s => s.name === 'plan');
                      const crossSrc = m.sources.find(s => s.name === 'cross');
                      const contractSrc = m.sources.find(s => s.name === 'contract');
                      const recoverySrc = m.sources.find(s => s.name === 'recovery');
                      const fillPct = m.monthTarget > 0 ? Math.round((m.totalWeighted / m.monthTarget) * 100) : 0;
                      return (
                        <tr key={m.yearMonth}>
                          <td style={{ fontWeight: 700 }}>{m.year}년 {m.monthLabel}</td>
                          <td style={{ textAlign: 'right', color: 'var(--text2)' }}>{fmtKRW(m.monthTarget)}</td>
                          <td style={{ textAlign: 'right' }}>{fmtKRW(fcstSrc?.weighted || 0)}<br /><span style={{ fontSize: 9, color: 'var(--text3)' }}>({fmtKRW(fcstSrc?.amount || 0)})</span></td>
                          <td style={{ textAlign: 'right' }}>{fmtKRW(planSrc?.weighted || 0)}<br /><span style={{ fontSize: 9, color: 'var(--text3)' }}>({fmtKRW(planSrc?.amount || 0)})</span></td>
                          <td style={{ textAlign: 'right' }}>{fmtKRW(crossSrc?.weighted || 0)}<br /><span style={{ fontSize: 9, color: 'var(--text3)' }}>({fmtKRW(crossSrc?.amount || 0)})</span></td>
                          <td style={{ textAlign: 'right' }}>{fmtKRW(contractSrc?.weighted || 0)}<br /><span style={{ fontSize: 9, color: 'var(--text3)' }}>({fmtKRW(contractSrc?.amount || 0)})</span></td>
                          <td style={{ textAlign: 'right' }}>{fmtKRW(recoverySrc?.weighted || 0)}<br /><span style={{ fontSize: 9, color: 'var(--text3)' }}>({fmtKRW(recoverySrc?.amount || 0)})</span></td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--accent)' }}>{fmtKRW(m.totalWeighted)}</td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: fillPct >= 100 ? 'var(--green, #16a34a)' : fillPct >= 80 ? '#d97706' : 'var(--red)' }}>
                            {m.monthTarget > 0 ? `${fillPct}%` : '-'}
                            {m.monthTarget > 0 && m.gapToTarget > 0 && (
                              <div style={{ fontSize: 9, color: 'var(--red)' }}>▼ {fmtKRW(m.gapToTarget)}</div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '4px 8px', background: 'var(--bg2)', borderRadius: 4 }}>
                ※ 신뢰도 (FCST 80% / 사업계획 60% / 크로스셀링 = 확률 가중 / 계약분할 90% / GAP 회복계획 70%)<br />
                ※ 가중액 부족 시 영업 추가 활동 필요 — 신규 발굴/기존 고객 확대/계약 가속화
              </div>
              {/* v3.34: 담당자별 FCST 정확도 (명세 P0 ② — 80% 일괄 가중치 보정 참고) */}
              {monthlyReportData.fcstAccuracyData && monthlyReportData.fcstAccuracyData.totalEvaluable > 0 && (
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '6px 10px', background: 'rgba(37,99,235,0.05)', borderRadius: 4, border: '1px solid rgba(37,99,235,0.15)' }}>
                  <strong style={{ color: '#1d4ed8' }}>🔮 담당자별 FCST 정확도 (최근 6개월 실측, 평가 {monthlyReportData.fcstAccuracyData.totalEvaluable}건)</strong>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
                    {Object.values(monthlyReportData.fcstAccuracyData.repAccuracy).sort((a, b) => b.avgAccuracy - a.avgAccuracy).map(r => (
                      <span key={r.rep} style={{ color: r.avgAccuracy >= 80 ? 'var(--green, #16a34a)' : r.avgAccuracy >= 60 ? '#d97706' : 'var(--red)', fontWeight: 600 }}>
                        {r.rep} {r.avgAccuracy}% ({r.count}건)
                      </span>
                    ))}
                  </div>
                  <div style={{ marginTop: 3, color: 'var(--text3)' }}>※ 정확도 낮은 담당자의 FCST는 보수적 해석 권장 (예: 60% → 실제 가중치 하향)</div>
                </div>
              )}
            </div>
          )}

          {/* v3.21: i. 기회 파이프라인 — 모든 미래 cross_selling/gap.opportunities/recovery */}
          {/*   ERBE 등 고객카드 크로스셀링 탭에 입력한 모든 미래 기회 표시 (월 한정 없음) */}
          {(monthlyReportData.allOpportunities || []).length > 0 && (() => {
            const items = monthlyReportData.allOpportunities;
            const oppExpected = items.reduce((s, x) => s + (x.amount || 0), 0);
            const oppWeighted = items.reduce((s, x) => s + (x.weighted || 0), 0);
            const srcMeta = {
              cross:    { icon: '🤝', bg: '#ede9fe', color: '#6d28d9', label: '크로스셀링' },
              gap:      { icon: '📉', bg: '#fee2e2', color: '#b91c1c', label: 'GAP 기회' },
              recovery: { icon: '🛟', bg: '#fde68a', color: '#92400e', label: 'GAP 회복계획' },
            };
            // 월별 그룹핑 (사용자가 어느 월에 기회가 집중되어 있는지 한눈에 보이게)
            const byMonth = {};
            items.forEach(it => {
              const ym = it.expectedDate && it.expectedDate !== '미정' ? it.expectedDate.slice(0, 7) : '미정';
              if (!byMonth[ym]) byMonth[ym] = { expected: 0, weighted: 0, count: 0 };
              byMonth[ym].expected += it.amount || 0;
              byMonth[ym].weighted += it.weighted || 0;
              byMonth[ym].count++;
            });
            const monthKeys = Object.keys(byMonth).sort();
            return (
              <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid #b91c1c' }}>
                <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span>■ 5-3. 기회 파이프라인 (i)</span>
                  <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                    — <strong>모든 미래 영업 기회</strong> (크로스셀링 · GAP 기회 · 회복계획) · 고객카드에서 업데이트한 즉시 반영
                  </span>
                  <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 600, color: '#b91c1c', padding: '2px 8px', background: 'rgba(185,28,28,0.08)', borderRadius: 4 }}>
                    예상 {fmtKRW(oppExpected)} / 가중 {fmtKRW(oppWeighted)} · {items.length}건
                  </span>
                </div>
                {/* 월별 요약 미니 표 */}
                {monthKeys.length > 0 && (
                  <div style={{ marginBottom: 10, padding: '6px 10px', background: 'var(--bg2)', borderRadius: 4, display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 10 }}>
                    <strong style={{ color: 'var(--text2)' }}>월별 분포:</strong>
                    {monthKeys.map(mk => (
                      <span key={mk}>
                        <strong>{mk}</strong> {byMonth[mk].count}건/{fmtKRW(byMonth[mk].weighted)}
                      </span>
                    ))}
                  </div>
                )}
                <div className="table-wrap" style={{ maxHeight: 400 }}>
                  <table className="data-table" style={{ fontSize: 11 }}>
                    <thead>
                      <tr>
                        <th>유형</th>
                        <th>고객사</th>
                        <th>담당자</th>
                        <th>제품</th>
                        <th style={{ textAlign: 'right' }}>예상금액</th>
                        <th style={{ textAlign: 'right' }}>확률</th>
                        <th style={{ textAlign: 'right' }}>가중금액</th>
                        <th>예정일</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((a, i) => {
                        const src = srcMeta[a.source] || { icon: '⚪', bg: '#f3f4f6', color: '#6b7280', label: '기타' };
                        return (
                          <tr key={`opp-${i}`}>
                            <td>
                              <span style={{ padding: '1px 6px', background: src.bg, color: src.color, borderRadius: 3, fontWeight: 600, fontSize: 10 }}>
                                {src.icon} {src.label}
                              </span>
                            </td>
                            <td style={{ fontSize: 11, fontWeight: 600 }}>
                              {a.account?.id ? (
                                <a href="#" onClick={(e) => { e.preventDefault(); if (a.account) setEditingAccount(a.account); }}
                                  style={{ color: 'var(--accent)', textDecoration: 'none' }}>{a.customer || a.account?.company_name}</a>
                              ) : (a.customer || '?')}
                            </td>
                            <td style={{ fontSize: 10 }}>{a.rep || '-'}</td>
                            <td style={{ fontSize: 10 }}>{a.product || '-'}</td>
                            <td style={{ textAlign: 'right', fontSize: 11, color: 'var(--text2)' }}>{a.amount > 0 ? fmtKRW(a.amount) : '-'}</td>
                            <td style={{ textAlign: 'right', fontSize: 10 }}>{a.probability}%</td>
                            <td style={{ textAlign: 'right', fontSize: 11, fontWeight: 600, color: 'var(--green, #16a34a)' }}>{a.weighted > 0 ? fmtKRW(a.weighted) : '-'}</td>
                            <td style={{ fontSize: 10, color: 'var(--text3)' }}>{a.expectedDate || '-'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '4px 8px', background: 'var(--bg2)', borderRadius: 4 }}>
                  ※ 차월 수주 파이프라인 (g)는 다음 달만, 본 표는 <strong>오늘 이후 모든 미래</strong>. ERBE 등 크로스셀링 탭에 입력하면 즉시 반영.
                </div>
              </div>
            );
          })()}

          {/* ══ 섹션 F — 팀별 TASK (Phase C #14) ══ */}
          <TeamTasksSection
            yearMonth={monthlyReportData.selMonthStr}
            teamTasks={teamTasks}
            saveTeamTask={saveTeamTask}
            removeTeamTask={removeTeamTask}
            showToast={showToast}
          />

          {/* ══ Page 5 — Pipeline CRM & Deep Analysis ══ */}
          <ChapterHeader
            page={5}
            total={5}
            title="Page 5 — 품목 미래 예측 & 담당자 활동지수 (j · k)"
            subtitle="j. 품목별 미래 예측 (시나리오 3종) · k. 담당자 활동 점수 (사양서 v1.0) · Pipeline CRM 신규 딜"
            color="#2563eb"
          />

          {/* v3.20: ■ 4-2 고객별 / ■ 8 품목별 / ■ 9 대륙별은 Page 2 (Key Metrics)로 이동됨 */}

          {/* v3.17 Phase E: 품목별 미래 예측 — v3.20: 대표보고용 멘트 제거 (j 위치) */}
          {/*   각 품목별로 현재 상황 → 진행 중 영업활동 → 미래 시나리오 3종 → 권장 액션 */}
          {(monthlyReportData.productFutureForecast || []).length > 0 && (
            <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid #7c3aed' }}>
              <div className="card-title" style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
                <span>■ 9-2. 품목별 미래 예측 (j)</span>
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--text3)' }}>
                  — YTD + 남은 사업계획 50% + 영업활동 기반 연말 예상 + 자동 권장 액션
                </span>
              </div>
              <div style={{ display: 'grid', gap: 12 }}>
                {monthlyReportData.productFutureForecast.map(p => {
                  const realisticColor = p.scenarios.realisticPct >= 100 ? 'var(--green, #16a34a)' : 'var(--red)';
                  const realisticStatus = p.scenarios.realisticPct >= 100 ? '🟢 초과 (목표달성)' : '🔴 미달';
                  return (
                    <div key={p.product} style={{ border: `2px solid ${realisticColor}`, borderRadius: 8, overflow: 'hidden' }}>
                      {/* 헤더 */}
                      <div style={{ padding: '10px 14px', background: 'var(--bg2)', display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 16 }}>📦 {p.product}</strong>
                        <span style={{ fontSize: 11, color: 'var(--text2)' }}>연간 목표 <strong>{fmtKRW(p.annualTarget)}</strong></span>
                        <span style={{ fontSize: 11, color: 'var(--text2)' }}>YTD <strong>{p.ytdPct}%</strong> ({fmtKRW(p.ytdActual)})</span>
                        <span style={{ marginLeft: 'auto', fontSize: 12, color: realisticColor, fontWeight: 700 }}>
                          현실 예측: {p.scenarios.realisticPct}% {realisticStatus}
                        </span>
                      </div>
                      {/* 4 컬럼 */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 0 }}>
                        {/* 현재 상황 */}
                        <div style={{ padding: 10, borderRight: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>[1] 현재 상황</div>
                          <div style={{ fontSize: 11, lineHeight: 1.6 }}>
                            <div>YTD 목표: <strong>{fmtKRW(p.ytdTarget)}</strong></div>
                            <div>YTD 실적: <strong>{fmtKRW(p.ytdActual)}</strong></div>
                            <div>YTD 진도: <strong style={{ color: p.ytdPct >= 100 ? 'var(--green, #16a34a)' : p.ytdPct >= 80 ? '#d97706' : 'var(--red)' }}>{p.ytdPct}%</strong></div>
                            <div style={{ marginTop: 4, color: 'var(--text3)' }}>잔여 목표: {fmtKRW(p.remainingTarget)}</div>
                          </div>
                        </div>
                        {/* 진행 중 영업활동 */}
                        <div style={{ padding: 10, borderRight: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>[2] 진행 중 영업활동</div>
                          <div style={{ fontSize: 11, lineHeight: 1.6 }}>
                            <div>🔵 FCST: {fmtKRW(p.activeSources.fcstFuture)}</div>
                            <div>🟣 크로스셀링: {fmtKRW(p.activeSources.crossExpected)} <span style={{ fontSize: 9, color: 'var(--text3)' }}>(가중 {fmtKRW(p.activeSources.crossWeighted)})</span></div>
                            <div>🟢 계약 분할: {fmtKRW(p.activeSources.contractFuture)}</div>
                            <div>🟡 GAP 회복: {fmtKRW(p.activeSources.recoveryFuture)}</div>
                          </div>
                        </div>
                        {/* 미래 예측 시나리오 */}
                        <div style={{ padding: 10, borderRight: '1px solid var(--border)' }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>[3] 연말 예상 (3 시나리오)</div>
                          <div style={{ fontSize: 11, lineHeight: 1.6 }}>
                            <div style={{ color: 'var(--green, #16a34a)' }}>🟢 낙관 {p.scenarios.optimisticPct}%: {fmtKRW(p.scenarios.optimistic)}</div>
                            <div style={{ color: realisticColor, fontWeight: 700 }}>🟡 현실 {p.scenarios.realisticPct}%: {fmtKRW(p.scenarios.realistic)}</div>
                            <div style={{ color: 'var(--red)' }}>🔴 비관 {p.scenarios.pessimisticPct}%: {fmtKRW(p.scenarios.pessimistic)}</div>
                            <div style={{ marginTop: 4, fontSize: 9, color: 'var(--text3)' }}>
                              ※ 공통: YTD + 남은 사업계획×50% / 낙관=활동100% · 현실=활동가중 · 비관=FCST50%
                            </div>
                          </div>
                        </div>
                        {/* 권장 액션 */}
                        <div style={{ padding: 10 }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text2)', marginBottom: 6 }}>[4] 권장 액션</div>
                          {p.actions.length === 0 ? (
                            <div style={{ fontSize: 11, color: 'var(--green, #16a34a)' }}>✅ 정상 궤도</div>
                          ) : (
                            <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11, lineHeight: 1.6 }}>
                              {p.actions.map((a, i) => (
                                <li key={i} style={{ color: 'var(--text2)' }}>{a}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 10, padding: '6px 10px', background: 'var(--bg2)', borderRadius: 4 }}>
                ※ 예측 = YTD실적 + 남은 사업계획×50%(기본) + 영업활동 · 낙관 = 활동 100% / 현실 = FCST 80% + 크로스 가중 + 계약 90% + 회복 70% / 비관 = FCST 50% · 현실 예측 100% 이상 = 초과, 미만 = 미달
              </div>
            </div>
          )}

          {/* v3.19: ■ 10 GAP 원인별 분석은 ■ 4-3b로 이동됨 (Strategic Analysis 페이지 안) */}

          {/* ══ 섹션 G — Pipeline CRM 신규 딜 하이라이트 (v3.21: 데이터 없으면 hide) ══ */}
          {(monthlyReportData.pipelineHighlights.items || []).length > 0 && (
          <div className="card" style={{ marginBottom: 16, borderLeft: '4px solid #2563eb' }}>
            <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span>■ 7. Pipeline CRM — 신규 딜 하이라이트</span>
              <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>
                [Proposal/Evaluation/Closing 단계, 상위 {(monthlyReportData.pipelineHighlights.items || []).length}건
                {monthlyReportData.pipelineHighlights.totalPipeline > 0 && ` / 전체 Pipeline 데이터 ${monthlyReportData.pipelineHighlights.totalPipeline}건`}]
              </span>
            </div>
            {(monthlyReportData.pipelineHighlights.items || []).length > 0 && (
              <Fragment>
              <div className="table-wrap" style={{ maxHeight: 280 }}>
                <table className="data-table" style={{ fontSize: 11 }}>
                  <thead>
                    <tr>
                      <th>고객사</th>
                      <th>단계</th>
                      <th>품목</th>
                      <th style={{ textAlign: 'right' }}>예상금액</th>
                      <th style={{ textAlign: 'right' }}>확률</th>
                      <th style={{ textAlign: 'right' }}>가중금액</th>
                      <th>예상 종료</th>
                      <th>담당</th>
                    </tr>
                  </thead>
                  <tbody>
                    {monthlyReportData.pipelineHighlights.items.map(d => {
                      const stageBg = d.stage === 'Closing' ? 'rgba(220,38,38,0.1)' : d.stage === 'Evaluation' ? 'rgba(217,119,6,0.1)' : 'rgba(37,99,235,0.1)';
                      const stageColor = d.stage === 'Closing' ? 'var(--red)' : d.stage === 'Evaluation' ? '#d97706' : '#2563eb';
                      return (
                        <tr key={d.id}>
                          <td style={{ fontWeight: 600 }}>{d.company}</td>
                          <td><span style={{ fontSize: 10, padding: '2px 6px', background: stageBg, color: stageColor, borderRadius: 3, fontWeight: 600 }}>{d.stage}</span></td>
                          <td style={{ fontSize: 11 }}>{d.product || '-'}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600 }}>{d.amount > 0 ? fmtKRW(d.amount) : '-'}</td>
                          <td style={{ textAlign: 'right' }}>{d.probability > 0 ? `${d.probability}%` : '-'}</td>
                          <td style={{ textAlign: 'right', fontWeight: 600, color: 'var(--green, #16a34a)' }}>
                            {d.amount > 0 && d.probability > 0 ? fmtKRW(d.amount * d.probability / 100) : '-'}
                          </td>
                          <td style={{ fontSize: 10, color: 'var(--text3)' }}>{d.closeDate || '-'}</td>
                          <td style={{ fontSize: 10 }}>{d.sales_rep || '-'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, padding: '4px 8px', background: 'rgba(37,99,235,0.06)', borderRadius: 4 }}>
                ※ Pipeline CRM (신규 딜 관리)의 활성 딜을 실시간 연동 · 상세 관리는 Pipeline CRM에서 진행
              </div>
              </Fragment>
            )}
          </div>
          )}

          {/* ── v3.2: 레거시 Section 1~5 전면 제거 (KPI/차트/분류별/고객별/Cross-Selling/FCST) ──
                    - Section 1 (KPI): 상단 KPI 4카드(수주·매출×MTD·YTD)로 대체됨
                    - Section 2 (차트 HBar/Donut/Progress): 향후 필요 시 1-차트 섹션으로 부활
                    - Section 2b (당월 분류별 상세): 2-3 담당자별 표, 3 팀별 활동으로 대체
                    - Section 3 (고객별 당월): 4-2 고객별 당월 수주 실적으로 대체
                    - Section 4 (Cross-Selling): #11 업셀/크로스 제거 요구사항 반영
                    - Section 5 (FCST vs Actual): 5 차월 수주 파이프라인 + 4-3 FCST catch-up으로 대체
                    ── */}

          {/* v3.24: DEEP GAP ANALYSIS 중복 섹션 제거 — GAP은 Page3 4-3/4-3b, 기회는 Page4 5-3, AM품질은 Page5 11로 일원화. gapAnalysisData는 Excel 다운로드용으로 유지 */}
        </div>
      )}
    </div>
  );
}
