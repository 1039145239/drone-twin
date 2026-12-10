import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildClearanceProfile, sampleProfileY } from '../geo/routeProfile.js';

const LEG_SEGS = 64;

const COLOR = {
  idle: new THREE.Color(0x8894a4),
  loading: new THREE.Color(0x8f7bff),
  takeoff: new THREE.Color(0xffb020),
  enroute: new THREE.Color(0x22b8e6),
  hovering: new THREE.Color(0x9fe8ff),
  returning: new THREE.Color(0x3f7fd8),
  landing: new THREE.Color(0xffb020),
  charging: new THREE.Color(0x2be08a),
  standby: new THREE.Color(0x5b6b7f),
  manual: new THREE.Color(0xffc247),
  awaiting_b: new THREE.Color(0xff9f1c),
  fault: new THREE.Color(0xff4d5e),
};

// ---------- 机体与旋翼尺寸（单位：米，按 T100S 工业级重载无人机比例） ----------
const WHEELBASE = 2.415;                  // 对角轴距
const ARM = WHEELBASE / Math.SQRT2 / 2;   // 电机在 X/Z 平面偏移 ≈ 0.854 m
const ROTOR_D = 1.575;                    // 旋翼直径
const ROTOR_Y = 0.21;                     // 桨盘相对机心高度

// 四个电机位置（[x, y, z, 旋转方向]；本地 -Z 为机头前方）
const ROTOR_OFFSETS = [
  [-ARM, ROTOR_Y, -ARM, 1],   // 左前 CCW
  [ARM, ROTOR_Y, -ARM, -1],   // 右前 CW
  [-ARM, ROTOR_Y, ARM, -1],   // 左后 CW
  [ARM, ROTOR_Y, ARM, 1],     // 右后 CCW
];

const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const _M = new THREE.Matrix4();
const _Q = new THREE.Quaternion();
const _P = new THREE.Vector3();
const _DIR = new THREE.Vector3();

