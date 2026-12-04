import React, { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from './App';
import { twinStore } from './store/twinStore';
import type { AdminRole } from '../types/twin';

let rootInstance: Root | null = null;
let bridgeBound = false;

export function mountReactOverlay(container: HTMLElement | null) {
  if (!container) return;

  if (!bridgeBound) {
    bridgeBound = true;
    window.addEventListener('twin:select', (e: Event) => {
      const detail = (e as CustomEvent<{ id?: string | null }>).detail;
      twinStore.setSelectedDroneId(detail?.id ?? null);
    });
    window.addEventListener('twin:role-changed', (e: Event) => {
      const detail = (e as CustomEvent<{ role?: AdminRole }>).detail;
      if (detail?.role) twinStore.setRole(detail.role);
    });
    window.addEventListener('twin:follow-changed', (e: Event) => {
      const detail = (e as CustomEvent<{ mode?: 'chase' | 'fpv' | null }>).detail;
      twinStore.setBCamMode(detail?.mode ?? null);
    });
    window.addEventListener('twin:follow', (e: Event) => {
      const detail = (e as CustomEvent<{ id?: string | null; mode?: 'chase' | 'fpv' | null }>).detail;
      twinStore.setBCamMode(detail?.id ? (detail?.mode || 'chase') : null);
    });
    window.addEventListener('twin:village-select', (e: Event) => {
      const detail = (e as CustomEvent<{ id?: string; name?: string }>).detail;
      if (detail) twinStore.setSelectedVillage(detail);
    });
  }

  if (!rootInstance) {
    rootInstance = createRoot(container);
    rootInstance.render(
      <StrictMode>
        <App />
      </StrictMode>
    );
  }
}

export { twinStore };
