import { useSyncExternalStore } from 'react';

export type CPoolStage = 'empty' | 'raw' | 'classified';

export interface CPoolState {
  stage: CPoolStage;
  importedIds: string[];
  revealCount: number;
  revealing: boolean;
  ruleRunSeq: number;
}

let state: CPoolState = {
  stage: 'empty',
  importedIds: [],
  revealCount: 0,
  revealing: false,
  ruleRunSeq: 0,
};

const listeners = new Set<() => void>();
let revealTimer: number | null = null;

function emit() {
  for (const fn of listeners) fn();
}

function clearRevealTimer() {
  if (revealTimer !== null) {
    window.clearInterval(revealTimer);
    revealTimer = null;
  }
}

export const cPoolStore = {
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  getState() {
    return state;
  },
  resetToEmpty() {
    clearRevealTimer();
    state = {
      stage: 'empty',
      importedIds: [],
      revealCount: 0,
      revealing: false,
      ruleRunSeq: state.ruleRunSeq,
    };
    emit();
  },
  placeImportedDrones(ids: string[]) {
    clearRevealTimer();
    const merged = Array.from(new Set([...state.importedIds, ...ids.filter(Boolean)]));
    state = {
      stage: 'raw',
      importedIds: merged,
      revealCount: merged.length,
      revealing: false,
      ruleRunSeq: state.ruleRunSeq,
    };
    emit();
  },
  startRuleBaseReveal(totalCount: number) {
    clearRevealTimer();
    const target = Math.max(0, totalCount);
    const nextSeq = state.ruleRunSeq + 1;
    state = {
      ...state,
      stage: 'classified',
      revealCount: target > 0 ? 1 : 0,
      revealing: target > 1,
      ruleRunSeq: nextSeq,
    };
    emit();
    if (target <= 1) return;
    let cur = 1;
    revealTimer = window.setInterval(() => {
      cur += 1;
      if (cur >= target) {
        clearRevealTimer();
        state = {
          ...state,
          stage: 'classified',
          revealCount: target,
          revealing: false,
        };
      } else {
        state = {
          ...state,
          stage: 'classified',
          revealCount: cur,
          revealing: true,
        };
      }
      emit();
    }, 150);
  },
  finishRevealImmediately(totalCount: number) {
    clearRevealTimer();
    state = {
      ...state,
      stage: 'classified',
      revealCount: Math.max(state.importedIds.length, totalCount),
      revealing: false,
    };
    emit();
  },
};

export function useCPoolState() {
  return useSyncExternalStore(cPoolStore.subscribe, cPoolStore.getState, cPoolStore.getState);
}