/** 统一转非索引并写入顶点色，避免 mergeGeometries 属性不一致 */
function prep(geo, hex, matrix) {
  if (matrix) geo.applyMatrix4(matrix);
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (g.attributes.uv) g.deleteAttribute('uv');
  if (!g.attributes.normal) g.computeVertexNormals();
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

function box(w, h, d, x, y, z, hex, rotX = 0, rotY = 0, rotZ = 0) {
  const g = new THREE.BoxGeometry(w, h, d);
  _Q.setFromEuler(new THREE.Euler(rotX, rotY, rotZ, 'YXZ'));
  _P.set(x, y, z);
  _M.compose(_P, _Q, ONE);
  return prep(g, hex, _M);
}

function cyl(rt, rb, h, seg, x, y, z, hex, rotX = 0, rotY = 0, rotZ = 0) {
  const g = new THREE.CylinderGeometry(rt, rb, h, seg);
  _Q.setFromEuler(new THREE.Euler(rotX, rotY, rotZ, 'YXZ'));
  _P.set(x, y, z);
  _M.compose(_P, _Q, ONE);
  return prep(g, hex, _M);
}

function sphere(r, ws, hs, x, y, z, sx, sy, sz, hex) {
  const g = new THREE.SphereGeometry(r, ws, hs);
  _Q.identity();
  _P.set(x, y, z);
  _M.compose(_P, _Q, new THREE.Vector3(sx, sy, sz));
  return prep(g, hex, _M);
}

/** 两点之间的圆柱连杆（用于斜臂、起落架斜撑、天线杆等） */
function segCyl(rt, rb, p0, p1, seg, hex) {
  _DIR.subVectors(p1, p0);
  const len = _DIR.length();
  const g = new THREE.CylinderGeometry(rt, rb, len, seg);
  _Q.setFromUnitVectors(UP, _DIR.normalize());
  _P.addVectors(p0, p1).multiplyScalar(0.5);
  _M.compose(_P, _Q, ONE);
  return prep(g, hex, _M);
}

/** 组装高精细度 T100S 机体（不含旋翼桨叶，桨叶由独立 InstancedMesh 驱动旋转） */
function makeAirframeGeometry() {
  const parts = [];

  // 1. 流线型主机身：下碳纤底盘 + 中段航电仓 + 流线珍珠白上盖
  parts.push(cyl(0.36, 0.28, 0.14, 8, 0, -0.02, 0.02, 0x1d2228, 0, Math.PI / 8, 0));
  parts.push(box(0.46, 0.14, 0.72, 0, 0.04, 0.02, 0x262c34));
  // 珍珠白上整流罩（前倾流线感）
  parts.push(box(0.42, 0.09, 0.64, 0, 0.14, 0.02, 0xe7ecf1));
  parts.push(box(0.32, 0.06, 0.50, 0, 0.20, 0.04, 0xf2f5f8));
  // 机头斜坡鼻锥（-Z 方向）
  parts.push(box(0.38, 0.10, 0.22, 0, 0.08, -0.36, 0xd8dfe6, 0.34, 0, 0));
  parts.push(box(0.36, 0.03, 0.18, 0, 0.12, -0.35, 0xf26419, 0.34, 0, 0)); // 机头橙色辨识条

  // 2. 前置双目视觉 + FPV 光学视窗（-Z 机头正前方）
  parts.push(box(0.28, 0.075, 0.06, 0, 0.03, -0.43, 0x0d1218));
  parts.push(cyl(0.024, 0.024, 0.03, 10, -0.075, 0.03, -0.46, 0x2094c8, Math.PI / 2, 0, 0));
  parts.push(cyl(0.024, 0.024, 0.03, 10, 0.075, 0.03, -0.46, 0x2094c8, Math.PI / 2, 0, 0));
  // 机腹前向毫米波雷达罩
  parts.push(sphere(0.09, 10, 8, 0, -0.08, -0.34, 1.15, 0.65, 1.1, 0x2a313a));

  // 3. 两侧散热百叶装饰 + 碳纤侧护板
  for (const sx of [-1, 1]) {
    parts.push(box(0.04, 0.11, 0.44, sx * 0.24, 0.06, 0.02, 0x333b45));
    parts.push(box(0.025, 0.03, 0.34, sx * 0.255, 0.10, 0.02, 0xf26419));
  }

  // 4. 顶部 RTK 双天线 + 中央高精度信标塔
  for (const sx of [-1, 1]) {
    const base = new THREE.Vector3(sx * 0.14, 0.22, 0.24);
    const top = new THREE.Vector3(sx * 0.16, 0.40, 0.26);
    parts.push(segCyl(0.014, 0.018, base, top, 6, 0x20252b));
    parts.push(cyl(0.055, 0.062, 0.045, 10, top.x, top.y + 0.02, top.z, 0xf0f4f8));
    parts.push(cyl(0.045, 0.055, 0.015, 10, top.x, top.y + 0.05, top.z, 0xd8dfe6));
  }
  // 顶部中央立柱与状态灯罩
  parts.push(cyl(0.045, 0.055, 0.14, 8, 0, 0.28, -0.04, 0x2d343d));
  parts.push(cyl(0.05, 0.045, 0.04, 10, 0, 0.36, -0.04, 0x38d9ff));

  // 5. 后置智能电池模组（+Z 机尾）
  parts.push(box(0.32, 0.15, 0.24, 0, 0.06, 0.38, 0x20262d));
  parts.push(box(0.28, 0.04, 0.05, 0, 0.13, 0.48, 0x8e99a4)); // 金属锁扣
  parts.push(box(0.20, 0.025, 0.02, 0, 0.06, 0.505, 0x2be08a)); // 电池绿灯条

  // 6. 机腹快拆货舱 / 药箱吊挂模块
  parts.push(box(0.34, 0.05, 0.48, 0, -0.10, 0.02, 0x1a1e24));
  parts.push(box(0.34, 0.22, 0.46, 0, -0.23, 0.02, 0xd9e0e7));
  parts.push(box(0.35, 0.045, 0.47, 0, -0.22, 0.02, 0xf26419)); // 货箱安全橙腰线
  parts.push(box(0.28, 0.05, 0.38, 0, -0.36, 0.02, 0x222830)); // 底部加强托盘
  // 机腹下视激光/雷达测高头
  parts.push(cyl(0.045, 0.038, 0.05, 10, 0, -0.40, -0.10, 0x12161b));

  // 7. 四条碳纤斜上掠机臂 + 折叠卡箍 + 电机座 + 航行灯
  for (const [mx, , mz] of ROTOR_OFFSETS) {
    const sx = Math.sign(mx);
    const sz = Math.sign(mz);
    const root = new THREE.Vector3(sx * 0.21, 0.03, sz * 0.22);
    const tip = new THREE.Vector3(mx, 0.09, mz);

    // 根部折叠金属卡箍
    const collarEnd = root.clone().lerp(tip, 0.18);
    parts.push(segCyl(0.068, 0.072, root, collarEnd, 8, 0x76818d));

    // 碳纤维主臂管
    parts.push(segCyl(0.042, 0.056, collarEnd, tip, 10, 0x1a1e23));

    // 臂下电调散热块
    const mid = root.clone().lerp(tip, 0.62);
    parts.push(box(0.08, 0.045, 0.12, mid.x, mid.y - 0.045, mid.z, 0x2d343d, 0, Math.atan2(mx, mz), 0));

    // 电机座与无刷外转子电机壳
    parts.push(cyl(0.115, 0.125, 0.035, 12, mx, 0.08, mz, 0x8f99a3));     // CNC 铝底座
    parts.push(cyl(0.11, 0.11, 0.075, 14, mx, 0.135, mz, 0x16191d));      // 电机定子/转子外罩
    parts.push(cyl(0.112, 0.112, 0.016, 14, mx, 0.135, mz, 0xd8541f));    // 电机散热环装饰
    parts.push(cyl(0.095, 0.108, 0.022, 14, mx, 0.18, mz, 0x9aa4ae));     // 电机顶盖

    // 航行指示灯（前左红、前右绿、后橙白）
    const navHex = sz < 0 ? (sx < 0 ? 0xff3b4e : 0x2ee87a) : 0xffc857;
    parts.push(sphere(0.036, 8, 6, mx, 0.045, mz, 1.1, 0.8, 1.1, navHex));
  }

  // 8. 梯形碳纤雪橇起落架（左右两副，斜撑 + 滑橇纵管 + 橡胶端帽）
  for (const sx of [-1, 1]) {
    const xTop = sx * 0.24;
    const xBot = sx * 0.46;
    const yTop = -0.10;
    const yBot = -0.56;
    const fTop = new THREE.Vector3(xTop, yTop, -0.22);
    const rTop = new THREE.Vector3(xTop, yTop, 0.24);
    const fBot = new THREE.Vector3(xBot, yBot, -0.34);
    const rBot = new THREE.Vector3(xBot, yBot, 0.36);

    parts.push(segCyl(0.026, 0.030, fTop, fBot, 8, 0x1c2026));
    parts.push(segCyl(0.026, 0.030, rTop, rBot, 8, 0x1c2026));
    // T 型接头加强套
    parts.push(cyl(0.040, 0.040, 0.07, 8, fBot.x, fBot.y + 0.02, fBot.z, 0x5c6670));
    parts.push(cyl(0.040, 0.040, 0.07, 8, rBot.x, rBot.y + 0.02, rBot.z, 0x5c6670));

    // 底部水平滑橇管
    const skidFront = new THREE.Vector3(xBot, yBot, -0.58);
    const skidBack = new THREE.Vector3(xBot, yBot, 0.58);
    parts.push(segCyl(0.030, 0.030, skidFront, skidBack, 8, 0x20252c));
    // 前后橡胶防撞端帽
    parts.push(sphere(0.036, 8, 6, skidFront.x, skidFront.y, skidFront.z, 1, 1, 1.3, 0x0f1216));
    parts.push(sphere(0.036, 8, 6, skidBack.x, skidBack.y, skidBack.z, 1, 1, 1.3, 0x0f1216));
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 组装单套双叶扭转翼型螺旋桨（绕本地 Y 轴旋转） */
function makeRotorGeometry() {
  const parts = [];
  const R = ROTOR_D * 0.5; // ≈ 0.7875 m

  // 中心 CNC 桨夹 + 整流锥帽 + 锁紧螺母
  parts.push(box(0.15, 0.024, 0.068, 0, 0, 0, 0x9aa4ae));
  parts.push(cyl(0.034, 0.042, 0.036, 10, 0, 0.022, 0, 0x262b31));
  parts.push(cyl(0.012, 0.032, 0.024, 10, 0, 0.050, 0, 0xc4ccd4));
  // 两侧锁紧螺栓
  for (const s of [-1, 1]) {
    parts.push(cyl(0.011, 0.011, 0.032, 8, s * 0.048, 0.005, 0, 0xd0d7de));
  }

  // 两片带安装迎角与分段锥度削尖的碳纤桨叶
  for (const s of [-1, 1]) {
    const pitch = s * 0.19; // ~11° 桨叶迎角（左右对称形成推力）
    // 桨根连接柄
    parts.push(box(0.11, 0.016, 0.046, s * 0.12, 0.002, 0, 0x23282e, pitch * 0.6, 0, 0));
    // 中段主升力翼面（宽弦）
    parts.push(box(0.30, 0.013, 0.092, s * 0.31, 0.004, 0, 0x15181c, pitch, s * 0.02, 0));
    // 外段渐缩翼面
    parts.push(box(0.24, 0.010, 0.068, s * 0.56, 0.006, s * -0.008, 0x181b20, pitch * 0.75, s * 0.04, 0));
    // 高可视度橙红桨尖（略微上反翼梢）
    parts.push(box(0.12, 0.009, 0.046, s * (R - 0.075), 0.012, s * -0.016, 0xee5522, pitch * 0.55, s * 0.06, s * 0.08));
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 代码生成高速旋转动态模糊桨盘贴图（避免外部图片依赖） */
function makeRotorBlurTexture() {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  // 径向桨盘残影渐变
  const rg = ctx.createRadialGradient(cx, cy, size * 0.08, cx, cy, size * 0.49);
  rg.addColorStop(0.0, 'rgba(30, 36, 42, 0.0)');
  rg.addColorStop(0.18, 'rgba(40, 48, 56, 0.22)');
  rg.addColorStop(0.65, 'rgba(30, 38, 46, 0.16)');
  rg.addColorStop(0.87, 'rgba(238, 92, 40, 0.26)');
  rg.addColorStop(0.95, 'rgba(255, 130, 75, 0.34)');
  rg.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = rg;
  ctx.fillRect(0, 0, size, size);

  // 叠加柔和双扇区动感条纹
  ctx.save();
  ctx.translate(cx, cy);
  for (let k = 0; k < 2; k++) {
    ctx.rotate(Math.PI);
    const lg = ctx.createLinearGradient(0, -size * 0.14, 0, size * 0.14);
    lg.addColorStop(0, 'rgba(255,255,255,0)');
    lg.addColorStop(0.5, 'rgba(180,210,235,0.16)');
    lg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = lg;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, size * 0.48, -0.45, 0.45);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeReticleTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size / 2;
  const cy = size / 2;

  // 柔和微弱中心点（不再是刺眼的纯白大光球）
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, size * 0.42);
  g.addColorStop(0, 'rgba(255,255,255,0.68)');
  g.addColorStop(0.22, 'rgba(255,255,255,0.22)');
  g.addColorStop(0.55, 'rgba(255,255,255,0.04)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  // 纤细精密外定位环（远景识别无人机位置，简洁通透）
  ctx.strokeStyle = 'rgba(255,255,255,0.72)';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.arc(cx, cy, size * 0.34, 0, Math.PI * 2);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const DRONE_HALO_VERT = /* glsl */ `
  attribute vec3 color;
  varying vec3 vColor;
  varying float vDistFade;

  void main() {
    vColor = color;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    float dist = max(1.0, -mvPos.z);
    // 近景 (<200m) 完全隐藏，展示干净真实的 3D 机身；中远景平滑显现纤细状态标环
    vDistFade = smoothstep(170.0, 420.0, dist);
    gl_PointSize = clamp(24.0 * (420.0 / dist), 11.0, 26.0);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const DRONE_HALO_FRAG = /* glsl */ `
  uniform sampler2D uMap;
  varying vec3 vColor;
  varying float vDistFade;

  void main() {
    if (vDistFade < 0.01) discard;
    vec4 tex = texture2D(uMap, gl_PointCoord);
    float alpha = tex.a * vDistFade * 0.72;
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(vColor * tex.rgb, alpha);
  }
`;

function targetRpmForStatus(status) {
  switch (status) {
    case 'takeoff':
      return 1.06;
    case 'enroute':
    case 'returning':
      return 1.0;
    case 'hovering':
    case 'manual':
      return 0.9;
    case 'landing':
      return 0.84;
    case 'loading':
      return 0.34;
    case 'awaiting_b':
      return 0.14;
    default:
      return 0.0;
  }
}

export function createFleet(scene, max = 64) {
  // 1) 机身 InstancedMesh（保留 mesh 命名以兼容主场景射线拾取）
  const geo = makeAirframeGeometry();
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.42,
    metalness: 0.22,
    emissive: 0x0b1016,
    emissiveIntensity: 0.7,
  });

  const mesh = new THREE.InstancedMesh(geo, mat, max);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.count = 0;

  // 2) 旋翼桨叶 InstancedMesh（每架 4 套，共 max * 4）
  const rotorGeo = makeRotorGeometry();
  const rotorMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.35,
    metalness: 0.25,
    side: THREE.DoubleSide,
  });
  const rotorMesh = new THREE.InstancedMesh(rotorGeo, rotorMat, max * 4);
  rotorMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  rotorMesh.frustumCulled = false;
  rotorMesh.count = 0;

  // 3) 旋翼高速动感模糊盘 InstancedMesh
  const blurGeo = new THREE.CircleGeometry(ROTOR_D * 0.5, 28);
  blurGeo.rotateX(-Math.PI / 2);
  const blurMat = new THREE.MeshBasicMaterial({
    map: makeRotorBlurTexture(),
    transparent: true,
    opacity: 0.65,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const blurMesh = new THREE.InstancedMesh(blurGeo, blurMat, max * 4);
  blurMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  blurMesh.frustumCulled = false;
  blurMesh.count = 0;

  const reticleTex = makeReticleTexture();
  const haloGeo = new THREE.BufferGeometry();
  haloGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(max * 3), 3));
  haloGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(max * 3), 3));
  const halos = new THREE.Points(
    haloGeo,
    new THREE.ShaderMaterial({
      uniforms: { uMap: { value: reticleTex } },
      vertexShader: DRONE_HALO_VERT,
      fragmentShader: DRONE_HALO_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    })
  );
  halos.frustumCulled = false;
  halos.count = 0;

  const legGeo = new THREE.BufferGeometry();
  legGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(max * LEG_SEGS * 2 * 3), 3));
  const legs = new THREE.LineSegments(
    legGeo,
    new THREE.LineBasicMaterial({ color: 0x25d0ff, transparent: true, opacity: 0.95 })
  );
  legs.frustumCulled = false;
  legGeo.setDrawRange(0, 0);

  // 预测规划航线（虚线：当前无人机位置 → 终点，或待B岗确认任务）
  const planGeo = new THREE.BufferGeometry();
  planGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(max * LEG_SEGS * 2 * 3), 3));
  const planLegs = new THREE.LineSegments(
    planGeo,
    new THREE.LineBasicMaterial({ color: 0xffc247, transparent: true, opacity: 0.88 })
  );
  planLegs.frustumCulled = false;
  planGeo.setDrawRange(0, 0);

  const destGeo = new THREE.BufferGeometry();
  destGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(max * 3), 3));
  const dests = new THREE.Points(
    destGeo,
    new THREE.PointsMaterial({
      size: 40,
      map: reticleTex,
      color: 0xffc247,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
    })
  );
  dests.frustumCulled = false;
  dests.count = 0;

  scene.add(mesh);
  scene.add(rotorMesh);
  scene.add(blurMesh);
  scene.add(halos);
  const routeGroup = new THREE.Group();
  routeGroup.add(legs, planLegs, dests);
  scene.add(routeGroup);

  // 快照缓冲：保留最近若干帧，按渲染时刻找前后两帧插值
  const buf = [];
  let next = null;
  const ids = [];
  const animState = new Map();
  let lastFrameMs = performance.now();

  function getAnim(id, idx) {
    let st = animState.get(id);
    if (!st) {
      const seed = idx * 1.37;
      st = {
        spins: [seed, seed + 0.8, seed + 1.6, seed + 2.4],
        rpm: 0,
        heading: null,
        pitch: 0,
        roll: 0,
        phase: idx * 0.9,
        sx: null,
        sy: null,
        sz: null,
        legKey: '',
        legProf: null,
      };
      animState.set(id, st);
    }
    return st;
  }

  function push(snap) {
    if (!snap || !Array.isArray(snap.drones)) return;
    const item = { ts: snap.ts, drones: snap.drones };
    if (buf.length > 0) {
      const last = buf[buf.length - 1];
      if (item.ts === last.ts) {
        buf[buf.length - 1] = item;
        next = item;
        return;
      }
      if (item.ts < buf[0].ts) {
        buf.length = 0;
      }
    }
    next = item;
    buf.push(item);
    while (buf.length > 16) buf.shift();
  }

  const m4 = new THREE.Matrix4();
  const mRotor = new THREE.Matrix4();
  const mBlur = new THREE.Matrix4();
  const qDrone = new THREE.Quaternion();
  const qAtt = new THREE.Quaternion();
  const qSpin = new THREE.Quaternion();
  const qRotor = new THREE.Quaternion();
  const attEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  const pos = new THREE.Vector3();
  const rotorPos = new THREE.Vector3();
  const scaleV = new THREE.Vector3(1, 1, 1);
  const blurScale = new THREE.Vector3(1, 1, 1);
  const zeroScale = new THREE.Vector3(0, 0, 0);
  const white = new THREE.Color(0xffffff);
  let lastColorAt = 0;

  // 预先把实例颜色设为白色以保持顶点原色
  for (let i = 0; i < max; i++) mesh.setColorAt(i, white);
  for (let i = 0; i < max * 4; i++) rotorMesh.setColorAt(i, white);
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  if (rotorMesh.instanceColor) rotorMesh.instanceColor.needsUpdate = true;

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function lerpAngleDeg(a, b, t) {
    let d = ((b - a + 540) % 360) - 180;
    return a + d * t;
  }

  function update(renderTs, project, groundAt, cameraPos) {
    const placed = [];
    if (!buf.length) return placed;

    const nowMs = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const vhAlpha = 1 - Math.exp(-14 * dt);
    const vyAlpha = 1 - Math.exp(-10.5 * dt);

    // 找到包住 renderTs 的两帧；若略微超前于最新帧，则保留前两帧用于有界速度外推
    let A = buf[0];
    let B = buf[buf.length - 1];
    let rawT = 1;
    if (renderTs <= buf[0].ts) {
      A = buf[0];
      B = buf[0];
      rawT = 0;
    } else if (renderTs >= buf[buf.length - 1].ts) {
      if (buf.length >= 2) {
        A = buf[buf.length - 2];
        B = buf[buf.length - 1];
        const span = Math.max(1, B.ts - A.ts);
        rawT = Math.min(1.45, (renderTs - A.ts) / span);
      } else {
        A = buf[0];
        B = buf[0];
        rawT = 1;
      }
    } else {
      for (let k = 0; k < buf.length - 1; k++) {
        if (buf[k].ts <= renderTs && renderTs <= buf[k + 1].ts) {
          A = buf[k];
          B = buf[k + 1];
          const span = Math.max(1, B.ts - A.ts);
          rawT = (renderTs - A.ts) / span;
          break;
        }
      }
    }

    const list = B.drones;
    const n = Math.min(list.length, max);
    let legSegN = 0;
    let planSegN = 0;
    let destN = 0;

    // 同一停靠点停放多架地面待命机时，按槽位做轻微错位停放，避免多机送达驻留后重叠穿模
    const padSlots = new Map();
    const groundedStatuses = new Set([
      'idle',
      'charging',
      'awaiting_b',
      'awaiting_takeoff',
      'awaiting_return',
      'landed',
      'fault',
      'maintenance_frozen',
    ]);
    for (let i = 0; i < n; i++) {
      const d = list[i];
      if (!groundedStatuses.has(d.status)) continue;
      const key = `${Math.round(Number(d.lon) * 2000)}:${Math.round(Number(d.lat) * 2000)}`;
      if (!padSlots.has(key)) padSlots.set(key, []);
      padSlots.get(key).push(d.id);
    }

    for (let i = 0; i < n; i++) {
      const b = list[i];
      const a = A.drones.find((d) => d.id === b.id) || b;

      const moving = b.status === 'enroute' || b.status === 'returning';
      const isManual = b.status === 'manual';
      const hasLeg = (moving || b.status === 'loading' || b.status === 'takeoff' || b.status === 'awaiting_b') && b.legFrom && b.legTo;
      const sameLeg = a.toId === b.toId && a.fromId === b.fromId;
      // 巡航、返航与 B 岗人工接管且同阶段同航段时才启用有界速度矢量外推，切航线瞬间绝不越界外推抖动
      const canExtrap = (moving || isManual) && a.status === b.status && sameLeg;
      const t = canExtrap ? Math.max(0, rawT) : Math.max(0, Math.min(1, rawT));

      const lon = lerp(a.lon, b.lon, t);
      const lat = lerp(a.lat, b.lat, t);
      const alt = Math.max(0, lerp(a.alt ?? 0, b.alt ?? 0, Math.min(1, t)));

      const pRaw = project(lon, lat);
      let px = pRaw.x;
      let pz = pRaw.z;
      if (groundedStatuses.has(b.status) && alt < 1) {
        const key = `${Math.round(Number(b.lon) * 2000)}:${Math.round(Number(b.lat) * 2000)}`;
        const group = padSlots.get(key);
        if (group && group.length > 1) {
          const slotIdx = group.indexOf(b.id);
          const ang = (slotIdx / group.length) * Math.PI * 2;
          const spreadR = Math.min(18, 9 + group.length * 1.4);
          px += Math.cos(ang) * spreadR;
          pz += Math.sin(ang) * spreadR;
        }
      }
      const p = { x: px, z: pz };
      const ground = groundAt(p.x, p.z);
      const st = getAnim(b.id, i);

      let targetY = ground + alt;
      st.legU = 0;
      if (hasLeg) {
        const key = `${b.legFrom[0]},${b.legFrom[1]}->${b.legTo[0]},${b.legTo[1]}`;
        if (st.legKey !== key || !st.legProf) {
          const sPt = project(b.legFrom[0], b.legFrom[1]);
          const ePt = project(b.legTo[0], b.legTo[1]);
          const startClearAlt = st.sy !== null && alt > 4 ? Math.max(alt, st.sy - ground) : Math.max(26, alt);
          st.legKey = key;
          st.legProf = buildClearanceProfile(sPt.x, sPt.z, ePt.x, ePt.z, LEG_SEGS, groundAt, Math.max(alt, 98), startClearAlt);
        }
        const prof = st.legProf;
        const dxL = prof.xs[LEG_SEGS] - prof.xs[0];
        const dzL = prof.zs[LEG_SEGS] - prof.zs[0];
        const len2 = dxL * dxL + dzL * dzL || 1;
        const u = ((p.x - prof.xs[0]) * dxL + (p.z - prof.zs[0]) * dzL) / len2;
        st.legU = moving ? Math.max(0, Math.min(1, u)) : 0;
        if (moving) targetY = Math.max(targetY, sampleProfileY(prof, u));
      } else {
        st.legKey = '';
        st.legProf = null;
      }

      if (st.sx === null || Math.hypot(p.x - st.sx, p.z - st.sz) > 180) {
        st.sx = p.x;
        st.sy = targetY;
        st.sz = p.z;
      } else {
        st.sx += (p.x - st.sx) * vhAlpha;
        st.sy += (targetY - st.sy) * vyAlpha;
        st.sz += (p.z - st.sz) * vhAlpha;
      }

      // 远景放大、近景还原真实尺寸（轴距 2.4 m）
      const dist = cameraPos ? Math.hypot(st.sx - cameraPos.x, st.sy - cameraPos.y, st.sz - cameraPos.z) : 1500;
      const s = Math.min(18, Math.max(6, dist * 0.0062));
      scaleV.set(s, s, s);

      const targetRpm = targetRpmForStatus(b.status);
      st.rpm += (targetRpm - st.rpm) * Math.min(1, dt * (targetRpm > st.rpm ? 4.2 : 2.6));

      // 飞行/悬停空气浮沉呼吸感；地面停机时抬升至起落架底端稳立于全息停机坪表面之上（yBot = -0.56），彻底杜绝埋入/遮挡
      const airborne = b.status !== 'idle' && b.status !== 'charging' && b.status !== 'fault' && alt > 0.5;
      const hoverFactor = b.status === 'hovering' ? 1.35 : moving ? 0.75 : airborne ? 0.9 : 0;
      const bob = st.rpm > 0.25 && airborne ? Math.sin(nowMs * 0.0031 + st.phase) * 0.16 * s * hoverFactor : 0;
      const skidGroundLift = 0.58 * s + 0.62;
      pos.set(st.sx, st.sy + skidGroundLift + bob, st.sz);

      // 航向平滑 + 按真实速度/加减速仰俯/角速度压弯侧倾姿态
      const interpHeadingDeg = lerpAngleDeg(a.heading ?? 0, b.heading ?? 0, Math.min(1, t));
      const rawHeading = THREE.MathUtils.degToRad(interpHeadingDeg);
      if (st.heading === null) st.heading = rawHeading;
      let dH = rawHeading - st.heading;
      while (dH > Math.PI) dH -= Math.PI * 2;
      while (dH < -Math.PI) dH += Math.PI * 2;
      st.heading += dH * Math.min(1, dt * 8.5);

      const spdMps = lerp(a.speedMps ?? 0, b.speedMps ?? 0, Math.min(1, t));
      const accelNorm = lerp(a.accelNorm ?? 0, b.accelNorm ?? 0, Math.min(1, t));
      const bankNorm = lerp(a.bankNorm ?? 0, b.bankNorm ?? 0, Math.min(1, t));
      const spdRatio = Math.min(1, spdMps / 12);
      const swayRoll = airborne ? Math.sin(nowMs * 0.0022 + st.phase * 1.7) * 0.022 : 0;
      const swayPitch = airborne ? Math.cos(nowMs * 0.0019 + st.phase * 1.3) * 0.014 : 0;

      // -X 欧拉绕机翼轴俯仰：负值=机头下压加速，正值=机头上仰减速拉平
      let targetPitch = swayPitch;
      if (isManual) {
        targetPitch = THREE.MathUtils.clamp(-0.18 * accelNorm + swayPitch, -0.28, 0.22);
      } else if (moving) {
        targetPitch = THREE.MathUtils.clamp(-0.135 * spdRatio - 0.105 * accelNorm + swayPitch, -0.26, 0.14);
      } else if (b.status === 'takeoff') {
        targetPitch = accelNorm > 0.1 ? -0.08 * accelNorm : swayPitch * 0.6;
      } else if (b.status === 'landing' || b.status === 'hovering') {
        targetPitch = 0.02 + swayPitch;
      }

      const rawYawRate = dH / Math.max(dt, 0.016);
      const omegaYaw = THREE.MathUtils.clamp(rawYawRate, -1.8, 1.8);
      const targetRoll = isManual
        ? THREE.MathUtils.clamp(-0.24 * bankNorm - omegaYaw * 0.22 + swayRoll, -0.42, 0.42)
        : moving
        ? THREE.MathUtils.clamp(-omegaYaw * 0.22 + swayRoll, -0.34, 0.34)
        : swayRoll;
      st.pitch += (targetPitch - st.pitch) * Math.min(1, dt * 4.8);
      st.roll += (targetRoll - st.roll) * Math.min(1, dt * 5.0);

      attEuler.set(st.pitch, -st.heading, st.roll, 'YXZ');
      qDrone.setFromEuler(attEuler);
      m4.compose(pos, qDrone, scaleV);
      mesh.setMatrixAt(i, m4);

      // 驱动 4 个旋翼旋转 + 动态模糊盘
      const omega = st.rpm * 38.0; // rad/s（真实高转速感）
      for (let r = 0; r < 4; r++) {
        const [rx, ry, rz, spinDir] = ROTOR_OFFSETS[r];
        st.spins[r] = (st.spins[r] + spinDir * omega * dt) % (Math.PI * 2);

        rotorPos.set(rx, ry, rz).applyMatrix4(m4);
        qSpin.setFromAxisAngle(UP, st.spins[r]);
        qRotor.copy(qDrone).multiply(qSpin);
        mRotor.compose(rotorPos, qRotor, scaleV);
        rotorMesh.setMatrixAt(i * 4 + r, mRotor);

        if (st.rpm > 0.22) {
          qSpin.setFromAxisAngle(UP, st.spins[r] * 0.35);
          qAtt.copy(qDrone).multiply(qSpin);
          const bs = s * (0.88 + 0.12 * st.rpm);
          blurScale.set(bs, bs, bs);
          mBlur.compose(rotorPos, qAtt, blurScale);
        } else {
          mBlur.compose(rotorPos, qDrone, zeroScale);
        }
        blurMesh.setMatrixAt(i * 4 + r, mBlur);
      }

      haloGeo.attributes.position.setXYZ(i, pos.x, pos.y + 0.35 * s, pos.z);
      const col = (B?.weatherMeltdown?.active ? COLOR.fault : COLOR[b.status]) || COLOR.idle;
      haloGeo.attributes.color.setXYZ(i, col.r, col.g, col.b);

      if (st.legProf) {
        const prof = st.legProf;
        const cutSeg = Math.round((st.legU || 0) * LEG_SEGS);
        for (let sIdx = 0; sIdx < LEG_SEGS; sIdx++) {
          if (sIdx < cutSeg && moving) {
            legGeo.attributes.position.setXYZ(legSegN * 2, prof.xs[sIdx], prof.ys[sIdx], prof.zs[sIdx]);
            legGeo.attributes.position.setXYZ(legSegN * 2 + 1, prof.xs[sIdx + 1], prof.ys[sIdx + 1], prof.zs[sIdx + 1]);
            legSegN++;
          } else if (sIdx % 3 !== 2) {
            planGeo.attributes.position.setXYZ(planSegN * 2, prof.xs[sIdx], prof.ys[sIdx], prof.zs[sIdx]);
            planGeo.attributes.position.setXYZ(planSegN * 2 + 1, prof.xs[sIdx + 1], prof.ys[sIdx + 1], prof.zs[sIdx + 1]);
            planSegN++;
          }
        }
        destGeo.attributes.position.setXYZ(destN, prof.xs[LEG_SEGS], prof.ys[LEG_SEGS], prof.zs[LEG_SEGS]);
        destN++;
      }

      ids[i] = b.id;
      placed.push({
        id: b.id,
        status: b.status,
        battery: b.battery,
        speedMps: b.speedMps ?? 0,
        cumDistM: b.cumDistM ?? 0,
        stationDistM: b.stationDistM ?? 0,
        payloadLoaded: !!b.payloadLoaded,
        hatchLocked: b.hatchLocked !== false,
        offRoute: !!b.offRoute,
        lon: b.lon,
        lat: b.lat,
        fromId: b.fromId,
        toId: b.toId,
        pos: pos.clone(),
        x: pos.x,
        z: pos.z,
        heading: ((THREE.MathUtils.radToDeg(st.heading ?? 0) % 360) + 360) % 360,
      });
    }

    mesh.count = n;
    rotorMesh.count = n * 4;
    blurMesh.count = n * 4;
    halos.count = n;
    dests.count = destN;
    legGeo.setDrawRange(0, legSegN * 2);
    planGeo.setDrawRange(0, planSegN * 2);
    mesh.instanceMatrix.needsUpdate = true;
    rotorMesh.instanceMatrix.needsUpdate = true;
    blurMesh.instanceMatrix.needsUpdate = true;
    haloGeo.attributes.position.needsUpdate = true;
    legGeo.attributes.position.needsUpdate = true;
    planGeo.attributes.position.needsUpdate = true;
    destGeo.attributes.position.needsUpdate = true;

    // 状态颜色变化不频繁，按 1 Hz 更新即可
    if (nowMs - lastColorAt > 900) {
      lastColorAt = nowMs;
      let changed = false;
      for (let i = 0; i < n; i++) {
        const b = list[i];
        const col = COLOR[b.status] || COLOR.idle;
        if (!b._c || b._c !== b.status) {
          b._c = b.status;
          changed = true;
        }
        haloGeo.attributes.color.setXYZ(i, col.r, col.g, col.b);
      }
      if (changed) haloGeo.attributes.color.needsUpdate = true;
    }

    return placed;
  }

  return { mesh, rotorMesh, blurMesh, halos, legs, routeGroup, push, update, ids, get latest() { return next; } };
}
