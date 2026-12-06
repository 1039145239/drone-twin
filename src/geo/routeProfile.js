/**
 * 计算两点之间圆滑贴地越障高度剖面：
 *  - 密集采样沿线及左右 ±10m 侧向地形高程，确保翻越山脊时不穿模；
 *  - 使用平滑正弦拱形叠加多轮双向高程滤波，消除局部地形折线，形成连续顺滑的飞行弧线。
 */
export function buildClearanceProfile(x0, z0, x1, z1, steps, groundAt, cruiseAlt = 95, startAlt = 26) {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dz) || 1;
  const nx = -dz / len;
  const nz = dx / len;
  const alt0 = Math.max(26, Number.isFinite(startAlt) ? startAlt : 26);
  const alt1 = 26;

  const xs = new Float64Array(steps + 1);
  const zs = new Float64Array(steps + 1);
  const ys = new Float64Array(steps + 1);
  const minY = new Float64Array(steps + 1);

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + dx * t;
    const z = z0 + dz * t;
    xs[i] = x;
    zs[i] = z;

    const g = Math.max(
      groundAt(x, z),
      groundAt(x + nx * 10, z + nz * 10),
      groundAt(x - nx * 10, z - nz * 10)
    );
    // 平滑拱形曲线：空中切航线时从当前高度 alt0 无缝衔接，终点柔和降至起降高度
    const baseAlt = alt0 + (alt1 - alt0) * t;
    const s = Math.sin(Math.PI * t);
    const arch = Math.pow(s, 0.72);
    const peakLift = Math.max(0, Math.max(cruiseAlt, alt0) - baseAlt);
    const y = g + baseAlt + peakLift * arch;
    ys[i] = y;
    minY[i] = y;
  }

  // 多轮宽域拉普拉斯平滑（只允许向上抬升高于 minY，绝不向下穿入山体）
  for (let pass = 0; pass < 18; pass++) {
    for (let i = 1; i < steps; i++) {
      const avg = (ys[i - 1] + ys[i + 1]) * 0.5;
      ys[i] = Math.max(minY[i], ys[i] * 0.25 + avg * 0.75);
    }
  }

  const maxStep = (len / steps) * 0.28;
  for (let i = 1; i < steps; i++) ys[i] = Math.max(minY[i], ys[i - 1] - maxStep, ys[i]);
  for (let i = steps - 1; i >= 1; i--) ys[i] = Math.max(minY[i], ys[i + 1] - maxStep, ys[i]);

  return { xs, zs, ys, steps };
}

/** 按归一化进度 t ∈ [0, 1] 线性插值采样剖面高度 */
export function sampleProfileY(profile, t) {
  const f = Math.max(0, Math.min(1, t)) * profile.steps;
  const i0 = Math.floor(f);
  const i1 = Math.min(profile.steps, i0 + 1);
  const a = f - i0;
  return profile.ys[i0] * (1 - a) + profile.ys[i1] * a;
}
