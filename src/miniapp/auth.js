// 小程序认证、演示账号、我的地块 CRUD、实名申报与个人资料弹窗
import {
  state,
  $,
  $$,
  escHtml,
  toast,
  showModal,
  api,
  hooks,
  setSession,
  clearSession,
  requireLogin,
} from './state.js';

export function renderMineProfile() {
  const u = state.user;
  const avatarEl = $('#mineAvatar');
  const nameEl = $('#farmerNameText');
  const metaEl = $('#farmerMetaText');
  const badgeEl = $('#certBadge');
  const certLblEl = $('#certStatusLabel');
  const plotCntEl = $('#plotCountLabel');
  const logoutGroup = $('#logoutGroup');
  if (!u) {
    avatarEl.textContent = '登';
    nameEl.textContent = '未登录（点击登录）';
    metaEl.textContent = '登录后管理订单、地块与实名挂账';
    badgeEl.textContent = '未登录';
    badgeEl.className = 'cert-tag';
    certLblEl.textContent = '请先登录 ›';
    plotCntEl.textContent = '0 块常用地 ›';
    logoutGroup.style.display = 'none';
    return;
  }
  avatarEl.textContent = (u.name || '农').slice(0, 1);
  nameEl.textContent = `${u.name}（${u.role === 'pilot' ? '飞手' : u.role === 'both' ? '农户/飞手' : '农户'}）`;
  metaEl.textContent = `${u.maskedPhone} · ${u.villageName}`;
  const certMap = {
    approved: ['✓ 已实名认证', 'ok', '已认证（可挂账） ›'],
    pending: ['⏳ 实名审核中', 'pending', 'A/D 岗审核中 ›'],
    rejected: ['✗ 认证被驳回', 'rejected', '被驳回 · 重新申报 ›'],
    unverified: ['去实名认证', '', '未认证 · 去申报 ›'],
  };
  const [bTxt, bCls, lblTxt] = certMap[u.certStatus] || certMap.unverified;
  badgeEl.textContent = bTxt;
  badgeEl.className = 'cert-tag' + (bCls ? ' ' + bCls : '');
  certLblEl.textContent = lblTxt;
  plotCntEl.textContent = `${state.plots.length} 块常用地 ›`;
  logoutGroup.style.display = 'block';
}

export function syncCreditCapability() {
  const credit = state.credit;
  const canCredit = credit ? Boolean(credit.canCredit) : !!state.user?.canCredit;
  const creditPill = $('#payPills .choice-pill[data-val="credit"]');
  const hintEl = $('#creditHint');
  if (creditPill) {
    creditPill.classList.toggle('disabled', !canCredit);
    creditPill.textContent = canCredit
      ? `先用后付（可用 ¥${Number(credit?.availableCredit ?? state.user?.availableCredit ?? 2000).toFixed(0)}）`
      : '暂未开通先用后付';
    if (!canCredit && state.form.payMode === 'credit') {
      state.form.payMode = 'wechat';
      $$('#payPills .choice-pill').forEach((x) => x.classList.toggle('active', x.dataset.val === 'wechat'));
    }
  }
  if (hintEl) {
    if (!state.user) {
      hintEl.style.display = 'none';
    } else if (canCredit) {
      hintEl.style.display = 'block';
      hintEl.style.color = '#16794c';
      hintEl.textContent = `个人可用赊账额度：¥${Number(credit?.availableCredit ?? 2000).toFixed(2)} / ¥${Number(credit?.creditLimit ?? 2000).toFixed(0)}（作业完成后生成待付款账单）`;
    } else {
      hintEl.style.display = 'block';
      hintEl.style.color = '#b91c1c';
      hintEl.textContent =
        credit?.creditDenyReason ||
        (state.user.certStatus === 'pending'
          ? '提示：您的实名认证正在审核中，暂未开通先用后付'
          : '暂未开通先用后付：需完成实名认证审核且无逾期账单');
    }
  }
}

