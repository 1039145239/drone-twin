import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 地面物流车：沿「起降点连成的走廊」行驶（近似主路）。
 * 说明：没有道路矢量数据，这里用站点串联的折线近似，车辆贴合地形。
 */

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

/** 一辆厢式货车：车头朝 +X，车长 5.4 m */
function makeVanGeometry() {
  const parts = [];
  const L = 5.4;
  const W = 2.1;
  const H = 2.0;

  // 底盘
  const chassis = new THREE.BoxGeometry(L, 0.35, W);
  chassis.translate(0, 0.62, 0);
  parts.push(tinted(chassis, 0x2a2f33));

  // 货厢
  const box = new THREE.BoxGeometry(L * 0.62, H, W);
  box.translate(-L * 0.16, 0.8 + H / 2, 0);
  parts.push(tinted(box, 0xeef1f3));

  // 驾驶室
  const cab = new THREE.BoxGeometry(L * 0.3, H * 0.78, W * 0.96);
  cab.translate(L * 0.3, 0.8 + (H * 0.78) / 2, 0);
  parts.push(tinted(cab, 0x2f6f9a));

  // 前挡风
  const win = new THREE.BoxGeometry(L * 0.1, H * 0.4, W * 0.86);
  win.translate(L * 0.42, 0.8 + H * 0.52, 0);
  parts.push(tinted(win, 0x14212b));

  // 四个轮子
  for (const wx of [-L * 0.32, L * 0.3]) {
    for (const wz of [-W / 2, W / 2]) {
      const wheel = new THREE.CylinderGeometry(0.48, 0.48, 0.3, 10);
      wheel.rotateX(Math.PI / 2);
      wheel.translate(wx, 0.48, wz);
      parts.push(tinted(wheel, 0x15181b));
    }
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

export function createVans(scene, terrain, ports, opts = {}) {
  const count = opts.count ?? 4;
  const speed = opts.speed ?? 8;

  if (!ports || ports.length < 2) return { group: null, update() {} };

  // 走廊：按站点顺序串成折线（近似主路）
  const order = ['P03', 'P04', 'P05', 'P06', 'P07', 'P08'];
  const chain = order.map((id) => ports.find((p) => p.id === id)).filter(Boolean);
  const path = chain.length >= 2 ? chain : ports.slice(0, 5);

  const geo = makeVanGeometry();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65, metalness: 0.05 });

  const group = new THREE.Group();
  scene.add(group);

  const vans = [];
  for (let i = 0; i < count; i++) {
    const mesh = new THREE.Mesh(geo, mat);
    group.add(mesh);
    vans.push({
      mesh,
      seg: i % (path.length - 1),
      t: (i / count) % 1,
      dir: 1,
      speed: speed * (0.85 + (i % 3) * 0.12),
    });
  }

  function update(dt) {
    for (const v of vans) {
      const A = path[v.seg];
      const B = path[v.seg + 1] || path[0];
      if (!A || !B) continue;

      const dist = Math.hypot(B.x - A.x, B.z - A.z);
      v.t += (v.dir * v.speed * dt) / Math.max(1, dist);

      if (v.t >= 1) {
        v.t = 1;
        v.dir = -1;
      } else if (v.t <= 0) {
        v.t = 0;
        v.dir = 1;
      }

      const x = A.x + (B.x - A.x) * v.t;
      const z = A.z + (B.z - A.z) * v.t;
      v.mesh.position.set(x, terrain.sampleHeight(x, z) - 0.1, z);

      // 车头朝 +X：旋转角按 (dx, dz) 求，注意场景里北 = -Z
      const dx = (B.x - A.x) * v.dir;
      const dz = (B.z - A.z) * v.dir;
      v.mesh.rotation.y = Math.atan2(-dz, dx);
    }
  }

  return { group, update, vans };
}
