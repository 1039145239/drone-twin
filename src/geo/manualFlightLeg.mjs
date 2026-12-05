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

/** 只保留最靠近飞机的航段之后的绕飞点，接管时无需折返原航线起点。 */
export function nextDetourWaypoint(position, waypoints) {
  let nearest = Infinity;
  let nextIndex = 1;
  for (let i = 1; i < waypoints.length; i++) {
    const start = waypoints[i - 1];
    const end = waypoints[i];
    const dx = end.x - start.x;
    const dz = end.z - start.z;
    const offsetX = position.x - start.x;
    const offsetZ = position.z - start.z;
    const lengthSquared = dx * dx + dz * dz;
    if (!lengthSquared) continue;
    const t = Math.max(0, Math.min(1, (offsetX * dx + offsetZ * dz) / lengthSquared));
    const distance = Math.hypot(offsetX - t * dx, offsetZ - t * dz);
    if (distance <= nearest) {
      nearest = distance;
      nextIndex = i;
    }
  }
  return nextIndex;
}
