import React, { useEffect, useState, type FormEvent } from 'react';
import { apiJson } from '../api/adminApi';
import { twinStore, useTwinSelector } from '../store/twinStore';
import type { AdminUser, DemoAccount } from '../../types/twin';

export function AuthGate() {
  const open = useTwinSelector((s) => s.authGateOpen);
  const [accounts, setAccounts] = useState<DemoAccount[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pickedUsername, setPickedUsername] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    apiJson<{ accounts?: DemoAccount[] }>('/api/admin/auth/demo-accounts')
      .then((res) => {
        if (!cancelled) {
          setAccounts(res.accounts || []);
          setLoadFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await apiJson<{ user: AdminUser }>('/api/admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(),
          password,
        }),
      });
      document.body.classList.remove('auth-locked');
      twinStore.completeLogin(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={`auth-gate${open ? '' : ' hidden'}`} id="auth-gate">
      <div className="auth-card">
        <div className="auth-brand">
          <h2>
            云翼农飞 <span>后台权限登录</span>
          </h2>
          <p>请登录后按岗位权限访问对应业务模块 · 未登录不加载任何调度与运营数据</p>
        </div>

        <form className="auth-form" id="auth-form" onSubmit={handleSubmit}>
          <label>
            登录账号
            <input
              id="auth-username"
              autoComplete="username"
              placeholder="请输入后台账号（如 admin / role_a / role_c）"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
          <label>
            登录密码
            <input
              id="auth-password"
              type="password"
              autoComplete="current-password"
              placeholder="请输入密码"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <div className={`auth-err${error ? ' on' : ''}`} id="auth-error">
            {error}
          </div>
          <button className="auth-submit" id="auth-submit" type="submit" disabled={submitting}>
            {submitting ? '正在登录…' : '登录进入控制台'}
          </button>
        </form>

        <div className="auth-demo-wrap">
          <div className="auth-demo-head">
            <span>演示账号快捷填充（点击自动填入，再点登录）</span>
            <span style={{ color: '#69859e' }}>统一库隔离认证</span>
          </div>
          <div className="auth-demo-grid" id="auth-demo-grid">
            {loadFailed ? (
              <div className="muted small">无法加载演示账号提示</div>
            ) : (
              accounts.map((a) => (
                <button
                  key={a.username}
                  type="button"
                  className={`auth-demo-btn${a.isSuper ? ' super' : ''}${pickedUsername === a.username ? ' picked' : ''}`}
                  data-demo-user={a.username}
                  data-demo-pwd={a.hintPassword}
                  onClick={() => {
                    setUsername(a.username);
                    setPassword(a.hintPassword);
                    setPickedUsername(a.username);
                    setError('');
                  }}
                >
                  <b>
                    {a.displayName}（{a.username}）
                  </b>
                  <span>
                    密码 {a.hintPassword} · {a.roleDesc}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
