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

export interface DronePreflightSummary {
  routeDistM: number;
  estBatteryPct: number;
  batteryPct: number;
  batteryOk: boolean;
  healthScore: number;
  healthOk: boolean;
  windMps: number;
  windOk: boolean;
  nfzClear: boolean;
  nfzNote?: string;
  operationOk: boolean;
  operationNote?: string;
  preflightOk: boolean;
  preflightBlockers?: string[];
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
  paused?: boolean;
  faultFrozen?: boolean;
  maintenanceFrozen?: boolean;
  faultIncidentId?: string | null;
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
  yearSorties?: number;
  healthScore: number;
  lossScore: number;
  opsScore: number;
  lastMaint: string;
  insuranceExpiry: string;
  uomRegistered?: boolean;
  uomRegNo?: string;
  pilotCertified?: boolean;
  pilotCertNo?: string;
  totalFlights: number;
  planMeta: PlanMeta | null;
  preflight?: DronePreflightSummary | null;
  task: string | null;
  landed: boolean;
  fromId: string | null;
  toId: string | null;
  legFrom: [number, number] | null;
  legTo: [number, number] | null;
  routeWaypoints: [number, number][] | null;
  mergeIds?: string[];
  chainedOrderIds?: string[];
}

export interface OrderItem {
  displayId?: string;
  sourceNumbers?: string[];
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
  needsSplitConfirm?: boolean;
  suggestedBatches?: number;
  maxPayloadCap?: number;
  reason?: string | null;
  extra?: Record<string, unknown>;
}

