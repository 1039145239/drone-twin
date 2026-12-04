import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * 川东北民居（参照王家山 / 郑家边实拍）：
 *  - 白墙主体、深灰瓦坡屋顶（前后出檐）
 *  - 红棕色木构立柱与枋（正面明间）
 *  - 石砌墙基、深色木门
 * 单位：米。默认一栋约 9 × 6 × 5.6 m。
 */

function tinted(geo, hex) {
  // ExtrudeGeometry 是非索引几何，BoxGeometry 是索引几何，混着合并会失败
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

function makeHouseGeometry(w = 9, h = 3.4, d = 6, roofH = 2.1) {
  const parts = [];

  // 墙基（石砌，略外扩）
  const base = new THREE.BoxGeometry(w + 0.5, 0.45, d + 0.5);
  base.translate(0, 0.22, 0);
  parts.push(tinted(base, 0x8d8a84));

  // 白墙主体
  const body = new THREE.BoxGeometry(w, h, d);
  body.translate(0, 0.45 + h / 2, 0);
  parts.push(tinted(body, 0xe8e5df));

  // 坡屋顶：三角截面沿 Z 挤出
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2 - 0.7, 0);
  shape.lineTo(w / 2 + 0.7, 0);
  shape.lineTo(0, roofH);
  shape.closePath();
  const roof = new THREE.ExtrudeGeometry(shape, { depth: d + 1.0, bevelEnabled: false });
  roof.translate(0, 0.45 + h, -(d + 1.0) / 2);
  parts.push(tinted(roof, 0x4a4a4c));

  // 屋脊
  const ridge = new THREE.BoxGeometry(0.6, 0.3, d + 1.1);
  ridge.translate(0, 0.45 + h + roofH - 0.1, 0);
  parts.push(tinted(ridge, 0x3b3b3d));

  // 正面木构：4 根红棕立柱 + 上枋
  for (const px of [-w / 2 + 0.35, -w / 6, w / 6, w / 2 - 0.35]) {
    const col = new THREE.BoxGeometry(0.22, h, 0.22);
    col.translate(px, 0.45 + h / 2, d / 2 + 0.02);
    parts.push(tinted(col, 0x8a4a33));
  }
  const beam = new THREE.BoxGeometry(w, 0.26, 0.24);
  beam.translate(0, 0.45 + h - 0.2, d / 2 + 0.03);
  parts.push(tinted(beam, 0x8a4a33));

  // 门（明间）
  const door = new THREE.BoxGeometry(1.5, 2.2, 0.12);
  door.translate(0, 0.45 + 1.1, d / 2 + 0.04);
  parts.push(tinted(door, 0x4a2f22));

  // 两侧窗
  for (const wx of [-w / 3, w / 3]) {
    const win = new THREE.BoxGeometry(1.1, 1.0, 0.1);
    win.translate(wx, 0.45 + h * 0.62, d / 2 + 0.04);
    parts.push(tinted(win, 0x3a4a52));
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 在指定经纬度立一栋房子（用户点选，可指定尺寸与朝向） */
export function createHouseAt(scene, terrain, opts = {}) {
  const { lon, lat } = opts;
  const w = opts.w ?? 11;
  const d = opts.d ?? 8;
  const h = opts.h ?? 3.6;
  const yaw = opts.yaw ?? 0;

  const p = terrain.project(lon, lat);
  const geo = makeHouseGeometry(w, h, d, opts.roofH ?? Math.max(1.6, w * 0.22));
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.position.set(p.x, terrain.sampleHeight(p.x, p.z) - 0.25, p.z);
  mesh.rotation.y = yaw;
  scene.add(mesh);
  return mesh;
}

/**
 * 在某个经纬度附近摆一片民宅（带轻微错落与朝向变化）
 */
export function createVillage(scene, terrain, opts = {}) {
  const { lon, lat } = opts;
  const count = opts.count ?? 10;
  const spreadX = opts.spreadX ?? 130;
  const spreadZ = opts.spreadZ ?? 110;
  const rot = opts.rot ?? 0.3;

  const center = terrain.project(lon, lat);
  const geo = makeHouseGeometry(
    opts.w ?? 9,
    opts.h ?? 3.4,
    opts.d ?? 6,
    opts.roofH ?? 2.1
  );
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.85,
    metalness: 0.0,
  });

  const group = new THREE.Group();
  let seed = 20261202 + Math.round(lon * 1e5);
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const mesh = new THREE.InstancedMesh(geo, mat, count);
  mesh.frustumCulled = false;
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();

  for (let i = 0; i < count; i++) {
    const ox = (rnd() - 0.5) * spreadX;
    const oz = (rnd() - 0.5) * spreadZ;
    const x = center.x + ox;
    const z = center.z + oz;
    const y = terrain.sampleHeight(x, z);

    q.setFromAxisAngle(up, (rnd() - 0.5) * rot * 2);
    const s = 0.85 + rnd() * 0.35;
    scl.set(s, s, s);
    pos.set(x, y - 0.2, z);
    m4.compose(pos, q, scl);
    mesh.setMatrixAt(i, m4);
  }
  mesh.instanceMatrix.needsUpdate = true;
  group.add(mesh);
  scene.add(group);

  return { group, count, mesh };
}

