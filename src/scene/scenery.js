import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { detectRoofs } from '../geo/roofs.js';

/**
 * 植被与川东北乡村 3D 建筑层：
 *  - 树：只长在「林地」格子上（绿色占比高、偏暗）
 *  - 建筑：
 *      1. 在 960×960 高分辨率影像栅格（~4.3 m/格）上检测白灰屋顶、青瓦顶、红瓦顶、蓝彩钢顶，
 *         通过 2×2 邻域过滤窄水泥路而不误删 8m 农房，并将大聚落自动拆分为成排独立民居，覆盖全图。
 *      2. 按中国乡村真实户型分为三类：
 *         - 川东北白墙青瓦出檐农房（带山墙、瓦楞坡顶、出檐阴影、屋脊）
 *         - 农村 2~3 层瓷砖自建小楼（带女儿墙天台、卫星屋顶投影、太阳能热水器/不锈钢水塔）
 *         - 农业/物流彩钢棚与仓房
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

/** 一棵树：树干 + 三层锥形树冠（高约 9 m） */
function makeTreeGeometry() {
  const parts = [];

  const trunk = new THREE.CylinderGeometry(0.16, 0.24, 3.2, 6);
  trunk.translate(0, 1.6, 0);
  parts.push(tinted(trunk, 0x4a3a2a));

  const layers = [
    [2.6, 3.4, 3.6],
    [2.0, 3.0, 5.2],
    [1.3, 2.4, 6.6],
  ];
  for (const [r, h, y] of layers) {
    const cone = new THREE.ConeGeometry(r, h, 7);
    cone.translate(0, y, 0);
    parts.push(tinted(cone, 0x2f5a33));
  }

  const merged = mergeGeometries(parts, false);
  merged.computeBoundingSphere();
  return merged;
}

