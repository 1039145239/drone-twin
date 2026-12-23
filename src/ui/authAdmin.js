import { twinStore } from '../react/mountReact.tsx';

export function canControlSpeed(user) {
  return Boolean(user?.isSuper || user?.permissions?.includes('C'));
}

export function applyUserChrome(user) {
  const isSuper = Boolean(user?.isSuper);
  const speedBar = document.getElementById('sim-speed-bar');
  const drawerBtn = document.getElementById('drawer-btn');
  if (speedBar) speedBar.style.display = canControlSpeed(user) ? 'inline-flex' : 'none';
  if (drawerBtn) drawerBtn.style.display = isSuper ? 'inline-flex' : 'none';
}

export async function ensureAdminAuthenticated() {
  try {
    const res = await fetch('/api/admin/auth/me', { credentials: 'include', cache: 'no-store' });
    const me = await res.json().catch(() => ({}));
    if (res.ok && me?.authenticated && me?.user) {
      applyUserChrome(me.user);
      document.body.classList.remove('auth-locked');
      return me.user;
    }
  } catch {
    /* show React login gate */
  }

  document.body.classList.add('auth-locked');
  const user = await twinStore.waitForLogin();
  applyUserChrome(user);
  document.body.classList.remove('auth-locked');
  return user;
}

export function bindUserBarEvents() {
  // UserBar, PasswordModal, and RbacModal are handled declaratively in React components.
}