function fmtBillDue(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function renderCreditSection() {
  const card = $('#mineCreditCard');
  if (!card) return;
  if (!state.user || !state.credit) {
    card.style.display = 'none';
    return;
  }
  const c = state.credit;
  card.style.display = 'block';
  const pill = $('#creditStatusPill');
  const statusMap = {
    active: ['授信正常 · 可先用后付', '#e3f5eb', '#16794c'],
    frozen: ['已逾期 · 权限已关闭', '#fdeaea', '#c53030'],
    revoked: ['长期拖欠 · 授信已取消', '#fdeaea', '#991b1b'],
    unverified: ['暂未开通先用后付', '#f1f5f9', '#64748b'],
  };
  const [stTxt, bg, fg] = statusMap[c.creditStatus] || statusMap.unverified;
  if (pill) {
    pill.textContent = stTxt;
    pill.style.background = bg;
    pill.style.color = fg;
  }
  const availEl = $('#creditAvailTxt');
  const usedEl = $('#creditUsedTxt');
  const limitEl = $('#creditLimitTxt');
  if (availEl) availEl.textContent = c.canCredit ? `¥${Number(c.availableCredit || 0).toFixed(0)}` : '¥0';
  if (usedEl) usedEl.textContent = `¥${Number(c.usedCredit || 0).toFixed(0)}`;
  if (limitEl) limitEl.textContent = `¥${Number(c.creditLimit || 2000).toFixed(0)}`;

  const noticeBox = $('#creditNoticeList');
  if (noticeBox) {
    noticeBox.innerHTML = (c.notifications || [])
      .map(
        (n) => `
      <div style="margin-top:6px;padding:8px 10px;border-radius:10px;font-size:11.5px;line-height:1.45;background:${n.level === 'bad' ? '#fef2f2' : '#fffbeb'};border:1px solid ${n.level === 'bad' ? '#fecaca' : '#fde68a'};color:${n.level === 'bad' ? '#991b1b' : '#92400e'}">
        <b style="display:block">${escHtml(n.title)}</b>
        <span>${escHtml(n.detail)}</span>
      </div>`
      )
      .join('');
  }

  const billBox = $('#creditBillList');
  const unpaidBills = (c.bills || []).filter((b) => b.status !== 'paid');
  if (billBox) {
    billBox.innerHTML = unpaidBills.length
      ? `
        <div style="font-size:12px;font-weight:700;color:var(--pine);margin:8px 0 6px">待付款账单 (${unpaidBills.length} 笔)</div>
        ${unpaidBills
          .map(
            (b) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;margin-bottom:6px;border-radius:10px;background:${b.status === 'overdue' ? '#fef2f2' : '#f8fafc'};border:1px solid ${b.status === 'overdue' ? '#fca5a5' : 'var(--line)'}">
            <div style="min-width:0;flex:1">
              <div style="font-size:12.5px;font-weight:700;color:#0f172a">
                #${escHtml(b.orderId)} · ¥${Number(b.amount).toFixed(2)}
                <span style="font-size:10px;padding:1px 6px;border-radius:99px;margin-left:4px;background:${b.status === 'overdue' ? '#fee2e2' : b.dueSoon ? '#fef3c7' : '#e0f2fe'};color:${b.status === 'overdue' ? '#b91c1c' : b.dueSoon ? '#b45309' : '#0369a1'}">
                  ${b.status === 'overdue' ? `已逾期 ${b.overdueDays} 天` : b.dueSoon ? '即将到期' : '待付款'}
                </span>
              </div>
              <div style="font-size:11px;color:var(--muted);margin-top:2px">${escHtml(b.routeLabel)} · 最晚付款 ${fmtBillDue(b.dueAt)}</div>
            </div>
            <button type="button" class="btn-sm amber" onclick="settleOne('${escHtml(b.orderId)}')">补款</button>
          </div>`
          )
          .join('')}`
      : Number(c.usedCredit || 0) > 0
      ? `<div style="font-size:11.5px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:6px 8px;margin-top:6px">✓ 暂无已完工待付账单（另有 ¥${Number(c.usedCredit).toFixed(0)} 履约中挂账占用额度，完工后出账）</div>`
      : '<div style="font-size:11.5px;color:var(--muted);padding-top:4px">✓ 当前无待付款账单，信用记录良好</div>';
  }
}

export async function loadFarmerProfit(period = state.profitPeriod || '7d') {
  const card = $('#mineProfitCard');
  const body = $('#profitSummaryBody');
  if (!card || !body) return;
  if (!state.token || !state.user) {
    card.style.display = 'none';
    return;
  }
  state.profitPeriod = period;
  card.style.display = 'block';
  $$('#profitPeriodBtns .f-chip').forEach((b) => b.classList.toggle('active', b.dataset.p === period));
  try {
    const r = await api(`/api/miniapp/profit?period=${encodeURIComponent(period)}`);
    const p = r.profit;
    if (!p) return;
    const maxV = Math.max(100, ...(p.dailySeries || []).map((d) => Math.max(0, Number(d.netProfit || 0))));
    const barsHtml = (p.dailySeries || [])
      .slice(-7)
      .map((d) => {
        const h = Math.max(8, Math.round((Math.max(0, Number(d.netProfit || 0)) / maxV) * 56));
        return `
          <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0">
            <span style="font-size:9.5px;color:var(--pine);font-weight:700">¥${Math.round(d.netProfit)}</span>
            <div style="width:100%;max-width:22px;height:58px;display:flex;align-items:flex-end;background:#eef5f1;border-radius:4px;overflow:hidden">
              <div style="width:100%;height:${h}px;background:linear-gradient(180deg,#16a34a,#0d6b4e);border-radius:4px 4px 0 0"></div>
            </div>
            <span style="font-size:9.5px;color:var(--muted)">${escHtml(d.date)}</span>
          </div>`;
      })
      .join('');
    const batchHtml = (p.batches || []).length
      ? p.batches
          .slice(0, 4)
          .map(
            (b) => `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-top:1px dashed var(--line);font-size:11.5px">
            <div style="min-width:0;flex:1">
              <b style="color:#0f172a">${escHtml(b.serviceLabel)} · ${escHtml(b.targetLabel)}</b>
              <div style="font-size:10.5px;color:var(--muted)">${escHtml(b.date)} · 产出增效 ¥${b.grossValue} − 飞服 ¥${b.droneFee}</div>
            </div>
            <b style="color:#15803d;white-space:nowrap;margin-left:8px">+¥${b.netProfit.toFixed(0)}</b>
          </div>`
          )
          .join('')
      : '<div style="font-size:11.5px;color:var(--muted);padding:8px 0">暂无作业批次记录，下单完成后即可查看每批次净赚收益</div>';

    body.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;text-align:center;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:8px 6px;margin-bottom:8px">
        <div><div style="font-size:10px;color:#166534">本期净收益</div><b style="font-size:15px;color:#15803d">¥${Number(p.totalNetProfit || 0).toFixed(0)}</b></div>
        <div><div style="font-size:10px;color:#166534">环比历史同期</div><b style="font-size:14px;color:${p.growthPct >= 0 ? '#15803d' : '#b91c1c'}">${p.growthPct >= 0 ? '+' : ''}${p.growthPct}%</b></div>
        <div><div style="font-size:10px;color:#166534">累计省工增收</div><b style="font-size:14px;color:#0f766e">¥${Number(p.totalLaborSaved || 0).toFixed(0)}</b></div>
      </div>
      <div style="display:flex;align-items:flex-end;gap:5px;padding:4px 2px 8px">${barsHtml}</div>
      <div style="font-size:11px;font-weight:700;color:var(--pine);margin-bottom:2px">每批次净收益明细（共 ${p.totalOrders} 批 · 均赚 ¥${Number(p.avgBatchProfit || 0).toFixed(0)}/批）</div>
      ${batchHtml}
    `;
  } catch (e) {
    body.innerHTML = `<div style="font-size:11.5px;color:var(--muted)">收益看板暂不可用：${escHtml(e.message)}</div>`;
  }
}