/** 中国乡村立面三合一贴图图集（U: 0..1/3 传统白墙农房 | 1/3..2/3 农村瓷砖小楼 | 2/3..1 彩钢库房） */
function makeChineseFacadeTexture() {
  const W = 768;
  const H = 512;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');

  const bandW = W / 3; // 256 px per style
  const floors = 4;
  const fh = H / floors;

  // ---- Band 0: 川东北白墙青石基农房 ----
  ctx.fillStyle = '#ebe6dc';
  ctx.fillRect(0, 0, bandW, H);
  // 底部青石墙基
  ctx.fillStyle = '#73767a';
  ctx.fillRect(0, H - 36, bandW, 36);
  for (let f = 0; f < floors; f++) {
    const y0 = f * fh;
    ctx.fillStyle = 'rgba(90, 75, 62, 0.16)';
    ctx.fillRect(0, y0, bandW, 4);
    for (let col = 0; col < 3; col++) {
      const wx = col * (bandW / 3) + 22;
      const wy = y0 + 28;
      const ww = 42;
      const wh = fh - 60;
      // 深棕木窗框
      ctx.fillStyle = '#5c3624';
      ctx.fillRect(wx - 3, wy - 3, ww + 6, wh + 6);
      ctx.fillStyle = '#243440';
      ctx.fillRect(wx, wy, ww, wh);
      // 木格栅
      ctx.fillStyle = '#6f422d';
      ctx.fillRect(wx + ww * 0.5 - 1, wy, 2, wh);
      ctx.fillRect(wx, wy + wh * 0.5 - 1, ww, 2);
    }
  }

  // ---- Band 1: 现代农村 2~3 层瓷砖自建小楼 ----
  const x1 = bandW;
  ctx.fillStyle = '#eae4d7';
  ctx.fillRect(x1, 0, bandW, H);
  // 细密外墙瓷砖纹
  ctx.fillStyle = 'rgba(130, 120, 108, 0.14)';
  for (let y = 0; y < H; y += 16) ctx.fillRect(x1, y, bandW, 1);
  for (let x = 0; x < bandW; x += 24) ctx.fillRect(x1 + x, 0, 1, H);
  // 底层深灰石材裙墙
  ctx.fillStyle = '#787c82';
  ctx.fillRect(x1, H - 48, bandW, 48);

  for (let f = 0; f < floors; f++) {
    const y0 = f * fh;
    // 楼层腰线与瓷砖线脚
    ctx.fillStyle = '#b4afa4';
    ctx.fillRect(x1, y0, bandW, 7);
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(x1, y0 + 7, bandW, 3);

    for (let col = 0; col < 3; col++) {
      const wx = x1 + col * (bandW / 3) + 18;
      const wy = y0 + 26;
      const ww = 50;
      const wh = fh - 56;

      // 窗眉与白塑钢窗框
      ctx.fillStyle = '#d4d8dd';
      ctx.fillRect(wx - 3, wy - 3, ww + 6, wh + 6);
      const grad = ctx.createLinearGradient(wx, wy, wx, wy + wh);
      grad.addColorStop(0, '#223b4d');
      grad.addColorStop(0.5, '#3b607a');
      grad.addColorStop(1, '#1c2f3e');
      ctx.fillStyle = grad;
      ctx.fillRect(wx, wy, ww, wh);
      // 不锈钢防盗网细竖条质感
      ctx.fillStyle = 'rgba(220, 228, 236, 0.32)';
      for (let gx = wx + 8; gx < wx + ww; gx += 9) ctx.fillRect(gx, wy, 1, wh);
      ctx.fillRect(wx, wy + wh * 0.5, ww, 2);
    }
  }

  // ---- Band 2: 乡村彩钢棚 / 农业库房 ----
  const x2 = bandW * 2;
  ctx.fillStyle = '#dfe4ea';
  ctx.fillRect(x2, 0, bandW, H);
  // 压型彩钢竖向波纹
  for (let x = 0; x < bandW; x += 12) {
    ctx.fillStyle = 'rgba(70, 82, 98, 0.14)';
    ctx.fillRect(x2 + x, 0, 4, H);
  }
  // 下半部水泥砖墙裙
  ctx.fillStyle = '#7e848c';
  ctx.fillRect(x2, H - 150, bandW, 150);
  // 高窗采光带
  for (let f = 0; f < floors; f++) {
    const y0 = f * fh;
    ctx.fillStyle = '#334d63';
    ctx.fillRect(x2 + 18, y0 + 22, bandW - 36, 26);
    ctx.fillStyle = '#9aa5b1';
    ctx.fillRect(x2 + 18, y0 + 22, bandW - 36, 2);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** 川东北小青瓦 / 瓦楞坡屋顶纹理 */
function makeChineseRoofTexture() {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#c8ccd2';
  ctx.fillRect(0, 0, S, S);

  // 纵向瓦沟（小青瓦楞）
  for (let x = 0; x < S; x += 16) {
    const g = ctx.createLinearGradient(x, 0, x + 16, 0);
    g.addColorStop(0.0, 'rgba(30, 34, 40, 0.36)');
    g.addColorStop(0.45, 'rgba(255, 255, 255, 0.16)');
    g.addColorStop(1.0, 'rgba(30, 34, 40, 0.36)');
    ctx.fillStyle = g;
    ctx.fillRect(x, 0, 16, S);
  }

  // 横向叠瓦错缝阴影
  for (let y = 0; y < S; y += 22) {
    ctx.fillStyle = 'rgba(20, 24, 28, 0.32)';
    ctx.fillRect(0, y, S, 3);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(0, y + 3, S, 2);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function classifyLand(r, g, b) {
  const rf = r / 255, gf = g / 255, bf = b / 255;
  const bright = (rf + gf + bf) / 3;
  const green = gf - (rf + bf) / 2;
  const blue = bf - (r + g) / 510;
  const mx = Math.max(rf, gf, bf);
  const mn = Math.min(rf, gf, bf);
  const sat = mx <= 0 ? 0 : (mx - mn) / mx;

  if (blue > 0.025 && bright < 0.45) return 'water';
  if (green > 0.045 && bright < 0.38) return 'forest';
  return 'other';
}

/** 动态网格合批器 */
function createBatchBuilder(withColor = false) {
  const pos = [];
  const norm = [];
  const uv = [];
  const col = withColor ? [] : null;
  const _a = new THREE.Vector3();
  const _b = new THREE.Vector3();
  const _c = new THREE.Vector3();
  const _ab = new THREE.Vector3();
  const _ac = new THREE.Vector3();
  const _n = new THREE.Vector3();

  function pushTri(p0, p1, p2, uv0, uv1, uv2, c0, c1, c2) {
    _a.set(p0[0], p0[1], p0[2]);
    _b.set(p1[0], p1[1], p1[2]);
    _c.set(p2[0], p2[1], p2[2]);
    _ab.subVectors(_b, _a);
    _ac.subVectors(_c, _a);
    _n.crossVectors(_ab, _ac).normalize();

    pos.push(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2]);
    norm.push(_n.x, _n.y, _n.z, _n.x, _n.y, _n.z, _n.x, _n.y, _n.z);
    uv.push(uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1]);
    if (col) col.push(c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], c2[0], c2[1], c2[2]);
  }

  function pushQuad(p0, p1, p2, p3, uv0, uv1, uv2, uv3, cBot, cTop) {
    pushTri(p0, p1, p2, uv0, uv1, uv2, cBot, cBot, cTop);
    pushTri(p0, p2, p3, uv0, uv2, uv3, cBot, cTop, cTop);
  }

  function build() {
    if (pos.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(norm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    if (col) geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeBoundingSphere();
    return geo;
  }

  return { pushTri, pushQuad, build };
}

export function createScenery(scene, terrain, opts = {}) {
  const spanX = terrain.spanX;
  const spanZ = terrain.spanZ;
  const excludeBoxes = opts.excludeBoxes || [];
  const excludePads = opts.excludePads || [];
  const osmBuildings = opts.osmBuildings || [];

  const satUV = (wx, wz) => [wx / spanX + 0.5, 0.5 - wz / spanZ];

  // ---------- 1. 树 ----------
  const treeSpacing = opts.treeSpacing ?? 46;
  const maxTrees = opts.maxTrees ?? 1400;
  const treeGeo = makeTreeGeometry();
  const treeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0 });
  const trees = new THREE.InstancedMesh(treeGeo, treeMat, maxTrees);
  trees.castShadow = true;
  trees.receiveShadow = true;
  trees.frustumCulled = false;

  let seed = 20261202;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  let tn = 0;
  const nx = Math.floor(spanX / treeSpacing);
  const nz = Math.floor(spanZ / treeSpacing);
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 1, 0);
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();

  for (let j = 0; j < nz && tn < maxTrees; j++) {
    for (let i = 0; i < nx && tn < maxTrees; i++) {
      const x = -spanX / 2 + (i + 0.5) * treeSpacing + (rnd() - 0.5) * treeSpacing * 0.8;
      const z = -spanZ / 2 + (j + 0.5) * treeSpacing + (rnd() - 0.5) * treeSpacing * 0.8;
      const [r, g, b] = terrain.sampleColor(x, z);
      if (classifyLand(r, g, b) !== 'forest') continue;
      if (rnd() < 0.35) continue;

      const s = 0.7 + rnd() * 0.8;
      pos.set(x, terrain.sampleHeight(x, z) - 0.4, z);
      q.setFromAxisAngle(up, rnd() * Math.PI * 2);
      scl.set(s, s * (0.85 + rnd() * 0.5), s);
      m4.compose(pos, q, scl);
      trees.setMatrixAt(tn, m4);
      tn++;
    }
  }
  trees.count = tn;
  trees.instanceMatrix.needsUpdate = true;
  scene.add(trees);

  // ---------- 2. 川东北乡村 3D 建筑层 ----------
  const flatRoofBatch = createBatchBuilder(false);   // 卫星屋顶投影（平顶天台/OSM）
  const tileRoofBatch = createBatchBuilder(true);    // 小青瓦/红瓦/蓝彩钢坡屋顶
  const wallBatch = createBatchBuilder(true);        // 三合一乡村立面墙 + 屋顶细节
  const occupied = [];

  for (const b of excludeBoxes) occupied.push({ x: b.x, z: b.z, r: b.r });
  for (const vp of excludePads) occupied.push({ x: vp.x, z: vp.z, r: 16 });

  const isBlocked = (x, z, r = 5.5) => {
    if (Math.abs(x) > spanX * 0.39 || Math.abs(z) > spanZ * 0.39) return true;
    for (const o of occupied) {
      if (Math.hypot(x - o.x, z - o.z) < r + o.r) return true;
    }
    return false;
  };

  // 每种立面在 3 合 1 贴图中的 U 区间（严格落在各自 1/3 区域内避免采样串色）
  const BAND_UV = {
    sichuan_tile: [0.015, 0.318],
    rural_villa: [0.348, 0.652],
    steel_shed: [0.682, 0.985],
  };

  const WALL_TINTS = [
    [0.98, 0.96, 0.92],
    [0.93, 0.93, 0.91],
    [0.97, 0.92, 0.86],
    [0.89, 0.90, 0.91],
  ];

  function roofTintForColor(r, g, b, style) {
    const rf = r / 255, gf = g / 255, bf = b / 255;
    if (style === 'steel_shed' || (bf - rf > 0.05 && bf - gf > 0.02)) {
      return [0.24, 0.45, 0.66]; // 蓝彩钢
    }
    if (rf - gf > 0.05 && rf - bf > 0.08) {
      return [0.66, 0.30, 0.23]; // 红瓦/红彩钢
    }
    return [0.33, 0.36, 0.40]; // 川东北经典青瓦深灰
  }

  function addPolygonBuilding(pts, heightM) {
    if (!pts || pts.length < 3) return false;
    let area2 = 0, cx = 0, cz = 0;
    for (let i = 0; i < pts.length; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % pts.length];
      area2 += p0[0] * p1[1] - p1[0] * p0[1];
      cx += p0[0];
      cz += p0[1];
    }
    cx /= pts.length;
    cz /= pts.length;
    if (Math.abs(area2) < 8) return false;
    if (Math.abs(cx) > spanX * 0.39 || Math.abs(cz) > spanZ * 0.39) return false;

    const ring2D = pts.map(([x, z]) => new THREE.Vector2(x, -z));
    if (THREE.ShapeUtils.isClockWise(ring2D)) ring2D.reverse();
    const worldRing = ring2D.map((v) => [v.x, -v.y]);

    let minY = terrain.sampleHeight(cx, cz);
    let maxY = minY;
    for (const [wx, wz] of worldRing) {
      const hy = terrain.sampleHeight(wx, wz);
      if (hy < minY) minY = hy;
      if (hy > maxY) maxY = hy;
    }
    const yBase = minY - 2.2;
    const yTop = maxY + heightM;
    const hSpan = yTop - yBase;
    const vRepeat = Math.max(0.5, hSpan / 12.8);

    const [u0, u1] = BAND_UV.rural_villa;
    const tint = WALL_TINTS[Math.floor(rnd() * WALL_TINTS.length)];
    const cBot = [tint[0] * 0.62, tint[1] * 0.62, tint[2] * 0.62];

    for (let i = 0; i < worldRing.length; i++) {
      const [x0, z0] = worldRing[i];
      const [x1, z1] = worldRing[(i + 1) % worldRing.length];
      const uEnd = u0 + (u1 - u0) * Math.min(1, Math.hypot(x1 - x0, z1 - z0) / 10);
      wallBatch.pushQuad(
        [x0, yBase, z0], [x1, yBase, z1], [x1, yTop, z1], [x0, yTop, z0],
        [u0, 0], [uEnd, 0], [uEnd, vRepeat], [u0, vRepeat],
        cBot, tint
      );
    }

    const tris = THREE.ShapeUtils.triangulateShape(ring2D, []);
    for (const [ia, ib, ic] of tris) {
      const a = worldRing[ia], b = worldRing[ib], c = worldRing[ic];
      flatRoofBatch.pushTri(
        [a[0], yTop, a[1]], [b[0], yTop, b[1]], [c[0], yTop, c[1]],
        satUV(a[0], a[1]), satUV(b[0], b[1]), satUV(c[0], c[1])
      );
    }

    occupied.push({ x: cx, z: cz, r: Math.sqrt(Math.abs(area2) * 0.5) * 0.6 });
    return true;
  }

  /** 按定向矩形生成中国乡村建筑（带青石底座、瓷砖/白墙、出檐坡屋顶或平顶天台+太阳能） */
  function addRuralBuilding(cx, cz, w, d, theta, heightM, style, roofColRGB) {
    const ca = Math.cos(theta);
    const sa = Math.sin(theta);
    const toW = (u, v) => [cx + u * ca - v * sa, cz + u * sa + v * ca];

    const hw = w * 0.5;
    const hd = d * 0.5;
    const cBL = toW(-hw, hd);
    const cBR = toW(hw, hd);
    const cTR = toW(hw, -hd);
    const cTL = toW(-hw, -hd);
    const corners = [cBL, cBR, cTR, cTL];

    let minY = terrain.sampleHeight(cx, cz);
    let maxY = minY;
    for (const [wx, wz] of corners) {
      const hy = terrain.sampleHeight(wx, wz);
      if (hy < minY) minY = hy;
      if (hy > maxY) maxY = hy;
    }
    const yBase = minY - 2.2;
    const yEave = maxY + heightM;
    const hSpan = yEave - yBase;
    const vRepeat = Math.max(0.55, hSpan / 12.8);

    const [uMin, uMax] = BAND_UV[style];
    const tint = WALL_TINTS[Math.floor(rnd() * WALL_TINTS.length)];
    const cBot = [tint[0] * 0.60, tint[1] * 0.60, tint[2] * 0.60];

    for (let i = 0; i < 4; i++) {
      const [x0, z0] = corners[i];
      const [x1, z1] = corners[(i + 1) % 4];
      const edgeLen = Math.hypot(x1 - x0, z1 - z0);
      const uEnd = uMin + (uMax - uMin) * Math.min(1, Math.max(0.45, edgeLen / 11));
      wallBatch.pushQuad(
        [x0, yBase, z0], [x1, yBase, z1], [x1, yEave, z1], [x0, yEave, z0],
        [uMin, 0], [uEnd, 0], [uEnd, vRepeat], [uMin, vRepeat],
        cBot, tint
      );
    }

    if (style === 'sichuan_tile' || style === 'steel_shed') {
      // 出檐双坡屋顶（比墙体外挑 0.65 m，川东北民居核心特征）
      const eave = style === 'sichuan_tile' ? 0.65 : 0.45;
      const ehw = hw + eave;
      const ehd = hd + eave;
      const eBL = toW(-ehw, ehd);
      const eBR = toW(ehw, ehd);
      const eTR = toW(ehw, -ehd);
      const eTL = toW(-ehw, -ehd);
      const yEaveDrop = yEave - 0.18;

      const ridgeAlongU = w >= d;
      const slopeRatio = style === 'steel_shed' ? 0.14 : 0.26;
      const ridgeH = Math.min(2.6, Math.min(w, d) * slopeRatio);
      const yRidge = yEave + ridgeH;

      const rTint = roofTintForColor(roofColRGB[0], roofColRGB[1], roofColRGB[2], style);
      const rShade = [rTint[0] * 0.85, rTint[1] * 0.85, rTint[2] * 0.85];
      const tileU = Math.max(1, (ridgeAlongU ? w : d) / 2.2);
      const tileV = Math.max(1, (ridgeAlongU ? d : w) / 2.4);

      if (ridgeAlongU) {
        const erL = toW(-ehw, 0);
        const erR = toW(ehw, 0);
        tileRoofBatch.pushQuad(
          [eBL[0], yEaveDrop, eBL[1]], [eBR[0], yEaveDrop, eBR[1]], [erR[0], yRidge, erR[1]], [erL[0], yRidge, erL[1]],
          [0, 0], [tileU, 0], [tileU, tileV], [0, tileV],
          rShade, rTint
        );
        tileRoofBatch.pushQuad(
          [eTR[0], yEaveDrop, eTR[1]], [eTL[0], yEaveDrop, eTL[1]], [erL[0], yRidge, erL[1]], [erR[0], yRidge, erR[1]],
          [0, 0], [tileU, 0], [tileU, tileV], [0, tileV],
          rShade, rTint
        );
        // 山墙三角封墙
        const wR = toW(hw, 0);
        const wL = toW(-hw, 0);
        const gCol = [tint[0] * 0.92, tint[1] * 0.92, tint[2] * 0.92];
        wallBatch.pushTri(
          [cBR[0], yEave, cBR[1]], [cTR[0], yEave, cTR[1]], [wR[0], yRidge, wR[1]],
          [uMin, 0.85], [uMin + 0.08, 0.85], [uMin + 0.04, 0.95], gCol, gCol, gCol
        );
        wallBatch.pushTri(
          [cTL[0], yEave, cTL[1]], [cBL[0], yEave, cBL[1]], [wL[0], yRidge, wL[1]],
          [uMin, 0.85], [uMin + 0.08, 0.85], [uMin + 0.04, 0.95], gCol, gCol, gCol
        );
      } else {
        const erB = toW(0, ehd);
        const erT = toW(0, -ehd);
        tileRoofBatch.pushQuad(
          [eBR[0], yEaveDrop, eBR[1]], [eTR[0], yEaveDrop, eTR[1]], [erT[0], yRidge, erT[1]], [erB[0], yRidge, erB[1]],
          [0, 0], [tileU, 0], [tileU, tileV], [0, tileV],
          rShade, rTint
        );
        tileRoofBatch.pushQuad(
          [eTL[0], yEaveDrop, eTL[1]], [eBL[0], yEaveDrop, eBL[1]], [erB[0], yRidge, erB[1]], [erT[0], yRidge, erT[1]],
          [0, 0], [tileU, 0], [tileU, tileV], [0, tileV],
          rShade, rTint
        );
        const wB = toW(0, hd);
        const wT = toW(0, -hd);
        const gCol = [tint[0] * 0.92, tint[1] * 0.92, tint[2] * 0.92];
        wallBatch.pushTri(
          [cBL[0], yEave, cBL[1]], [cBR[0], yEave, cBR[1]], [wB[0], yRidge, wB[1]],
          [uMin, 0.85], [uMin + 0.08, 0.85], [uMin + 0.04, 0.95], gCol, gCol, gCol
        );
        wallBatch.pushTri(
          [cTR[0], yEave, cTR[1]], [cTL[0], yEave, cTL[1]], [wT[0], yRidge, wT[1]],
          [uMin, 0.85], [uMin + 0.08, 0.85], [uMin + 0.04, 0.95], gCol, gCol, gCol
        );
      }
    } else {
      // 现代农村自建平顶楼：女儿墙压顶 + 卫星屋顶投影 + 太阳能热水器/水塔小件
      const pH = 0.55;
      const pCol = [tint[0] * 0.88, tint[1] * 0.88, tint[2] * 0.88];
      for (let i = 0; i < 4; i++) {
        const [x0, z0] = corners[i];
        const [x1, z1] = corners[(i + 1) % 4];
        wallBatch.pushQuad(
          [x0, yEave, z0], [x1, yEave, z1], [x1, yEave + pH, z1], [x0, yEave + pH, z0],
          [uMin, 0.95], [uMin + 0.05, 0.95], [uMin + 0.05, 1], [uMin, 1],
          pCol, pCol
        );
      }
      flatRoofBatch.pushQuad(
        [cBL[0], yEave + 0.05, cBL[1]],
        [cBR[0], yEave + 0.05, cBR[1]],
        [cTR[0], yEave + 0.05, cTR[1]],
        [cTL[0], yEave + 0.05, cTL[1]],
        satUV(cBL[0], cBL[1]),
        satUV(cBR[0], cBR[1]),
        satUV(cTR[0], cTR[1]),
        satUV(cTL[0], cTL[1])
      );

      // 屋顶太阳能热水器 / 不锈钢水塔小体块（高度写实乡村细节）
      if (Math.min(w, d) >= 6.5) {
        const rw = 1.8;
        const rd = 1.4;
        const rh = 1.25;
        const ox = (rnd() - 0.5) * (w * 0.3);
        const oz = (rnd() - 0.5) * (d * 0.3);
        const sBL = toW(ox - rw * 0.5, oz + rd * 0.5);
        const sBR = toW(ox + rw * 0.5, oz + rd * 0.5);
        const sTR = toW(ox + rw * 0.5, oz - rd * 0.5);
        const sTL = toW(ox - rw * 0.5, oz - rd * 0.5);
        const sCorners = [sBL, sBR, sTR, sTL];
        const sc = rnd() < 0.6 ? [0.16, 0.27, 0.42] : [0.78, 0.82, 0.86];
        for (let i = 0; i < 4; i++) {
          const [x0, z0] = sCorners[i];
          const [x1, z1] = sCorners[(i + 1) % 4];
          wallBatch.pushQuad(
            [x0, yEave + 0.05, z0], [x1, yEave + 0.05, z1], [x1, yEave + 0.05 + rh, z1], [x0, yEave + 0.05 + rh, z0],
            [uMin, 0.9], [uMin + 0.02, 0.9], [uMin + 0.02, 0.94], [uMin, 0.94],
            sc, sc
          );
        }
        flatRoofBatch.pushQuad(
          [sBL[0], yEave + 0.05 + rh, sBL[1]],
          [sBR[0], yEave + 0.05 + rh, sBR[1]],
          [sTR[0], yEave + 0.05 + rh, sTR[1]],
          [sTL[0], yEave + 0.05 + rh, sTL[1]],
          satUV(sBL[0], sBL[1]),
          satUV(sBR[0], sBR[1]),
          satUV(sTR[0], sTR[1]),
          satUV(sTL[0], sTL[1])
        );
      }
    }
  }

  let hn = 0;

  // 2A) OSM 真实建筑轮廓
  for (const el of osmBuildings) {
    if (!el.geometry || el.geometry.length < 3) continue;
    const pts = [];
    for (const pt of el.geometry) {
      const p = terrain.project(pt.lon, pt.lat);
      pts.push([p.x, p.z]);
    }
    if (pts.length > 3) {
      const f = pts[0], l = pts[pts.length - 1];
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.2) pts.pop();
    }
    const levels = Number(el.tags?.['building:levels'] || 0);
    const h = levels > 0 ? levels * 3.2 : 6.8 + rnd() * 3.0;
    if (addPolygonBuilding(pts, h)) hn++;
  }

  // 2B) 卫星图精确屋顶落位（复用 detectRoofs 结果，跳过已被重点升级和重叠区域）
  const maxHouses = opts.maxHouses ?? 2400;
  const roofs = opts.roofs || detectRoofs(terrain, { excludePads });

  for (const r of roofs) {
    if (hn >= maxHouses) break;
    if (r._upgraded) continue;
    if (isBlocked(r.cx, r.cz, Math.max(r.w, r.d) * 0.40)) continue;

    let hh;
    if (r.style === 'steel_shed') {
      hh = 4.6 + rnd() * 1.8;
    } else if (r.style === 'sichuan_tile') {
      hh = 4.4 + rnd() * 2.2;
    } else {
      hh = 6.4 + Math.min(3.4, (r.areaCells || 10) * 0.1) + rnd() * 2.0;
    }

    addRuralBuilding(r.cx, r.cz, r.w, r.d, r.theta, hh, r.style, r.rgb);
    occupied.push({ x: r.cx, z: r.cz, r: Math.max(r.w, r.d) * 0.40 });
    hn++;
  }

  const houses = new THREE.Group();
  houses.name = 'chinese-rural-buildings';

  const flatGeo = flatRoofBatch.build();
  if (flatGeo) {
    const flatMesh = new THREE.Mesh(
      flatGeo,
      new THREE.MeshStandardMaterial({ map: terrain.texture, roughness: 0.88, metalness: 0.04 })
    );
    flatMesh.castShadow = true;
    flatMesh.receiveShadow = true;
    houses.add(flatMesh);
  }

  const tileGeo = tileRoofBatch.build();
  if (tileGeo) {
    const tileMesh = new THREE.Mesh(
      tileGeo,
      new THREE.MeshStandardMaterial({
        map: makeChineseRoofTexture(),
        vertexColors: true,
        roughness: 0.86,
        metalness: 0.05,
        side: THREE.DoubleSide,
      })
    );
    tileMesh.castShadow = true;
    tileMesh.receiveShadow = true;
    houses.add(tileMesh);
  }

  const wallGeo = wallBatch.build();
  if (wallGeo) {
    const wallMesh = new THREE.Mesh(
      wallGeo,
      new THREE.MeshStandardMaterial({
        map: makeChineseFacadeTexture(),
        vertexColors: true,
        roughness: 0.85,
        metalness: 0.04,
      })
    );
    wallMesh.castShadow = true;
    wallMesh.receiveShadow = true;
    houses.add(wallMesh);
  }

  scene.add(houses);

  return { trees, houses, treeCount: tn, houseCount: hn };
}
