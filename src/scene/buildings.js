import * as THREE from 'three';

/**
 * 建筑体块：从卫星影像亮度/饱和度推断建成区，生成示意体块。
 *
 * 说明（必须写清楚）：
 *  - OSM 在该区域只有 8 栋建筑，没有可用的真实轮廓数据
 *  - 所以这里用「影像驱动」的方式：屋顶通常亮、饱和度低（灰白/蓝灰），
 *    水体饱和度高、植被偏绿，据此筛出建成区并立体化
 *  - 结果是**示意体块**，不是逐栋实测模型，用于表达“村子是有体量的”，
 *    不能当作建筑测量数据
 */
export function createBuildings(scene, terrain, opts = {}) {
  const N = opts.grid || 128;
  const cellX = terrain.spanX / N;
  const cellZ = terrain.spanZ / N;
  const brightMin = opts.brightMin ?? 0.58;
  const satMax = opts.satMax ?? 0.26;
  const maxH = opts.maxHeight ?? 9;

  const geo = new THREE.BoxGeometry(1, 1, 1);
  geo.translate(0, 0.5, 0); // 底面贴地
  const mat = new THREE.MeshStandardMaterial({
    color: 0xc8d2dc,
    roughness: 0.9,
    metalness: 0.0,
  });

  const mesh = new THREE.InstancedMesh(geo, mat, N * N);
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  mesh.frustumCulled = false;

  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const col = new THREE.Color();

  let count = 0;
  let seed = 20261201;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = -terrain.spanX / 2 + (i + 0.5) * cellX;
      const z = -terrain.spanZ / 2 + (j + 0.5) * cellZ;

      const [r, g, b] = terrain.sampleColor(x, z);
      const rf = r / 255;
      const gf = g / 255;
      const bf = b / 255;
      const max = Math.max(rf, gf, bf);
      const min = Math.min(rf, gf, bf);
      const bright = (rf + gf + bf) / 3;
      const sat = max <= 0 ? 0 : (max - min) / max;

      if (bright < brightMin || sat > satMax) continue;

      const h = 3.5 + rnd() * (maxH - 3.5);
      const w = cellX * (0.45 + rnd() * 0.35);
      const d = cellZ * (0.45 + rnd() * 0.35);

      pos.set(x, terrain.sampleHeight(x, z) - 0.5, z);
      scl.set(w, h, d);
      m4.compose(pos, q, scl);
      mesh.setMatrixAt(count, m4);

      const tone = 0.78 + rnd() * 0.18;
      col.setRGB(tone, tone * 0.99, tone * 0.96);
      mesh.setColorAt(count, col);

      count++;
      if (count >= N * N) break;
    }
    if (count >= N * N) break;
  }

  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  scene.add(mesh);

  return { mesh, count };
}
