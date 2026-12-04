import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 重点区域精细中国乡村建筑：
 *  1. 各常态起降点旁：乡村低空物流驿站（彩钢雨棚 + 白色站房 + 卷帘门 + 硬化坪 + 屋顶光伏板）
 *  2. 村镇/社区聚落核心：川东北农家院落（二层瓷砖自建小楼 + 挑檐坡屋顶 + 阳台栏杆 + 太阳能热水器 + 偏房围墙）
 */

function tinted(geo, hex, matrix) {
  if (matrix) geo.applyMatrix4(matrix);
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (g.attributes.uv) g.deleteAttribute('uv');
  const c = new THREE.Color(hex);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    arr[i * 3] = c.r;
    arr[i * 3 + 1] = c.g;
    arr[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

const _M = new THREE.Matrix4();
const _Q = new THREE.Quaternion();
const _P = new THREE.Vector3();
const _S = new THREE.Vector3(1, 1, 1);

function boxPart(w, h, d, x, y, z, hex, rx = 0, ry = 0, rz = 0) {
  _Q.setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ'));
  _P.set(x, y, z);
  _M.compose(_P, _Q, _S);
  return tinted(new THREE.BoxGeometry(w, h, d), hex, _M);
}

function cylPart(rt, rb, h, seg, x, y, z, hex, rx = 0, ry = 0, rz = 0) {
  _Q.setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ'));
  _P.set(x, y, z);
  _M.compose(_P, _Q, _S);
  return tinted(new THREE.CylinderGeometry(rt, rb, h, seg), hex, _M);
}

/** 乡村低空物流驿站（单位：米，约 13 × 9 × 5.2 m） */
function makeLogisticsStationGeometry() {
  const parts = [];
  // 混凝土基座（嵌入坡地 1.6m）
  parts.push(boxPart(14.0, 1.8, 10.2, 0, -0.8, 0, 0x9aa0a6));
  // 站房主体（白墙 + 灰砖墙裙）
  parts.push(boxPart(11.4, 0.9, 7.6, 0, 0.55, -0.3, 0x676d75));
  parts.push(boxPart(11.3, 2.7, 7.5, 0, 2.35, -0.3, 0xeeece6));
  // 正面两扇工业卷帘门 + 门框
  for (const x of [-2.8, 2.4]) {
    parts.push(boxPart(2.8, 2.6, 0.14, x, 1.4, 3.48, 0x4b5563));
    parts.push(boxPart(3.0, 0.22, 0.45, x, 2.85, 3.62, 0x2b6cb0)); // 门头雨棚
  }
  // 值班室窗户与蓝白装饰腰线
  parts.push(boxPart(11.4, 0.25, 7.62, 0, 3.45, -0.3, 0x2563eb));
  parts.push(boxPart(2.2, 1.1, 0.12, -0.2, 2.2, -4.06, 0x2b455a));

  // 蓝色彩钢坡屋顶（前后出檐 + 门前装卸雨棚）
  parts.push(boxPart(12.6, 0.16, 5.2, 0, 4.15, -2.1, 0x2c5282, 0.16, 0, 0));
  parts.push(boxPart(12.6, 0.16, 5.6, 0, 4.12, 2.05, 0x2b6cb0, -0.16, 0, 0));
  parts.push(boxPart(12.7, 0.16, 0.35, 0, 4.58, -0.1, 0x1e3a5f)); // 屋脊盖瓦
  // 前檐钢立柱
  for (const x of [-5.2, 5.2]) {
    parts.push(cylPart(0.11, 0.11, 3.7, 8, x, 1.9, 4.2, 0x5f6b7a));
  }
  // 屋顶光伏发电板
  for (const x of [-3.4, 0, 3.4]) {
    parts.push(boxPart(2.6, 0.06, 1.8, x, 4.38, 1.8, 0x15253a, -0.16, 0, 0));
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 川东北现代农村二层半自建小楼（白墙瓷砖 + 出檐青瓦/坡顶 + 外挑阳台 + 太阳能热水器） */
function makeRuralVillaGeometry() {
  const parts = [];
  // 石砌墙基（嵌入坡地防悬空）
  parts.push(boxPart(10.8, 2.0, 8.8, 0, -0.85, 0, 0x76797d));
  // 一层、二层主体（米白外墙瓷砖）
  parts.push(boxPart(10.0, 6.4, 8.0, 0, 3.35, 0, 0xece8df));
  // 楼层腰线与底层灰石材护墙
  parts.push(boxPart(10.12, 1.1, 8.12, 0, 0.7, 0, 0x85888d));
  parts.push(boxPart(10.16, 0.18, 8.16, 0, 3.35, 0, 0xbdb9b0));
  parts.push(boxPart(10.5, 0.22, 8.5, 0, 6.55, 0, 0xf2efe9)); // 挑檐线脚

  // 正面外挑阳台（二楼）+ 不锈钢栏杆
  parts.push(boxPart(5.4, 0.18, 1.4, 0, 3.35, 4.65, 0xd8d4cb));
  parts.push(boxPart(5.4, 0.88, 0.1, 0, 3.85, 5.3, 0x9aa4ae));
  for (const sx of [-1, 1]) {
    parts.push(boxPart(0.1, 0.88, 1.3, sx * 2.65, 3.85, 4.65, 0x9aa4ae));
  }
  // 阳台推拉玻璃门
  parts.push(boxPart(2.8, 2.1, 0.1, 0, 4.5, 4.02, 0x264154));

  // 一楼大门 + 门柱雨棚
  parts.push(boxPart(1.8, 2.4, 0.14, 0, 1.35, 4.02, 0x6b3a28));
  parts.push(boxPart(2.6, 0.16, 1.0, 0, 2.75, 4.4, 0x545960));

  // 四面窗户（深蓝灰玻璃 + 白色窗框）
  for (const y of [1.85, 4.85]) {
    for (const x of [-3.1, 3.1]) {
      parts.push(boxPart(1.4, 1.25, 0.12, x, y, 4.02, 0x2b4559));
      parts.push(boxPart(1.4, 1.25, 0.12, x, y, -4.02, 0x2b4559));
    }
    for (const z of [-2.1, 2.1]) {
      parts.push(boxPart(0.12, 1.25, 1.4, -5.02, y, z, 0x2b4559));
      parts.push(boxPart(0.12, 1.25, 1.4, 5.02, y, z, 0x2b4559));
    }
  }

  // 出檐双坡青瓦屋顶（人字山墙 + 瓦片斜坡 + 屋脊）
  parts.push(boxPart(11.4, 0.18, 5.1, 0, 7.35, 2.25, 0x454a52, 0.34, 0, 0));
  parts.push(boxPart(11.4, 0.18, 5.1, 0, 7.35, -2.25, 0x454a52, -0.34, 0, 0));
  parts.push(boxPart(11.5, 0.24, 0.36, 0, 8.2, 0, 0x34383e)); // 屋脊
  // 左右山墙三角填充
  for (const sx of [-1, 1]) {
    parts.push(boxPart(0.24, 1.3, 4.4, sx * 4.88, 7.1, 0, 0xeae6dd));
  }

  // 屋顶太阳能热水器（南向斜坡上：银色水箱 + 深蓝集热管）
  parts.push(cylPart(0.22, 0.22, 1.6, 10, 2.4, 8.2, 1.4, 0xd8dfe6, 0, 0, Math.PI / 2));
  parts.push(boxPart(1.5, 0.08, 1.3, 2.4, 7.75, 2.0, 0x182b42, 0.45, 0, 0));

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 川东北传统带院落平瓦房（白墙 + 青瓦坡屋顶 + 木门柱 + 院坝矮围墙） */
function makeCourtyardHouseGeometry() {
  const parts = [];
  parts.push(boxPart(11.2, 1.8, 7.6, 0, -0.8, 0, 0x7c7f84));
  // 主屋白墙 + 深色木柱
  parts.push(boxPart(10.2, 3.4, 6.2, 0, 1.8, -0.4, 0xe8e4db));
  for (const x of [-4.4, -1.6, 1.6, 4.4]) {
    parts.push(boxPart(0.22, 3.4, 0.22, x, 1.8, 2.75, 0x6e3a28));
  }
  // 堂屋木门与两侧方窗
  parts.push(boxPart(1.6, 2.2, 0.12, 0, 1.25, 2.72, 0x4d2c1e));
  for (const x of [-3.0, 3.0]) {
    parts.push(boxPart(1.2, 1.1, 0.12, x, 2.0, 2.72, 0x34444e));
  }
  // 青瓦双坡出檐屋顶
  parts.push(boxPart(11.6, 0.18, 4.2, 0, 4.05, 1.45, 0x41464d, 0.36, 0, 0));
  parts.push(boxPart(11.6, 0.18, 4.2, 0, 4.05, -2.25, 0x41464d, -0.36, 0, 0));
  parts.push(boxPart(11.7, 0.22, 0.34, 0, 4.8, -0.4, 0x2f3338));
  // 前院坝低矮白灰围墙
  parts.push(boxPart(10.4, 0.9, 0.22, 0, 0.55, 3.7, 0xd8d3c8));
  parts.push(boxPart(0.22, 0.9, 1.4, -5.1, 0.55, 3.1, 0xd8d3c8));
  parts.push(boxPart(0.22, 0.9, 1.4, 5.1, 0.55, 3.1, 0xd8d3c8));

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/**
 * 严格依据卫星图识别出的真实屋顶（roofs），在起降点旁与村镇聚落内把对应真实屋顶
 * 升级为精细中国乡村地标建筑（物流驿站、川东北自建小楼、传统青瓦院落），绝不凭空乱放。
 */
export async function createGlbBuildings(scene, terrain, opts = {}) {
  const vertiports = opts.vertiports || [];
  const villages = opts.villages || [];
  const roofs = opts.roofs || [];

  const stationGeo = makeLogisticsStationGeometry();
  const villaGeo = makeRuralVillaGeometry();
  const courtyardGeo = makeCourtyardHouseGeometry();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 });

  const group = new THREE.Group();
  group.name = 'chinese-rural-landmarks';
  const placedBoxes = [];

  function place(geo, x, z, scaleX, scaleY, scaleZ, yaw, radius) {
    const y = terrain.sampleHeight(x, z);
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y - 0.15, z);
    m.rotation.y = yaw;
    m.scale.set(scaleX, scaleY, scaleZ);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
    placedBoxes.push({ x, z, r: radius });
  }

  function hasCollision(x, z, minDist) {
    for (const b of placedBoxes) {
      if (Math.hypot(x - b.x, z - b.z) < minDist + b.r) return true;
    }
    return false;
  }

  function pickRoofsNear(tx, tz, minR, maxR, limit) {
    const cands = [];
    for (const r of roofs) {
      if (r._upgraded) continue;
      const dist = Math.hypot(r.cx - tx, r.cz - tz);
      if (dist >= minR && dist <= maxR) cands.push({ r, dist });
    }
    cands.sort((a, b) => a.dist - b.dist);
    return cands.slice(0, limit).map((x) => x.r);
  }

  // 1) 每个常态起降点旁（16~55m 内）挑 1 处真实卫星屋顶，升级为乡村低空物流驿站
  for (const vp of vertiports) {
    const picked = pickRoofsNear(vp.x, vp.z, 16, 55, 2);
    for (const r of picked) {
      if (hasCollision(r.cx, r.cz, 6)) continue;
      const longSide = Math.max(r.w, r.d);
      const shortSide = Math.min(r.w, r.d);
      const yaw = r.w >= r.d ? -r.theta : -r.theta + Math.PI / 2;
      const sx = THREE.MathUtils.clamp(longSide / 11.4, 0.72, 1.35);
      const sz = THREE.MathUtils.clamp(shortSide / 7.6, 0.72, 1.35);
      place(stationGeo, r.cx, r.cz, sx, (sx + sz) * 0.5, sz, yaw, Math.max(r.w, r.d) * 0.52);
      r._upgraded = true;
      break;
    }
  }

  // 2) 各村落点位周边 140m 内的真实卫星屋顶，挑重点屋顶升级为川东北自建小楼与院落瓦房
  for (const v of villages) {
    if (v.lon == null || v.lat == null) continue;
    const p = terrain.project(Number(v.lon), Number(v.lat));
    const isTown = v.level === 'community' || v.level === 'landmark';
    const picked = pickRoofsNear(p.x, p.z, 12, 140, isTown ? 8 : 5);
    let count = 0;
    const target = isTown ? 5 : 3;

    for (const r of picked) {
      if (count >= target) break;
      if (hasCollision(r.cx, r.cz, 6)) continue;
      const useVilla = r.style === 'rural_villa';
      const baseW = useVilla ? 10.0 : 10.2;
      const baseD = useVilla ? 8.0 : 6.2;
      const longSide = Math.max(r.w, r.d);
      const shortSide = Math.min(r.w, r.d);
      const yaw = r.w >= r.d ? -r.theta : -r.theta + Math.PI / 2;
      const sx = THREE.MathUtils.clamp(longSide / baseW, 0.68, 1.35);
      const sz = THREE.MathUtils.clamp(shortSide / baseD, 0.68, 1.35);
      const sy = THREE.MathUtils.clamp((sx + sz) * 0.5, 0.78, 1.25);

      place(useVilla ? villaGeo : courtyardGeo, r.cx, r.cz, sx, sy, sz, yaw, Math.max(r.w, r.d) * 0.5);
      r._upgraded = true;
      count++;
    }
  }

  scene.add(group);
  console.log(`[ruralLandmarks] 基于卫星屋顶升级 ${placedBoxes.length} 栋川东北地标与物流驿站`);
  return { group, count: placedBoxes.length, placedBoxes };
}