let demoAccountsCache = [];
let codeCountdownTimer = null;

async function loadDemoAccounts() {
  const box = $('#demoAccountsBox');
  if (!box) return;
  try {
    const r = await api('/api/miniapp/auth/demo-accounts', { skipAuthReset: true });
    demoAccountsCache = r.accounts || [];
    if (!demoAccountsCache.length) {
      box.innerHTML = '<div style="font-size:12px;color:var(--muted)">暂无演示账号</div>';
      return;
    }
    box.innerHTML = demoAccountsCache.map((acc, idx) => `
      <button type="button" class="auth-demo-card" data-demo-idx="${idx}">
        <div>
          <b style="font-size:13px;color:var(--pine)">${escHtml(acc.name)} · ${escHtml(acc.maskedPhone)}</b>
          <div style="font-size:11px;color:var(--muted);margin-top:2px">${escHtml(acc.villageName)} · ${escHtml(acc.tag)}</div>
        </div>
        <span style="font-size:11.5px;font-weight:700;color:var(--pine)">一键填入 ›</span>
      </button>
    `).join('');
    box.querySelectorAll('[data-demo-idx]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const acc = demoAccountsCache[Number(btn.dataset.demoIdx)];
        if (!acc) return;
        setAuthMode('password');
        $('#authPhone').value = acc.phone;
        $('#authPassword').value = acc.demoPassword || '123456';
        toast(`已填入 ${acc.name}（${acc.maskedPhone}），点击登录即可`);
      })
    );
  } catch (e) {
    box.innerHTML = `<div style="font-size:12px;color:#b91c1c">${escHtml(e.message)}</div>`;
  }
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isReg = mode === 'register';
  const isCode = mode === 'code';
  const isReset = mode === 'reset';
  $$('#authModeTabs .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.amode === mode));
  $('#authSheetTitle').textContent = isReset ? '重置登录密码' : isReg ? '注册农户账号' : '登录云翼农飞';
  $('#authNameRow').style.display = isReg ? 'flex' : 'none';
  $('#authVillageRow').style.display = isReg ? 'flex' : 'none';
  $('#authCodeRow').style.display = (isCode || isReset) ? 'flex' : 'none';
  $('#authPwdRow').style.display = isCode ? 'none' : 'flex';
  $('#authPwdLabel').textContent = isReset ? '设置新密码 *' : '登录密码 *';
  $('#authSubmitBtn').textContent = isReset ? '确认重置密码' : isReg ? '立即注册并登录' : isCode ? '验证码登录' : '立即登录';
  $('#toggleResetBtn').textContent = isReset ? '返回密码登录' : '忘记密码？';
  $('#demoCodeTip').style.display = 'none';
}

