const { z } = require('zod');
const { AppError } = require('../lib/errors');
const { profileNumbers, profileText } = require('../../src/droneProfileFields.mjs');

const empty = z.object({});
const text = z.string();
const id = text.trim().min(1);
const optionalText = text.optional();
const numericText = text.trim().regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i).transform(Number);
const number = z.union([z.number(), numericText]).pipe(z.number());
const optionalNumber = number.nullish();
const positiveTinyInt = number.pipe(z.int().min(1).max(127)).nullish();
const nonnegativeNumber = number.pipe(z.number().nonnegative()).nullish();
const count = z.union([z.literal('').transform(() => undefined), numericText.pipe(z.int().nonnegative())]).optional();
const splitBatches = z.union([z.literal('').transform(() => undefined), number.pipe(z.int().min(2).max(8))]).nullish();
const override = z.union([z.literal('').transform(() => 0), numericText.pipe(z.number())]).optional();
const phone = z.union([text, z.int().transform(String)]).pipe(text.trim().regex(/^1\d{10}$/));
const verificationCode = z.union([text.min(1), z.int().transform(String)]);
const mode = z.enum(['auto', 'confirm_b']).optional();
const decision = z.enum(['approved', 'rejected']);
const orderId = { orderId: id };
const droneId = { droneId: id };
const accountId = { id };
const account = {
  displayName: optionalText,
  permissions: z.array(z.enum(['A', 'B', 'C', 'D'])).optional(),
  isSuper: z.boolean().optional(),
};
const settlement = { actor: optionalText, batchId: optionalText };
const dispatch = { ...orderId, mode, droneId: text.nullish() };
const booking = {
  serviceType: z.enum(['lift', 'spray', 'spread', 'patrol', 'downlink']).optional(),
  priority: z.enum(['normal', 'urgent']).optional(),
  schedule: text.nullish(),
  plotName: optionalText,
  acreage: optionalNumber,
};
const profile = {
  ...Object.fromEntries(Object.keys(profileText).map((key) => [key, optionalText])),
  ...Object.fromEntries(Object.keys(profileNumbers).map((key) => [key, optionalNumber])),
  weeklySlots: text.nullish(),
  airspaceZone: text.nullish(),
  serviceTypes: z.union([text, z.array(text)]).nullish(),
  uomRegistered: z.boolean().optional(),
  pilotCertified: z.boolean().optional(),
};
const coordinates = { lon: number, lat: number };
const zone = { name: optionalText, radiusM: optionalNumber, altMinM: optionalNumber, altMaxM: optionalNumber };
const zoneCreate = z.object({
  ...zone, lon: number.optional(), lat: number.optional(), polygon: z.array(z.object(coordinates)).min(3).optional(),
}).superRefine((input, context) => {
  if (input.polygon) return;
  for (const key of ['lon', 'lat']) {
    if (input[key] === undefined) context.addIssue({ code: 'custom', path: [key], message: '圆形空域需要中心坐标' });
  }
});
const accountProfile = { name: id, villageName: optionalText };
const exportDate = z.union([z.literal(''), z.iso.date()]).optional();
const reportExport = z.object({
  type: z.enum(['daily', 'settlement', 'archive', '']).optional(), from: exportDate, to: exportDate,
  preview: z.enum(['', '0', '1']).optional(),
});

const getSchemas = {
  '/api/operations': empty,
  '/api/a/cost-reviews': empty,
  '/api/a/order-rate': empty,
  '/api/orders': z.object({ status: optionalText, limit: count }),
  '/api/orders/score': z.object({ ...orderId, mode, phase: z.enum(['compliance', 'match']).optional() }),
  '/api/orders/split-preview': z.object({ ...orderId, batches: splitBatches }),
  '/api/orders/merge-suggestions': z.object({ proximityM: optionalNumber, pairKey: optionalText, orderIds: text.optional() }),
  '/api/c/import-ledger': empty,
  '/api/events': z.object({ limit: count }),
  '/api/replay': z.object({ sec: count }),
  '/api/a/analytics': z.object({ batteryDeltaPct: override, dailySorties: override, unitPrice: override }),
  '/api/a/farmer-profit': z.object({ period: z.enum(['7d', '30d', 'all', '']).optional() }),
  '/api/report/export': reportExport,
  '/api/d/export': reportExport,
  '/api/d/d2-workbench': z.object({ filter: optionalText }),
  '/api/pilot/my-devices': z.object({ phone: optionalText, droneId: optionalText }),
  '/api/miniapp/orders': z.object({ limit: count }),
  '/api/miniapp/order/track': z.object({ id }),
  '/api/miniapp/profit': z.object({ period: z.enum(['7d', '30d', 'all', '']).optional() }),
  '/api/miniapp/stream': z.object({ token: optionalText }),
};

