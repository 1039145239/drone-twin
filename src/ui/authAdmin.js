function esc(v) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const ROLE_TEMPLATES = [
  { key: 'SUPER', label: '超级管理员（全模块+权限分配）', isSuper: true, perms: ['A', 'B', 'C', 'D'] },
  { key: 'A', label: 'A 岗数据分析师', isSuper: false, perms: ['A'] },
  { key: 'B', label: 'B 岗装备飞手', isSuper: false, perms: ['B'] },
  { key: 'C', label: 'C 岗调度专员', isSuper: false, perms: ['C'] },
  { key: 'D', label: 'D 岗运营监管', isSuper: false, perms: ['D'] },
];

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data;
}

export function applyUserChrome(user) {
  const isSuper = Boolean(user?.isSuper);
  const speedBar = document.getElementById('sim-speed-bar');
  const drawerBtn = document.getElementById('drawer-btn');
  const userBar = document.getElementById('user-bar');
  const rbacBtn = document.getElementById('ub-rbac-btn');
  const nameEl = document.getElementById('ub-name');
  const permsEl = document.getElementById('ub-perms');

  if (speedBar) speedBar.style.display = isSuper ? 'inline-flex' : 'none';
  if (drawerBtn) drawerBtn.style.display = isSuper ? 'inline-flex' : 'none';
  if (rbacBtn) rbacBtn.style.display = isSuper ? 'inline-block' : 'none';

  if (userBar) {
    userBar.style.display = user ? 'flex' : 'none';
  }
  if (nameEl) {
    nameEl.textContent = user ? `${user.displayName}` : '--';
  }
  if (permsEl) {
    if (!user) {
      permsEl.innerHTML = '';
    } else if (isSuper) {
      permsEl.innerHTML = '<span class="ub-tag super">超级管理员</span>';
    } else {
      permsEl.innerHTML = (user.permissions || [])
        .map((p) => `<span class="ub-tag">${esc(p)}岗</span>`)
        .join('');
    }
  }
}

export async function ensureAdminAuthenticated() {
  const gate = document.getElementById('auth-gate');
  const form = document.getElementById('auth-form');
  const uInput = document.getElementById('auth-username');
  const pInput = document.getElementById('auth-password');
  const errEl = document.getElementById('auth-error');
  const submitBtn = document.getElementById('auth-submit');
  const demoGrid = document.getElementById('auth-demo-grid');

  try {
    const me = await apiJson('/api/admin/auth/me');
    if (me?.authenticated && me?.user) {
      applyUserChrome(me.user);
      gate?.classList.add('hidden');
      document.body.classList.remove('auth-locked');
      return me.user;
    }
  } catch {
    /* show login gate */
  }

  document.body.classList.add('auth-locked');
  gate?.classList.remove('hidden');

  if (demoGrid) {
    try {
      const { accounts } = await apiJson('/api/admin/auth/demo-accounts');
      demoGrid.innerHTML = (accounts || [])
        .map(
          (a) => `
          <button type="button" class="auth-demo-btn ${a.isSuper ? 'super' : ''}" data-demo-user="${esc(a.username)}" data-demo-pwd="${esc(a.hintPassword)}">
            <b>${esc(a.displayName)}（${esc(a.username)}）</b>
            <span>密码 ${esc(a.hintPassword)} · ${esc(a.roleDesc)}</span>
          </button>`
        )
        .join('');
      demoGrid.querySelectorAll('[data-demo-user]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (uInput) uInput.value = btn.dataset.demoUser || '';
          if (pInput) pInput.value = btn.dataset.demoPwd || '';
          demoGrid.querySelectorAll('.picked').forEach((x) => x.classList.remove('picked'));
          btn.classList.add('picked');
          if (errEl) {
            errEl.textContent = '';
            errEl.classList.remove('on');
          }
        });
      });
    } catch {
      demoGrid.innerHTML = '<div class="muted small">无法加载演示账号提示</div>';
    }
  }

  return new Promise((resolve) => {
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.remove('on');
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await apiJson('/api/admin/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: uInput?.value.trim() || '',
            password: pInput?.value || '',
          }),
        });
        applyUserChrome(res.user);
        gate?.classList.add('hidden');
        document.body.classList.remove('auth-locked');
        resolve(res.user);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || '登录失败';
          errEl.classList.add('on');
        }
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  });
}