export function openAuthSheet(mode = 'password') {
  setAuthMode(mode);
  loadDemoAccounts();
  $('#authSheet').classList.add('open');
}



export function bindAuthEvents() {
  $('#closeAuthSheet').addEventListener('click', () => {
    state.pendingAction = null;
    $('#authSheet').classList.remove('open');
  });
  $$('#authModeTabs .seg-btn').forEach((b) =>
    b.addEventListener('click', () => setAuthMode(b.dataset.amode))
  );
  $('#toggleResetBtn').addEventListener('click', () => {
    setAuthMode(state.authMode === 'reset' ? 'password' : 'reset');
  });

  $('#sendCodeBtn').addEventListener('click', async () => {
    const phone = $('#authPhone').value.trim();
    const btn = $('#sendCodeBtn');
    try {
      btn.disabled = true;
      const purpose = state.authMode === 'reset' ? 'reset' : 'login';
      const r = await api('/api/miniapp/auth/send-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, purpose }),
        skipAuthReset: true,
      });
      const tip = $('#demoCodeTip');
      tip.style.display = 'block';
      tip.textContent = `演示短信验证码：${r.demoCode}（5 分钟内有效）`;
      $('#authCode').value = r.demoCode;
      let sec = 60;
      clearInterval(codeCountdownTimer);
      btn.textContent = `${sec}s`;
      codeCountdownTimer = setInterval(() => {
        sec -= 1;
        if (sec <= 0) {
          clearInterval(codeCountdownTimer);
          btn.disabled = false;
          btn.textContent = '获取验证码';
        } else {
          btn.textContent = `${sec}s`;
        }
      }, 1000);
    } catch (e) {
      btn.disabled = false;
      toast(e.message || '发送失败');
    }
  });

  $('#authSubmitBtn').addEventListener('click', async () => {
    const mode = state.authMode;
    const phone = $('#authPhone').value.trim();
    const password = $('#authPassword').value;
    const code = $('#authCode').value.trim();
    const name = $('#authName').value.trim();
    const villageName = $('#authVillage').value.trim();
    const btn = $('#authSubmitBtn');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      if (mode === 'reset') {
        await api('/api/miniapp/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, code, newPassword: password }),
          skipAuthReset: true,
        });
        toast('密码已重置，请用新密码登录');
        setAuthMode('password');
        $('#authPassword').value = password;
        return;
      }
      const endpoint = mode === 'register' ? '/api/miniapp/auth/register' : '/api/miniapp/auth/login';
      const body = mode === 'register'
        ? { phone, password, name, villageName }
        : mode === 'code'
        ? { mode: 'code', phone, code }
        : { mode: 'password', phone, password };
      const res = await api(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        skipAuthReset: true,
      });
      setSession(res.token, res.user, res.plots || []);
      $('#authSheet').classList.remove('open');
      toast(`欢迎回来，${res.user.name}`);
      await hooks.loadOrders?.();
      const cb = state.pendingAction;
      state.pendingAction = null;
      if (typeof cb === 'function') cb();
    } catch (e) {
      toast(e.message || '操作失败');
    } finally {
      btn.disabled = false;
    }
  });


}

