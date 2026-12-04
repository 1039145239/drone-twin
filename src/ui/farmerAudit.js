function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatSubmitTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export async function fetchFarmerAuditList() {
  const res = await fetch('/api/admin/farmers', { cache: 'no-store', signal: AbortSignal.timeout(4500) });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function submitFarmerJudge({ userId, decision, actorRole }) {
  let reason = '';
  if (decision === 'rejected') {
    reason = prompt('请填写驳回该农户实名与挂账申请的原因：', '身份证号或所属村社信息核验未通过');
    if (reason === null) return null;
  }
  const res = await fetch('/api/admin/farmer/judge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, decision, reason, actorRole }),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || '审核失败');
  return data;
}

const CERT_BADGE = {
  approved: ['ok', '已实名 · 可挂账'],
  pending: ['warn', '待审核'],
  rejected: ['bad', '已驳回'],
  unverified: ['info', '未认证'],
};

export function renderFarmerAuditSection(data, { filter = 'all', title = '农户实名与挂账准入审核' } = {}) {
  const farmers = data?.farmers || [];
  const pendingList = farmers.filter((f) => f.certStatus === 'pending');
  const filtered = farmers.filter((f) => filter === 'all' || f.certStatus === filter);

  return `
    ${pendingList.length ? `
      <div class="a-card" style="border-color:rgba(255,176,32,0.55);margin-bottom:12px">
        <div class="panel-head">
          <h3 class="panel-title" style="color:#ffd27a">⏳ 待审农户实名与挂账队列 (${pendingList.length} 人)</h3>
          <span class="muted small">来源：微信小程序实名认证申报 · 通过后该农户即可下单并解锁「先干活后挂账」</span>
        </div>
        ${pendingList.map((f) => `
          <div class="alert-card warn" style="display:flex;align-items:center;justify-content:space-between;gap:12px">
            <div>
              <b>${escapeHtml(f.certRealName || f.name)}（账号 ${escapeHtml(f.name)}）· ${escapeHtml(f.maskedPhone)}</b>
              <span>村社：${escapeHtml(f.villageName)} · 证件号：${escapeHtml(f.certIdMasked || '—')} · 提交时间：${formatSubmitTime(f.certSubmittedAt)}</span>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0">
              <button class="ctrl small go" data-fjudge-pass="${escapeHtml(f.id)}">✓ 通过挂账资格</button>
              <button class="ctrl small danger" data-fjudge-rej="${escapeHtml(f.id)}">✗ 驳回</button>
            </div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <div class="a-card" style="margin-top:12px">
      <div class="panel-head">
        <h3 class="panel-title">${escapeHtml(title)} (${filtered.length}/${farmers.length})</h3>
        <div style="display:flex;gap:6px">
          ${[['all', '全部'], ['pending', '待审核'], ['approved', '已通过'], ['rejected', '已驳回'], ['unverified', '未认证']].map(([k, lbl]) => `
            <button class="cmd tiny ${filter === k ? 'pressed' : ''}" data-ffilter="${k}">${lbl}</button>
          `).join('')}
        </div>
      </div>
      <div style="overflow-x:auto">
        <table class="wb-table">
          <thead>
            <tr>
              <th>用户/账号</th><th>手机号</th><th>所属村社</th><th>申报实名 / 证件</th><th>状态</th><th>审核人/备注</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.length ? filtered.map((f) => {
              const [cls, txt] = CERT_BADGE[f.certStatus] || ['info', f.certStatus];
              return `<tr>
                <td><b>${escapeHtml(f.name)}</b><div class="muted" style="font-size:10px">${escapeHtml(f.id)}</div></td>
                <td>${escapeHtml(f.maskedPhone)}</td>
                <td>${escapeHtml(f.villageName)}</td>
                <td>${escapeHtml(f.certRealName || '—')}<div class="muted" style="font-size:10px">${escapeHtml(f.certIdMasked || '未提交证件')}</div></td>
                <td><span class="badge ${cls}">${txt}</span></td>
                <td>
                  ${escapeHtml(f.certReviewedBy || '—')}
                  ${f.certRejectReason ? `<div class="muted" style="font-size:10px;color:#ff8a96">${escapeHtml(f.certRejectReason)}</div>` : ''}
                </td>
                <td style="white-space:nowrap">
                  ${f.certStatus === 'pending' && f.certRealName && f.certIdMasked ? `
                    <button class="cmd tiny" data-fjudge-pass="${escapeHtml(f.id)}">通过</button>
                    <button class="cmd tiny warn" data-fjudge-rej="${escapeHtml(f.id)}">驳回</button>
                  ` : f.certStatus === 'approved' ? `
                    <button class="cmd tiny warn" data-fjudge-rej="${escapeHtml(f.id)}">撤销/驳回</button>
                  ` : f.certStatus === 'rejected' && f.certRealName && f.certIdMasked ? `
                    <button class="cmd tiny" data-fjudge-pass="${escapeHtml(f.id)}">复核通过</button>
                  ` : '<span class="muted small">待农户填报</span>'}
                </td>
              </tr>`;
            }).join('') : '<tr><td colspan="7" class="muted" style="text-align:center;padding:16px">暂无匹配农户账号</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

export function bindFarmerAuditEvents(container, { actorRole, onFilterChange, onJudged }) {
  if (!container) return;
  container.querySelectorAll('[data-ffilter]').forEach((btn) =>
    btn.addEventListener('click', () => onFilterChange?.(btn.dataset.ffilter))
  );
  container.querySelectorAll('[data-fjudge-pass], [data-fjudge-rej]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const userId = btn.dataset.fjudgePass || btn.dataset.fjudgeRej;
      const decision = btn.dataset.fjudgePass ? 'approved' : 'rejected';
      try {
        const res = await submitFarmerJudge({ userId, decision, actorRole });
        if (res) await onJudged?.(res);
      } catch (e) {
        alert(e.message || '审核失败');
      }
    })
  );
}