function openPasswordModal() {
  const modal = document.getElementById('pwd-modal');
  const box = document.getElementById('pwd-box');
  if (!modal || !box) return;
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
      <h3 style="margin:0;font-size:15px">修改登录密码</h3>
      <button type="button" class="cmd tiny" id="pwd-close">✕</button>
    </div>
    <div class="a-form-grid" style="grid-template-columns:1fr;gap:10px">
      <label>当前密码<input id="pwd-old" type="password" placeholder="请输入当前密码" /></label>
      <label>新密码（至少 6 位）<input id="pwd-new" type="password" placeholder="请输入新密码" /></label>
      <label>确认新密码<input id="pwd-new2" type="password" placeholder="请再次输入新密码" /></label>
    </div>
    <div id="pwd-err" style="color:#ff7a8a;font-size:11.5px;margin-top:8px;min-height:16px"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
      <button type="button" class="ctrl small" id="pwd-cancel">取消</button>
      <button type="button" class="ctrl small go" id="pwd-save">确认修改</button>
    </div>
  `;
  modal.classList.add('open');
  const close = () => modal.classList.remove('open');
  box.querySelector('#pwd-close')?.addEventListener('click', close);
  box.querySelector('#pwd-cancel')?.addEventListener('click', close);
  box.querySelector('#pwd-save')?.addEventListener('click', async () => {
    const errEl = box.querySelector('#pwd-err');
    const oldPassword = box.querySelector('#pwd-old')?.value || '';
    const newPassword = box.querySelector('#pwd-new')?.value || '';
    const confirm = box.querySelector('#pwd-new2')?.value || '';
    if (newPassword !== confirm) {
      if (errEl) errEl.textContent = '两次输入的新密码不一致';
      return;
    }
    try {
      await apiJson('/api/admin/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      close();
    } catch (e) {
      if (errEl) errEl.textContent = e.message || '修改失败';
    }
  });
}

async function openRbacModal(currentUser) {
  const modal = document.getElementById('rbac-modal');
  const box = document.getElementById('rbac-box');
  if (!modal || !box || !currentUser?.isSuper) return;

  let users = [];
  let editingUser = null;
  let notice = '';

  async function reload() {
    const data = await apiJson('/api/admin/users');
    users = data.users || [];
    render();
  }

  function permCheckboxes(selected, isSuper, prefix) {
    return ['A', 'B', 'C', 'D']
      .map(
        (p) => `
        <label class="rbac-chk">
          <input type="checkbox" data-${prefix}-perm="${p}" ${isSuper || selected.includes(p) ? 'checked' : ''} ${isSuper ? 'disabled' : ''} />
          <span>${p} 岗</span>
        </label>`
      )
      .join('');
  }

  function render() {
    const editPanel = editingUser
      ? `
      <div class="a-card" style="margin-top:12px;border-color:rgba(40,215,255,0.45)">
        <div class="panel-head" style="margin-bottom:8px">
          <h4 style="margin:0;font-size:13px">编辑权限 · ${esc(editingUser.username)}</h4>
          <button type="button" class="cmd tiny" id="rbac-edit-cancel">收起</button>
        </div>
        <div class="a-form-grid" style="grid-template-columns:1fr 1fr;gap:10px">
          <label>显示名称<input id="rbac-ed-name" maxlength="32" value="${esc(editingUser.displayName)}" /></label>
          <label>账号状态
            <select id="rbac-ed-status">
              <option value="active" ${editingUser.status === 'active' ? 'selected' : ''}>启用</option>
              <option value="disabled" ${editingUser.status === 'disabled' ? 'selected' : ''}>禁用</option>
            </select>
          </label>
        </div>
        <div style="margin-top:10px">
          <label class="rbac-chk" style="margin-bottom:6px;border-color:rgba(250,204,21,0.45)">
            <input type="checkbox" id="rbac-ed-super" ${editingUser.isSuper ? 'checked' : ''} />
            <span>超级管理员（全模块 + 倍速 + 实时数据 + 权限分配）</span>
          </label>
          <div class="rbac-checks" id="rbac-ed-perms">${permCheckboxes(editingUser.permissions || [], editingUser.isSuper, 'ed')}</div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" class="ctrl small go" id="rbac-ed-save">保存权限变更</button>
        </div>
      </div>`
      : '';

    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <div>
          <h3 style="margin:0;font-size:15px">后台账号与模块权限管理（超级管理员专属）</h3>
          <div class="muted small" style="margin-top:2px">模块级 RBAC 控制 A/B/C/D 岗位可见范围；仅超管可使用倍速与实时数据抽屉</div>
        </div>
        <button type="button" class="cmd tiny" id="rbac-close">✕</button>
      </div>
      ${notice ? `<div class="alert-card" style="margin-bottom:8px;border-left-color:#28d7ff"><span>${esc(notice)}</span></div>` : ''}
      <table class="rbac-table">
        <thead>
          <tr><th>账号</th><th>名称</th><th>拥有模块</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          ${users
            .map(
              (u) => `
            <tr>
              <td><b>${esc(u.username)}</b></td>
              <td>${esc(u.displayName)}</td>
              <td>${
                u.isSuper
                  ? '<span class="badge warn">超级管理员 (A/B/C/D)</span>'
                  : (u.permissions || []).map((p) => `<span class="badge info" style="margin-right:3px">${esc(p)}岗</span>`).join('')
              }</td>
              <td><span class="badge ${u.status === 'active' ? 'ok' : 'bad'}">${u.status === 'active' ? '启用' : '禁用'}</span></td>
              <td style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="cmd tiny" data-rbac-edit="${esc(u.id)}">分配权限</button>
                <button type="button" class="cmd tiny" data-rbac-reset="${esc(u.id)}">重置密码</button>
                ${
                  u.id !== currentUser.id
                    ? `<button type="button" class="cmd tiny ${u.status === 'active' ? 'warn' : 'go'}" data-rbac-toggle="${esc(u.id)}">${u.status === 'active' ? '禁用' : '启用'}</button>`
                    : '<span class="muted small">当前登录</span>'
                }
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
      ${editPanel}
      <div class="a-card" style="margin-top:12px">
        <div class="panel-head" style="margin-bottom:8px">
          <h4 style="margin:0;font-size:13px">+ 新增后台账号</h4>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            ${ROLE_TEMPLATES.map((t) => `<button type="button" class="cmd tiny" data-rbac-tpl="${t.key}">${esc(t.key === 'SUPER' ? '超管模板' : t.key + '岗模板')}</button>`).join('')}
          </div>
        </div>
        <div class="a-form-grid" style="grid-template-columns:1fr 1fr 1fr;gap:8px">
          <label>登录账号<input id="rbac-new-user" maxlength="24" placeholder="如 ops_ac" /></label>
          <label>显示名称<input id="rbac-new-name" maxlength="32" placeholder="如 调度监管员" /></label>
          <label>初始密码<input id="rbac-new-pwd" type="password" placeholder="至少 6 位" /></label>
        </div>
        <div style="margin-top:8px">
          <label class="rbac-chk" style="margin-bottom:6px;border-color:rgba(250,204,21,0.4)">
            <input type="checkbox" id="rbac-new-super" />
            <span>设为超级管理员</span>
          </label>
          <div class="rbac-checks" id="rbac-new-perms">${permCheckboxes(['C'], false, 'new')}</div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button type="button" class="ctrl small go" id="rbac-create-btn">创建账号并分配权限</button>
        </div>
      </div>
    `;

    const close = () => modal.classList.remove('open');
    box.querySelector('#rbac-close')?.addEventListener('click', close);

    box.querySelectorAll('[data-rbac-edit]').forEach((btn) =>
      btn.addEventListener('click', () => {
        editingUser = users.find((x) => x.id === btn.dataset.rbacEdit) || null;
        notice = '';
        render();
      })
    );
    box.querySelector('#rbac-edit-cancel')?.addEventListener('click', () => {
      editingUser = null;
      render();
    });
    box.querySelector('#rbac-ed-super')?.addEventListener('change', (e) => {
      const checked = e.target.checked;
      box.querySelectorAll('[data-ed-perm]').forEach((c) => {
        c.disabled = checked;
        if (checked) c.checked = true;
      });
    });
    box.querySelector('#rbac-ed-save')?.addEventListener('click', async () => {
      if (!editingUser) return;
      const displayName = box.querySelector('#rbac-ed-name')?.value.trim() || '';
      const status = box.querySelector('#rbac-ed-status')?.value || 'active';
      const isSuper = Boolean(box.querySelector('#rbac-ed-super')?.checked);
      const permissions = [...box.querySelectorAll('[data-ed-perm]:checked')].map((c) => c.dataset.edPerm);
      try {
        await apiJson('/api/admin/users/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: editingUser.id, displayName, status, isSuper, permissions }),
        });
        notice = `✓ 已更新账号 ${editingUser.username} 的模块权限`;
        editingUser = null;
        await reload();
      } catch (err) {
        notice = `✗ ${err.message}`;
        render();
      }
    });

    box.querySelectorAll('[data-rbac-toggle]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const u = users.find((x) => x.id === btn.dataset.rbacToggle);
        if (!u) return;
        const nextStatus = u.status === 'active' ? 'disabled' : 'active';
        try {
          await apiJson('/api/admin/users/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: u.id, status: nextStatus }),
          });
          notice = `✓ 已${nextStatus === 'active' ? '启用' : '禁用'}账号 ${u.username}`;
          await reload();
        } catch (err) {
          notice = `✗ ${err.message}`;
          render();
        }
      })
    );

    box.querySelectorAll('[data-rbac-reset]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const u = users.find((x) => x.id === btn.dataset.rbacReset);
        if (!u) return;
        const np = prompt(`请输入账号「${u.username}」的新密码（至少 6 位）：`, 'demo123');
        if (np == null) return;
        try {
          const res = await apiJson('/api/admin/users/reset-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: u.id, newPassword: np }),
          });
          notice = `✓ ${res.message}`;
          await reload();
        } catch (err) {
          notice = `✗ ${err.message}`;
          render();
        }
      })
    );

    box.querySelectorAll('[data-rbac-tpl]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const tpl = ROLE_TEMPLATES.find((t) => t.key === btn.dataset.rbacTpl);
        if (!tpl) return;
        const supEl = box.querySelector('#rbac-new-super');
        if (supEl) supEl.checked = tpl.isSuper;
        box.querySelectorAll('[data-new-perm]').forEach((c) => {
          c.disabled = tpl.isSuper;
          c.checked = tpl.isSuper || tpl.perms.includes(c.dataset.newPerm);
        });
      })
    );

    box.querySelector('#rbac-new-super')?.addEventListener('change', (e) => {
      const checked = e.target.checked;
      box.querySelectorAll('[data-new-perm]').forEach((c) => {
        c.disabled = checked;
        if (checked) c.checked = true;
      });
    });

    box.querySelector('#rbac-create-btn')?.addEventListener('click', async () => {
      const username = box.querySelector('#rbac-new-user')?.value.trim() || '';
      const displayName = box.querySelector('#rbac-new-name')?.value.trim() || '';
      const password = box.querySelector('#rbac-new-pwd')?.value || '';
      const isSuper = Boolean(box.querySelector('#rbac-new-super')?.checked);
      const permissions = [...box.querySelectorAll('[data-new-perm]:checked')].map((c) => c.dataset.newPerm);
      try {
        await apiJson('/api/admin/users/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, displayName, password, isSuper, permissions }),
        });
        notice = `✓ 已创建账号 ${username}`;
        await reload();
      } catch (err) {
        notice = `✗ ${err.message}`;
        render();
      }
    });
  }

  modal.classList.add('open');
  try {
    await reload();
  } catch (err) {
    box.innerHTML = `<div class="alert-card critical"><b>加载失败</b><span>${esc(err.message)}</span></div>`;
  }
}

export function bindUserBarEvents(currentUser) {
  document.getElementById('ub-pwd-btn')?.addEventListener('click', openPasswordModal);
  document.getElementById('ub-rbac-btn')?.addEventListener('click', () => openRbacModal(currentUser));
  document.getElementById('ub-logout-btn')?.addEventListener('click', async () => {
    try {
      await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'include' });
    } catch {}
    window.DroneStreamBus?.disconnect?.();
    location.replace('/');
  });
  document.getElementById('pwd-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'pwd-modal') e.target.classList.remove('open');
  });
  document.getElementById('rbac-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'rbac-modal') e.target.classList.remove('open');
  });
}