export async function loadMe(silent = true) {
  if (!state.token) {
    state.credit = null;
    renderMineProfile();
    syncCreditCapability();
    renderCreditSection();
    return null;
  }
  try {
    const r = await api('/api/miniapp/me', { skipAuthReset: false });
    state.credit = r.credit || null;
    setSession(state.token, r.user, r.plots || []);
    renderCreditSection();
    void loadFarmerProfit(state.profitPeriod || '7d');
    return r.user;
  } catch (e) {
    if (!silent) toast(e.message || '登录已过期');
    return null;
  }
}

// ============================
// 我的地块 CRUD 弹窗
// ============================
function renderPlotsModal(editingPlot = null) {
  const ports = state.home?.vertiports || [{ id: 'P04', name: '彭城坝·主枢纽' }, { id: 'P05', name: '五谷台' }];
  const portOptions = ports
    .map((p) => `<option value="${escHtml(p.id)}" ${editingPlot?.port === p.id ? 'selected' : ''}>${escHtml(p.name)} (${escHtml(p.id)})</option>`)
    .join('');
  const listHtml = state.plots.length
    ? state.plots.map((pl, idx) => `
        <div class="form-card" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <div>
            <b style="font-size:13.5px">${escHtml(pl.name)}</b>
            <div style="font-size:11.5px;color:var(--muted);margin-top:3px">${escHtml(pl.crop)} · ${pl.acreage} 亩 · 起降点 ${escHtml(pl.port)}</div>
          </div>
          <div style="display:flex;gap:5px;flex-shrink:0">
            <button class="btn-sm primary" onclick="bookPlot(${idx})">打药</button>
            <button class="btn-sm" style="background:#eef2f1;color:var(--pine)" onclick="editPlot(${idx})">改</button>
            <button class="btn-sm" style="background:#fdeaea;color:#c53030" onclick="removePlot('${escHtml(pl.id)}')">删</button>
          </div>
        </div>
      `).join('')
    : '<div class="form-card" style="text-align:center;color:var(--muted);padding:18px">暂无常用地块，请在下方添加</div>';

  showModal(
    '我的常用农田地块',
    `
      ${listHtml}
      <div class="form-card">
        <div style="font-weight:700;color:var(--pine);margin-bottom:8px;font-size:13.5px">${editingPlot ? '编辑地块' : '+ 新增常用地块'}</div>
        <input type="hidden" id="plotEditId" value="${escHtml(editingPlot?.id || '')}" />
        <div class="form-row"><label>地块名称 *</label><input class="form-input" id="plotNameInp" value="${escHtml(editingPlot?.name || '')}" placeholder="例如：五谷台柑橘园 2 号坡" /></div>
        <div class="form-row"><label>就近起降点</label><select class="form-select" id="plotPortInp">${portOptions}</select></div>
        <div class="form-row"><label>主要作物</label><input class="form-input" id="plotCropInp" value="${escHtml(editingPlot?.crop || '柑橘')}" placeholder="柑橘 / 水稻 / 蔬菜" /></div>
        <div class="form-row"><label>面积（亩）</label><input class="form-input" id="plotAcreInp" type="number" step="0.5" value="${editingPlot?.acreage || 10}" /></div>
        <div style="display:flex;gap:8px;margin-top:10px">
          ${editingPlot ? '<button type="button" class="btn-sm" style="background:#eef2f1;color:var(--ink)" id="plotCancelEditBtn">取消编辑</button>' : ''}
          <button type="button" class="submit-btn" style="flex:1;padding:10px" id="plotSaveBtn">${editingPlot ? '保存修改' : '添加地块'}</button>
        </div>
      </div>
    `
  );
  $('#plotCancelEditBtn')?.addEventListener('click', () => renderPlotsModal(null));
  $('#plotSaveBtn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/miniapp/plots/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: $('#plotEditId').value,
          name: $('#plotNameInp').value.trim(),
          portId: $('#plotPortInp').value,
          crop: $('#plotCropInp').value.trim(),
          acreage: Number($('#plotAcreInp').value),
        }),
      });
      state.plots = res.plots || [];
      renderMineProfile();
      toast(editingPlot ? '地块已更新' : '已新增常用地块');
      renderPlotsModal(null);
    } catch (e) {
      toast(e.message || '保存失败');
    }
  });
}