export interface AwaitingBOrder {
  displayId?: string;
  combinedIds?: string[];
  combinedKg?: number;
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

export interface LedgerDevice {
  droneId: string;
  model: string;
  pilotName?: string;
  pilotPhone?: string;
  maxPayloadKg: number;
  radiusKm: number;
  homePort?: string;
  weeklySlots: string;
  airspaceZone?: string;
  serviceTypes?: string;
  preferredRoutes?: string;
  unitCost?: number;
  batteryCycles: number;
  insuranceExpiry?: string;
  lastMaint?: string;
  completenessPct?: number;
  healthScore: number;
  reviewStatus: 'pending' | 'approved' | 'rejected' | string;
  rejectReason?: string;
  source?: string;
  uomRegistered?: boolean;
  uomRegNo?: string;
  pilotCertified?: boolean;
  pilotCertNo?: string;
}

export interface FarmerRecord {
  canCredit?:boolean; creditLimit?:number; purposeBlock?:string; demoPurpose?:string;
  id: string;
  name: string;
  maskedPhone: string;
  villageName: string;
  certStatus: 'pending' | 'approved' | 'rejected' | 'unverified' | string;
  certRealName?: string;
  certIdMasked?: string;
  certSubmittedAt?: string;
  certReviewedBy?: string;
  certRejectReason?: string;
}

export interface FarmerListResponse {
  farmers: FarmerRecord[];
  counts?: { pending?: number; total?: number };
}

export interface CostParam {
  purchase_price: number;
  amort_years?: number;
  battery_price: number;
  battery_cycles: number;
  battery_count?: number;
  insurance_year?: number;
  annual_trips: number;
  pilot_year: number;
  revenue_trip: number;
}

export interface AnalyticsVillageStat {
  id: string;
  name: string;
  orders: number;
  delivered: number;
  onTimeRate: number | null;
  kg: number;
  acres: number;
  settledRevenue: number;
  creditPending: number;
  cost: number;
  profit: number | null;
}

export interface AnalyticsComparePoint {
  label: string;
  predOrders: number;
  actualOrders: number;
  deliveredSorties?: number;
  predProfit: number;
  actualCost?: number | null;
  liCost?: number | null;
  actualProfit: number | null;
  liProfit?: number | null;
  undatedSorties?: boolean;
}

export interface ModelCostItem {
  model: string;
  purchase_price: number;
  battery_price: number;
  battery_cycles: number;
  insurance_year: number;
  pilot_year: number;
  amort_years: number;
  battery_count: number;
  annual_sorties?: number;
  depreciation: number;
  perTripBattery: number;
  annualBattery?: number;
  annualFixed: number;
}

export interface DroneEconomicsItem {
  droneId: string;
  model: string;
  pilotName: string;
  reviewStatus: string;
  yearSorties: number;
  monthSorties: number;
  yearRevenue: number;
  yearReceivable: number;
  depreciation: number;
  insuranceYear: number;
  pilotYear: number;
  perTripBattery: number;
  annualFixed: number;
  annualBattery: number;
  annualTotalCost: number;
  yearProfit: number;
  perTripCost: number | null;
  nextSortieCost: number;
}

export interface PlatformAnnualSummary {
  year: number;
  fleetCount: number;
  totalSorties: number;
  actualDeliveredSorties?: number;
  totalRevenue: number;
  totalReceivable: number;
  totalFixedCost: number;
  totalBatteryCost: number;
  annualBatteryDiff?: number;
  totalCost: number;
  totalProfit: number;
  variableCostPerSortie?: number;
  totalTripNetIncome?: number;
  avgTripNetIncome?: number;
  annualRealProfit?: number;
  breakevenSorties?: number | null;
  avgUnitCost: number | null;
  monthFixedCost: number;
  monthBatteryCost: number;
  monthTotalCost: number;
  monthProfit: number;
}

export interface AnalyticsPayload {
  fixedTotal: number;
  perTripBattery: number;
  trips: number;
  perTripCost: number;
  platformAvgUnitCost?: number;
  revenueTrip: number;
  suggestedPriceRange?: [number, number];
  costBreakdown?: Array<{ label: string; value: number; color: string }>;
  villageStats?: AnalyticsVillageStat[];
  monthlySummary?: {
    orders: number;
    delivered: number;
    receivable: number;
    cashReceived: number;
    settledRevenue: number;
    deliveredSorties?: number;
    flightCost: number;
    batteryCost?: number;
    undatedSorties?: number;
    fixedShare: number;
    avgUnitCost?: number;
    profit: number | null;
  };
  demoOpening?: { net: number; revenue: number } | null;
  platformAnnualSummary?: PlatformAnnualSummary;
  modelCosts?: ModelCostItem[];
  droneEconomics?: DroneEconomicsItem[];
  liComparison?: {
    liPerTripCost: number;
    platformPerTripCost: number;
    savingPerTrip: number;
    savingPct: number;
    liMonthlyFlightCost: number;
    liMonthlyProfit: number | null;
    monthlyProfitDiff: number | null;
  };
  compare?: {
    daily?: AnalyticsComparePoint[];
    weekly?: AnalyticsComparePoint[];
  };
  months?: Array<{ month: string; histCost: number; curCost: number; histRev: number; curRev: number }>;
  extendedInsights?: {
    pipeline: {
      deviceOnlineRatePct: number;
      todayTelemetryCount: number;
      anomalyCount: number;
      cleanRatePct: number;
      stages: Array<{ key: string; label: string; count: number; status: 'ok' | 'warn'; targetTab: string }>;
    };
    collectionAnomalies: Array<{
      id: string;
      ts: string;
      droneId: string;
      tag: string;
      severity: 'bad' | 'warn';
      detail: string;
    }>;
    dynamicPricing: Array<{
      label: string;
      demandFactor: number;
      unitCost: number;
      suggestedPrice: number;
      marginPct: number;
    }>;
    demandForecast: Array<{
      label: string;
      predictedOrders: number;
      historyAvg: number;
      upperBand: number;
    }>;
    livePeakCompare: Array<{
      label: string;
      current: number;
      history: number;
      threshold: number;
      isPeakAlert: boolean;
    }>;
    spatioTemporal: {
      villages: string[];
      matrix: Array<{ period: string; cells: Array<{ village: string; orders: number }> }>;
      recommendation: string;
    };
    taskCostBatches: Array<{
      batchId: string;
      route: string;
      durationMin: number;
      durationCost: number;
      batteryWearCost: number;
      maintFreqCost: number;
      manualInterveneMin: number;
      manualCost: number;
      totalTaskCost: number;
      actualPrice: number;
      suggestedPrice: number;
      margin: number;
    }>;
    energyTrend: Array<{ label: string; actualWh: number; nominalWh: number }>;
    autoMaintPlans: Array<{
      id: string;
      droneId: string;
      model: string;
      priority: 'high' | 'medium';
      cycles: number;
      healthScore: number;
      planItem: string;
      window: string;
      estDowntimeMin: number;
    }>;
  };
  sensitivity?: {
    model?: {
      trips: number;
      breakeven: number;
      perTripCost: number;
    };
    elasticity?: Array<{ demand: number; profit: number }>;
  };
}

export interface MonitorPayload {
  status: 'normal' | 'abnormal' | 'waiting' | string;
  todayNormal?: boolean;
  conclusion?: string;
  cards: Array<{ key: string; label: string; value: string | number; sub?: string; tone?: string }>;
  todos?: Array<{ level: string; title: string; detail: string; actionType?: string; targetId?: string }>;
}

export interface HealthPayload {
  droneId: string;
  model: string;
  pilotName: string;
  reviewStatus: string;
  tier: { level: string; score: number; color: string; reason: string };
  radar: Array<{ label: string; score: number; wear: number }>;
  batteryCurve: Array<{ cycles: number; capPct: number }>;
  currentBatteryCycles: number;
  maxBatteryCycles: number;
  wearRecords: {
    totalFlights: number;
    opsDays: number;
    cumDistKm: number | null;
    faultCount: number;
    alertCount: number;
    mileageSince?: string;
    platformAvailability: string;
    pilotAdvice: string;
  };
}

export interface DFunnelItem {
  label: string;
  count: number;
}

export interface DHourlyItem {
  hour: number;
  label: string;
  orders: number;
  delivered: number;
}

export interface D1OverviewPayload {
  exceptionTimes: { replacementSec: number | null; splitSec: number | null; landMinutes: number | null };
  level1: {
    ordersToday: number;
    deliveredToday: number;
    onTimeRate: number | null;
    onTimeSamples?: number;
    undatedDelivered?: number;
    pendingSettleCount: number;
    pendingSettleAmount: number;
  };
  level2: {
    monthOrders: number;
    monthDelivered: number;
    monthCashReceived: number;
    monthPendingAmount: number;
    totalSettledAmountAll: number;
    avgTicketPrice: number;
    perTripCost: number;
    perTripProfit: number;
    fleetUtilizationPct: number;
  };
  funnel: DFunnelItem[];
  hourly: DHourlyItem[];
  topRoutes: Array<{ route: string; orders: number; settledAmount: number }>;
  settlementProgress: { ratePct: number; settledCount: number; pendingCount: number };
  pendingStructure: Array<{ label: string; count: number; amount: number }>;
  alerts: Array<{ level: string; title: string; detail?: string }>;
  pendingQueue: Array<{ id: string; route: string; weightKg: number; sortieCount?: number; amount: number }>;
  conclusion: string;
}

export interface D2Item {
  displayId?: string;
  id: string;
  source?: string;
  route: string;
  weightKg: number;
  km: number;
  sortieCount?: number;
  amount: number;
  quote: number;
  received: number;
  serviceType: string;
  formulaText: string;
  baseFee: number;
  weightFee: number;
  distFee: number;
  urgentFee: number;
}

export interface D2WorkbenchPayload {
  items: D2Item[];
  pendingTotalCount: number;
  pendingTotalAmount: number;
  todaySettledCount: number;
  todayCashReceived: number;
  todayRefundedAmount: number;
  pricingRule: { formula: string; notes: string };
  recentSettlements: Array<{
    orderId: string;
    route: string;
    flowLabel: string;
    statusLabel: string;
    actor?: string;
    batchId?: string;
    amount: number;
  }>;
  partialOrders?: Array<{
    id: string;
    route: string;
    deliveredCount: number;
    sortieCount: number;
    cancelledCount: number;
    received: number;
  }>;
}

export interface D3ReconcilePayload {
  archive: { total: number; rows: { orderId: string; droneId: string; systemId: string; status: string; updatedAt: string }[] };
  reconcile: {
    orders: number;
    totalReceivable: number;
    cashReceived: number;
    settledRevenue: number;
    grossReceived: number;
    refundedAmount: number;
    pendingGap: number;
    unfulfilledReceipts: number;
    avgTicketPrice: number;
    perTripCost: number;
    perTripProfit: number;
    breakeven: number;
    utilizationPct: number;
  };
  trend7d: Array<{ label: string; orders: number; delivered: number; settled: number }>;
  anomalyBreakdown: Array<{ label: string; count: number; color: string }>;
  routeDaily: Array<{
    route: string;
    orders: number;
    delivered: number;
    settledCount: number;
    settledAmount: number;
    onTimeRate: number | null;
    onTimeSamples?: number;
  }>;
  auditLogs: Array<{
    ts: number;
    actor: string;
    action_type: string;
    batch_id?: string;
    summary: string;
  }>;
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

export interface MatchComplianceCheck {
  ok: boolean;
  status: string;
  label: string;
  detail: string;
  uomRegistered?: boolean;
  uomRegNo?: string;
  pilotCertified?: boolean;
  pilotCertNo?: string;
}

export interface MatchComplianceGate {
  ok: boolean;
  purpose: MatchComplianceCheck;
  airspace: MatchComplianceCheck;
  realname: MatchComplianceCheck;
}

export interface MatchCandidate {
  previewPath?: Array<{ lon: number; lat: number }>;
  drone: string;
  model?: string;
  reject?: string;
  businessOverrideEligible?: boolean;
  is_aged?: boolean;
  dist_m?: number;
  leg_m?: number;
  dijkstra_dist_m?: number;
  incremental_dist_m?: number;
  dijkstra_detoured?: boolean;
  is_piggyback?: boolean;
  is_downlink_piggyback?: boolean;
  battery?: number;
  unit_cost?: number;
  marginal_cost?: number;
  cost_score?: number;
  path_score?: number;
  total_score_100?: number;
  algo_highlight?: string;
  year_sorties?: number;
  annual_total_cost?: number;
  per_trip_battery?: number;
  est_revenue?: number | null;
  est_margin?: number | null;
  score: number;
  compliance?: MatchComplianceGate;
  gates?: Record<string, MatchGateResult>;
}

export interface SplitConstraintItem {
  ok: boolean;
  label: string;
  detail: string;
}

export interface SplitAssignmentItem {
  sortieIdx: number;
  droneId: string;
  model: string;
  maxPayloadKg: number;
  assignedKg: number;
  loadPct: number;
  distFromM: number;
  legDistM: number;
  marginalCost: number;
  batteryPct: number;
  needPct: number;
  detoured?: boolean;
  constraints: {
    position: SplitConstraintItem;
    battery: SplitConstraintItem;
    schedule: SplitConstraintItem;
    balance: SplitConstraintItem;
  };
}

export interface SplitOptimizationPlan {
  orderId: string;
  fromPort: string;
  toPort: string;
  fromName: string;
  toName: string;
  originalKg: number;
  maxSinglePayloadKg: number;
  requestedBatches?: number | null;
  minRequiredBatches?: number;
  sorties: number;
  weights: number[];
  legDistM: number;
  eligibleCount: number;
  totalFleetCount: number;
  fullyCovered: boolean;
  loadBalancePct: number;
  elapsedMs: number;
  elapsedSec: number;
  algorithmNote: string;
  assignments: SplitAssignmentItem[];
}

export interface OrderMatchPending {
  order: {
    id: string;
    from_port: string;
    to_port: string;
    weight_kg: number;
    dispatchMode?: 'auto' | 'confirm_b';
    extra?: {
      source?: string;
      serviceType?: string;
      cargoName?: string;
      crop?: string;
      farmerName?: string;
      farmerPhone?: string;
      isDownlinkParcel?: boolean;
      parcelClass?: string;
    };
  };
  candidates: MatchCandidate[];
  complianceSummary?: {
    ok: boolean;
    purpose: { ok: boolean; status: string; category?: string; cargo?: string; reason: string };
    airspaceOk: boolean;
    airspacePassCount?: number;
    airspaceDetail: string;
    realnamePassCount: number;
    compliancePassCount: number;
    totalFleet: number;
  };
}

export interface WeatherLandRoute {
  orderId: string;
  fromPort: string;
  toPort: string;
  fromName: string;
  toName: string;
  etaMinutes: number;
  etaCommitText?: string;
  batchNo: string;
}

export interface WeatherLandBatch {
  batchNo: string;
  departText?: string;
  etaCommitText?: string;
  done: number;
  total: number;
  remainSec: number;
  orders?: string[];
}

export interface FleetPolicy {
  autoLowBatteryReturn: boolean;
  lowBatteryThresholdPct: 20 | 30 | 40 | number;
  returnHomeAfterDelivery: boolean;
  cruiseSpeedMode: 'eco' | 'standard' | 'fast';
  manualTakeoffGate?: boolean;
}

export interface FaultIncident {
  id: string;
  droneId: string;
  model: string;
  orderId: string | null;
  step: 'alerted' | 'c_frozen' | 'b_returning' | 'b_landed' | 'b_cooled' | 'b_logged' | 'resolved';
  batteryTempC: number;
  cellDeltaV: number;
  batteryPct: number;
  nearestPortId: string;
  nearestPortName: string;
  nearestDistM: number;
  createdAt: number;
  cooledAt?: number | null;
  loggedAt?: number | null;
  resolvedAt?: number | null;
}

export interface BConflictNotice {
  id: string;
  key: string;
  a: string;
  b: string;
  dist: number;
  dv: number;
  pushedBy: string;
  ts: number;
}

export interface MergeSuggestionCheck {
  ok: boolean;
  label: string;
  detail: string;
}

export interface MergeSuggestionOrderBrief {
  displayId?: string;
  id: string;
  fromPort: string;
  toPort: string;
  fromName: string;
  toName: string;
  weightKg: number;
  serviceType: string;
  serviceLabel: string;
  cargoName: string;
  status: string;
}

export interface MergeSuggestionItem {
  additionalOrders?: MergeSuggestionOrderBrief[];
  pairKey: string;
  mergeType: 'pre_work_piggyback' | 'return_backhaul' | 'scatter_consolidation';
  sceneTitle: string;
  sceneBadge: string;
  droneId: string;
  droneModel: string;
  droneStatus: string;
  primaryOrder: MergeSuggestionOrderBrief | null;
  secondaryOrder: MergeSuggestionOrderBrief;
  corridor: {
    detourPct: number;
    incrementalDistM: number;
    incrementalKm: number;
    totalKm: number;
    workloadKm: number;
    minAnchorDistM: number;
    proximityThresholdM: number;
    sameDirection: boolean;
    note: string;
  };
  metrics: {
    deltaMargin: number;
    secondaryRevenue: number;
    incrementalCost: number;
    batteryReservePct: number;
    currentBatteryPct: number;
    needBatteryPct: number;
    combinedWeightKg: number;
    combinedRevenue: number;
    combinedCost: number;
    combinedNetIncome: number;
    maxPayloadKg: number;
    loadFactorPct: number;
  };
  admission?: MergeSuggestionCheck;
  checks: Record<string, MergeSuggestionCheck>;
  canMerge: boolean;
  rejectReason: string | null;
}

export interface TwinSnapshot {
  ts: number;
  importedDroneIds?: string[];
  timeScale: number;
  cruiseMps: number;
  autoConfirmOrders?: boolean;
  defaultDispatchMode?: 'auto' | 'confirm_b' | string;
  fleetPolicy?: FleetPolicy;
  orderPoolOpen?: boolean;
  mergeProximityM?: number;
  mergeMinBatteryPct?: number;
  mergeMaxOrders?: number;
  mergeGroups?: { ids: string[]; pairKey: string; canMerge: boolean }[];
  mergeSuggestions?: MergeSuggestionItem[];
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
    totalAffected?: number;
    etaCommitText?: string;
    stage?: 'alert' | 'issued' | 'planned' | 'published';
    incidentId?: string;
    freightCount?: number;
    landBatches?: WeatherLandBatch[];
    landRoutes?: WeatherLandRoute[];
  };
  noflyZones: NoFlyZone[];
  alerts: Array<AlertItem & { level?: string }>;
  matchMetrics?: {
    lastElapsedMs: number;
    avgElapsedMs: number;
    approvedCount: number;
  };
  conflicts: ConflictItem[];
  faultIncidents?: FaultIncident[];
  bConflictNotices?: BConflictNotice[];
}
