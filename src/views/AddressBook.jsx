/**
 * AddressBook.jsx — v3.54: 통합 고객 주소록
 * accounts[].key_contacts[] 전체 집계 → 검색 · 그룹화 · Excel 다운로드
 */
import { useState, useMemo } from 'react';
import { useAccount } from '../context/AccountContext';

export default function AddressBook() {
  const { accounts, setEditingAccount, openAccountToTab, t } = useAccount();
  const [search, setSearch] = useState('');
  const [groupBy, setGroupBy] = useState('none');
  const [filterDM, setFilterDM] = useState(false);
  const [filterRep, setFilterRep] = useState('');

  /* ── 전체 연락처 목록 평탄화 ── */
  const allContacts = useMemo(() => {
    const result = [];
    (accounts || []).forEach(a => {
      const contacts = a.key_contacts || [];
      if (contacts.length === 0) return;
      contacts.forEach(c => {
        if (!c.name?.trim()) return;
        result.push({
          ...c,
          account_id: a.id,
          company_name: a.company_name,
          region: a.region || '',
          sales_rep: a.sales_rep || '',
          customer_category: a.customer_category || '',
          account: a,
        });
      });
    });
    return result;
  }, [accounts]);

  /* ── 유효 담당자 목록 ── */
  const repOptions = useMemo(() =>
    [...new Set(allContacts.map(c => c.sales_rep).filter(Boolean))].sort(),
    [allContacts]
  );

  /* ── 검색 + 필터 ── */
  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return allContacts.filter(c => {
      if (filterDM && !c.is_decision_maker) return false;
      if (filterRep && c.sales_rep !== filterRep) return false;
      if (!q) return true;
      return (
        c.company_name?.toLowerCase().includes(q) ||
        c.name?.toLowerCase().includes(q) ||
        c.title?.toLowerCase().includes(q) ||
        c.email?.toLowerCase().includes(q) ||
        c.phone?.toLowerCase().includes(q) ||
        c.region?.toLowerCase().includes(q)
      );
    });
  }, [allContacts, search, filterDM, filterRep]);

  /* ── 그룹화 ── */
  const grouped = useMemo(() => {
    if (groupBy === 'none') return [{ label: null, items: filtered }];
    const map = {};
    filtered.forEach(c => {
      const key = (groupBy === 'rep' ? c.sales_rep : c.region) || '미지정';
      if (!map[key]) map[key] = [];
      map[key].push(c);
    });
    return Object.entries(map)
      .sort((a, b) => b[1].length - a[1].length)
      .map(([label, items]) => ({ label, items }));
  }, [filtered, groupBy]);

  /* ── Excel 다운로드 ── */
  const handleExport = async () => {
    const XLSX = await import('xlsx');
    const rows = [
      ['고객사', '담당자명', '직책', '이메일', '전화번호', '지역', '영업담당', '고객유형', '결정권자'],
      ...filtered.map(c => [
        c.company_name, c.name, c.title || '', c.email || '', c.phone || '',
        c.region, c.sales_rep, c.customer_category, c.is_decision_maker ? 'Y' : '',
      ]),
    ];
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [
      { wch: 22 }, { wch: 12 }, { wch: 14 }, { wch: 28 }, { wch: 16 },
      { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 8 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, '주소록');
    const date = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `고객주소록_${date}.xlsx`);
  };

  const COLS = ['고객사', '담당자명', '직책', '이메일', '전화번호', '지역', '영업담당', 'DM'];

  return (
    <div style={{ maxWidth: 1100 }}>
      {/* 헤더 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>📒 고객 주소록</h2>
        <span style={{ fontSize: 12, color: 'var(--text3)' }}>총 {filtered.length}명 / {allContacts.length}명</span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="btn btn-ghost btn-sm" onClick={handleExport} style={{ fontSize: 12 }}>
            📥 Excel 다운로드
          </button>
        </div>
      </div>

      {/* 툴바 */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
        {/* 검색 */}
        <div style={{ position: 'relative', flex: '1 1 220px', minWidth: 180 }}>
          <span style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text3)', fontSize: 13 }}>🔍</span>
          <input
            type="text"
            placeholder="고객사 · 담당자 · 이메일 · 전화번호 검색"
            value={search}
            onChange={e => setSearch(e.target.value)}
            style={{
              width: '100%', padding: '7px 12px 7px 32px', borderRadius: 8,
              border: '1px solid var(--border)', background: 'var(--bg2)',
              color: 'var(--text)', fontSize: 13, boxSizing: 'border-box',
            }}
          />
        </div>

        {/* 그룹화 */}
        <select
          value={groupBy}
          onChange={e => setGroupBy(e.target.value)}
          style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg2)', color: 'var(--text)', fontSize: 12, fontFamily: 'inherit' }}
        >
          <option value="none">그룹 없음</option>
          <option value="rep">담당자별</option>
          <option value="region">지역별</option>
        </select>

        {/* 담당자 필터 */}
        <select
          value={filterRep}
          onChange={e => setFilterRep(e.target.value)}
          style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg2)', color: 'var(--text)', fontSize: 12, fontFamily: 'inherit' }}
        >
          <option value="">전체 담당자</option>
          {repOptions.map(r => <option key={r} value={r}>{r}</option>)}
        </select>

        {/* DM 필터 */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer', userSelect: 'none' }}>
          <input
            type="checkbox"
            checked={filterDM}
            onChange={e => setFilterDM(e.target.checked)}
            style={{ accentColor: 'var(--accent)', width: 14, height: 14 }}
          />
          결정권자만
        </label>
      </div>

      {/* 목록 */}
      {grouped.map(({ label, items }) => (
        <div key={label || 'all'} style={{ marginBottom: 24 }}>
          {label && (
            <div style={{
              fontSize: 12, fontWeight: 700, color: 'var(--text2)',
              marginBottom: 8, padding: '4px 10px',
              background: 'var(--bg3)', borderRadius: 6, display: 'inline-block',
            }}>
              {label} ({items.length}명)
            </div>
          )}

          <div style={{ background: 'var(--bg2)', borderRadius: 10, border: '1px solid var(--border)', overflow: 'hidden' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ background: 'var(--bg3)' }}>
                  {COLS.map(h => (
                    <th key={h} style={{
                      padding: '9px 12px', textAlign: 'left', fontSize: 11,
                      fontWeight: 600, color: 'var(--text3)', borderBottom: '1px solid var(--border)',
                      whiteSpace: 'nowrap',
                    }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((c, i) => (
                  <tr
                    key={`${c.account_id}-${i}`}
                    onClick={() => openAccountToTab(c.account, 'basic')}
                    style={{ cursor: 'pointer', borderBottom: '1px solid var(--border)' }}
                    onMouseEnter={e => e.currentTarget.style.background = 'var(--bg3)'}
                    onMouseLeave={e => e.currentTarget.style.background = ''}
                  >
                    <td style={{ padding: '9px 12px', fontWeight: 600, color: 'var(--text)' }}>
                      {c.company_name}
                    </td>
                    <td style={{ padding: '9px 12px', color: 'var(--text)' }}>
                      {c.name}
                    </td>
                    <td style={{ padding: '9px 12px', color: 'var(--text2)', fontSize: 12 }}>
                      {c.title || '—'}
                    </td>
                    <td style={{ padding: '9px 12px' }}>
                      {c.email ? (
                        <a
                          href={`mailto:${c.email}`}
                          onClick={e => e.stopPropagation()}
                          style={{ color: 'var(--accent)', textDecoration: 'none', fontSize: 12 }}
                        >
                          {c.email}
                        </a>
                      ) : <span style={{ color: 'var(--text3)' }}>—</span>}
                    </td>
                    <td style={{ padding: '9px 12px', color: 'var(--text2)', fontSize: 12 }}>
                      {c.phone || '—'}
                    </td>
                    <td style={{ padding: '9px 12px', color: 'var(--text2)', fontSize: 12 }}>
                      {c.region || '—'}
                    </td>
                    <td style={{ padding: '9px 12px', color: 'var(--text3)', fontSize: 12 }}>
                      {c.sales_rep || '—'}
                    </td>
                    <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                      {c.is_decision_maker && (
                        <span style={{
                          fontSize: 10, fontWeight: 700, padding: '2px 6px',
                          borderRadius: 10, background: 'rgba(46,125,50,.12)',
                          color: 'var(--accent)', border: '1px solid var(--accent)',
                        }}>DM</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      {filtered.length === 0 && (
        <div style={{ textAlign: 'center', padding: '60px 20px', color: 'var(--text3)', fontSize: 14 }}>
          {allContacts.length === 0
            ? '등록된 연락처가 없습니다. 고객 카드의 기본정보 탭에서 Key Contact를 추가하세요.'
            : '검색 결과가 없습니다.'}
        </div>
      )}
    </div>
  );
}