export function openCertModal() {
  requireLogin(() => {
    const u = state.user;
    const stText = {
      approved: '✓ 已通过 A/D 岗实名审核（支持先干活后挂账）',
      pending: '⏳ 已提交，等待后台大屏 A/D 岗人工审核中',
      rejected: '✗ 审核被驳回：' + (u.certRejectReason || '信息核验未通过'),
      unverified: '未实名认证 · 认证通过后可开启挂账下单',
    }[u.certStatus] || '未认证';
    const stColor = u.certStatus === 'approved' ? '#16794c' : u.certStatus === 'rejected' ? '#b91c1c' : u.certStatus === 'pending' ? '#b45309' : 'var(--muted)';
    showModal(
      '实名与挂账资质认证',
      `
        <div class="form-card">
          <p style="font-size:13px;line-height:1.7;color:var(--ink)">
            <b>当前账号：</b>${escHtml(u.name)}（${escHtml(u.maskedPhone)}）<br/>
            <b>所属村社：</b>${escHtml(u.villageName)}<br/>
            <b>认证状态：</b><span style="color:${stColor};font-weight:600">${escHtml(stText)}</span>
            ${u.certIdMasked ? `<br/><b>登记证件：</b>${escHtml(u.certRealName || u.name)}（${escHtml(u.certIdMasked)}）` : ''}
            ${u.certReviewedBy ? `<br/><b>审核岗位：</b>${escHtml(u.certReviewedBy)}` : ''}
          </p>
        </div>
        ${u.certStatus === 'approved' ? '' : `
          <div class="form-card">
            <div style="font-weight:700;color:var(--pine);margin-bottom:8px;font-size:13.5px">${u.certStatus === 'pending' ? '更新申报信息' : '提交实名与挂账准入申请'}</div>
            <div class="form-row"><label>真实姓名 *</label><input class="form-input" id="certRealName" value="${escHtml(u.certRealName || '')}" placeholder="请输入本人真实姓名（至少 2 字）" /></div>
            <div class="form-row"><label>18 位身份证号 *</label><input class="form-input" id="certIdCard" maxlength="18" placeholder="请输入 18 位身份证号（脱敏保存）" /></div>
            <div class="form-row"><label>所属村社 *</label><input class="form-input" id="certVillage" value="${escHtml(u.villageName)}" placeholder="请输入所属村社/合作社" /></div>
            <div id="certErr" style="font-size:12px;color:#b91c1c;margin-top:6px;display:none"></div>
            <button type="button" class="submit-btn" style="width:100%;margin-top:10px" id="certSubmitBtn">提交给后台 A/D 岗审核</button>
          </div>
        `}
      `
    );
    $('#certSubmitBtn')?.addEventListener('click', async () => {
      const errEl = $('#certErr');
      const showErr = (msg) => {
        if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; }
        toast(msg);
      };
      const realName = $('#certRealName').value.trim();
      const idCard = $('#certIdCard').value.trim().toUpperCase();
      const villageName = $('#certVillage').value.trim();
      if (!/^[\u4e00-\u9fa5A-Za-z·]{2,32}$/.test(realName)) {
        return showErr('请填写真实姓名（至少 2 个汉字或字母）');
      }
      if (!/^\d{17}[\dX]$/.test(idCard)) {
        return showErr('请输入 18 位有效身份证号');
      }
      const y = Number(idCard.slice(6, 10));
      const m = Number(idCard.slice(10, 12));
      const d = Number(idCard.slice(12, 14));
      const dt = new Date(y, m - 1, d);
      if (y < 1920 || y > 2012 || m < 1 || m > 12 || d < 1 || d > 31 || dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
        return showErr('身份证号出生日期无效，请核对后重填');
      }
      if (!villageName) {
        return showErr('请填写所属村社或示范区');
      }
      if (errEl) errEl.style.display = 'none';
      try {
        const r = await api('/api/miniapp/cert/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ realName, idCard, villageName }),
        });
        setSession(state.token, r.user);
        toast('已提交实名认证，等待后台 A/D 岗审核');
        $('#modalSheet').classList.remove('open');
      } catch (e) {
        showErr(e.message || '提交失败');
      }
    });
  });
}

