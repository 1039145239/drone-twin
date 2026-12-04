import * as THREE from 'three';
import { mulberry32 } from './environment.js';

const BLOCKS = 22; // 每边街区数
const PITCH = 190; // 街区中心间距（米）
const ROAD = 64; // 道路宽度
const INNER = PITCH - ROAD; // 可建面积

/**
 * 程序化生成风格化城市：
 * 建筑体块（InstancedMesh）+ 顶部发光条形（数字孪生感的关键）
 */
export function createCity(scene) {
  const rng = mulberry32(20261130);
  const half = (BLOCKS - 1) / 2;

  const buildings = [];
  const blocks = [];

  for (let ix = 0; ix < BLOCKS; ix++) {
    for (let iz = 0; iz < BLOCKS; iz++) {
      const cx = (ix - half) * PITCH;
      const cz = (iz - half) * PITCH;

      // 留几块空地做广场 / 公园，让城市有呼吸
      const isPlaza = rng() < 0.12;
      blocks.push({ cx, cz, isPlaza });
      if (isPlaza) continue;

      // 每块 1~3 栋
      const n = 1 + Math.floor(rng() * 3);
      for (let i = 0; i < n; i++) {
        const w = 34 + rng() * 62;
        const d = 34 + rng() * 62;
        const maxW = INNER * 0.5;
        const ww = Math.min(w, maxW);
        const dd = Math.min(d, maxW);

        const ox = (rng() - 0.5) * (INNER - ww);
        const oz = (rng() - 0.5) * (INNER - dd);

        // 高度分布：多数中低层，少量塔楼
        let h;
        const r = rng();
        if (r < 0.72) h = 18 + rng() * 42;
        else if (r < 0.95) h = 62 + rng() * 70;
        else h = 150 + rng() * 90;

        buildings.push({ x: cx + ox, z: cz + oz, w: ww, d: dd, h });
      }
    }
  }

  // 建筑主体
  const boxGeo = new THREE.BoxGeometry(1, 1, 1);
  boxGeo.translate(0, 0.5, 0); // 支点移到楼底，方便按高度缩放

  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.82,
    metalness: 0.18,
    emissive: 0x050c16,
    emissiveIntensity: 1,
  });

  const bodies = new THREE.InstancedMesh(boxGeo, bodyMat, buildings.length);
  bodies.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  // 顶部发光条：薄薄一层，配合 Bloom 形成「数字城市」的边
  const capGeo = new THREE.BoxGeometry(1, 1, 1);

  const capMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.9,
  });

  const caps = new THREE.InstancedMesh(capGeo, capMat, buildings.length);

  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const color = new THREE.Color();

  buildings.forEach((b, i) => {
    // 主体
    pos.set(b.x, 0, b.z);
    scl.set(b.w, b.h, b.d);
    m.compose(pos, q, scl);
    bodies.setMatrixAt(i, m);

    // 建筑体色：深蓝灰，带一点随机
    const t = rng();
    color.setHSL(0.58, 0.32, 0.055 + t * 0.05);
    bodies.setColorAt(i, color);

    // 顶部条
    pos.set(b.x, b.h, b.z);
    scl.set(b.w * 1.01, 2.4, b.d * 1.01);
    m.compose(pos, q, scl);
    caps.setMatrixAt(i, m);

    // 顶部条颜色：绝大多数冷色，少数暖色做点缀
    if (rng() < 0.06) color.setHex(0xffb020);
    else color.setHex(0x1f8fc4);
    caps.setColorAt(i, color);
  });

  bodies.instanceMatrix.needsUpdate = true;
  if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
  caps.instanceMatrix.needsUpdate = true;
  if (caps.instanceColor) caps.instanceColor.needsUpdate = true;

  scene.add(bodies);
  scene.add(caps);

  // 起降点：从空地和部分街区内挑选
  const vertiports = [];
  const candidates = blocks.filter((b) => b.isPlaza);
  for (const b of candidates) {
    vertiports.push({ x: b.cx, z: b.cz });
  }
  // 不够就补几个固定位置
  const fallback = [
    [-1400, -950],
    [1200, -1200],
    [1450, 900],
    [-1100, 1350],
    [300, 100],
  ];
  for (const [x, z] of fallback) {
    if (vertiports.length >= 11) break;
    vertiports.push({ x, z });
  }

  return { buildings, blocks, vertiports: vertiports.slice(0, 12), bodies, caps };
}
