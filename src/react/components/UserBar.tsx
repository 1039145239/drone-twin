import React from 'react';
import { createPortal } from 'react-dom';
import { twinStore, useTwinSelector } from '../store/twinStore';
import { HoloLiveClock } from './HoloVisuals';

declare global {
  interface Window {
    DroneStreamBus?: {
      disconnect?: () => void;
    };
  }
}

export function UserBar() {
  const user = useTwinSelector((s) => s.authUser);
  const hudHost =
    typeof document !== 'undefined'
      ? document.getElementById('topbar-user-slot') || document.querySelector('.hud')
      : null;

  async function handleLogout() {
    try {
      await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'include' });
    } catch {
      /* ignore */
    }
    window.DroneStreamBus?.disconnect?.();
    location.replace('/');
  }

  const bar = (
    <>
      <HoloLiveClock />
      <div
        className="user-bar"
        id="user-bar"
        style={{ display: user ? 'flex' : 'none' }}
      >
        <span className="ub-name" id="ub-name">
          {user ? user.displayName : '--'}
        </span>
        <span className="ub-perms" id="ub-perms">
          {user?.isSuper ? (
            <span className="ub-tag super">超管</span>
          ) : (
            (user?.permissions || []).map((p) => (
              <span key={p} className="ub-tag">
                {p}岗
              </span>
            ))
          )}
        </span>
        <button
          type="button"
          className="super-btn"
          id="ub-rbac-btn"
          style={{ display: user?.isSuper ? 'inline-block' : 'none' }}
          onClick={() => twinStore.openRbacModal()}
        >
          权限
        </button>
        <button type="button" id="ub-pwd-btn" onClick={() => twinStore.openPasswordModal()}>
          改密
        </button>
        <button type="button" className="logout-btn" id="ub-logout-btn" onClick={handleLogout}>
          退出
        </button>
      </div>
    </>
  );

  return hudHost ? createPortal(bar, hudHost) : bar;
}
