import React, { useEffect, useState } from 'react';
import { apiJson } from '../api/adminApi';
import { twinStore, useTwinSelector } from '../store/twinStore';

export function PasswordModal() {
  const open = useTwinSelector((s) => s.passwordModalOpen);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setError('');
      setSaving(false);
    }
  }, [open]);

  async function handleSave() {
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await apiJson('/api/admin/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      twinStore.closePasswordModal();
      window.DroneStreamBus?.disconnect?.();
      window.location.replace('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className={`wb-modal${open ? ' open' : ''}`}
      id="pwd-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) twinStore.closePasswordModal();
      }}
    >
      <div className="wb-box" id="pwd-box" style={{ width: 'min(400px,92vw)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>修改登录密码</h3>
          <button type="button" className="cmd tiny" id="pwd-close" onClick={() => twinStore.closePasswordModal()}>
            ✕
          </button>
        </div>

        <div className="a-form-grid" style={{ gridTemplateColumns: '1fr', gap: 10 }}>
          <label>
            当前密码
            <input
              id="pwd-old"
              type="password"
              placeholder="请输入当前密码"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
            />
          </label>
          <label>
            新密码（至少 6 位）
            <input
              id="pwd-new"
              type="password"
              placeholder="请输入新密码"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>
          <label>
            确认新密码
            <input
              id="pwd-new2"
              type="password"
              placeholder="请再次输入新密码"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </label>
        </div>

        <div id="pwd-err" style={{ color: '#ff7a8a', fontSize: 11.5, marginTop: 8, minHeight: 16 }}>
          {error}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
          <button type="button" className="ctrl small" id="pwd-cancel" onClick={() => twinStore.closePasswordModal()}>
            取消
          </button>
          <button type="button" className="ctrl small go" id="pwd-save" disabled={saving} onClick={handleSave}>
            {saving ? '提交中…' : '确认修改'}
          </button>
        </div>
      </div>
    </div>
  );
}
