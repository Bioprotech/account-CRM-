import { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { FIREBASE_ENABLED, subscribeAccounts, saveAccountToFirestore, deleteAccountFromFirestore, subscribeActivityLogs, saveActivityLog, deleteActivityLog, subscribeOrders, saveOrder as fbSaveOrder, deleteOrder as fbDeleteOrder, batchSaveOrders, subscribeSales, saveSale as fbSaveSale, deleteSale as fbDeleteSale, batchSaveSales, subscribeContracts, saveContract as fbSaveContract, deleteContract as fbDeleteContract, subscribeForecasts, saveForecast as fbSaveForecast, deleteForecast as fbDeleteForecast, subscribeBusinessPlans, batchSaveBusinessPlans, deleteBusinessPlan as fbDeletePlan, uploadAllData, clearAllData, subscribeSettings, saveSetting, subscribeTeamTasks, saveTeamTask as fbSaveTask, deleteTeamTask as fbDeleteTask, subscribePipelineCustomers, deleteOrdersBySource, deleteSalesBySource, subscribeImportAuditLogs, saveImportAuditLog as fbSaveAuditLog, deleteImportAuditLog as fbDeleteAuditLog, subscribeTeamActivities, saveTeamActivity as fbSaveTeamActivity, deleteTeamActivity as fbDeleteTeamActivity, subscribeTeamProjects, saveTeamProject as fbSaveTeamProject, deleteTeamProject as fbDeleteTeamProject,
  subscribeCompetitors, saveCompetitor as fbSaveCompetitor, deleteCompetitor as fbDeleteCompetitor,
  subscribeGapReasons, saveGapReason as fbSaveGapReason, deleteGapReason as fbDeleteGapReason,
  subscribeCSTargets, saveCSTarget as fbSaveCSTarget, deleteCSTarget as fbDeleteCSTarget } from '../lib/firebase';
import { getSnapshot as fetchSnapshot } from '../lib/snapshots';
import { STORAGE_KEY, AUTH_KEY, DEFAULT_TEAM_MEMBERS, TEAM_STORAGE_KEY } from '../lib/constants';
import { computeIntelligenceScore, getFilteredAccounts, daysSince } from '../lib/utils';
import { getT, translateEnum, DEFAULT_LANG, LANG_STORAGE_KEY } from '../lib/i18n';

const Ctx = createContext();
export const useAccount = () => useContext(Ctx);

export default function AccountProvider({ children }) {
  /* ── Auth ── */
  const [currentUser, setCurrentUserRaw] = useState(null);
  const [isAdmin, setIsAdmin] = useState(false);
  // v3.17 Phase D: 관리자가 특정 담당자 시점으로 화면을 볼 때 사용
  //   viewAsRep이 설정되어 있으면 currentUser는 그 담당자처럼 동작 (필터링·KPI 등)
  //   isAdmin는 그대로 true 유지 (편집 권한 보존)
  const [viewAsRep, setViewAsRep] = useState(null);

  // v3.33: 언어 (ko/en) — localStorage 영속, 중국 법인 AM 영문화 지원
  const [lang, setLangRaw] = useState(() => {
    try { return localStorage.getItem(LANG_STORAGE_KEY) || DEFAULT_LANG; }
    catch { return DEFAULT_LANG; }
  });
  const setLang = useCallback((newLang) => {
    setLangRaw(newLang);
    try { localStorage.setItem(LANG_STORAGE_KEY, newLang); } catch {}
  }, []);
  const t = useMemo(() => getT(lang), [lang]);
  const te = useCallback((value) => translateEnum(value, lang), [lang]);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(AUTH_KEY));
      if (saved?.user) {
        setCurrentUserRaw(saved.user);
        setIsAdmin(!!saved.isAdmin);
      }
    } catch {}
  }, []);

  const login = useCallback((name, admin = false) => {
    setCurrentUserRaw(name);
    setIsAdmin(admin);
    localStorage.setItem(AUTH_KEY, JSON.stringify({ user: name, isAdmin: admin }));
  }, []);

  const logout = useCallback(() => {
    setCurrentUserRaw(null);
    setIsAdmin(false);
    setViewAsRep(null);
    localStorage.removeItem(AUTH_KEY);
  }, []);

  // v3.17 Phase D: effective currentUser
  //   관리자가 viewAsRep을 '전체'로 두면 isAdmin 그대로 (모두 보기)
  //   특정 담당자 선택 시 그 담당자처럼 필터링
  const effectiveCurrentUser = viewAsRep || currentUser;
  // 화면 필터링 용도 — isAdmin이 true여도 viewAsRep 설정되어 있으면 그 담당자만 보기
  const effectiveIsAdmin = isAdmin && !viewAsRep;

  /* ── Team Members (Firestore 동기화) ── */
  const [teamMembers, setTeamMembersState] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(TEAM_STORAGE_KEY));
      if (Array.isArray(saved) && saved.length > 0) return saved;
    } catch {}
    return DEFAULT_TEAM_MEMBERS;
  });

  /* ── Inactive Reps (비활성 담당자 — 로그인 불가, 집계 유지) ── */
  const [inactiveReps, setInactiveReps] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('bioprotech_account_crm_inactive_reps'));
      if (Array.isArray(saved)) return saved;
    } catch {}
    return [];
  });

  /* ── App Settings (Firestore 구독) ── */
  const [appSettings, setAppSettings] = useState({});

  useEffect(() => {
    if (!FIREBASE_ENABLED) return;
    const unsub = subscribeSettings((data) => {
      setAppSettings(data);
      // Firestore의 teamMembers로 동기화
      if (Array.isArray(data.teamMembers) && data.teamMembers.length > 0) {
        setTeamMembersState(data.teamMembers);
        localStorage.setItem(TEAM_STORAGE_KEY, JSON.stringify(data.teamMembers));
      }
      // Firestore의 inactiveReps로 동기화
      if (Array.isArray(data.inactiveReps)) {
        setInactiveReps(data.inactiveReps);
        localStorage.setItem('bioprotech_account_crm_inactive_reps', JSON.stringify(data.inactiveReps));
      }
      // Firestore의 priorYearCustomers로 localStorage 동기화
      if (Array.isArray(data.priorYearCustomers)) {
        localStorage.setItem('bioprotech_account_crm_prior_year_customers', JSON.stringify(data.priorYearCustomers));
      }
    });
    return () => unsub();
  }, []);

  const saveTeamMembers = useCallback(async (members) => {
    const cleaned = members.map(m => m.trim()).filter(Boolean);
    setTeamMembersState(cleaned);
    localStorage.setItem(TEAM_STORAGE_KEY, JSON.stringify(cleaned));
    // Firestore에도 저장
    try { await saveSetting('teamMembers', cleaned); } catch (e) { console.error('팀멤버 Firestore 저장 실패:', e); }
  }, []);

  const saveInactiveReps = useCallback(async (reps) => {
    const cleaned = (reps || []).map(m => m.trim()).filter(Boolean);
    setInactiveReps(cleaned);
    localStorage.setItem('bioprotech_account_crm_inactive_reps', JSON.stringify(cleaned));
    try { await saveSetting('inactiveReps', cleaned); } catch (e) { console.error('비활성 담당자 저장 실패:', e); }
  }, []);

  /* ── Accounts ── */
  const [accounts, setAccounts] = useState([]);
  const [activityLogs, setActivityLogs] = useState([]);
  const [orders, setOrders] = useState([]);
  const [sales, setSales] = useState([]);
  const [contracts, setContracts] = useState([]);
  const [forecasts, setForecasts] = useState([]);
  const [businessPlans, setBusinessPlans] = useState([]);
  const [teamTasks, setTeamTasks] = useState([]);              // Phase C v3.2
  const [teamActivities, setTeamActivities] = useState([]);    // v3.31 — 팀 공통 활동/이슈
  const [teamProjects, setTeamProjects] = useState([]);        // v3.31 — 공통 프로젝트
  const [importAuditLogs, setImportAuditLogs] = useState([]);  // v3.18 — Import 시점 raw 합계 원장
  const [competitors, setCompetitors] = useState([]);          // v3.41 — 경쟁사 가격 정보
  const [gapReasons, setGapReasons] = useState([]);            // v3.53 M5 — 월별 목표 미달 원인
  const [csTargets, setCSTargets] = useState([]);              // v3.53 M7 — CS 연간 목표
  const [pipelineCustomers, setPipelineCustomers] = useState([]);  // Phase C v3.2 (read-only)
  const [fbStatus, setFbStatus] = useState(FIREBASE_ENABLED ? 'connecting' : 'disabled');

  useEffect(() => {
    if (!FIREBASE_ENABLED) {
      try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
        if (saved?.accounts) setAccounts(saved.accounts);
        if (saved?.activityLogs) setActivityLogs(saved.activityLogs);
        if (saved?.orders) setOrders(saved.orders);
        if (saved?.sales) setSales(saved.sales);
        if (saved?.contracts) setContracts(saved.contracts);
        if (saved?.forecasts) setForecasts(saved.forecasts);
        if (saved?.businessPlans) setBusinessPlans(saved.businessPlans);
      } catch {}
      return;
    }

    const unsub1 = subscribeAccounts((data) => {
      setAccounts(data);
      setFbStatus('connected');
    });
    const unsub2 = subscribeActivityLogs((data) => setActivityLogs(data));
    const unsub3 = subscribeOrders((data) => setOrders(data));
    const unsub4 = subscribeContracts((data) => setContracts(data));
    const unsub5 = subscribeForecasts((data) => setForecasts(data));
    const unsub6 = subscribeBusinessPlans((data) => setBusinessPlans(data));
    const unsub7 = subscribeSales((data) => setSales(data));
    const unsub8 = subscribeTeamTasks((data) => setTeamTasks(data));
    const unsub9 = subscribePipelineCustomers((data) => setPipelineCustomers(data));
    const unsub10 = subscribeImportAuditLogs((data) => setImportAuditLogs(data));
    const unsub11 = subscribeTeamActivities((data) => setTeamActivities(data));
    const unsub12 = subscribeTeamProjects((data) => setTeamProjects(data));
    const unsub13 = subscribeCompetitors((data) => setCompetitors(data));
    const unsub14 = subscribeGapReasons((data) => setGapReasons(data));
    const unsub15 = subscribeCSTargets((data) => setCSTargets(data));

    return () => { unsub1(); unsub2(); unsub3(); unsub4(); unsub5(); unsub6(); unsub7(); unsub8(); unsub9(); unsub10(); unsub11(); unsub12(); unsub13(); unsub14(); unsub15(); };
  }, []);

  // v3.4: 대용량 localStorage 백업 완전 제거 — Firebase가 원본 소스로 충분
  // (이전: quota 초과로 흰 화면 크래시. Firebase 실시간 구독으로 fallback 불필요)
  // 기존에 쌓여있던 대용량 백업은 한 번 cleanup
  useEffect(() => {
    try { localStorage.removeItem(STORAGE_KEY); } catch {}
  }, []);

  /* ── App Settings 저장 (Firestore 통합) ── */
  // Exec Summary / 다음 달 계획 등 경영진 수동 입력을 Firestore에 보관
  // 다른 PC/브라우저에서도 공유, localStorage 의존 없음
  const saveAppSetting = useCallback(async (key, value) => {
    setAppSettings(prev => ({ ...prev, [key]: value }));
    if (FIREBASE_ENABLED) {
      try { await saveSetting(key, value); }
      catch (e) { console.error('Setting 저장 실패:', e); }
    }
  }, []);

  /* ── Save / Delete ── */
  const saveAccount = useCallback(async (account) => {
    const updated = { ...account, updated_at: new Date().toISOString().slice(0, 10) };
    // 로컬 업데이트
    setAccounts(prev => {
      const idx = prev.findIndex(a => a.id === updated.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = updated;
        return next;
      }
      return [...prev, updated];
    });
    if (FIREBASE_ENABLED) {
      try { await saveAccountToFirestore(updated); }
      catch (e) { console.error('계정 저장 실패:', e); showToast('저장 실패', 'error'); }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeAccount = useCallback(async (id) => {
    setAccounts(prev => prev.filter(a => a.id !== id));
    if (FIREBASE_ENABLED) {
      try { await deleteAccountFromFirestore(id); }
      catch (e) { console.error('삭제 실패:', e); }
    }
    // 관련 로그도 삭제
    const relatedLogs = activityLogs.filter(l => l.account_id === id);
    for (const log of relatedLogs) {
      setActivityLogs(prev => prev.filter(l => l.id !== log.id));
      if (FIREBASE_ENABLED) await deleteActivityLog(log.id);
    }
    showToast('삭제 완료', 'success');
  }, [activityLogs]);

  /* ── v3.10: Account 합병 — 중복 account 통합 ──
     v3.11: alias 자동 추가 — 재import 시 영구 보호
     secondary의 모든 관련 데이터(orders/sales/logs/contracts/forecasts/plans)의
     account_id를 primary로 변경 후 secondary 삭제.
     secondary의 company_name + 기존 aliases는 primary의 aliases에 자동 합쳐짐. */
  const mergeAccounts = useCallback(async (primaryId, secondaryId) => {
    if (!primaryId || !secondaryId || primaryId === secondaryId) {
      showToast('합병 대상 잘못 선택', 'error');
      return { success: false };
    }
    try {
      let stats = { orders: 0, sales: 0, logs: 0, contracts: 0, forecasts: 0, plans: 0, aliases: 0 };

      // 1. orders 이전
      const ordersToUpdate = orders.filter(o => o.account_id === secondaryId);
      stats.orders = ordersToUpdate.length;
      for (const o of ordersToUpdate) {
        const updated = { ...o, account_id: primaryId };
        setOrders(prev => prev.map(x => x.id === o.id ? updated : x));
        if (FIREBASE_ENABLED) {
          try { await fbSaveOrder(updated); } catch (e) { console.error('order 이전 실패:', e); }
        }
      }

      // 2. sales 이전
      const salesToUpdate = sales.filter(s => s.account_id === secondaryId);
      stats.sales = salesToUpdate.length;
      for (const s of salesToUpdate) {
        const updated = { ...s, account_id: primaryId };
        setSales(prev => prev.map(x => x.id === s.id ? updated : x));
        if (FIREBASE_ENABLED) {
          try { await fbSaveSale(updated); } catch (e) { console.error('sale 이전 실패:', e); }
        }
      }

      // 3. activity_logs 이전
      const logsToUpdate = activityLogs.filter(l => l.account_id === secondaryId);
      stats.logs = logsToUpdate.length;
      for (const l of logsToUpdate) {
        const updated = { ...l, account_id: primaryId };
        setActivityLogs(prev => prev.map(x => x.id === l.id ? updated : x));
        if (FIREBASE_ENABLED) {
          try { await saveActivityLog(updated); } catch (e) { console.error('log 이전 실패:', e); }
        }
      }

      // 4. contracts 이전
      const contractsToUpdate = contracts.filter(c => c.account_id === secondaryId);
      stats.contracts = contractsToUpdate.length;
      for (const c of contractsToUpdate) {
        const updated = { ...c, account_id: primaryId };
        setContracts(prev => prev.map(x => x.id === c.id ? updated : x));
        if (FIREBASE_ENABLED) {
          try { await fbSaveContract(updated); } catch (e) { console.error('contract 이전 실패:', e); }
        }
      }

      // 5. forecasts 이전
      const forecastsToUpdate = forecasts.filter(f => f.account_id === secondaryId);
      stats.forecasts = forecastsToUpdate.length;
      for (const f of forecastsToUpdate) {
        const updated = { ...f, account_id: primaryId };
        setForecasts(prev => prev.map(x => x.id === f.id ? updated : x));
        if (FIREBASE_ENABLED) {
          try { await fbSaveForecast(updated); } catch (e) { console.error('forecast 이전 실패:', e); }
        }
      }

      // 6. business_plans 이전 (account_id 참조하는 plan들)
      const plansToUpdate = businessPlans.filter(p => p.account_id === secondaryId);
      stats.plans = plansToUpdate.length;
      if (plansToUpdate.length > 0) {
        const updated = plansToUpdate.map(p => ({ ...p, account_id: primaryId, updated_at: new Date().toISOString().slice(0, 10) }));
        setBusinessPlans(prev => prev.map(p => {
          const u = updated.find(x => x.id === p.id);
          return u || p;
        }));
        if (FIREBASE_ENABLED) {
          try { await batchSaveBusinessPlans(updated); } catch (e) { console.error('plan 이전 실패:', e); }
        }
      }

      // 7. v3.11: secondary의 회사명 + aliases를 primary의 aliases로 흡수
      // → 재import 시에도 영구 보호 (영업현황 엑셀에 secondary 이름이 와도 primary로 매칭)
      const primary = accounts.find(a => a.id === primaryId);
      const secondary = accounts.find(a => a.id === secondaryId);
      if (primary && secondary) {
        const newAliasSet = new Set([
          ...(primary.aliases || []).map(s => String(s).trim()),
          String(secondary.company_name || '').trim(),
          ...(secondary.aliases || []).map(s => String(s).trim()),
        ]);
        // primary 자기 이름은 alias에서 제외
        newAliasSet.delete(String(primary.company_name || '').trim());
        newAliasSet.delete('');
        const newAliases = [...newAliasSet];
        stats.aliases = newAliases.length - (primary.aliases || []).length;
        const updatedPrimary = { ...primary, aliases: newAliases, updated_at: new Date().toISOString().slice(0, 10) };
        setAccounts(prev => prev.map(a => a.id === primaryId ? updatedPrimary : a));
        if (FIREBASE_ENABLED) {
          try { await saveAccountToFirestore(updatedPrimary); } catch (e) { console.error('primary alias 저장 실패:', e); }
        }
      }

      // 8. secondary account 삭제
      setAccounts(prev => prev.filter(a => a.id !== secondaryId));
      if (FIREBASE_ENABLED) {
        try { await deleteAccountFromFirestore(secondaryId); } catch (e) { console.error('account 삭제 실패:', e); }
      }

      showToast(`합병 완료: 수주 ${stats.orders}건 / 매출 ${stats.sales}건 / 활동 ${stats.logs}건 / 계약 ${stats.contracts}건 / FCST ${stats.forecasts}건 / 사업계획 ${stats.plans}건 이전 + alias 추가 (재import 안전)`, 'success');
      return { success: true, stats };
    } catch (e) {
      console.error('Account 합병 실패:', e);
      showToast('합병 실패: ' + e.message, 'error');
      return { success: false, error: e.message };
    }
  }, [orders, sales, activityLogs, contracts, forecasts, businessPlans, accounts]);

  const saveLog = useCallback(async (log) => {
    setActivityLogs(prev => {
      const idx = prev.findIndex(l => l.id === log.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = log;
        return next;
      }
      return [...prev, log];
    });
    if (FIREBASE_ENABLED) {
      try { await saveActivityLog(log); }
      catch (e) { console.error('로그 저장 실패:', e); }
    }
    // 최근 컨택일 업데이트
    setAccounts(prev => prev.map(a =>
      a.id === log.account_id
        ? { ...a, last_contact_date: log.date, updated_at: new Date().toISOString().slice(0, 10) }
        : a
    ));
  }, []);

  const removeLog = useCallback(async (id) => {
    setActivityLogs(prev => prev.filter(l => l.id !== id));
    if (FIREBASE_ENABLED) {
      try { await deleteActivityLog(id); }
      catch (e) { console.error('로그 삭제 실패:', e); }
    }
  }, []);

  /* ── Orders ── */
  const saveOrder = useCallback(async (order) => {
    setOrders(prev => {
      const idx = prev.findIndex(o => o.id === order.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = order; return next; }
      return [...prev, order];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveOrder(order); } catch (e) { console.error('수주 저장 실패:', e); }
    }
  }, []);

  const removeOrder = useCallback(async (id) => {
    setOrders(prev => prev.filter(o => o.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteOrder(id); } catch {} }
  }, []);

  const importOrders = useCallback(async (newOrders, replaceSource) => {
    // v3.5.1: Firestore source 기반 직접 삭제 (React state가 아닌 DB 기준)
    // → 어제 잔여, 다른 브라우저에서 저장된 데이터까지 모두 정리됨

    if (FIREBASE_ENABLED && replaceSource) {
      // 1) 기존 source 데이터 일괄 삭제 (v3.22: 삭제 실패 시 저장 중단 — 중복 원천 차단)
      let deletedCount = 0;
      try {
        deletedCount = await deleteOrdersBySource(replaceSource);
      } catch (e) {
        console.error('수주 일괄 삭제 실패:', e);
        showToast('⚠ 기존 수주 삭제 실패 — 중복 방지 위해 import 중단. 잠시 후 다시 시도하세요.', 'error');
        return; // ★ 삭제 실패 시 저장 안 함
      }
      // 2) React state도 동기화 (즉시 UI 반영)
      setOrders(prev => prev.filter(o => o.source !== replaceSource));
      // 3) 새 데이터 저장 (batch)
      try {
        await batchSaveOrders(newOrders);
        // v3.35 bugfix: onSnapshot이 이미 상태를 교체한 뒤 추가하면 2배 중복 발생
        // → ID 기반 dedup으로 이미 있는 레코드는 건너뜀 (onSnapshot vs 수동 state 경쟁 조건 해소)
        setOrders(prev => {
          const ids = new Set(prev.map(o => o.id));
          const toAdd = newOrders.filter(o => !ids.has(o.id));
          return toAdd.length > 0 ? [...prev, ...toAdd] : prev;
        });
      } catch (e) {
        console.error('수주 batch 저장 실패:', e);
        showToast('수주 import 실패: ' + e.message, 'error');
        return;
      }
      console.log(`[Import] 수주 ${replaceSource}: 기존 ${deletedCount}건 삭제 + ${newOrders.length}건 저장`);
      showToast(`수주 import 완료: 기존 ${deletedCount}건 삭제 → 신규 ${newOrders.length}건`, 'success');
    } else {
      // Firebase 비활성 또는 replaceSource 미지정 시 기존 동작
      setOrders(prev => {
        const filtered = replaceSource ? prev.filter(o => o.source !== replaceSource) : prev;
        return [...filtered, ...newOrders];
      });
      showToast(`${newOrders.length}건 수주이력 import 완료`, 'success');
    }
  }, []);

  const getOrdersForAccount = useCallback((accountId) => {
    return orders.filter(o => o.account_id === accountId).sort((a, b) => (b.order_date || '').localeCompare(a.order_date || ''));
  }, [orders]);

  /* ── Sales (매출, B/L date 기준) ── */
  const saveSaleItem = useCallback(async (sale) => {
    setSales(prev => {
      const idx = prev.findIndex(s => s.id === sale.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = sale; return next; }
      return [...prev, sale];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveSale(sale); } catch (e) { console.error('매출 저장 실패:', e); }
    }
  }, []);

  const removeSale = useCallback(async (id) => {
    setSales(prev => prev.filter(s => s.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteSale(id); } catch {} }
  }, []);

  const importSales = useCallback(async (newSales, replaceSource) => {
    // v3.5.1: Firestore source 기반 직접 삭제 (React state가 아닌 DB 기준)
    if (FIREBASE_ENABLED && replaceSource) {
      // v3.22: 삭제 실패 시 저장 중단 — 매출 596건 2배 중복 사고 재발 방지
      let deletedCount = 0;
      try {
        deletedCount = await deleteSalesBySource(replaceSource);
      } catch (e) {
        console.error('매출 일괄 삭제 실패:', e);
        showToast('⚠ 기존 매출 삭제 실패 — 중복 방지 위해 import 중단. 잠시 후 다시 시도하세요.', 'error');
        return; // ★ 삭제 실패 시 저장 안 함
      }
      setSales(prev => prev.filter(s => s.source !== replaceSource));
      try {
        await batchSaveSales(newSales);
        // v3.35 bugfix: onSnapshot 경쟁 조건 해소 — ID dedup
        setSales(prev => {
          const ids = new Set(prev.map(s => s.id));
          const toAdd = newSales.filter(s => !ids.has(s.id));
          return toAdd.length > 0 ? [...prev, ...toAdd] : prev;
        });
      } catch (e) {
        console.error('매출 batch 저장 실패:', e);
        showToast('매출 import 실패: ' + e.message, 'error');
        return;
      }
      console.log(`[Import] 매출 ${replaceSource}: 기존 ${deletedCount}건 삭제 + ${newSales.length}건 저장`);
      showToast(`매출 import 완료: 기존 ${deletedCount}건 삭제 → 신규 ${newSales.length}건`, 'success');
    } else {
      setSales(prev => {
        const filtered = replaceSource ? prev.filter(s => s.source !== replaceSource) : prev;
        return [...filtered, ...newSales];
      });
      showToast(`${newSales.length}건 매출이력 import 완료`, 'success');
    }
  }, []);

  const getSalesForAccount = useCallback((accountId) => {
    return sales.filter(s => s.account_id === accountId).sort((a, b) => (b.sale_date || '').localeCompare(a.sale_date || ''));
  }, [sales]);

  /* ── Contracts ── */
  const saveContractItem = useCallback(async (contract) => {
    // undefined 값 제거 (Firestore는 undefined를 거부함)
    const clean = JSON.parse(JSON.stringify(contract));
    setContracts(prev => {
      const idx = prev.findIndex(c => c.id === clean.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = clean; return next; }
      return [...prev, clean];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveContract(clean); } catch (e) { console.error('계약 저장 실패:', e); }
    }
    // v3.32 Q2-B: 계약 등록 시 해당 account의 contract_status가 빈 값/'없음'이면
    //   '활성'으로 자동 설정 (다른 값이면 사용자 override 존중)
    if (clean.account_id) {
      const acct = accounts.find(a => a.id === clean.account_id);
      if (acct && (!acct.contract_status || acct.contract_status === '없음')) {
        const updated = { ...acct, contract_status: '활성', updated_at: new Date().toISOString().slice(0, 10) };
        setAccounts(prev => prev.map(a => a.id === updated.id ? updated : a));
        if (FIREBASE_ENABLED) {
          try { await saveAccountToFirestore(updated); }
          catch (e) { console.error('계약 자동 활성 설정 실패:', e); }
        }
      }
    }
  }, [accounts]);

  const removeContract = useCallback(async (id) => {
    setContracts(prev => prev.filter(c => c.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteContract(id); } catch {} }
  }, []);

  const getContractsForAccount = useCallback((accountId) => {
    return contracts.filter(c => c.account_id === accountId);
  }, [contracts]);

  /* ── Forecasts ── */
  const saveForecast = useCallback(async (forecast) => {
    setForecasts(prev => {
      const idx = prev.findIndex(f => f.id === forecast.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = forecast; return next; }
      return [...prev, forecast];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveForecast(forecast); } catch (e) { console.error('Forecast 저장 실패:', e); }
    }
  }, []);

  const removeForecast = useCallback(async (id) => {
    setForecasts(prev => prev.filter(f => f.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteForecast(id); } catch {} }
  }, []);

  const getForecastsForAccount = useCallback((accountId) => {
    return forecasts.filter(f => f.account_id === accountId).sort((a, b) => {
      if (a.year !== b.year) return a.year - b.year;
      return (a.period || '').localeCompare(b.period || '');
    });
  }, [forecasts]);

  /* ── Business Plans ── */
  const importBusinessPlans = useCallback(async (plans) => {
    // ⚠️ Type별 교체 (기존 다른 type의 plan은 보존)
    //   - 매출 목표(team_sales)만 import하는 경우 → 기존 customer/product plan 유지
    //   - 고객별(customer) + 품목별(product)만 있는 경우 → 기존 team_sales 유지
    //   - 이 로직이 없으면 매출 파일 import 시 수주 목표가 모두 삭제됨
    const year = plans[0]?.year;
    const importedTypes = [...new Set(plans.map(p => p.type))];

    // 삭제할 기존 plan (같은 year + import에 포함된 type)
    let toRemove = [];
    setBusinessPlans(prev => {
      toRemove = prev.filter(p => p.year === year && importedTypes.includes(p.type));
      const keep = prev.filter(p => !(p.year === year && importedTypes.includes(p.type)));
      return [...keep, ...plans];
    });

    if (FIREBASE_ENABLED) {
      // Firestore에서 기존 plan 삭제 (같은 id면 저장 시 덮어쓰기지만, 이 import에 포함 안 된 기존 id는 남음)
      const newIds = new Set(plans.map(p => p.id));
      const orphanToDelete = toRemove.filter(p => !newIds.has(p.id));
      for (const p of orphanToDelete) {
        try { await fbDeletePlan(p.id); } catch {}
      }
      try { await batchSaveBusinessPlans(plans); } catch (e) { console.error('사업계획 import 실패:', e); }
    }
    showToast(`${plans.length}건 사업계획 import 완료 (유형: ${importedTypes.join(', ')})`, 'success');
  }, []);

  /* ── v3.6 Phase 2: 퍼지 매칭 적용 ──
     사업계획 plan들의 account_id를 영업현황 account_id로 연결.
     이름은 변경 없음 (사업계획 customer_name 유지).
     매칭 후 Report 통계가 자동으로 정확해짐. */
  const applyFuzzyMatches = useCallback(async (matches) => {
    // matches: [{ plan_customer_name: string, account_id: string }, ...]
    const updates = [];
    setBusinessPlans(prev => {
      const updateMap = {};
      matches.forEach(m => {
        prev.filter(p =>
          (p.type === 'customer' || !p.type) &&
          (p.customer_name || '').trim().toLowerCase() === m.plan_customer_name.trim().toLowerCase()
        ).forEach(p => {
          if (p.account_id !== m.account_id) {
            updateMap[p.id] = { ...p, account_id: m.account_id, updated_at: new Date().toISOString().slice(0, 10) };
          }
        });
      });
      const updateIds = new Set(Object.keys(updateMap));
      const next = prev.map(p => updateIds.has(p.id) ? updateMap[p.id] : p);
      // updates 배열 채우기 (Firestore 저장용)
      Object.values(updateMap).forEach(u => updates.push(u));
      return next;
    });

    if (FIREBASE_ENABLED && updates.length > 0) {
      try {
        await batchSaveBusinessPlans(updates);
      } catch (e) {
        console.error('퍼지 매칭 적용 실패:', e);
        showToast('퍼지 매칭 적용 실패: ' + e.message, 'error');
        return 0;
      }
    }
    showToast(`퍼지 매칭 적용 완료: ${matches.length}개 고객, plan ${updates.length}건 업데이트`, 'success');
    return updates.length;
  }, []);

  const clearBusinessPlans = useCallback(async (year) => {
    const toRemove = businessPlans.filter(p => p.year === year);
    setBusinessPlans(prev => prev.filter(p => p.year !== year));
    if (FIREBASE_ENABLED) {
      for (const p of toRemove) {
        try { await fbDeletePlan(p.id); } catch {}
      }
    }
  }, [businessPlans]);

  const getPlansForAccount = useCallback((accountId, year) => {
    return businessPlans.filter(p => p.account_id === accountId && (!year || p.year === year));
  }, [businessPlans]);

  /* ── Team Tasks (Phase C v3.2) ── */
  const saveTeamTask = useCallback(async (task) => {
    const clean = { ...task, updated_at: new Date().toISOString().slice(0, 10) };
    setTeamTasks(prev => {
      const idx = prev.findIndex(t => t.id === clean.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = clean; return next; }
      return [...prev, clean];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveTask(clean); } catch (e) { console.error('TASK 저장 실패:', e); }
    }
  }, []);

  const removeTeamTask = useCallback(async (id) => {
    setTeamTasks(prev => prev.filter(t => t.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteTask(id); } catch {} }
  }, []);

  /* ── Team Activities (v3.31) — 팀 공통 활동/이슈 (고객 단위 X) ── */
  const saveTeamActivity = useCallback(async (activity) => {
    const clean = {
      ...activity,
      updated_at: new Date().toISOString().slice(0, 10),
      created_at: activity.created_at || new Date().toISOString().slice(0, 10),
      created_by: activity.created_by || (typeof window !== 'undefined' ? (localStorage.getItem('currentUser') || '') : ''),
    };
    setTeamActivities(prev => {
      const idx = prev.findIndex(t => t.id === clean.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = clean; return next; }
      return [...prev, clean];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveTeamActivity(clean); }
      catch (e) { console.error('팀 활동 저장 실패:', e); showToast('저장 실패', 'error'); return; }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeTeamActivity = useCallback(async (id) => {
    setTeamActivities(prev => prev.filter(t => t.id !== id));
    if (FIREBASE_ENABLED) {
      try { await fbDeleteTeamActivity(id); }
      catch (e) { console.error('팀 활동 삭제 실패:', e); }
    }
    showToast('삭제 완료', 'success');
  }, []);

  /* ── Team Projects (v3.31) — 공통 프로젝트 ── */
  const saveTeamProject = useCallback(async (project) => {
    const clean = {
      ...project,
      updated_at: new Date().toISOString().slice(0, 10),
      created_at: project.created_at || new Date().toISOString().slice(0, 10),
      created_by: project.created_by || (typeof window !== 'undefined' ? (localStorage.getItem('currentUser') || '') : ''),
    };
    setTeamProjects(prev => {
      const idx = prev.findIndex(t => t.id === clean.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = clean; return next; }
      return [...prev, clean];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveTeamProject(clean); }
      catch (e) { console.error('PJT 저장 실패:', e); showToast('저장 실패', 'error'); return; }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeTeamProject = useCallback(async (id) => {
    setTeamProjects(prev => prev.filter(t => t.id !== id));
    if (FIREBASE_ENABLED) {
      try { await fbDeleteTeamProject(id); }
      catch (e) { console.error('PJT 삭제 실패:', e); }
    }
    showToast('삭제 완료', 'success');
  }, []);

  /* ── 경쟁사 가격 (v3.41) ── */
  const saveCompetitorItem = useCallback(async (item) => {
    setCompetitors(prev => {
      const idx = prev.findIndex(x => x.id === item.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = item; return next; }
      return [...prev, item];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveCompetitor(item); }
      catch (e) { console.error('경쟁사 저장 실패:', e); showToast('저장 실패', 'error'); }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeCompetitor = useCallback(async (id) => {
    setCompetitors(prev => prev.filter(x => x.id !== id));
    if (FIREBASE_ENABLED) {
      try { await fbDeleteCompetitor(id); }
      catch (e) { console.error('경쟁사 삭제 실패:', e); }
    }
    showToast('삭제 완료', 'success');
  }, []);

  /* ── Import Audit Logs (v3.18) ── */
  const saveImportAuditLog = useCallback(async (log) => {
    setImportAuditLogs(prev => {
      const idx = prev.findIndex(l => l.id === log.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = log; return next; }
      return [log, ...prev];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveAuditLog(log); } catch (e) { console.error('Audit log 저장 실패:', e); }
    }
  }, []);

  const removeImportAuditLog = useCallback(async (id) => {
    setImportAuditLogs(prev => prev.filter(l => l.id !== id));
    if (FIREBASE_ENABLED) { try { await fbDeleteAuditLog(id); } catch {} }
  }, []);

  /* ── Filters ── */
  const [filters, setFilters] = useState({
    searchQ: '', region: '', salesRep: '', businessType: '', product: '', scoreRange: '',
  });

  const filteredAccounts = useMemo(
    () => getFilteredAccounts(accounts, filters),
    [accounts, filters]
  );

  const visibleAccounts = useMemo(() => {
    // v3.17 Phase D: 관리자 시점 변경 — viewAsRep이 있으면 그 담당자처럼 필터링
    const effectiveAdmin = isAdmin && !viewAsRep;
    const effectiveUser = viewAsRep || currentUser;
    if (effectiveAdmin || !effectiveUser) return filteredAccounts;
    return filteredAccounts.filter(a =>
      !a.sales_rep || a.sales_rep === effectiveUser || (a.co_reps || []).includes(effectiveUser)
    );
  }, [filteredAccounts, currentUser, isAdmin, viewAsRep]);

  /* ── Tab & Modal ── */
  const [currentTab, setCurrentTab] = useState('dashboard');
  const [_editingAccountState, _setEditingAccountState] = useState(null);
  const editingAccount = _editingAccountState?.account ?? null;
  const editingAccountInitialTab = _editingAccountState?.initialTab ?? 'basic';
  const setEditingAccount = useCallback((account) => {
    _setEditingAccountState(account ? { account, initialTab: 'basic' } : null);
  }, []);
  const openAccountToTab = useCallback((account, tab = 'basic') => {
    _setEditingAccountState(account ? { account, initialTab: tab } : null);
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  /* ── Toast ── */
  const [toast, setToast] = useState(null);
  const showToast = useCallback((msg, type = 'info') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  }, []);

  /* ── Derived data ── */
  const getLogsForAccount = useCallback((accountId) => {
    return activityLogs
      .filter(l => l.account_id === accountId)
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }, [activityLogs]);

  // v3.32: 거래종료(inactive) 고객의 로그/이슈는 자동 제외
  //   → Dashboard, Report, MyTasks 등 모든 화면에 일괄 반영
  const inactiveAccountIds = useMemo(
    () => new Set((accounts || []).filter(a => a?.customer_category === 'inactive').map(a => a.id)),
    [accounts]
  );

  const openIssues = useMemo(() => {
    return activityLogs.filter(l => l.status !== 'Closed' && !inactiveAccountIds.has(l.account_id));
  }, [activityLogs, inactiveAccountIds]);

  /* ── Alarms ── */
  const alarms = useMemo(() => {
    const result = [];
    const now = new Date();
    const today = now.toISOString().slice(0, 10);

    // businessPlans에 있는 account_id 목록 (사업계획 고객 판별용)
    const bpAccountIds = new Set(businessPlans.filter(p => p.account_id).map(p => p.account_id));

    accounts.forEach(a => {
      // v3.32: 거래종료 고객 — 모든 알람에서 자동 제외
      if (a?.customer_category === 'inactive') return;
      const score = a.intelligence?.total_score ?? 0;
      const noContact = daysSince(a.last_contact_date) > 30;
      const hasBeenUpdated = !!a.last_contact_date || !!a.intelligence?.last_updated;

      // Score < 50% + 미접촉 30일 (한번이라도 업데이트된 계정만)
      if (score < 50 && noContact && hasBeenUpdated) {
        result.push({ type: 'score_contact', level: 'danger', account: a, msg: `Score ${score}% + 미접촉 ${daysSince(a.last_contact_date)}일` });
      }

      // 정보 미입력: 사업계획에는 있지만 score=0, 미접촉인 계정
      if (score === 0 && !a.last_contact_date && bpAccountIds.has(a.id)) {
        result.push({ type: 'data_incomplete', level: 'info', account: a, msg: '정보 미입력 (사업계획 고객)' });
      }

      // 계약 만료 알람
      const acctContracts = contracts.filter(c => c.account_id === a.id && c.contract_expiry);
      acctContracts.forEach(c => {
        const daysLeft = Math.ceil((new Date(c.contract_expiry) - now) / 86400000);
        if (daysLeft <= 30 && daysLeft > 0) {
          result.push({ type: 'contract_expiry', level: daysLeft <= 30 ? 'danger' : 'warning', account: a, msg: `계약 만료 D-${daysLeft} (${c.product_category})` });
        } else if (daysLeft <= 60 && daysLeft > 30) {
          result.push({ type: 'contract_expiry', level: 'warning', account: a, msg: `계약 만료 D-${daysLeft} (${c.product_category})` });
        }
      });

      // ══════════════════════════════════════════════
      // 재구매 임박 알람 (3유형 병행: FCST / 사업계획 / 트렌드)
      // - 각 유형은 독립적으로 알람 생성 (한 고객에 3개 다 뜰 수 있음)
      // - 소스(source) 필드로 구분: 'fcst' | 'plan' | 'trend'
      // ══════════════════════════════════════════════
      const acctOrders = orders.filter(o => o.account_id === a.id && o.order_date).sort((x, y) => x.order_date.localeCompare(y.order_date));
      const currentYear = now.getFullYear();
      const currentMonth = now.getMonth() + 1;

      // ── ① FCST 기반 알람 (🔵 고객 FCST) ──
      const acctForecasts = forecasts.filter(f => f.account_id === a.id && f.order_month);
      for (const f of acctForecasts) {
        let d = null;
        if (f.order_month.length === 7) d = new Date(f.order_month + '-15');
        else if (f.order_month.length <= 2) d = new Date(`${currentYear}-${f.order_month.padStart(2, '0')}-15`);
        if (!d || isNaN(d.getTime())) continue;
        const daysUntil = Math.round((d - now) / 86400000);
        const monthStr = d.toISOString().slice(0, 7);
        // 해당 월에 이미 주문이 있으면 스킵 (발주 완료)
        const hasOrder = acctOrders.some(o => (o.order_date || '').startsWith(monthStr));
        if (hasOrder) continue;
        if (daysUntil <= 0 && daysUntil > -30) {
          result.push({ type: 'reorder', source: 'fcst', level: 'danger', account: a, msg: `🔵 [FCST] 예상월(${monthStr}) 경과 ${Math.abs(daysUntil)}일` });
        } else if (daysUntil > 0 && daysUntil <= 14) {
          result.push({ type: 'reorder', source: 'fcst', level: 'danger', account: a, msg: `🔵 [FCST] 재구매 예상 D-${daysUntil}` });
        } else if (daysUntil > 14 && daysUntil <= 30) {
          result.push({ type: 'reorder', source: 'fcst', level: 'warning', account: a, msg: `🔵 [FCST] 재구매 예상 D-${daysUntil}` });
        }
      }

      // ── ② 사업계획 기반 알람 (🟢 사업계획 타겟) ──
      const acctPlans = businessPlans.filter(p => p.account_id === a.id && p.year === currentYear);
      acctPlans.forEach(p => {
        if (!p.targets) return;
        Object.entries(p.targets).forEach(([monthKey, amount]) => {
          if (!amount || amount <= 0) return;
          const mNum = parseInt(monthKey, 10);
          if (isNaN(mNum) || mNum < 1 || mNum > 12) return;
          // 해당 월 중간(15일) 기준으로 D-day 계산
          const targetDate = new Date(`${currentYear}-${monthKey}-15`);
          const daysUntil = Math.round((targetDate - now) / 86400000);
          const monthStr = `${currentYear}-${monthKey}`;
          // 해당 월에 이미 주문이 있으면 스킵 (달성 완료)
          const monthActual = acctOrders
            .filter(o => (o.order_date || '').startsWith(monthStr))
            .reduce((s, o) => s + (o.order_amount || 0), 0);
          if (monthActual >= amount * 0.8) return; // 80% 이상 달성 시 해제
          if (daysUntil <= 0 && daysUntil > -30 && monthActual < amount) {
            result.push({ type: 'reorder', source: 'plan', level: 'danger', account: a, msg: `🟢 [사업계획] ${mNum}월 타겟 경과 (실적 ${Math.round((monthActual / amount) * 100)}%)` });
          } else if (daysUntil > 0 && daysUntil <= 14) {
            result.push({ type: 'reorder', source: 'plan', level: 'danger', account: a, msg: `🟢 [사업계획] ${mNum}월 타겟 D-${daysUntil}` });
          } else if (daysUntil > 14 && daysUntil <= 30) {
            result.push({ type: 'reorder', source: 'plan', level: 'warning', account: a, msg: `🟢 [사업계획] ${mNum}월 타겟 D-${daysUntil}` });
          }
        });
      });

      // ── ③ 트렌드 기반 알람 (🟡 주문 트렌드) ──
      if (acctOrders.length >= 2) {
        const lastOrder = acctOrders[acctOrders.length - 1];
        const gaps = [];
        for (let i = 1; i < acctOrders.length; i++) {
          const d = (new Date(acctOrders[i].order_date) - new Date(acctOrders[i - 1].order_date)) / 86400000;
          if (d > 0) gaps.push(d);
        }
        if (gaps.length > 0) {
          let weightedSum = 0, weightTotal = 0;
          gaps.forEach((g, idx) => {
            const distFromEnd = gaps.length - 1 - idx;
            const w = distFromEnd === 0 ? 2 : distFromEnd === 1 ? 1.5 : 1;
            weightedSum += g * w;
            weightTotal += w;
          });
          const weightedAvgGap = weightedSum / weightTotal;
          const daysSinceLast = (now - new Date(lastOrder.order_date)) / 86400000;
          const trendDaysUntilNext = Math.round(weightedAvgGap - daysSinceLast);

          // 계절성 체크
          const currentQ = Math.ceil(currentMonth / 3);
          const orderYears = [...new Set(acctOrders.map(o => new Date(o.order_date).getFullYear()))];
          let skipSeasonal = false;
          if (orderYears.length >= 2) {
            const pastYears = orderYears.filter(y => y < currentYear);
            if (pastYears.length >= 2) {
              const qOrders = acctOrders.filter(o => {
                const d = new Date(o.order_date);
                return d.getFullYear() < currentYear && Math.ceil((d.getMonth() + 1) / 3) === currentQ;
              });
              if (qOrders.length === 0) skipSeasonal = true;
            }
          }

          if (!skipSeasonal) {
            if (trendDaysUntilNext <= 14 && trendDaysUntilNext > 0) {
              result.push({ type: 'reorder', source: 'trend', level: 'danger', account: a, msg: `🟡 [트렌드] 재구매 예상 D-${trendDaysUntilNext} (가중평균)` });
            } else if (trendDaysUntilNext <= 30 && trendDaysUntilNext > 14) {
              result.push({ type: 'reorder', source: 'trend', level: 'warning', account: a, msg: `🟡 [트렌드] 재구매 예상 D-${trendDaysUntilNext} (가중평균)` });
            } else if (trendDaysUntilNext <= 0 && trendDaysUntilNext > -30) {
              result.push({ type: 'reorder', source: 'trend', level: 'danger', account: a, msg: `🟡 [트렌드] 예상일 ${Math.abs(trendDaysUntilNext)}일 경과 (가중평균)` });
            }
          }
        }
      }
    });

    // Open 이슈 14일 초과
    // v3.17 Phase B4: recovery_plan_date 또는 due_date가 오늘 이후면 알람 일시 정지
    //   "회복 계획" 또는 "예정 처리일"이 있는 경우 그 일자까지 리스크 표시 안 함
    //   예정일이 도래하면 자동으로 다시 알람 표시
    const todayStr = today;
    activityLogs.filter(l => l.status !== 'Closed').forEach(l => {
      const d = daysSince(l.date);
      if (d > 14) {
        // v3.17 Phase B4: 회복 계획·예정 처리일 체크
        const recoveryFuture = l.recovery_plan_date && l.recovery_plan_date >= todayStr;
        const dueFuture = l.due_date && l.due_date >= todayStr;
        if (recoveryFuture || dueFuture) {
          // 알람 일시 정지 (모니터링 중)
          return;
        }
        const account = accounts.find(a => a.id === l.account_id);
        result.push({ type: 'overdue_issue', level: 'warning', account: account || { company_name: '?' }, msg: `Open 이슈 ${d}일 경과 (${l.issue_type})` });
      }
    });

    // ── 유형별 맞춤 알람 ──
    accounts.forEach(a => {
      const bt = a.business_type;
      if (!bt) return;
      const acctLogs = activityLogs.filter(l => l.account_id === a.id);
      const lastContact = daysSince(a.last_contact_date);
      const acctOrders = orders.filter(o => o.account_id === a.id && o.order_date);
      const lastOrderDate = acctOrders.length > 0 ? acctOrders.sort((x, y) => y.order_date.localeCompare(x.order_date))[0].order_date : null;
      const daysSinceOrder = lastOrderDate ? Math.floor((now - new Date(lastOrderDate)) / 86400000) : null;

      if (bt === 'OEM') {
        // QBR 분기 리뷰 알람: 분기 시작 후 20일 이내에 QBR 활동 없으면
        const currentQ = Math.ceil((now.getMonth() + 1) / 3);
        const qStart = new Date(now.getFullYear(), (currentQ - 1) * 3, 1);
        const daysSinceQStart = Math.floor((now - qStart) / 86400000);
        if (daysSinceQStart >= 20) {
          const qbrLog = acctLogs.find(l => {
            const d = new Date(l.date);
            return d >= qStart && (l.content || '').toLowerCase().includes('qbr');
          });
          if (!qbrLog) {
            result.push({ type: 'type_action', level: 'warning', account: a, msg: `[OEM] Q${currentQ} QBR 미실시` });
          }
        }
      } else if (bt === 'Single') {
        // 주문 후 사후관리 알람 (7/30/90일)
        if (daysSinceOrder !== null) {
          const hasFollowUp = (days) => acctLogs.some(l => {
            const d = new Date(l.date);
            const orderD = new Date(lastOrderDate);
            const diff = Math.floor((d - orderD) / 86400000);
            return diff >= (days - 5) && diff <= (days + 10);
          });
          if (daysSinceOrder >= 7 && daysSinceOrder < 30 && !hasFollowUp(7)) {
            result.push({ type: 'type_action', level: 'warning', account: a, msg: `[Single] 주문 후 7일 F-up 필요` });
          } else if (daysSinceOrder >= 30 && daysSinceOrder < 90 && !hasFollowUp(30)) {
            result.push({ type: 'type_action', level: 'warning', account: a, msg: `[Single] 주문 후 30일 F-up 필요` });
          } else if (daysSinceOrder >= 90 && !hasFollowUp(90)) {
            result.push({ type: 'type_action', level: 'info', account: a, msg: `[Single] 주문 후 90일 F-up 필요 (재구매 전환 검토)` });
          }
        }
      } else if (bt === 'Multiple') {
        // 주문패턴 분석 미실시 + 60일 이상 미접촉
        if (lastContact > 60) {
          result.push({ type: 'type_action', level: 'warning', account: a, msg: `[Multi] 미접촉 ${lastContact}일 — 리오더 제안 필요` });
        }
      } else if (bt === 'Private') {
        // 월간 판매 리포트 미수신 체크 (30일 이상 활동 없으면)
        if (lastContact > 30) {
          result.push({ type: 'type_action', level: 'info', account: a, msg: `[Private] 월간 판매리포트 확인 필요 (${lastContact}일 미접촉)` });
        }
      } else if (bt === '입찰') {
        // 입찰 후 피드백 미수집
        const bidLogs = acctLogs.filter(l => l.issue_type === '입찰');
        const lastBid = bidLogs.length > 0 ? bidLogs.sort((x, y) => (y.date || '').localeCompare(x.date || ''))[0] : null;
        if (lastBid && daysSince(lastBid.date) > 30) {
          const hasFeedback = acctLogs.some(l => new Date(l.date) > new Date(lastBid.date) && (l.content || '').includes('피드백'));
          if (!hasFeedback) {
            result.push({ type: 'type_action', level: 'info', account: a, msg: `[입찰] 입찰 후 피드백 미수집 (${daysSince(lastBid.date)}일)` });
          }
        }
      } else if (bt === '가격민감') {
        // 경쟁사 가격 모니터링 미실시 (90일 이상)
        const priceLog = acctLogs.find(l => (l.content || '').includes('경쟁사') || (l.content || '').includes('가격'));
        if (!priceLog || daysSince(priceLog.date) > 90) {
          result.push({ type: 'type_action', level: 'info', account: a, msg: `[가격민감] 경쟁사 가격 모니터링 필요` });
        }
      }

      // 체크리스트 미완료 알람 (30% 미만이면)
      const checklist = a.type_checklist || {};
      const guide = { OEM: 5, Private: 5, Multiple: 5, Single: 5, '입찰': 5, '가격민감': 5 };
      const totalItems = guide[bt] || 0;
      if (totalItems > 0) {
        const completed = Object.values(checklist).filter(Boolean).length;
        const pct = Math.round((completed / totalItems) * 100);
        if (pct < 30 && a.last_contact_date) {
          result.push({ type: 'checklist_low', level: 'info', account: a, msg: `[${bt}] 체크리스트 ${pct}% (${completed}/${totalItems})` });
        }
      }
    });

    return result;
  }, [accounts, contracts, orders, activityLogs, businessPlans, forecasts]);

  /* ── M5: Gap Reasons CRUD (v3.53) ── */
  const saveGapReason = useCallback(async (item) => {
    setGapReasons(prev => {
      const idx = prev.findIndex(x => x.id === item.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = item; return next; }
      return [...prev, item];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveGapReason(item); }
      catch (e) { console.error('gap_reason 저장 실패:', e); showToast('저장 실패', 'error'); }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeGapReason = useCallback(async (id) => {
    setGapReasons(prev => prev.filter(x => x.id !== id));
    if (FIREBASE_ENABLED) {
      try { await fbDeleteGapReason(id); }
      catch (e) { console.error('gap_reason 삭제 실패:', e); }
    }
  }, []);

  /* ── M7: CS Targets CRUD (v3.53) ── */
  const saveCSTarget = useCallback(async (item) => {
    setCSTargets(prev => {
      const idx = prev.findIndex(x => x.id === item.id);
      if (idx >= 0) { const next = [...prev]; next[idx] = item; return next; }
      return [...prev, item];
    });
    if (FIREBASE_ENABLED) {
      try { await fbSaveCSTarget(item); }
      catch (e) { console.error('cs_target 저장 실패:', e); showToast('저장 실패', 'error'); }
    }
    showToast('저장 완료', 'success');
  }, []);

  const removeCSTarget = useCallback(async (id) => {
    setCSTargets(prev => prev.filter(x => x.id !== id));
    if (FIREBASE_ENABLED) {
      try { await fbDeleteCSTarget(id); }
      catch (e) { console.error('cs_target 삭제 실패:', e); }
    }
  }, []);

  /* ── Snapshot 복원 ── */
  const restoreSnapshot = useCallback(async (snapshotId) => {
    const snap = await fetchSnapshot(snapshotId);
    const d = snap.data || {};

    // 로컬 상태 업데이트
    if (d.accounts) setAccounts(d.accounts);
    if (d.activityLogs) setActivityLogs(d.activityLogs);
    if (d.orders) setOrders(d.orders);
    if (d.sales) setSales(d.sales);
    if (d.contracts) setContracts(d.contracts);
    if (d.forecasts) setForecasts(d.forecasts);
    if (d.businessPlans) setBusinessPlans(d.businessPlans);

    // localStorage 백업
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      accounts: d.accounts || [],
      activityLogs: d.activityLogs || [],
      orders: d.orders || [],
      sales: d.sales || [],
      contracts: d.contracts || [],
      forecasts: d.forecasts || [],
      businessPlans: d.businessPlans || [],
    }));

    // Firestore 전체 교체
    if (FIREBASE_ENABLED) {
      try { await uploadAllData(d); }
      catch (e) { console.error('Firestore 복원 실패:', e); }
    }

    const cnt = d.accounts?.length || 0;
    showToast(`복원 완료: ${cnt}개사 (${snap.name})`, 'success');
  }, []);

  const value = {
    currentUser, isAdmin, login, logout,
    // v3.17 Phase D: 관리자 시점 변경
    viewAsRep, setViewAsRep,
    effectiveCurrentUser, effectiveIsAdmin,
    // v3.33: i18n (ko/en) — 중국 법인 영문 지원
    lang, setLang, t, te,
    accounts, filteredAccounts, visibleAccounts,
    activityLogs, openIssues,
    orders, sales, contracts, forecasts, businessPlans, teamTasks, teamActivities, teamProjects, pipelineCustomers, alarms, importAuditLogs,
    competitors, saveCompetitorItem, removeCompetitor,
    filters, setFilters,
    currentTab, setCurrentTab,
    editingAccount, setEditingAccount,
    editingAccountInitialTab, openAccountToTab,
    sidebarOpen, setSidebarOpen,
    saveAccount, removeAccount, mergeAccounts,
    saveLog, removeLog, getLogsForAccount,
    saveOrder, removeOrder, importOrders, getOrdersForAccount,
    saveSaleItem, removeSale, importSales, getSalesForAccount,
    saveContractItem, removeContract, getContractsForAccount,
    saveForecast, removeForecast, getForecastsForAccount,
    importBusinessPlans, clearBusinessPlans, getPlansForAccount,
    applyFuzzyMatches,
    saveTeamTask, removeTeamTask,
    saveTeamActivity, removeTeamActivity,
    saveTeamProject, removeTeamProject,
    saveImportAuditLog, removeImportAuditLog,
    gapReasons, saveGapReason, removeGapReason,
    csTargets, saveCSTarget, removeCSTarget,
    toast, showToast,
    fbStatus,
    teamMembers, saveTeamMembers,
    inactiveReps, saveInactiveReps,
    appSettings, saveAppSetting,
    restoreSnapshot,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

