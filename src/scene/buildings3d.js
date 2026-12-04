import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 由卫星影像推断建筑位置，生成带坡屋顶的 3D 房屋。
 *
 * 原理（必须写清楚，避免误解）：
 *  1. 屋顶在影像里通常「亮、低饱和」，据此在网格上打掩膜
 *  2. 对掩膜做连通域聚类，得到「一片屋顶」的范围与朝向
 *  3. 每个连通域生成一栋带坡屋顶的房子，尺寸取该域的外接框
 *
 * 这不是逐栋实测轮廓，而是「从影像里量出来的建筑位置 + 体量」，
 * 位置和朝向来自真实像素，屋顶形状是统一的川东北民居样式。
 */

const PALETTE = {
  wall: 0xe9e6e0,
  roof: 0x54565a,
  ridge: 0x3c3e42,
};

function tinted(geo, hex) {
  if (geo.index) geo = geo.toNonIndexed();
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

/** 单位房屋：底面 1×1，墙高 1，坡屋顶到 1.45，屋脊沿 X */
function makeUnitHouse() {
  const parts = [];

  const walls = new THREE.BoxGeometry(1, 1, 1);
  walls.translate(0, 0.5, 0);
  parts.push(tinted(walls, PALETTE.wall));

  const shape = new THREE.Shape();
  shape.moveTo(-0.58, 0);
  shape.lineTo(0.58, 0);
  shape.lineTo(0, 0.45);
  shape.closePath();
  const roof = new THREE.ExtrudeGeometry(shape, { depth: 1.16, bevelEnabled: false });
  roof.translate(0, 1.0, -0.58);
  parts.push(tinted(roof, PALETTE.roof));

  const ridge = new THREE.BoxGeometry(1.1, 0.08, 0.12);
  ridge.translate(0, 1.43, 0);
  parts.push(tinted(ridge, PALETTE.ridge));

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

export function createBuildings3D(scene, terrain, opts = {}) {
  const N = opts.grid ?? 420;
  const minCells = opts.minCells ?? 2;
  const maxCells = opts.maxCells ?? 46;
  const brightMin = opts.brightMin ?? 0.50;
  const satMax = opts.satMax ?? 0.30;
  const maxCount = opts.maxCount ?? 600;

  const spanX = terrain.spanX;
  const spanZ = terrain.spanZ;
  const cellX = spanX / N;
  const cellZ = spanZ / N;

  // ---- 1. 掩膜 ----
  const mask = new Uint8Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = -spanX / 2 + (i + 0.5) * cellX;
      const z = -spanZ / 2 + (j + 0.5) * cellZ;
      const [r, g, b] = terrain.sampleColor(x, z);
      const rf = r / 255, gf = g / 255, bf = b / 255;
      const mx = Math.max(rf, gf, bf);
      const mn = Math.min(rf, gf, bf);
      const bright = (rf + gf + bf) / 3;
      const sat = mx <= 0 ? 0 : (mx - mn) / mx;
      const blueish = bf - (rf + gf) / 2;
      if (bright >= brightMin && sat <= satMax && blueish < 0.04) mask[j * N + i] = 1;
    }
  }

  // ---- 2. 连通域 ----
  const seen = new Uint8Array(N * N);
  const comps = [];
  const stack = new Int32Array(N * N);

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
      if (cells.length > 4000) break;
    }
    if (cells.length >= minCells && cells.length <= maxCells) comps.push(cells);
    if (comps.length >= maxCount * 2) break;
  }

  // ---- 3. 每片屋顶 → 一栋房子 ----
  const geo = makeUnitHouse();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 });
  const mesh = new THREE.InstancedMesh(geo, mat, Math.min(comps.length, maxCount));
  mesh.frustumCulled = false;

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();

  let n = 0;
  for (const cells of comps) {
    if (n >= maxCount) break;

    // 质心
    let sx = 0, sz = 0;
    for (const [ci, cj] of cells) {
      sx += -spanX / 2 + (ci + 0.5) * cellX;
      sz += -spanZ / 2 + (cj + 0.5) * cellZ;
    }
    const cx = sx / cells.length;
    const cz = sz / cells.length;

    // 主轴（协方差）
    let sxx = 0, szz = 0, sxz = 0;
    for (const [ci, cj] of cells) {
      const dx = -spanX / 2 + (ci + 0.5) * cellX - cx;
      const dz = -spanZ / 2 + (cj + 0.5) * cellZ - cz;
      sxx += dx * dx;
      szz += dz * dz;
      sxz += dx * dz;
    }
    const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz);

    // 在主轴坐标系里量长宽
    const ca = Math.cos(-theta);
    const sa = Math.sin(-theta);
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
    if (lenU > 70 || lenV > 70) continue; // 太大→多半是院坝/厂房，跳过
    if (Math.min(lenU, lenV) < 5) continue;

    const h = Math.min(7.5, 3.0 + cells.length * 0.16);
    pos.set(cx, terrain.sampleHeight(cx, cz) - 0.4, cz);
    q.setFromAxisAngle(up, theta);
    scl.set(lenU, h, lenV);
    m4.compose(pos, q, scl);
    mesh.setMatrixAt(n, m4);
    n++;
  }

  mesh.count = n;
  mesh.instanceMatrix.needsUpdate = true;
  scene.add(mesh);

  return { mesh, count: n };
}
