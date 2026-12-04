import * as THREE from 'three';

/**
 * 蔬菜大棚：半圆拱棚
 * 参考照片：跨度约 8 m、脊高约 3 m、长度 40–60 m，膜是半透明蓝绿色，棚间留 1.5–2 m 通道。
 * 全部用程序化几何生成，不依赖外部模型文件。
 */
export function createGreenhouseCluster(scene, terrain, opts = {}) {
  const centerLon = opts.lon;
  const centerLat = opts.lat;
  const cols = opts.cols ?? 6;       // 横向几列
  const rows = opts.rows ?? 1;       // 纵向几组
  const width = opts.width ?? 8;     // 单棚跨度 m
  const height = opts.height ?? 3;   // 脊高 m
  const length = opts.length ?? 55;  // 棚长 m
  const gapX = opts.gapX ?? 2.2;     // 棚间通道
  const gapZ = opts.gapZ ?? 6;       // 组间距

  const center = terrain.project(centerLon, centerLat);
  const group = new THREE.Group();

  // 半圆拱：圆柱切一半，转到 Z 轴方向
  const archGeo = new THREE.CylinderGeometry(
    width / 2, width / 2, length, 18, 1, true,
    -Math.PI / 2, Math.PI
  );
  archGeo.rotateX(-Math.PI / 2);

  const filmMat = new THREE.MeshStandardMaterial({
    color: 0xd6eef0,
    roughness: 0.35,
    metalness: 0.0,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  // 棚头的白色端墙（照片里两端是白色塑料）
  const capGeo = new THREE.CircleGeometry(width / 2, 18, 0, Math.PI);
  const capMat = new THREE.MeshStandardMaterial({
    color: 0xf2f6f6,
    roughness: 0.75,
    side: THREE.DoubleSide,
  });

  // 地膜/砖道
  const padGeo = new THREE.PlaneGeometry(1, 1);
  const padMat = new THREE.MeshStandardMaterial({ color: 0x8a6a4f, roughness: 1 });

  const startX = center.x - ((cols - 1) * (width + gapX)) / 2;
  const startZ = center.z - ((rows - 1) * (length + gapZ)) / 2;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = startX + c * (width + gapX);
      const z = startZ + r * (length + gapZ);
      const y = terrain.sampleHeight(x, z) - 0.3;

      const arch = new THREE.Mesh(archGeo, filmMat);
      arch.position.set(x, y, z);
      arch.renderOrder = 2;
      group.add(arch);

      for (const dz of [-length / 2, length / 2]) {
        const cap = new THREE.Mesh(capGeo, capMat);
        cap.position.set(x, y, z + dz);
        if (dz > 0) cap.rotation.y = Math.PI;
        group.add(cap);
      }

      const pad = new THREE.Mesh(padGeo, padMat);
      pad.rotation.x = -Math.PI / 2;
      pad.scale.set(width + gapX * 0.6, length + 4, 1);
      pad.position.set(x, terrain.sampleHeight(x, z) + 0.05, z);
      group.add(pad);
    }
  }

  scene.add(group);
  return { group, count: cols * rows, width, height, length };
}
