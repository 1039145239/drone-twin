import { useSyncExternalStore } from 'react';
import type { AdminRole, AdminUser, TwinSnapshot } from '../../types/twin';

export interface TwinStoreState {
  authUser: AdminUser | null;
  role: AdminRole;
  snapshot: TwinSnapshot | null;
  selectedDroneId: string | null;
}

type Listener = () => void;

let state: TwinStoreState = {
  authUser: null,
  role: 'C',
  snapshot: null,
  selectedDroneId: null,
};

const listeners = new Set<Listener>();

function emit() {
  for (const fn of listeners) fn();
}

export const twinStore = {
  getState(): TwinStoreState {
    return state;
  },

  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setAuthUser(authUser: AdminUser | null) {
    if (state.authUser === authUser) return;
    state = { ...state, authUser };
    emit();
  },

  setRole(role: AdminRole) {
    if (state.role === role) return;
    state = { ...state, role };
    emit();
  },

  setSnapshot(snapshot: TwinSnapshot | null) {
    state = { ...state, snapshot };
    emit();
  },

  setSelectedDroneId(selectedDroneId: string | null) {
    if (state.selectedDroneId === selectedDroneId) return;
    state = { ...state, selectedDroneId };
    emit();
  },
};

/**
 * Subscribe to a slice of TwinStore. Selector must return a primitive or stable
 * object reference from state (avoid allocating a new object/array per call).
 */
export function useTwinSelector<T>(selector: (s: TwinStoreState) => T): T {
  return useSyncExternalStore(
    twinStore.subscribe,
    () => selector(twinStore.getState()),
    () => selector(twinStore.getState())
  );
}
