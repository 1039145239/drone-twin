declare module '../droneProfileFields.mjs' {
  export const deviceModels: Array<{ name: string; payload: number; unitCost: number }>;
  export function defaultUnitCostForModel(model?: string, maxPayloadKg?: number): number;
  export const profileNumbers: Record<string, { label: string; min: number; max: number; decimals: number }>;
  export const profileText: Record<string, { label: string; max: number; required?: boolean }>;
  export function profileNumber(value: unknown): number;
  export function profileFieldError(field: string, value: unknown, today?: string): string;
}

declare module '../weeklyRoster.mjs' {
  export interface RosterSlot {
    days: number[];
    start: number | null;
    end: number | null;
  }
  export const weekdays: string;
  export const minutesPerDay: number;
  export function clockMinutes(raw: string): number | null;
  export function readWeeklyRoster(raw: unknown): RosterSlot[] | null;
  export function formatRosterTime(minutes: number): string;
  export function formatWeeklyRoster(slots: Array<{ days: number[]; start: number; end: number }>): string;
}