const postSchemas = {
  '/api/a/cost-reviews': z.object({ taskId: id, replacement: z.boolean() }),
  '/api/operations': z.object({action:z.enum(['receive','prepare','write','transfer','late','forecast']),config:z.object({
    seed:z.int().positive(),sourceCap:z.number().min(5).max(1000).optional(),day:z.iso.date(),cap:z.number().min(5).max(1000),hour:z.int().min(0).max(24),threshold:z.int().min(0).max(1440),
    split:z.array(z.int()).max(34),groups:z.array(z.array(z.int()).max(34)).max(17)
  })}),
  '/api/admin/auth/login': z.object({ username: id, password: text.min(1) }),
  '/api/admin/auth/logout': empty,
  '/api/admin/auth/change-password': z.object({ oldPassword: text.min(1), newPassword: text.min(6) }),
  '/api/admin/users/create': z.object({ ...account, username: id, displayName: id, password: text.min(6) }),
  '/api/admin/users/update': z.object({ ...account, ...accountId, status: z.enum(['active', 'disabled']).optional() }),
  '/api/admin/users/reset-password': z.object({ ...accountId, newPassword: text.min(6) }),
  '/api/admin/farmer/judge': z.object({ userId: id, decision, reason: optionalText, actorRole: optionalText }),
  '/api/cost/param': z.object({
    purchase_price: nonnegativeNumber, amort_years: positiveTinyInt,
    battery_price: nonnegativeNumber, battery_count: positiveTinyInt, battery_cycles: nonnegativeNumber,
    insurance_year: nonnegativeNumber, pilot_year: nonnegativeNumber,
    annual_trips: nonnegativeNumber, revenue_trip: nonnegativeNumber,
  }),
  '/api/cost/reset': empty,
  '/api/a/model-costs': z.object({
    model: id,
    purchase_price: nonnegativeNumber,
    battery_price: nonnegativeNumber,
    battery_cycles: number.pipe(z.int().min(1).max(100000)).nullish(),
    insurance_year: nonnegativeNumber,
    pilot_year: nonnegativeNumber,
    amort_years: positiveTinyInt,
    battery_count: positiveTinyInt,
    annual_sorties: number.pipe(z.int().min(0).max(1000000)).nullish(),
  }),
  '/api/settle': z.object({ ...orderId, ...settlement }),
  '/api/d/settle-batch': z.object({ orderIds: z.array(id).min(1), ...settlement }),
  '/api/c/import-pool': z.union([z.object({ next: z.literal(true) }).strict(), z.object({ ids: z.array(id) }).strict()]),
  '/api/orders/confirm-mode': z.object({ autoConfirm: z.boolean().optional(), defaultDispatchMode: mode }),
  '/api/orders/confirm': z.object({ ...dispatch, phase: z.enum(['compliance', 'match']).optional(), action: z.enum(['match', 'to_b', 'auto_dispatch']).optional() }),
  '/api/orders/open-pool': z.object({ command: z.literal('pool open') }),
  '/api/orders/demo-pair': empty,
  '/api/weather/issue': z.object({ incidentId: id }),
  '/api/weather/plan': z.object({ incidentId: id }),
  '/api/weather/publish': z.object({ incidentId: id }),
  '/api/orders/new': z.object({
    ...booking, from_port: optionalText, to_port: optionalText, weight_kg: optionalNumber, source: optionalText,
    receiverName: optionalText, receiverPhone: optionalText, cargoName: optionalText, hold: z.boolean().optional(),
    purposeBlocked: z.boolean().optional(),
  }),
  '/api/orders/dispatch': z.object({ ...dispatch, businessOverride: z.boolean().optional() }),
  '/api/orders/release': z.object({ ...orderId, mode }),
  '/api/orders/cancel': z.object(orderId),
  '/api/orders/redispatch': z.object(orderId),
  '/api/orders/split-demo': z.object({ from_port: optionalText, to_port: optionalText, totalKg: optionalNumber }),
  '/api/orders/confirm-split': z.object({ ...orderId, batches: splitBatches }),
  '/api/orders/merge-dispatch': z.object({
    pairKey: optionalText,
    orderIds: z.array(id).min(1).max(8).optional(),
    primaryOrderId: text.nullish(),
    secondaryOrderId: id,
    droneId: id,
    mergeType: z.enum(['pre_work_piggyback', 'return_backhaul', 'scatter_consolidation']),
    mode,
  }),
  '/api/orders/merge-ignore': z.object({ pairKey: id }),
  '/api/orders/merge-config': z.object({
    proximityM: number.pipe(z.int().min(100).max(2000)),
    minBatteryPct: number.pipe(z.int().min(20).max(100)).optional(),
    maxOrders: number.pipe(z.int().min(2).max(8)).optional(),
  }),
  '/api/conflict/resolve': z.object({ a: id, b: id, action: z.enum(['descend', 'avoid', 'hold']).optional() }),
  '/api/conflict/push-b': z.object({ a: id, b: id }),
  '/api/demo/abort': empty,
  '/api/demo/conflict': empty,
  '/api/drone/manual': z.object({
    ...droneId, on: z.boolean().optional(), holder: optionalText, force: z.boolean().optional(),
    heading: optionalNumber, speed: optionalNumber, climb: optionalNumber,
    vx: optionalNumber, vz: optionalNumber, yawRate: optionalNumber,
  }),
  '/api/sim/speed': z.object({ scale: number.pipe(z.union([z.literal(1), z.literal(2), z.literal(3)])) }),
  '/api/drone/cmd': z.object({
    ...droneId,
    cmd: z.enum(['return', 'land', 'pause', 'resume', 'estop', 'reset', 'reroute', 'takeoff', 'standby_here']),
    source: optionalText,
    toPort: optionalText,
  }),
  '/api/b/confirm': z.object({ ...orderId, actor: optionalText, taskId: text.nullish() }),
  '/api/b/fleet-policy': z.object({
    autoLowBatteryReturn: z.boolean().optional(),
    lowBatteryThresholdPct: number.pipe(z.union([z.literal(20), z.literal(30), z.literal(40)])).optional(),
    returnHomeAfterDelivery: z.boolean().optional(),
    cruiseSpeedMode: z.enum(['eco', 'standard', 'fast']).optional(),
    manualTakeoffGate: z.boolean().optional(),
  }),
  '/api/b/fleet-cmd': z.object({
    action: z.enum(['pause_all', 'resume_all', 'return_all', 'charge_low', 'reset_faults']),
  }),
  '/api/demo/fault': z.object({ droneId: text.nullish() }),
  '/api/fault/c-action': z.object({ incidentId: id }),
  '/api/fault/b-action': z.object({
    incidentId: id,
    action: z.enum(['rtb', 'cool', 'export_log', 'confirm_maintenance']),
  }),
  '/api/weather/meltdown': z.object({ active: z.boolean().optional(), reason: optionalText }),
  '/api/a/drone/create': z.object({ ...profile, pilotName: id, pilotPhone: id }),
  '/api/a/push-peak-alert': z.object({ slot: optionalText, count: optionalNumber }),
  '/api/pilot/register': z.object(profile),
  '/api/a/drone/save': z.object({ ...profile, ...droneId }),
  '/api/a/drone/judge': z.object({ ...droneId, decision, reason: text.nullish() }),
  '/api/zones/toggle': z.object(accountId),
  '/api/zones/add': zoneCreate,
  '/api/zones/update': z.object({ ...accountId, name: id, radiusM: z.union([z.literal(''), number]).nullish() }),
  '/api/zones/remove': z.object(accountId),
  '/api/miniapp/auth/send-code': z.object({ phone, purpose: z.enum(['login', 'reset']).optional() }),
  '/api/miniapp/auth/register': z.object({ ...accountProfile, phone, password: text.min(6) }),
  '/api/miniapp/auth/login': z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('code'), phone, code: verificationCode }),
    z.object({ mode: z.literal('password').optional(), phone, password: text.min(1) }),
  ]),
  '/api/miniapp/auth/reset-password': z.object({ phone, code: verificationCode, newPassword: text.min(6).optional(), password: text.min(6).optional() })
    .refine((body) => body.newPassword || body.password, { path: ['newPassword'], message: '请填写新密码' }),
  '/api/miniapp/auth/logout': empty,
  '/api/miniapp/profile': z.object(accountProfile),
  '/api/miniapp/cert/apply': z.object({ realName: id, idCard: id, villageName: id }),
  '/api/miniapp/plots/save': z.object({ id: optionalText, name: id, portId: optionalText, port: optionalText, crop: optionalText, acreage: optionalNumber }),
  '/api/miniapp/plots/delete': z.object(accountId),
  '/api/miniapp/order': z.object({
    ...booking, fromPort: optionalText, toPort: optionalText, weightKg: optionalNumber, fertilizerKg: optionalNumber,
    payMode: z.enum(['wechat', 'credit', 'unpaid']).optional(), crop: optionalText, material: optionalText,
    farmerName: optionalText, remark: optionalText,
  }),
  '/api/miniapp/order/pay': z.object(orderId),
  '/api/miniapp/payment/confirm': z.object({ paymentId: text.trim().regex(/^PAY-[0-9a-f-]{36}$/i) }),
  '/api/miniapp/order/cancel': z.object(orderId),
};

const droneHealthParams = z.object(droneId);

function validateInput(schema, value, location) {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({
    field: [location, ...issue.path].join('.'),
    message: issue.code === 'custom' ? issue.message : issue.code === 'invalid_type'
      ? '缺少必填值或类型不正确' : '值不符合要求',
  }));
  throw new AppError('请求参数无效', 400, { code: 'VALIDATION_ERROR', field: issues[0].field, issues });
}

module.exports = { empty, getSchemas, postSchemas, droneHealthParams, validateInput };
