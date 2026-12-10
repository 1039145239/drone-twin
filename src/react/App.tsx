import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { useTwinSelector } from './store/twinStore';
import { AuthGate } from './components/AuthGate';
import { UserBar } from './components/UserBar';
import { PasswordModal } from './components/PasswordModal';
import { RbacModal } from './components/RbacModal';
import { DroneDetailModal } from './components/DroneDetailModal';
import { GlobalBPopup } from './components/GlobalBPopup';
import { RoleCView } from './components/RoleCView';
import { RoleBView } from './components/RoleBView';
import { RoleAView } from './components/RoleAView';
import { RoleDView } from './components/RoleDView';
import { DroneProfileModal } from './components/DroneProfileModal';
import { AppDialogHost } from './components/AppDialogHost';
import { YunyiAgentDock } from './components/YunyiAgentDock';

interface BoundaryState {
  hasError: boolean;
  message: string;
}

class ReactErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { hasError: true, message: error.message || 'React UI error' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[react-ui]', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            position: 'fixed',
            bottom: 12,
            right: 12,
            zIndex: 9999,
            padding: '8px 12px',
            borderRadius: 8,
            background: 'rgba(180, 35, 35, 0.92)',
            color: '#fff',
            fontSize: 12,
          }}
        >
          React 界面异常：{this.state.message}
        </div>
      );
    }
    return this.props.children;
  }
}

function BridgeStatus() {
  const role = useTwinSelector((s) => s.role);
  const authUser = useTwinSelector((s) => s.authUser);
  const ts = useTwinSelector((s) => s.snapshot?.ts ?? 0);

  return (
    <span
      data-react-bridge="ready"
      data-role={role}
      data-user={authUser?.username ?? ''}
      data-snap-ts={ts}
      hidden
    />
  );
}

export function App() {
  return (
    <ReactErrorBoundary>
      <BridgeStatus />
      <UserBar />
      <RoleCView />
      <RoleBView />
      <RoleAView />
      <RoleDView />
      <GlobalBPopup />
      <DroneDetailModal />
      <DroneProfileModal />
      <PasswordModal />
      <RbacModal />
      <AuthGate />
      <AppDialogHost />
      <YunyiAgentDock />
    </ReactErrorBoundary>
  );
}
