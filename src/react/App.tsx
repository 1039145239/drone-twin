import React, { Component, useEffect, type ErrorInfo, type ReactNode } from 'react';
import { useTwinSelector } from './store/twinStore';
import { cPoolStore } from './store/cPoolStage';
import { showAlert } from './utils/dialog';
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

const DEMO_HIDE_CLASSES = ['demo-hide-fleet', 'demo-hide-orders', 'demo-hide-ai'] as const;

/**
 * 比赛答辩专用无痕显隐快捷键（无任何界面提示或角标）：
 * - Alt+H：一键隐藏/恢复全部三项（运力池 + 订单池 + AI 功能）
 * - Alt+1：单独显隐 运力池（#panel-left）
 * - Alt+2：单独显隐 订单池（C 岗 #panel-right）
 * - Alt+3：单独显隐 AI 功能（云翼智脑悬浮光球与抽屉）
 */
function PresentationHotkeys() {
  const role = useTwinSelector((s) => s.role);
  const importedIds = useTwinSelector((s) => s.snapshot?.importedDroneIds);
  useEffect(() => {
    if (importedIds) cPoolStore.syncImportedDrones(importedIds);
  }, [importedIds]);
  const authUser = useTwinSelector((s) => s.authUser);
  const authGateOpen = useTwinSelector((s) => s.authGateOpen);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!authUser || authGateOpen) {
      document.body.classList.remove(...DEMO_HIDE_CLASSES);
      return;
    }

    const notifyHideAi = () => {
      window.dispatchEvent(new CustomEvent('twin:demo-hide-ai'));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const cls = document.body.classList;
      if (e.code === 'KeyH') {
        e.preventDefault();
        const allHidden = DEMO_HIDE_CLASSES.every((c) => cls.contains(c));
        if (allHidden) {
          cls.remove(...DEMO_HIDE_CLASSES);
        } else {
          cls.add(...DEMO_HIDE_CLASSES);
          notifyHideAi();
        }
        return;
      }

      if (e.code === 'Digit1' || e.code === 'Numpad1') {
        e.preventDefault();
        cls.toggle('demo-hide-fleet');
        return;
      }

      if (e.code === 'Digit2' || e.code === 'Numpad2') {
        e.preventDefault();
        cls.toggle('demo-hide-orders');
        return;
      }

      if (e.code === 'Digit3' || e.code === 'Numpad3') {
        e.preventDefault();
        const nowHidden = cls.toggle('demo-hide-ai');
        if (nowHidden) notifyHideAi();
        return;
      }

      if (e.code === 'KeyR' && role === 'C' && !e.repeat) {
        e.preventDefault();
        void cPoolStore.updateImport([]).catch(() => showAlert('运力池重置失败，请重试'));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [authUser, authGateOpen, role]);

  return null;
}

export function App() {
  return (
    <ReactErrorBoundary>
      <BridgeStatus />
      <PresentationHotkeys />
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
