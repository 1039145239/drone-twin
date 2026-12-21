import React from 'react';
import { showAlert, showPrompt } from '../utils/dialog';
import type { FarmerListResponse } from '../../types/twin';

const CERT_BADGE: Record<string, [string, string]> = {
  approved: ['ok', '已实名 · 可挂账'],
  pending: ['warn', '待审核'],
  rejected: ['bad', '已驳回'],
  unverified: ['info', '未认证'],
};

function formatSubmitTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

interface FarmerAuditSectionProps {
  data: FarmerListResponse | null;
  filter: string;
  actorRole: 'A' | 'B';
  title?: string;
  fillHeight?: boolean;
  onFilterChange: (nextFilter: string) => void;
  onJudged: () => Promise<void> | void;
}

export function FarmerAuditSection({
  data,
  filter,
  actorRole,
  title = '农户实名与挂账准入审核',
  fillHeight = false,
  onFilterChange,
  onJudged,
}: FarmerAuditSectionProps) {
  const farmers = data?.farmers || [];
  const pendingList = farmers.filter((f) => f.certStatus === 'pending');
  const filtered = farmers.filter((f) => filter === 'all' || f.certStatus === filter);

  async function judgeFarmer(userId: string, decision: 'approved' | 'rejected') {
    let reason = '';
    if (decision === 'rejected') {
      const promptRes = await showPrompt('请填写驳回该农户实名与挂账申请的原因：', {
        title: '驳回农户实名申请',
        defaultValue: '身份证号或所属村社信息核验未通过',
        tone: 'warn',
        confirmText: '确认驳回',
      });
      if (promptRes === null) return;
      reason = promptRes;
    }
    try {
      const res = await fetch('/api/admin/farmer/judge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, decision, reason, actorRole }),
      });
      const result = (await res.json()) as { error?: string };
      if (!res.ok || result.error) throw new Error(result.error || '审核失败');
      await onJudged();
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : '审核失败', { title: '审核操作失败', tone: 'bad' });
    }
  }

  return (
    <>
      {pendingList.length > 0 && (
        <div
          className="dv-box dv-box-compact"
          style={{ borderColor: 'rgba(245, 158, 11, 0.52)', marginBottom: fillHeight ? 0 : 10, flexShrink: 0 }}
        >
          <div className="dv-box-head">
            <h3 className="dv-box-title" style={{ color: '#fde68a' }}>
              ⏳ 待审农户实名与挂账队列 ({pendingList.length} 人)
            </h3>
            <span className="dv-box-meta">实名与用途同源校验 · 违规不进波次 · 合规后授信</span>
          </div>
          <div style={{ maxHeight: fillHeight ? 132 : undefined, overflowY: fillHeight ? 'auto' : undefined }}>
            {pendingList.map((f) => (
              <div
                key={f.id}
                className="alert-card warn"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}
              >
                <div>
                  <b>
                    {f.certRealName || f.name}（账号 {f.name}）· {f.maskedPhone}
                  </b>
                  <span>
                    村社：{f.villageName} · 证件号：{f.certIdMasked || '—'} · 提交时间：{formatSubmitTime(f.certSubmittedAt)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <button type="button" className="ctrl small go" disabled={!!f.purposeBlock} onClick={() => void judgeFarmer(f.id, 'approved')}>
                    ✓ 通过挂账资格
                  </button>
                  <button type="button" className="ctrl small danger" onClick={() => void judgeFarmer(f.id, 'rejected')}>
                    ✗ 驳回
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div
        className="dv-box"
        style={
          fillHeight
            ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', marginTop: 0 }
            : { marginTop: 10 }
        }
      >
        <div className="dv-box-head">
          <h3 className="dv-box-title">
            {title} ({filtered.length}/{farmers.length})
          </h3>
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
            {[
              ['all', '全部'],
              ['pending', '待审核'],
              ['approved', '已通过'],
              ['rejected', '已驳回'],
              ['unverified', '未认证'],
            ].map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`cmd tiny ${filter === k ? 'pressed' : ''}`}
                onClick={() => onFilterChange(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
        <div
          style={
            fillHeight
              ? { flex: 1, minHeight: 0, overflow: 'auto' }
              : { overflowX: 'auto' }
          }
        >
          <table className={`wb-table${fillHeight ? ' wb-table-compact' : ''}`}>
            <thead>
              <tr>
                <th>编号 / 农户姓名</th>
                <th>手机号</th>
                <th>所属村社</th>
                <th>申报实名 / 证件</th>
                <th>用途白名单</th><th>授信额度</th><th>审核状态</th>
                <th>审核人/备注</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length ? (
                filtered.map((f) => {
                  const [cls, txt] = CERT_BADGE[f.certStatus] || ['info', f.certStatus];
                  return (
                    <tr key={f.id}>
                      <td>
                        <b>{f.name}</b>
                        <div className="muted" style={{ fontSize: 10 }}>
                          {f.id}
                        </div>
                      </td>
                      <td>{f.maskedPhone}</td>
                      <td>{f.villageName}</td>
                      <td>
                        {f.certRealName || '—'}
                        <div className="muted" style={{ fontSize: 10 }}>
                          {f.certIdMasked || '未提交证件'}
                        </div>
                      </td>
                      <td>
                        <span title={f.purposeBlock || f.demoPurpose || ''} className={f.purposeBlock || f.demoPurpose ? 'badge bad' : 'badge ok'}>{f.purposeBlock || f.demoPurpose ? '用途拦截' : '无拦截'}</span>
                      </td><td>¥{f.creditLimit??0}</td><td>
                        <span className={f.purposeBlock?'badge bad':'badge '+cls}>{f.purposeBlock?'用途拦截':f.certStatus==='approved'?'合规通过':txt}</span>
                      </td>
                      <td>
                        {f.certReviewedBy || '—'}
                        {f.certRejectReason && (
                          <div className="muted" style={{ fontSize: 10, color: '#ff8a96' }}>
                            {f.certRejectReason}
                          </div>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {f.certStatus === 'pending' && f.certRealName && f.certIdMasked ? (
                          <>
                            <button type="button" className="cmd tiny" disabled={!!f.purposeBlock} onClick={() => void judgeFarmer(f.id, 'approved')}>
                              通过
                            </button>{' '}
                            <button type="button" className="cmd tiny warn" onClick={() => void judgeFarmer(f.id, 'rejected')}>
                              驳回
                            </button>
                          </>
                        ) : f.certStatus === 'approved' ? (
                          <button type="button" className="cmd tiny warn" onClick={() => void judgeFarmer(f.id, 'rejected')}>
                            撤销/驳回
                          </button>
                        ) : f.certStatus === 'rejected' && f.certRealName && f.certIdMasked ? (
                          <button type="button" className="cmd tiny" disabled={!!f.purposeBlock} onClick={() => void judgeFarmer(f.id, 'approved')}>
                            复核通过
                          </button>
                        ) : (
                          <span className="muted small">待农户填报</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 16 }}>
                    暂无匹配农户账号
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