export function openProfileModal() {
  requireLogin(() => {
    const u = state.user;
    showModal(
      '编辑个人资料',
      `
        <div class="form-card">
          <div class="form-row"><label>手机号（登录账号）</label><input class="form-input" value="${escHtml(u.maskedPhone)}" disabled /></div>
          <div class="form-row"><label>姓名 / 称呼 *</label><input class="form-input" id="profName" value="${escHtml(u.name)}" /></div>
          <div class="form-row"><label>所属村社 / 示范区</label><input class="form-input" id="profVillage" value="${escHtml(u.villageName)}" /></div>
          <button type="button" class="submit-btn" style="width:100%;margin-top:10px" id="profSaveBtn">保存资料</button>
        </div>
      `
    );
    $('#profSaveBtn')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/miniapp/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: $('#profName').value.trim(),
            villageName: $('#profVillage').value.trim(),
          }),
        });
        setSession(state.token, r.user);
        toast('个人资料已更新');
        $('#modalSheet').classList.remove('open');
      } catch (e) {
        toast(e.message || '保存失败');
      }
    });
  });
}

export function bindMineEvents() {
  // 24h 降雨风速弹窗
  $('#weatherBtn').addEventListener('click', () => {
    const w = state.home?.weather;
    if (!w) return;
    showModal(
      '彭城坝 · 农用无人机气象窗口',
      `
      <div class="form-card">
        <b style="color:var(--pine);display:block;margin-bottom:6px">${w.badge} · ${w.tempC}°C · 湿度 ${w.humidity}</b>
        <p style="font-size:12.5px;color:var(--muted);line-height:1.6">${w.summary}</p>
      </div>
      <div class="form-card">
        ${w.hourly
          .map(
            (h) => `
          <div style="display:flex;align-items:center;justify-content:space-between;padding:9px 0;border-bottom:1px dashed var(--line);font-size:12.5px">
            <b>${h.time}</b>
            <span>${h.temp}°C · 风 ${h.wind}</span>
            <span>降水 ${h.rain}</span>
            <span style="padding:2px 8px;border-radius:99px;font-size:11px;font-weight:600;${h.ok ? 'background:#e3f5eb;color:#16794c' : 'background:#fdeaea;color:#c53030'}">${h.ok ? '适飞' : '慎飞'}</span>
          </div>`
          )
          .join('')}
      </div>`
    );
  });

  // 我的挂账弹窗
  $('#menuCredit').addEventListener('click', () => {
    const credits = state.orders.filter((o) => o.isCreditPending || o.isUnpaid);
    showModal(
      '我的挂账明细',
      credits.length
        ? credits
            .map(
              (o) => `
            <div class="form-card" style="display:flex;align-items:center;justify-content:space-between">
              <div>
                <b style="font-size:13.5px">${o.serviceLabel} · ${o.plotName}</b>
                <div style="font-size:11.5px;color:var(--muted);margin-top:3px">订单 #${o.id} · ¥${o.amount}</div>
              </div>
              <button class="btn-sm amber" onclick="settleOne('${o.id}')">结清</button>
            </div>`
            )
            .join('')
        : '<div class="form-card" style="text-align:center;color:var(--muted);padding:32px">当前暂无未结清挂账账单</div>'
    );
  });

  window.settleOne = async (id) => {
    try {
      if (await hooks.payMiniappOrder?.(id)) $('#modalSheet').classList.remove('open');
      await loadMe(true);
      hooks.loadOrders?.();
    } catch (e) { toast(e.message); }
  };

  $$('#profitPeriodBtns .f-chip').forEach((btn) =>
    btn.addEventListener('click', () => void loadFarmerProfit(btn.dataset.p))
  );

  $('#menuPlots').addEventListener('click', () => requireLogin(() => renderPlotsModal(null)));

  window.editPlot = (idx) => {
    const pl = state.plots[idx];
    if (pl) renderPlotsModal(pl);
  };

  window.removePlot = async (id) => {
    try {
      const res = await api('/api/miniapp/plots/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      state.plots = res.plots || [];
      renderMineProfile();
      toast('地块已删除');
      renderPlotsModal(null);
    } catch (e) {
      toast(e.message || '删除失败');
    }
  };

  window.bookPlot = (idx) => {
    const pl = state.plots[idx];
    if (!pl) return;
    $('#modalSheet').classList.remove('open');
    hooks.openOrderSheet?.('spray', { toPort: pl.port, plotName: pl.name, acreage: pl.acreage, crop: pl.crop });
  };

  // ============================
  // 实名认证申报与个人资料修改
  // ============================


  $('#menuCert').addEventListener('click', openCertModal);
  $('#certBadge').addEventListener('click', openCertModal);
  $('#menuProfile').addEventListener('click', openProfileModal);
  $('#mineProfileTrigger').addEventListener('click', () => {
    if (!state.user) openAuthSheet('password');
    else openProfileModal();
  });

  $('#menuLogout').addEventListener('click', async () => {
    try {
      await api('/api/miniapp/auth/logout', { method: 'POST', skipAuthReset: true });
    } catch {}
    clearSession(true);
    toast('已退出当前账号');
  });

  $('#menuSupport').addEventListener('click', () => toast('彭城坝调度专线：400-882-2026（7×24h 接听）'));
  $('#menuPromo').addEventListener('click', () => toast('已生成邻村邀请码：YUNYI-PCB88，好友首单减 ¥20'));
  $('#locChip').addEventListener('click', () => toast('当前定位：彭城坝示范区（106.010°E, 31.472°N）'));
}

hooks.renderMineProfile = renderMineProfile;
hooks.syncCreditCapability = syncCreditCapability;
hooks.openAuthSheet = openAuthSheet;
