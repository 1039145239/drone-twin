import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** 一架无人机的合并几何：机身 + 四个旋翼环 */
function makeDroneGeometry() {
  const parts = [];

  const body = new THREE.SphereGeometry(3.2, 10, 8);
  body.scale(1, 0.42, 1.75);
  parts.push(body);

  const ring = new THREE.TorusGeometry(4.6, 0.3, 4, 14);
  ring.rotateX(Math.PI / 2);

  const offsets = [
    [5.0, 0, 5.0],
    [-5.0, 0, 5.0],
    [5.0, 0, -5.0],
    [-5.0, 0, -5.0],
  ];
  for (const [x, y, z] of offsets) {
    const g = ring.clone();
    g.translate(x, y + 0.9, z);
    parts.push(g);
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 圆形光晕贴图（代码生成，不依赖外部图片） */
function makeGlowTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(160,235,255,0.75)');
  g.addColorStop(0.6, 'rgba(40,160,220,0.18)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const COLOR = {
  cruise: new THREE.Color(0x25d0ff),
  approach: new THREE.Color(0xffb020),
  alert: new THREE.Color(0xff4d5e),
};

/**
 * 机队：InstancedMesh（一次 draw call 画完所有无人机）
 * + Points 光晕
 * + LineSegments 高度柱
 */
export function createFleet(scene, routes, count = 36) {
  const geometry = makeDroneGeometry();
  const material = new THREE.MeshBasicMaterial({ color: 0xffffff });

  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;

  // 光晕
  const haloPositions = new Float32Array(count * 3);
  const haloGeo = new THREE.BufferGeometry();
  haloGeo.setAttribute('position', new THREE.BufferAttribute(haloPositions, 3));
  const haloMat = new THREE.PointsMaterial({
    size: 78,
    map: makeGlowTexture(),
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    sizeAttenuation: true,
    vertexColors: true,
  });
  const haloColors = new Float32Array(count * 3);
  haloGeo.setAttribute('color', new THREE.BufferAttribute(haloColors, 3));
  const halos = new THREE.Points(haloGeo, haloMat);
  halos.frustumCulled = false;

  // 高度柱（地面 → 机身）
  const linePositions = new Float32Array(count * 2 * 3);
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
  const lineMat = new THREE.LineBasicMaterial({
    color: 0x1a6f96,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const lines = new THREE.LineSegments(lineGeo, lineMat);
  lines.frustumCulled = false;

  scene.add(mesh);
  scene.add(halos);
  scene.add(lines);

  // ---- 每架无人机的状态 ----
  const drones = [];
  for (let i = 0; i < count; i++) {
    const route = routes[i % routes.length];
    const reverse = i % 2 === 1;
    const status = i % 11 === 0 ? 'approach' : i % 23 === 0 ? 'alert' : 'cruise';
    drones.push({
      route,
      t: Math.random(),
      dir: reverse ? -1 : 1,
      speed: (1 / (110 + Math.random() * 90)) * (0.85 + Math.random() * 0.3), // 绕完全程约 110~200 秒
      dwell: 0,
      status,
      roll: 0,
      yaw: 0,
      pos: new THREE.Vector3(),
      scale: 1.0,
    });
    mesh.setColorAt(i, COLOR[status]);
    haloColors[i * 3 + 0] = COLOR[status].r;
    haloColors[i * 3 + 1] = COLOR[status].g;
    haloColors[i * 3 + 2] = COLOR[status].b;
  }
  mesh.instanceColor.needsUpdate = true;

  const m4 = new THREE.Matrix4();
  const qYaw = new THREE.Quaternion();
  const qRoll = new THREE.Quaternion();
  const q = new THREE.Quaternion();
  const scaleV = new THREE.Vector3(1.9, 1.9, 1.9);
  const up = new THREE.Vector3(0, 1, 0);
  const fwd = new THREE.Vector3(0, 0, 1);
  const tangent = new THREE.Vector3();
  const prev = new THREE.Vector3();

  function update(dt, elapsed) {
    for (let i = 0; i < count; i++) {
      const d = drones[i];

      // 到端点后停留（装卸/换电），再加反向
      if (d.dwell > 0) {
        d.dwell -= dt;
      } else {
        d.t += d.dir * d.speed * dt;
        if (d.t >= 1) {
          d.t = 1;
          d.dir = -1;
          d.dwell = 1.2 + Math.random() * 2.6;
        } else if (d.t <= 0) {
          d.t = 0;
          d.dir = 1;
          d.dwell = 1.2 + Math.random() * 2.6;
        }
      }

      const curve = d.route.curve;
      curve.getPointAt(d.t, prev);
      curve.getTangentAt(d.t, tangent);

      // 悬停时轻微漂移，让它「活着」
      const bob = d.dwell > 0 ? Math.sin(elapsed * 2.4 + i) * 0.55 : 0;
      prev.y += bob;
      d.pos.copy(prev);

      // 朝向与侧倾
      const yaw = Math.atan2(tangent.x, tangent.z);
      let delta = yaw - d.yaw;
      while (delta > Math.PI) delta -= Math.PI * 2;
      while (delta < -Math.PI) delta += Math.PI * 2;
      d.yaw = yaw;

      const targetRoll = THREE.MathUtils.clamp(delta * 4.5, -0.42, 0.42);
      d.roll += (targetRoll - d.roll) * Math.min(1, dt * 6);

      qYaw.setFromAxisAngle(up, yaw);
      qRoll.setFromAxisAngle(fwd, d.roll);
      q.copy(qYaw).multiply(qRoll);

      m4.compose(prev, q, scaleV);
      mesh.setMatrixAt(i, m4);

      // 光晕
      haloPositions[i * 3 + 0] = prev.x;
      haloPositions[i * 3 + 1] = prev.y;
      haloPositions[i * 3 + 2] = prev.z;

      // 高度柱
      const b = i * 6;
      linePositions[b + 0] = prev.x;
      linePositions[b + 1] = 1;
      linePositions[b + 2] = prev.z;
      linePositions[b + 3] = prev.x;
      linePositions[b + 4] = prev.y;
      linePositions[b + 5] = prev.z;
    }

    mesh.instanceMatrix.needsUpdate = true;
    haloGeo.attributes.position.needsUpdate = true;
    haloGeo.attributes.color.needsUpdate = true;
    lineGeo.attributes.position.needsUpdate = true;
  }

  return { mesh, halos, lines, drones, update };
}
