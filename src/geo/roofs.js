/**
 * 基于高清卫星图（2048×2048，~2 m/px）精确识别真实屋顶轮廓与位置：
 *  1. 积分图（Integral Image）计算 38m×38m 局部背景亮度，利用“屋顶相对周边明显突出”过滤大面积裸土、干河滩与晒坝；
 *  2. 识别白灰水泥屋顶、青瓦灰顶、红瓦顶、蓝彩钢顶，并剔除水域及 8m 河滩缓冲带；
 *  3. 2×2 形态学开运算（先腐蚀再膨胀）消除 2~3m 窄水泥路，同时保留 ≥6m 真实农房；
 *  4. 对连通域计算主轴朝向与长宽，连片场镇/院落仅在屋顶像素覆盖率 ≥40% 的子网格内落位。
 */
export function detectRoofs(terrain, opts = {}) {
  const buf = terrain.sampleBuffer;
  if (!buf || !buf.data) return [];

  const N = buf.size; // 2048
  const pix = buf.data;
  const spanX = terrain.spanX;
  const spanZ = terrain.spanZ;
  const halfWX = spanX * 0.5;
  const halfWZ = spanZ * 0.5;
  const cellX = spanX / N;
  const cellZ = spanZ / N;
  const cellArea = cellX * cellZ;

  // 只在地形完全不透明的内部区域（≤78% 范围）放房，避免地图渐变边缘出现悬空房屋
  const inInnerMap = (x, z) =>
    Math.abs(x) <= halfWX * 0.78 && Math.abs(z) <= halfWZ * 0.78;

  const excludePads = opts.excludePads || [];
  const osmBoxes = opts.osmBoxes || [];

  // 1) 亮度积分图 + 水域标记
  const stride = N + 1;
  const satBright = new Float64Array(stride * stride);
  const water = new Uint8Array(N * N);

  for (let j = 0; j < N; j++) {
    let rowSum = 0;
    const jOff = j * N;
    const sCur = (j + 1) * stride;
    const sPrev = j * stride;
    for (let i = 0; i < N; i++) {
      const o = (jOff + i) * 4;
      const rf = pix[o] / 255;
      const gf = pix[o + 1] / 255;
      const bf = pix[o + 2] / 255;
      const bright = (rf + gf + bf) / 3;
      const blue = bf - (rf + gf) / 2;
      if (blue > 0.025 && bright < 0.45) water[jOff + i] = 1;

      rowSum += bright;
      satBright[sCur + i + 1] = satBright[sPrev + i + 1] + rowSum;
    }
  }

  // 水域膨胀 4 格（~8m），避免江边鹅卵石/浅滩被误判为房屋
  const waterBuf = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      if (!water[j * N + i]) continue;
      for (let dj = -4; dj <= 4; dj++) {
        const nj = j + dj;
        if (nj < 0 || nj >= N) continue;
        for (let di = -4; di <= 4; di++) {
          const ni = i + di;
          if (ni >= 0 && ni < N) waterBuf[nj * N + ni] = 1;
        }
      }
    }
  }

  // 2) 局部对比度 + 屋顶色系判别
  const R = 9; // (2*9+1)*2m ≈ 38m 局部窗口
  const raw = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) {
    const j0 = Math.max(0, j - R);
    const j1 = Math.min(N - 1, j + R);
    const jOff = j * N;
    for (let i = 0; i < N; i++) {
      if (waterBuf[jOff + i]) continue;
      const o = (jOff + i) * 4;
      const rf = pix[o] / 255;
      const gf = pix[o + 1] / 255;
      const bf = pix[o + 2] / 255;
      const green = gf - (rf + bf) / 2;
      if (green > 0.015) continue;

      const bright = (rf + gf + bf) / 3;
      if (bright < 0.27) continue;

      const mx = Math.max(rf, gf, bf);
      const mn = Math.min(rf, gf, bf);
      const sat = mx <= 0 ? 0 : (mx - mn) / mx;

      // 彩色屋顶：红瓦 / 蓝彩钢棚
      if (rf - gf > 0.055 && rf - bf > 0.085 && bright > 0.28) {
        raw[jOff + i] = 1;
        continue;
      }
      if (bf - rf > 0.055 && bf - gf > 0.025 && bright > 0.28) {
        raw[jOff + i] = 1;
        continue;
      }

      // 局部背景平均亮度
      const i0 = Math.max(0, i - R);
      const i1 = Math.min(N - 1, i + R);
      const area = (i1 - i0 + 1) * (j1 - j0 + 1);
      const sum =
        satBright[(j1 + 1) * stride + (i1 + 1)] -
        satBright[j0 * stride + (i1 + 1)] -
        satBright[(j1 + 1) * stride + i0] +
        satBright[j0 * stride + i0];
      const bgBright = sum / area;
      const contrast = bright - bgBright;

      if ((sat < 0.30 && bright > 0.42 && contrast > 0.055) || (sat < 0.24 && bright > 0.62 && contrast > 0.02)) {
        raw[jOff + i] = 1;
      }
    }
  }

  // 3) 2×2 形态学开运算：先 2×2 腐蚀（滤除 ≤3m 乡村水泥路），再 2×2 膨胀恢复房屋尺寸
  const eroded = new Uint8Array(N * N);
  for (let j = 0; j < N - 1; j++) {
    const r0 = j * N;
    const r1 = (j + 1) * N;
    for (let i = 0; i < N - 1; i++) {
      if (raw[r0 + i] && raw[r0 + i + 1] && raw[r1 + i] && raw[r1 + i + 1]) {
        eroded[r0 + i] = 1;
      }
    }
  }
  const mask = new Uint8Array(N * N);
  for (let j = 0; j < N - 1; j++) {
    const r0 = j * N;
    const r1 = (j + 1) * N;
    for (let i = 0; i < N - 1; i++) {
      if (eroded[r0 + i]) {
        mask[r0 + i] = 1;
        mask[r0 + i + 1] = 1;
        mask[r1 + i] = 1;
        mask[r1 + i + 1] = 1;
      }
    }
  }

  // 4) 连通域提取
  const seen = new Uint8Array(N * N);
  const stack = new Int32Array(N * N);
  const comps = [];
  for (let idx = 0; idx < N * N; idx++) {
    if (!mask[idx] || seen[idx]) continue;
    let sp = 0;
    stack[sp++] = idx;
    seen[idx] = 1;
    const cells = [];
    while (sp > 0) {
      const cur = stack[--sp];
      const ci = cur % N;
      const cj = (cur / N) | 0;
      cells.push([ci, cj]);
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const ni = ci + di;
          const nj = cj + dj;
          if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
          const nidx = nj * N + ni;
          if (mask[nidx] && !seen[nidx]) {
            seen[nidx] = 1;
            stack[sp++] = nidx;
          }
        }
      }
      if (cells.length > 6000) break;
    }
    if (cells.length >= 6) comps.push(cells);
  }

  const nearExcluded = (x, z, r = 5) => {
    if (!inInnerMap(x, z)) return true;
    for (const vp of excludePads) {
      if (Math.hypot(x - vp.x, z - vp.z) < 14 + r * 0.4) return true;
    }
    for (const ob of osmBoxes) {
      if (Math.hypot(x - ob.x, z - ob.z) < ob.r + r * 0.5) return true;
    }
    return false;
  };

  function classifyStyle(rgb, w, d, areaCells) {
    const rf = rgb[0] / 255, gf = rgb[1] / 255, bf = rgb[2] / 255;
    if ((bf - rf > 0.055 && bf - gf > 0.025) || (w > 18 && d > 12)) {
      return 'steel_shed';
    }
    if (rf - gf > 0.055 && rf - bf > 0.085) {
      return 'sichuan_tile';
    }
    // 较亮的高反射屋顶倾向现代农村平顶小楼，中等灰度/深瓦顶倾向川东北坡顶瓦房
    const bright = (rf + gf + bf) / 3;
    if (bright > 0.58 || areaCells > 24) return 'rural_villa';
    return 'sichuan_tile';
  }

  const roofs = [];
  for (const cells of comps) {
    let sx = 0, sz = 0;
    for (const [ci, cj] of cells) {
      sx += -spanX / 2 + (ci + 0.5) * cellX;
      sz += -spanZ / 2 + (cj + 0.5) * cellZ;
    }
    const cx = sx / cells.length;
    const cz = sz / cells.length;

    let sxx = 0, szz = 0, sxz = 0;
    for (const [ci, cj] of cells) {
      const dx = -spanX / 2 + (ci + 0.5) * cellX - cx;
      const dz = -spanZ / 2 + (cj + 0.5) * cellZ - cz;
      sxx += dx * dx;
      szz += dz * dz;
      sxz += dx * dz;
    }
    const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz);

    const ca = Math.cos(-theta), sa = Math.sin(-theta);
    let minU = 1e9, maxU = -1e9, minV = 1e9, maxV = -1e9;
    for (const [ci, cj] of cells) {
      const dx = -spanX / 2 + (ci + 0.5) * cellX - cx;
      const dz = -spanZ / 2 + (cj + 0.5) * cellZ - cz;
      const u = dx * ca - dz * sa;
      const v = dx * sa + dz * ca;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const lenU = maxU - minU + cellX;
    const lenV = maxV - minV + cellZ;
    const minor = Math.min(lenU, lenV);
    const major = Math.max(lenU, lenV);
    if (minor < 5.0) continue;
    if (major / minor > 4.6 && minor < 9.0) continue; // 残余窄路
    const fill = (cells.length * cellArea) / (lenU * lenV);
    if (fill < 0.36 && cells.length < 40) continue;

    if (lenU <= 22 && lenV <= 19) {
      if (nearExcluded(cx, cz, major * 0.5)) continue;
      const rgb = terrain.sampleColor(cx, cz);
      roofs.push({
        cx,
        cz,
        w: Math.max(6.8, lenU),
        d: Math.max(5.8, lenV),
        theta,
        areaCells: cells.length,
        rgb,
        style: classifyStyle(rgb, lenU, lenV, cells.length),
      });
    } else {
      // 连片聚落/镇区：按 12.5m × 11m 子地块扫描，仅在屋顶掩膜覆盖率 ≥40% 的地块落房
      const stepU = 12.5;
      const stepV = 11.0;
      const caW = Math.cos(theta), saW = Math.sin(theta);
      for (let u = minU + stepU * 0.45; u <= maxU - stepU * 0.15; u += stepU) {
        for (let v = minV + stepV * 0.45; v <= maxV - stepV * 0.15; v += stepV) {
          const wx = cx + u * caW - v * saW;
          const wz = cz + u * saW + v * caW;
          if (nearExcluded(wx, wz, 6)) continue;

          const gi = Math.floor((wx + spanX / 2) / cellX);
          const gj = Math.floor((wz + spanZ / 2) / cellZ);
          let hit = 0, total = 0;
          for (let dj = -2; dj <= 2; dj++) {
            const nj = gj + dj;
            if (nj < 0 || nj >= N) continue;
            for (let di = -2; di <= 2; di++) {
              const ni = gi + di;
              if (ni < 0 || ni >= N) continue;
              total++;
              if (mask[nj * N + ni]) hit++;
            }
          }
          if (total === 0 || hit / total < 0.4) continue;

          const rgb = terrain.sampleColor(wx, wz);
          const subW = 9.2 + ((Math.abs(gi * 13 + gj * 7) % 10) / 10) * 2.8;
          const subD = 7.6 + ((Math.abs(gi * 5 + gj * 11) % 10) / 10) * 2.2;
          roofs.push({
            cx: wx,
            cz: wz,
            w: subW,
            d: subD,
            theta,
            areaCells: Math.round(hit * 1.4),
            rgb,
            style: classifyStyle(rgb, subW, subD, hit),
          });
        }
      }
    }
  }

  console.log(`[roofs] 卫星图共识别真实屋顶 ${roofs.length} 处`);
  return roofs;
}
