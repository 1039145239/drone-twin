/** 起飞时遥测可能仍指向上一航段，以订单当前阶段对应的起降点为准。 */
export function resolveManualFlightTarget(drone, order, ports, portNames) {
  const { stage, orderId, planMeta, legTo } = drone;
  if (drone.status !== 'manual' || !orderId || planMeta?.orderId !== orderId ||
      planMeta.dispatchMode !== 'confirm_b' || !planMeta.bConfirmed) return null;
  if (stage !== 'to_pickup' && stage !== 'to_dest') return null;
  if (order && order.status !== 'assigned' && order.status !== 'in_flight') return null;

  // 快照只保留最近一批订单，较早的在途任务仍带有规划里的站点名称。
  const isPickup = stage === 'to_pickup';
  const name = isPickup ? planMeta.fromName : planMeta.toName;
  const portId = isPickup ? order?.from_port : order?.to_port;
  return ports.get(portId ?? name) ?? portNames.get(name) ?? legTo ?? null;
}

export function selectManualFlightDrone(placed, controlledId, selectedId) {
  const preferred = placed.find((drone) => drone.id === (controlledId ?? selectedId));
  const active = preferred ?? placed.find((drone) => drone.status === 'manual');
  return active?.status === 'manual' ? active : null;
}
