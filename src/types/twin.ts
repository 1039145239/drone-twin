export type AdminRole = 'A' | 'B' | 'C' | 'D';

export interface AdminUser {
  id?: string | number;
  username: string;
  displayName: string;
  isSuper: boolean;
  permissions: AdminRole[];
}

export interface AdminUserRecord {
  id: string;
  username: string;
  displayName: string;
  isSuper: boolean;
  permissions: AdminRole[];
  status: 'active' | 'disabled' | string;
}

export interface DemoAccount {
  username: string;
  displayName: string;
  hintPassword: string;
  roleDesc: string;
  isSuper: boolean;
}

export interface PlanMeta {
  orderId: string;
  fromName: string;
  toName: string;
  routeDistM: number;
  estBatteryPct: number;
  etaTargetAt: number | null;
  etaSec: number;
  bConfirmed: boolean;
  dispatchMode: 'auto' | 'confirm_b' | string;
}

export interface DroneSnapshot {
  id: string;
  lon: number;
  lat: number;
  alt: number;
  heading: number;
  status: string;
  stage: string | null;
  orderId: string | null;
  legTarget: 'pickup' | 'dest';
  distToPickupM: number;
  legDistM: number;
  legEtaSec: number;
  distToDestM: number;
  etaSec: number;
  speedMps: number;
  vz: number;
  vx: number;
  manFwd: number;
  accelNorm: number;
  bankNorm: number;
  cumDistM: number;
  stationDistM: number;
  payloadLoaded: boolean;
  hatchLocked: boolean;
  offRoute: boolean;
  nfzZoneId: string | null;
  nfzZoneName: string | null;
  detourActive: boolean;
  manual: boolean;
  manualHolder: string | null;
  battery: number;
  rangeKm: number;
  model: string;
  maxPayloadKg: number;
  reviewStatus: string;
  homeId: string | null;
  homeName: string | null;
  locationName: string;
  weeklySlots: string;
  opsDays: number;
  ageYears: number;
  batteryCycles: number;
  isAged: boolean;
  airspaceZone: string;
  radiusKm: number;
  unitCost: number | null;
  healthScore: number;
  lossScore: number;
  opsScore: number;
  lastMaint: string;
  insuranceExpiry: string;
  totalFlights: number;
  planMeta: PlanMeta | null;
  task: string | null;
  landed: boolean;
  fromId: string | null;
  toId: string | null;
  legFrom: [number, number] | null;
  legTo: [number, number] | null;
  routeWaypoints: [number, number][] | null;
}

export interface OrderItem {
  id: string;
  from_port: string;
  to_port: string;
  fromName?: string;
  toName?: string;
  weight_kg: number;
  status: string;
  priority: string;
  hold?: boolean;
  assignedDrone?: string | null;
  confirmStatus?: string;
  dispatchMode?: string;
  taskChainStage?: string;
  paymentStatus?: string;
  extra?: Record<string, unknown>;
}

export interface AwaitingBOrder {
  id: string;
  taskId?: string | number | null;
  from_port: string;
  to_port: string;
  fromName?: string;
  toName?: string;
  weight_kg: number;
  droneId: string;
  model?: string;
  serviceType?: string;
  source?: string;
  receiverName?: string;
  cargoName?: string;
  routeDistM?: number;
  estBatteryPct?: number;
  batteryOk?: boolean;
  batteryPct?: number;
  healthOk?: boolean;
  healthScore?: number;
  windOk?: boolean;
  windMps?: number;
  nfzClear?: boolean;
  operationOk?: boolean;
  preflightOk?: boolean;
  preflightBlockers?: string[];
  remainSec: number;
  timedOut: boolean;
}

export interface NoFlyZonePoint {
  lon: number;
  lat: number;
}

export interface NoFlyZone {
  id: string;
  name: string;
  shape: 'circle' | 'polygon' | string;
  lon?: number;
  lat?: number;
  radiusM?: number;
  polygon?: NoFlyZonePoint[];
  active: boolean;
  hidden?: boolean;
}

export interface AlertItem {
  id?: string;
  ts: number;
  severity: 'info' | 'warn' | 'critical' | string;
  code: string;
  title: string;
  detail?: string;
  droneId?: string | null;
  orderId?: string | null;
}

export interface ConflictItem {
  a: string;
  b: string;
  dist?: number;
  dv?: number;
  hDist?: number;
  vDist?: number;
}

export interface MaintAdviceItem {
  droneId: string;
  cycles: number;
  maxCycles: number;
  level: 'warn' | 'critical' | string;
  advice: string;
}

export interface PortItem {
  id: string;
  name: string;
  lon?: number;
  lat?: number;
  role?: string;
}

export interface MatchGateResult {
  ok: boolean;
  detail?: string;
}

export interface MatchCandidate {
  drone: string;
  reject?: string;
  is_aged?: boolean;
  dist_m?: number;
  battery?: number;
  unit_cost?: number;
  est_margin?: number;
  score: number;
  gates?: Record<string, MatchGateResult>;
}

export interface OrderMatchPending {
  order: {
    id: string;
    from_port: string;
    to_port: string;
    weight_kg: number;
  };
  candidates: MatchCandidate[];
}

export interface WeatherLandBatch {
  batchNo: string;
  done: number;
  total: number;
  remainSec: number;
}

export interface TwinSnapshot {
  ts: number;
  timeScale: number;
  cruiseMps: number;
  autoConfirmOrders?: boolean;
  defaultDispatchMode?: 'auto' | 'confirm_b' | string;
  count: number;
  moving: number;
  dispatched: number;
  completed: number;
  drones: DroneSnapshot[];
  orders: OrderItem[];
  awaitingBOrders?: AwaitingBOrder[];
  orderStats?: {
    unconfirmed: number;
    pending: number;
    assigned: number;
    delivered: number;
    total: number;
  };
  weatherMeltdown?: {
    active: boolean;
    reason?: string;
    landBatches?: WeatherLandBatch[];
  };
  noflyZones: NoFlyZone[];
  alerts: Array<AlertItem & { level?: string }>;
  matchMetrics?: {
    lastElapsedMs: number;
    avgElapsedMs: number;
    approvedCount: number;
  };
  conflicts: ConflictItem[];
}
