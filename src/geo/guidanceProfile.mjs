/** 沿已经过空域校核的折线采样，只平滑高度，保留水平航点和接管时的高度。 */
export function buildGuidanceProfile(waypoints, startY, endY, groundAt) {
  const points = [{ ...waypoints[0], distance: 0 }];
  let distance = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const from = waypoints[i - 1];
    const to = waypoints[i];
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const length = Math.hypot(dx, dz);
    if (!length) continue;
    const steps = Math.ceil(length / 8);
    for (let j = 1; j <= steps; j++) {
      const t = j / steps;
      points.push({ x: from.x + dx * t, z: from.z + dz * t, distance: distance + length * t });
    }
    distance += length;
  }
  if (!distance) return [{ ...points[0], y: startY }, { ...points[0], y: endY }];

  const last = points.length - 1;
  points[0].y = startY;
  points[last].y = endY;
  const floors = [];
  for (let i = 1; i < last; i++) {
    const point = points[i];
    const t = point.distance / distance;
    const clearance = Math.min(28, 0.4 * Math.min(point.distance, distance - point.distance));
    floors[i] = groundAt(point.x, point.z) + clearance;
    const arc = Math.min(55, distance * 0.12) * Math.sin(Math.PI * t);
    point.y = Math.max(floors[i], startY + (endY - startY) * t + arc);
  }
  for (let pass = 0; pass < 20; pass++) {
    const heights = points.map((point) => point.y);
    for (let i = 1; i < last; i++) {
      points[i].y = Math.max(floors[i], (heights[i - 1] + 2 * heights[i] + heights[i + 1]) / 4);
    }
  }
  return points;
}
