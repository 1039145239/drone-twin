function samePoint(a, b) {
  return a && b && Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
}

/** 起飞时遥测可能仍指向上一航段，以订单当前阶段对应的起降点为准。 */
export function resolveManualFlightLeg(drone, order, ports, portNames) {
  const { stage, orderId, planMeta, legFrom, legTo } = drone;
  if (drone.status !== 'manual' || !orderId || planMeta?.orderId !== orderId ||
      planMeta.dispatchMode !== 'confirm_b' || !planMeta.bConfirmed) return null;
  if (stage !== 'to_pickup' && stage !== 'to_dest') return null;
  if (order && order.status !== 'assigned' && order.status !== 'in_flight') return null;

  // 快照只保留最近一批订单，较早的在途任务仍带有规划里的站点名称。
  const pickup = ports.get(order?.from_port ?? planMeta.fromName) ?? portNames.get(planMeta.fromName);
  const destination = ports.get(order?.to_port ?? planMeta.toName) ?? portNames.get(planMeta.toName);
  const end = (stage === 'to_pickup' ? pickup : destination) ?? legTo;
  if (!end) return null;

  const hasCurrentLeg = samePoint(legTo, end) && legFrom && !samePoint(legFrom, end);
  const plannedStart = stage === 'to_pickup' ? ports.get(drone.homeId) : pickup;
  const anchor = hasCurrentLeg ? legFrom : plannedStart;
  const start = anchor ?? [drone.lon, drone.lat];
  if (samePoint(start, end)) return null;
  return { key: `${orderId}:${stage}:${anchor ?? ''}:${end}`, start, end };
}
