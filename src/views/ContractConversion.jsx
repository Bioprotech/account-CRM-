/**
 * ContractConversion.jsx — v3.55: 계약 전환 고객 현황
 *
 * 전환 기준:
 *   A. 올해 계약서 보유 — price_contracts에 contract_start가 올해인 항목 존재
 *   B. 올해 연간 FCST 제시 — forecasts에 year === CURRENT_YEAR 항목 존재
 */
import { useMemo, useState } from 'react';
import { useAccount } from '../context/AccountContext';
import { filterValidOrders } from '../lib/aggregation';

const CURRENT_YEAR = new Date().getFullYear();
const CURRENT_MONTH = new Date().getMonth() + 1;

function fmtKRW(n) {
  if (!n) return '0';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 100000000) return sign + (abs / 100000000).toFixed(1) + '억';
  if (abs >= 10000) return sign + Math.round(abs / 10000).toLocaleString() + '만';
  return sign + n.toLocaleString();
}

function pctColor(p) {
  if (p === null) return 'var(--text3)';
  if (p >= 100) return '#22c55e';
  if (p >= 70) return '#f59e0b';
  return '#ef4444';
}

function KpiTile({ label, value, sub, color }) {
  return (
    <div className="card" style={{ flex: '1 1 160px', minWidth: 140, padding: '14px 16px' }}>
      <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color: color || 'var(--text)' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

export default function ContractConversion() {
  const {
    accounts, contracts, forecasts, orders: ordersAll, businessPlans,
    openAccountToTab, t,
  } = useAccount();

  const orders = useMemo(() => filterValidOrders(ordersAll), [ordersAll]);

  const [filterRep, setFilterRep] = useState('');
  const [filterType, setFilterType] = useState('all'); // all | contract | fcst | both
  const [sortKey, setSortKey] = useState('ytd_actual');
  const [sortDir, setSortDir] = useState('desc');

  /* ── 전환 고객 계산 ── */
  const conversionData = useMemo(() => {
    return accounts.map(a => {
      // 조건 A: 올해 계약서
      const acctContracts = contracts.filter(c =>
        c.account_id === a.id &&
        c.contract_start?.startsWith(String(CURRENT_YEAR))
      );
      const hasContract = acctContracts.length > 0;

      // 조건 B: 올해 FCST
      const acctFcsts = forecasts.filter(f =>
        f.account_id === a.id && f.year === CURRENT_YEAR
      );
      const hasFcst = acctFcsts.length > 0;

      if (!hasContract && !hasFcst) return null;

      // 연간 목표 (사업계획 customer 타입)
      const plans = businessPlans.filter(p =>
        p.year === CURRENT_YEAR &&
        (p.type === 'customer' || !p.type) &&
        (p.account_id === a.id || (p.customer_name || '').toLowerCase().trim() === (a.company_name || '').toLowerCase().trim())
      );
      const annualTarget = plans.reduce((s, p) => s + (p.annual_target || 0), 0);

      // YTD 실적 (filterValidOrders 적용)
      const ytdActual = orders
        .filter(o =>
          o.order_date?.startsWith(String(CURRENT_YEAR)) &&
          (o.account_id === a.id ||
            (o.customer_name || '').toLowerCase().trim() === (a.company_name || '').toLowerCase().trim())
        )
        .reduce((s, o) => s + (o.order_amount || 0), 0);

      const achieveRate = annualTarget > 0
        ? Math.round((ytdActual / annualTarget) * 100)
        : null;

      // 전환 유형
      const convType = hasContract && hasFcst ? 'both'
        : hasContract ? 'contract'
        : 'fcst';

      // 계약 품목 목록
      const products = [
        ...new Set([
          ...acctContracts.map(c => c.product_category).filter(Boolean),
          ...acctFcsts.map(f => f.product_category).filter(Boolean),
        ]),
      ].join(', ') || '-';

      // 연간 FCST 합계
      const fcstTotal = acctFcsts.reduce((s, f) => s + (Number(f.forecast_amount) || 0), 0);

      // 계약 수량/금액 합계
      const contractQtySum = acctContracts.reduce((s, c) => s + (Number(c.contract_qty) || 0), 0);

      return {
        account: a,
        id: a.id,
        company_name: a.company_name,
        sales_rep: a.sales_rep || '',
        region: a.region || '',
        convType,
        hasContract,
        hasFcst,
        products,
        annualTarget,
        ytdActual,
        achieveRate,
        fcstTotal,
        contractQtySum,
        contractCount: acctContracts.length,
        fcstCount: acctFcsts.length,
      };
    }).filter(Boolean);
  }, [accounts, contracts, forecasts, orders, businessPlans]);

  /* ── 필터 ── */
  const repOptions = useMemo(() =>
    [...new Set(conversionData.map(d => d.sales_rep).filter(Boolean))].sort(),
    [conversionData]
  );

  const filtered = useMemo(() => {
    let r = conversionData;
    if (filterRep) r = r.filter(d => d.sales_rep === filterRep);
    if (filterType !== 'all') r = r.filter(d => d.convType === filterType);
    return r;
  }, [conversionData, filterRep, filterType]);

  /* ── 정렬 ── */
  const sorted = useMemo(() => {
    return [...filtered].sort((a, b) => {
      let va = a[sortKey] ?? -Infinity;
      let vb = b[sortKey] ?? -Infinity;
      if (typeof va === 'string') va = va.toLowerCase();
      if (typeof vb === 'string') vb = vb.toLowerCase();
      return sortDir === 'asc' ? (va > vb ? 1 : -1) : (va < vb ? 1 : -1);
    });
  }, [filtered, sortKey, sortDir]);

  const toggleSort = (key) => {
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortKey(key); setSortDir('desc'); }
  };

  /* ── KPI ── */
  const totalConverted = conversionData.length;
  const conversionRate = accounts.length > 0
    ? Math.round((totalConverted / accounts.length) * 100) : 0;
  const totalYtd = conversionData.reduce((s, d) => s + d.ytdActual, 0);
  const totalTarget = conversionData.reduce((s, d) => s + d.annualTarget, 0);
  const totalAchieve = totalTarget > 0 ? Math.round((totalYtd / totalTarget) * 100) : null;
  const contractOnly = conversionData.filter(d => d.convType === 'contract').length;
  const fcstOnly = conversionData.filter(d => d.convType === 'fcst').length;
  const both = conversionData.filter(d => d.convType === 'both').length;

  /* ── Excel 다운로드 ── */
  const handleExport = async () => {
    const XLSX = await import('xlsx');
    const rows = [
      ['고객사', '담당자', '지역', '전환유형', '품목', '연간목표', 'YTD실적', '달성률(%)', '연간FCST합계', '계약건수', 'FCST건수'],
      ...sorted.map(d => [
        d.company_name, d.sales_rep, d.region,
        d.convType === 'both' ? '계약+FCST' : d.convType === 'contract' ? '계약서' : 'FCST',
        d.products, d.annualTarget, d.ytdActual,
        d.achieveRate !== null ? d.achieveRate : '',
        d.fcstTotal, d.contractCount, d.fcstCount,
      ]),
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [
      { wch: 22 }, { wch: 10 }, { wch: 12 }, { wch: 10 }, { wch: 20 },
      { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 12 }, { wch: 7 }, { wch: 7 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, '계약전환');
    XLSX.writeFile(wb, `계약전환고객_${CURRENT_YEAR}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const TYPE_LABEL = { all: '전체', contract: '계약서', fcst: 'FCST', both: '계약+FCST' };
  const TYPE_COLOR = { contract: '#3b82f6', fcst: '#f59e0b', both: '#22c55e' };

  const TH = ({ label, sortable, sk }) => (
    <th
      onClick={sortable ? () => toggleSort(sk) : undefined}
      style={{
        padding: '8px 10px', textAlign: 'left', fontSize: 11,
        fontWeight: 600, color: 'var(--text3)', borderBottom: '1px solid var(--border)',
        whiteSpace: 'nowrap', cursor: sortable ? 'pointer' : 'default',
        userSelect: 'none',
        background: sortKey === sk ? 'var(--bg3)' : 'var(--bg2)',
      }}
    >
      {label}{sortable && (sortKey === sk ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ' ↕')}
    </th>
  );

  return (
    <div style={{ maxWidth: 1100 }}>
      {/* 헤더 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>🤝 계약 전환 고객 현황</h2>
        <span style={{ fontSize: 12, color: 'var(--text3)' }}>{CURRENT_YEAR}년 기준</span>
        <button className="btn btn-ghost btn-sm" onClick={handleExport} style={{ marginLeft: 'auto', fontSize: 12 }}>
          📥 Excel 다운로드
        </button>
      </div>

      {/* KPI */}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
        <KpiTile
          label="전환 고객 수"
          value={`${totalConverted}사`}
          sub={`전체 ${accounts.length}사 중 ${conversionRate}%`}
          color="var(--accent)"
        />
        <KpiTile
          label="YTD 수주 합계"
          value={fmtKRW(totalYtd)}
          sub={totalTarget > 0 ? `목표 ${fmtKRW(totalTarget)} · ${totalAchieve}%` : '사업계획 미등록'}
          color={pctColor(totalAchieve)}
        />
        <KpiTile label="계약서 보유" value={`${contractOnly + both}사`} sub={`계약만 ${contractOnly}사 · 계약+FCST ${both}사`} />
        <KpiTile label="FCST 제시" value={`${fcstOnly + both}사`} sub={`FCST만 ${fcstOnly}사 · 계약+FCST ${both}사`} />
      </div>

      {/* 툴바 */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        {['all', 'contract', 'fcst', 'both'].map(type => (
          <button
            key={type}
            onClick={() => setFilterType(type)}
            style={{
              padding: '5px 12px', borderRadius: 20, fontSize: 12, cursor: 'pointer',
              border: `1.5px solid ${filterType === type ? (TYPE_COLOR[type] || 'var(--accent)') : 'var(--border)'}`,
              background: filterType === type ? `${TYPE_COLOR[type] || 'var(--accent)'}18` : 'var(--bg2)',
              color: filterType === type ? (TYPE_COLOR[type] || 'var(--accent)') : 'var(--text2)',
              fontWeight: filterType === type ? 700 : 400,
              fontFamily: 'inherit',
            }}
          >
            {TYPE_LABEL[type]} {type !== 'all' && `(${conversionData.filter(d => d.convType === type).length})`}
          </button>
        ))}
        <select
          value={filterRep}
          onChange={e => setFilterRep(e.target.value)}
          style={{ marginLeft: 8, padding: '5px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg2)', color: 'var(--text)', fontSize: 12, fontFamily: 'inherit' }}
        >
          <option value="">전체 담당자</option>
          {repOptions.map(r => <option key={r} value={r}>{r}</option>)}
        </select>
        <span style={{ fontSize: 12, color: 'var(--text3)', marginLeft: 4 }}>
          {sorted.length}사 표시
        </span>
      </div>

      {/* 테이블 */}
      {sorted.length > 0 ? (
        <div style={{ background: 'var(--bg2)', borderRadius: 10, border: '1px solid var(--border)', overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  <TH label="고객사" sortable sk="company_name" />
                  <TH label="담당자" sortable sk="sales_rep" />
                  <TH label="지역" />
                  <TH label="전환유형" />
                  <TH label="품목" />
                  <TH label="연간목표" sortable sk="annualTarget" />
                  <TH label="YTD 실적" sortable sk="ytdActual" />
                  <TH label="달성률" sortable sk="achieveRate" />
                  <TH label="연간FCST" sortable sk="fcstTotal" />
                </tr>
              </thead>
              <tbody>
                {sorted.map(d => (
                  <tr
                    key={d.id}
                    onClick={() => openAccountToTab(d.account, 'gap')}
                    style={{ cursor: 'pointer', borderBottom: '1px solid var(--border)' }}
                    onMouseEnter={e => e.currentTarget.style.background = 'var(--bg3)'}
                    onMouseLeave={e => e.currentTarget.style.background = ''}
                  >
                    <td style={{ padding: '8px 10px', fontWeight: 600, color: 'var(--text)' }}>
                      {d.company_name}
                    </td>
                    <td style={{ padding: '8px 10px', color: 'var(--text2)' }}>
                      {d.sales_rep || '—'}
                    </td>
                    <td style={{ padding: '8px 10px', color: 'var(--text3)', fontSize: 11 }}>
                      {d.region || '—'}
                    </td>
                    <td style={{ padding: '8px 10px' }}>
                      <span style={{
                        padding: '2px 7px', borderRadius: 10, fontSize: 10, fontWeight: 700,
                        background: `${TYPE_COLOR[d.convType]}22`,
                        color: TYPE_COLOR[d.convType],
                        border: `1px solid ${TYPE_COLOR[d.convType]}`,
                      }}>
                        {d.convType === 'both' ? '계약+FCST' : d.convType === 'contract' ? '계약서' : 'FCST'}
                      </span>
                    </td>
                    <td style={{ padding: '8px 10px', color: 'var(--text2)', fontSize: 11, maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {d.products}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'right', color: 'var(--text2)' }}>
                      {d.annualTarget > 0 ? fmtKRW(d.annualTarget) : <span style={{ color: 'var(--text3)' }}>미등록</span>}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 600, color: d.ytdActual > 0 ? 'var(--text)' : 'var(--text3)' }}>
                      {fmtKRW(d.ytdActual)}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, color: pctColor(d.achieveRate) }}>
                      {d.achieveRate !== null ? `${d.achieveRate}%` : '—'}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'right', color: 'var(--text2)' }}>
                      {d.fcstTotal > 0 ? fmtKRW(d.fcstTotal) : <span style={{ color: 'var(--text3)' }}>—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
              {/* 합계 행 */}
              <tfoot>
                <tr style={{ background: 'var(--bg3)', borderTop: '2px solid var(--border)' }}>
                  <td colSpan={5} style={{ padding: '8px 10px', fontSize: 11, fontWeight: 700, color: 'var(--text2)' }}>
                    합계 ({sorted.length}사)
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700 }}>
                    {fmtKRW(sorted.reduce((s, d) => s + d.annualTarget, 0))}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, color: 'var(--accent)' }}>
                    {fmtKRW(sorted.reduce((s, d) => s + d.ytdActual, 0))}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, color: pctColor(totalAchieve) }}>
                    {(() => {
                      const t = sorted.reduce((s, d) => s + d.annualTarget, 0);
                      const a = sorted.reduce((s, d) => s + d.ytdActual, 0);
                      return t > 0 ? `${Math.round((a / t) * 100)}%` : '—';
                    })()}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700 }}>
                    {fmtKRW(sorted.reduce((s, d) => s + d.fcstTotal, 0))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : (
        <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text3)', fontSize: 14 }}>
          {conversionData.length === 0
            ? `올해(${CURRENT_YEAR}) 계약서 또는 연간 FCST가 등록된 고객이 없습니다.`
            : '필터 조건에 맞는 고객이 없습니다.'}
        </div>
      )}

      {/* 기준 안내 */}
      <div style={{ marginTop: 16, padding: '10px 14px', borderRadius: 8, background: 'var(--bg2)', border: '1px solid var(--border)', fontSize: 11, color: 'var(--text3)', lineHeight: 1.7 }}>
        <strong style={{ color: 'var(--text2)' }}>전환 기준</strong><br />
        🔵 계약서: price_contracts에 올해({CURRENT_YEAR}) contract_start가 있는 고객<br />
        🟡 FCST: {CURRENT_YEAR}년 월별 FCST를 1건 이상 등록한 고객<br />
        🟢 계약+FCST: 두 조건 모두 충족<br />
        YTD 실적은 ProMES Import 수주(filterValidOrders) 기준입니다.
      </div>
    </div>
  );
}
