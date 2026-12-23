import React, { useEffect, useState } from 'react';
import { apiJson } from '../api/adminApi';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { showPrompt } from '../utils/dialog';
import type { AdminRole, AdminUserRecord } from '../../types/twin';

const ALL_ROLES: AdminRole[] = ['A', 'B', 'C', 'D'];

const ROLE_TEMPLATES: Array<{ key: string; label: string; isSuper: boolean; perms: AdminRole[] }> = [
  { key: 'SUPER', label: '超管模板', isSuper: true, perms: ['A', 'B', 'C', 'D'] },
  { key: 'A', label: 'A岗模板', isSuper: false, perms: ['A'] },
  { key: 'B', label: 'B岗模板', isSuper: false, perms: ['B'] },
  { key: 'C', label: 'C岗模板', isSuper: false, perms: ['C'] },
  { key: 'D', label: 'D岗模板', isSuper: false, perms: ['D'] },
];

export function RbacModal() {
  const open = useTwinSelector((s) => s.rbacModalOpen);
  const currentUser = useTwinSelector((s) => s.authUser);
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  // Edit user state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [edName, setEdName] = useState('');
  const [edStatus, setEdStatus] = useState('active');
  const [edSuper, setEdSuper] = useState(false);
  const [edPerms, setEdPerms] = useState<AdminRole[]>([]);

  // Create user state
  const [newUser, setNewUser] = useState('');
  const [newName, setNewName] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [newSuper, setNewSuper] = useState(false);
  const [newPerms, setNewPerms] = useState<AdminRole[]>(['C']);

  async function reload() {
    setLoadError('');
    try {
      const data = await apiJson<{ users?: AdminUserRecord[] }>('/api/admin/users');
      setUsers(data.users || []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '加载失败');
    }
  }

  useEffect(() => {
    if (!open || !currentUser?.isSuper) return;
    setEditingId(null);
    setNotice('');
    void reload();
  }, [open, currentUser?.isSuper]);

  function startEdit(u: AdminUserRecord) {
    setEditingId(u.id);
    setEdName(u.displayName);
    setEdStatus(u.status);
    setEdSuper(u.isSuper);
    setEdPerms(u.permissions || []);
    setNotice('');
  }

  function togglePerm(list: AdminRole[], role: AdminRole, setter: (next: AdminRole[]) => void) {
    setter(list.includes(role) ? list.filter((p) => p !== role) : [...list, role]);
  }

  async function handleSaveEdit() {
    if (!editingId) return;
    const target = users.find((x) => x.id === editingId);
    try {
      await apiJson('/api/admin/users/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingId,
          displayName: edName.trim(),
          status: edStatus,
          isSuper: edSuper,
          permissions: edSuper ? ALL_ROLES : edPerms,
        }),
      });
      setNotice(`✓ 已更新账号 ${target?.username ?? editingId} 的模块权限`);
      setEditingId(null);
      await reload();
    } catch (err) {
      setNotice(`✗ ${err instanceof Error ? err.message : '更新失败'}`);
    }
  }

  async function handleToggleUser(u: AdminUserRecord) {
    const nextStatus = u.status === 'active' ? 'disabled' : 'active';
    try {
      await apiJson('/api/admin/users/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: u.id, status: nextStatus }),
      });
      setNotice(`✓ 已${nextStatus === 'active' ? '启用' : '禁用'}账号 ${u.username}`);
      await reload();
    } catch (err) {
      setNotice(`✗ ${err instanceof Error ? err.message : '操作失败'}`);
    }
  }

  async function handleResetPwd(u: AdminUserRecord) {
    const np = await showPrompt(`请输入账号「${u.username}」的新密码（至少 6 位）：`, {
      title: '重置后台账号密码',
      defaultValue: 'demo123',
      placeholder: '请输入至少 6 位新密码',
      tone: 'warn',
      confirmText: '确认重置',
    });
    if (np == null) return;
    try {
      const res = await apiJson<{ message?: string }>('/api/admin/users/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: u.id, newPassword: np }),
      });
      setNotice(`✓ ${res.message || '密码已重置'}`);
      await reload();
    } catch (err) {
      setNotice(`✗ ${err instanceof Error ? err.message : '重置失败'}`);
    }
  }

  async function handleCreateUser() {
    try {
      await apiJson('/api/admin/users/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newUser.trim(),
          displayName: newName.trim(),
          password: newPwd,
          isSuper: newSuper,
          permissions: newSuper ? ALL_ROLES : newPerms,
        }),
      });
      setNotice(`✓ 已创建账号 ${newUser.trim()}`);
      setNewUser('');
      setNewName('');
      setNewPwd('');
      await reload();
    } catch (err) {
      setNotice(`✗ ${err instanceof Error ? err.message : '创建失败'}`);
    }
  }

  const editingUser = editingId ? users.find((u) => u.id === editingId) || null : null;

  return (
    <div
      className={`wb-modal${open ? ' open' : ''}`}
      id="rbac-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) twinStore.closeRbacModal();
      }}
    >
      <div className="wb-box" id="rbac-box" style={{ width: 'min(760px,94vw)' }}>
        {loadError ? (
          <div className="alert-card critical">
            <b>加载失败</b>
            <span>{loadError}</span>
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>后台账号与模块权限管理（超级管理员专属）</h3>
                <div className="muted small" style={{ marginTop: 2 }}>
                  模块级 RBAC 控制 A/B/C/D 岗位可见范围；C 岗和超管可切换倍速，实时数据抽屉仅超管可用
                </div>
              </div>
              <button type="button" className="cmd tiny" id="rbac-close" onClick={() => twinStore.closeRbacModal()}>
                ✕
              </button>
            </div>

            {notice && (
              <div className="alert-card" style={{ marginBottom: 8, borderLeftColor: '#28d7ff' }}>
                <span>{notice}</span>
              </div>
            )}

            <table className="rbac-table">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>名称</th>
                  <th>拥有模块</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <b>{u.username}</b>
                    </td>
                    <td>{u.displayName}</td>
                    <td>
                      {u.isSuper ? (
                        <span className="badge warn">超级管理员 (A/B/C/D)</span>
                      ) : (
                        (u.permissions || []).map((p) => (
                          <span key={p} className="badge info" style={{ marginRight: 3 }}>
                            {p}岗
                          </span>
                        ))
                      )}
                    </td>
                    <td>
                      <span className={`badge ${u.status === 'active' ? 'ok' : 'bad'}`}>
                        {u.status === 'active' ? '启用' : '禁用'}
                      </span>
                    </td>
                    <td style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" className="cmd tiny" onClick={() => startEdit(u)}>
                        分配权限
                      </button>
                      <button type="button" className="cmd tiny" onClick={() => handleResetPwd(u)}>
                        重置密码
                      </button>
                      {String(u.id) !== String(currentUser?.id) ? (
                        <button
                          type="button"
                          className={`cmd tiny ${u.status === 'active' ? 'warn' : 'go'}`}
                          onClick={() => handleToggleUser(u)}
                        >
                          {u.status === 'active' ? '禁用' : '启用'}
                        </button>
                      ) : (
                        <span className="muted small">当前登录</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {editingUser && (
              <div className="a-card" style={{ marginTop: 12, borderColor: 'rgba(40,215,255,0.45)' }}>
                <div className="panel-head" style={{ marginBottom: 8 }}>
                  <h4 style={{ margin: 0, fontSize: 13 }}>编辑权限 · {editingUser.username}</h4>
                  <button type="button" className="cmd tiny" id="rbac-edit-cancel" onClick={() => setEditingId(null)}>
                    收起
                  </button>
                </div>
                <div className="a-form-grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <label>
                    显示名称
                    <input
                      id="rbac-ed-name"
                      maxLength={32}
                      value={edName}
                      onChange={(e) => setEdName(e.target.value)}
                    />
                  </label>
                  <label>
                    账号状态
                    <select id="rbac-ed-status" value={edStatus} onChange={(e) => setEdStatus(e.target.value)}>
                      <option value="active">启用</option>
                      <option value="disabled">禁用</option>
                    </select>
                  </label>
                </div>
                <div style={{ marginTop: 10 }}>
                  <label className="rbac-chk" style={{ marginBottom: 6, borderColor: 'rgba(250,204,21,0.45)' }}>
                    <input
                      type="checkbox"
                      id="rbac-ed-super"
                      checked={edSuper}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setEdSuper(checked);
                        if (checked) setEdPerms([...ALL_ROLES]);
                      }}
                    />
                    <span>超级管理员（全模块 + 倍速 + 实时数据 + 权限分配）</span>
                  </label>
                  <div className="rbac-checks" id="rbac-ed-perms">
                    {ALL_ROLES.map((p) => (
                      <label key={p} className="rbac-chk">
                        <input
                          type="checkbox"
                          checked={edSuper || edPerms.includes(p)}
                          disabled={edSuper}
                          onChange={() => togglePerm(edPerms, p, setEdPerms)}
                        />
                        <span>{p} 岗</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
                  <button type="button" className="ctrl small go" id="rbac-ed-save" onClick={handleSaveEdit}>
                    保存权限变更
                  </button>
                </div>
              </div>
            )}

            <div className="a-card" style={{ marginTop: 12 }}>
              <div className="panel-head" style={{ marginBottom: 8 }}>
                <h4 style={{ margin: 0, fontSize: 13 }}>+ 新增后台账号</h4>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  {ROLE_TEMPLATES.map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      className="cmd tiny"
                      onClick={() => {
                        setNewSuper(t.isSuper);
                        setNewPerms([...t.perms]);
                      }}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="a-form-grid" style={{ gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                <label>
                  登录账号
                  <input
                    id="rbac-new-user"
                    maxLength={24}
                    placeholder="如 ops_ac"
                    value={newUser}
                    onChange={(e) => setNewUser(e.target.value)}
                  />
                </label>
                <label>
                  显示名称
                  <input
                    id="rbac-new-name"
                    maxLength={32}
                    placeholder="如 调度监管员"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                </label>
                <label>
                  初始密码
                  <input
                    id="rbac-new-pwd"
                    type="password"
                    placeholder="至少 6 位"
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                  />
                </label>
              </div>
              <div style={{ marginTop: 8 }}>
                <label className="rbac-chk" style={{ marginBottom: 6, borderColor: 'rgba(250,204,21,0.4)' }}>
                  <input
                    type="checkbox"
                    id="rbac-new-super"
                    checked={newSuper}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setNewSuper(checked);
                      if (checked) setNewPerms([...ALL_ROLES]);
                    }}
                  />
                  <span>设为超级管理员</span>
                </label>
                <div className="rbac-checks" id="rbac-new-perms">
                  {ALL_ROLES.map((p) => (
                    <label key={p} className="rbac-chk">
                      <input
                        type="checkbox"
                        checked={newSuper || newPerms.includes(p)}
                        disabled={newSuper}
                        onChange={() => togglePerm(newPerms, p, setNewPerms)}
                      />
                      <span>{p} 岗</span>
                    </label>
                  ))}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
                <button type="button" className="ctrl small go" id="rbac-create-btn" onClick={handleCreateUser}>
                  创建账号并分配权限
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
