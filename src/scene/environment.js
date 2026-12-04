import * as THREE from 'three';

/** 灯光 + 地面 + 网格：整个场景的氛围底座 */
export function createEnvironment(scene) {
  scene.background = new THREE.Color(0x070b14);
  scene.fog = new THREE.FogExp2(0x070b14, 0.00026);

  // 环境光：上方冷色、下方近黑
  const hemi = new THREE.HemisphereLight(0x2a4a6a, 0x04060a, 1.15);
  scene.add(hemi);

  // 主光：从侧上方压出建筑体量
  const key = new THREE.DirectionalLight(0x8fd8ff, 1.5);
  key.position.set(-900, 1400, 700);
  scene.add(key);

  // 补光：暖色，避免全场景发蓝
  const fill = new THREE.DirectionalLight(0xffa64d, 0.35);
  fill.position.set(1000, 420, -900);
  scene.add(fill);

  // 地面
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(16000, 16000),
    new THREE.MeshStandardMaterial({ color: 0x05080f, roughness: 1, metalness: 0 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.6;
  scene.add(ground);

  // 网格：给城市一个坐标系骨架
  const grid = new THREE.GridHelper(7200, 72, 0x143650, 0x0b1a28);
  grid.material.transparent = true;
  grid.material.opacity = 0.5;
  grid.material.depthWrite = false;
  scene.add(grid);

  return { grid, key, hemi };
}

/** 确定性随机：保证每次刷新城市长得一样 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
