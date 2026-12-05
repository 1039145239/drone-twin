import { useSyncExternalStore } from 'react';
import type { AdminRole, AdminUser, LedgerDevice, OrderItem, PortItem, TwinSnapshot } from '../../types/twin';

export interface TwinStoreState {
  authUser: AdminUser | null;
  authGateOpen: boolean;
  role: AdminRole;
  snapshot: TwinSnapshot | null;
  orders: OrderItem[];
  ports: PortItem[];
  selectedDroneId: string | null;
  bCamMode: 'chase' | 'fpv' | null;
  bManualDroneId: string | null;
  bManualRouteBlocked: boolean;
  selectedVillage: { id?: string; name?: string } | null;
  detailDroneId: string | null;
  passwordModalOpen: boolean;
  rbacModalOpen: boolean;
  profileModalOpen: boolean;
  profileModalTarget: LedgerDevice | null;
}

type Listener = () => void;

let state: TwinStoreState = {
  authUser: null,
  authGateOpen: false,
  role: 'C',
  snapshot: null,
  orders: [],
  ports: [],
  selectedDroneId: null,
  bCamMode: null,
  bManualDroneId: null,
  bManualRouteBlocked: false,
  selectedVillage: null,
  detailDroneId: null,
  passwordModalOpen: false,
  rbacModalOpen: false,
  profileModalOpen: false,
  profileModalTarget: null,
};

let pendingAuthResolvers: Array<(user: AdminUser) => void> = [];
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

  waitForLogin(): Promise<AdminUser> {
    if (!state.authGateOpen) {
      state = { ...state, authGateOpen: true };
      emit();
    }
    return new Promise((resolve) => {
      pendingAuthResolvers.push(resolve);
    });
  },

  completeLogin(user: AdminUser) {
    state = { ...state, authUser: user, authGateOpen: false };
    emit();
    const resolvers = pendingAuthResolvers;
    pendingAuthResolvers = [];
    for (const r of resolvers) r(user);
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

  setOrders(orders: OrderItem[]) {
    state = { ...state, orders };
    emit();
  },

  setPorts(ports: PortItem[]) {
    state = { ...state, ports };
    emit();
  },

  setSelectedDroneId(selectedDroneId: string | null) {
    if (state.selectedDroneId === selectedDroneId) return;
    state = { ...state, selectedDroneId };
    emit();
  },

  setBCamMode(bCamMode: 'chase' | 'fpv' | null) {
    if (state.bCamMode === bCamMode) return;
    state = { ...state, bCamMode };
    emit();
  },

  setBManualDroneId(bManualDroneId: string | null) {
    if (state.bManualDroneId === bManualDroneId) return;
    state = { ...state, bManualDroneId };
    emit();
  },

  setBManualRouteBlocked(bManualRouteBlocked: boolean) {
    if (state.bManualRouteBlocked === bManualRouteBlocked) return;
    state = { ...state, bManualRouteBlocked };
    emit();
  },

  setSelectedVillage(selectedVillage: { id?: string; name?: string } | null) {
    state = { ...state, selectedVillage };
    emit();
  },

  openProfileModal(target: LedgerDevice | null = null) {
    state = { ...state, profileModalOpen: true, profileModalTarget: target };
    emit();
  },

  closeProfileModal() {
    if (!state.profileModalOpen) return;
    state = { ...state, profileModalOpen: false, profileModalTarget: null };
    emit();
  },

  pickDrone(droneId: string | null) {
    if (!droneId || (state.selectedDroneId === droneId && state.bCamMode === 'chase')) {
      state = { ...state, selectedDroneId: null, bCamMode: null };
      emit();
      window.dispatchEvent(new CustomEvent('twin:select', { detail: { id: null } }));
      window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: null } }));
      return;
    }
    state = { ...state, selectedDroneId: droneId, bCamMode: 'chase' };
    emit();
    window.dispatchEvent(new CustomEvent('twin:select', { detail: { id: droneId, fly: true } }));
    window.dispatchEvent(new CustomEvent('twin:follow', { detail: { id: droneId, mode: 'chase' } }));
  },

  openDroneDetailModal(droneId: string) {
    state = { ...state, detailDroneId: droneId };
    emit();
  },

  closeDroneDetailModal() {
    if (!state.detailDroneId) return;
    state = { ...state, detailDroneId: null };
    emit();
  },

  openPasswordModal() {
    if (state.passwordModalOpen) return;
    state = { ...state, passwordModalOpen: true };
    emit();
  },

  closePasswordModal() {
    if (!state.passwordModalOpen) return;
    state = { ...state, passwordModalOpen: false };
    emit();
  },

  openRbacModal() {
    if (!state.authUser?.isSuper || state.rbacModalOpen) return;
    state = { ...state, rbacModalOpen: true };
    emit();
  },

  closeRbacModal() {
    if (!state.rbacModalOpen) return;
    state = { ...state, rbacModalOpen: false };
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
