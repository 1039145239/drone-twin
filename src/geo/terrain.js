import * as THREE from 'three';

const EARTH_CIRCUM = 40075016.686;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('load fail: ' + url));
    img.src = url;
  });
}

async function loadAll(urls, concurrency = 24, onProgress) {
  const results = new Array(urls.length);
  let cursor = 0;
  let done = 0;
  async function worker() {
    while (cursor < urls.length) {
      const i = cursor++;
      try {
        results[i] = await loadImage(urls[i]);
      } catch {
        results[i] = null;
      }
      done++;
      if (onProgress) onProgress(done, urls.length);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

function tile2lon(x, z) {
  return (x / 2 ** z) * 360 - 180;
}
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

/**
 * 彭城坝高清地形：影像 z18（32×32 = 8192×8192 px，按 4×4 分块加载）+ 地形 z15（4×4）。
 * 分块纹理避免超出 WebGL 单纹理上限并保持各向异性锐利过滤。
 */
export async function createTerrain(scene, onProgress) {
  const manifest = await (await fetch('/tiles2/manifest.json', { cache: 'no-store' })).json();

  const imgZoom = manifest.imageryZoom ?? manifest.zoom;
  const grid = manifest.grid;
  const x0 = manifest.x0;
  const y0 = manifest.y0;

  const terZoom = manifest.terrainZoom ?? manifest.zoom;
  const terGrid = manifest.terrainGrid ?? grid;
  const tx0 = manifest.x0t ?? x0;
  const ty0 = manifest.y0t ?? y0;

  // ---------- 地理范围（以影像瓦片为准） ----------
  const lonL = tile2lon(x0, imgZoom);
  const lonR = tile2lon(x0 + grid, imgZoom);
  const latT = tile2lat(y0, imgZoom);
  const latB = tile2lat(y0 + grid, imgZoom);

  const latMid = (latT + latB) / 2;
  const spanX = (lonR - lonL) * 111320 * Math.cos((latMid * Math.PI) / 180);
  const spanZ = (latT - latB) * 110574;
  const halfWX = spanX / 2;
  const halfWZ = spanZ / 2;

  // ---------- 1. 拉瓦片 ----------
  const imgUrls = [];
  for (let i = 0; i < grid; i++) {
    for (let j = 0; j < grid; j++) {
      imgUrls.push(`/tiles2/imagery/${imgZoom}/${x0 + i}/${y0 + j}.jpg`);
    }
  }
  const terUrls = [];
  for (let i = 0; i < terGrid; i++) {
    for (let j = 0; j < terGrid; j++) {
      terUrls.push(`/tiles2/terrain/${terZoom}/${tx0 + i}/${ty0 + j}.png`);
    }
  }

  const [imgs, ters] = await Promise.all([
    loadAll(imgUrls, 24, (d, t) => onProgress?.('高清影像', d, t)),
    loadAll(terUrls, 8, (d, t) => onProgress?.('地形', d, t)),
  ]);

  // ---------- 2. 拼 4×4 高清分块贴图（每块 2048×2048）+ 屋顶投影总图 + 地类采样图 ----------
  const CHUNKS = 4;
  const tilesPerChunk = Math.max(1, Math.floor(grid / CHUNKS));
  const chunkTexSize = tilesPerChunk * 256; // 8*256 = 2048 px

  const roofSize = 4096;
  const roofCanvas = document.createElement('canvas');
  roofCanvas.width = roofSize;
  roofCanvas.height = roofSize;
  const rctx = roofCanvas.getContext('2d');
  rctx.fillStyle = '#0a1220';
  rctx.fillRect(0, 0, roofSize, roofSize);
  const roofTilePx = roofSize / grid;

  const chunkTextures = [];
  for (let cj = 0; cj < CHUNKS; cj++) {
    for (let ci = 0; ci < CHUNKS; ci++) {
      const c = document.createElement('canvas');
      c.width = chunkTexSize;
      c.height = chunkTexSize;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0a1220';
      ctx.fillRect(0, 0, chunkTexSize, chunkTexSize);

      for (let li = 0; li < tilesPerChunk; li++) {
        for (let lj = 0; lj < tilesPerChunk; lj++) {
          const gi = ci * tilesPerChunk + li;
          const gj = cj * tilesPerChunk + lj;
          const img = imgs[gi * grid + gj];
          if (img) {
            ctx.drawImage(img, li * 256, lj * 256, 256, 256);
            rctx.drawImage(img, gi * roofTilePx, gj * roofTilePx, roofTilePx, roofTilePx);
          }
        }
      }

      const ctex = new THREE.CanvasTexture(c);
      ctex.colorSpace = THREE.SRGBColorSpace;
      ctex.anisotropy = 16;
      ctex.minFilter = THREE.LinearMipmapLinearFilter;
      ctex.magFilter = THREE.LinearFilter;
      ctex.needsUpdate = true;
      chunkTextures.push(ctex);
    }
  }

  const texture = new THREE.CanvasTexture(roofCanvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.needsUpdate = true;

  // ---------- 3. 地形高度 ----------
  const TSIZE = terGrid * 256;
  const tCanvas = document.createElement('canvas');
  tCanvas.width = TSIZE;
  tCanvas.height = TSIZE;
  const tctx = tCanvas.getContext('2d', { willReadFrequently: true });
  tctx.fillStyle = '#000';
  tctx.fillRect(0, 0, TSIZE, TSIZE);
  for (let i = 0; i < terGrid; i++) {
    for (let j = 0; j < terGrid; j++) {
      const img = ters[i * terGrid + j];
      if (img) tctx.drawImage(img, i * 256, j * 256, 256, 256);
    }
  }
  const tdata = tctx.getImageData(0, 0, TSIZE, TSIZE).data;

  const HM = 1024;
  const heights = new Float32Array(HM * HM);
  let minH = Infinity;
  let maxH = -Infinity;
  const srcStep = TSIZE / HM;

  for (let hj = 0; hj < HM; hj++) {
    for (let hi = 0; hi < HM; hi++) {
      const sx = Math.min(TSIZE - 1, Math.floor((hi + 0.5) * srcStep));
      const sy = Math.min(TSIZE - 1, Math.floor((hj + 0.5) * srcStep));
      const o = (sy * TSIZE + sx) * 4;
      const h = tdata[o] * 256 + tdata[o + 1] + tdata[o + 2] / 256 - 32768;
      heights[hj * HM + hi] = h;
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
  }

  const EXAGGERATION = 1.5;
  const base = minH;

  // 影像降采样：提供 2048×2048（约 2 m/px）供屋顶/地类高精度识别
  const SM = 2048;
  const small = document.createElement('canvas');
  small.width = SM;
  small.height = SM;
  const sctx = small.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(roofCanvas, 0, 0, SM, SM);
  const pix = sctx.getImageData(0, 0, SM, SM).data;

  // 自动检测并消除卫星瓦片拼接色差带（如南北两期航拍色温/亮度差异导致画面左右分色）
  function buildSeamHarmonizer() {
    const COLS = 64;
    const colW = SM / COLS;
    const yMin = Math.floor(SM * 0.52);
    const yMax = Math.floor(SM * 0.86);
    const seamY = new Float32Array(COLS);
    let totalScore = 0;

    for (let c = 0; c < COLS; c++) {
      const xStart = Math.floor(c * colW);
      const xEnd = Math.min(SM, Math.floor((c + 1) * colW));
      let bestY = Math.floor(SM * 0.72);
      let bestScore = -Infinity;
      for (let y = yMin; y <= yMax; y += 2) {
        let castAbove = 0;
        let castBelow = 0;
        let cnt = 0;
        for (let dy = 6; dy <= 28; dy += 6) {
          const ya = Math.max(0, y - dy);
          const yb = Math.min(SM - 1, y + dy);
          for (let x = xStart + 2; x < xEnd; x += 4) {
            const oa = (ya * SM + x) * 4;
            const ob = (yb * SM + x) * 4;
            castAbove += (pix[oa + 1] - pix[oa]) + (pix[oa + 2] - pix[oa]);
            castBelow += (pix[ob + 1] - pix[ob]) + (pix[ob + 2] - pix[ob]);
            cnt++;
          }
        }
        const score = cnt ? (castAbove - castBelow) / cnt : 0;
        if (score > bestScore) {
          bestScore = score;
          bestY = y;
        }
      }
      seamY[c] = bestY;
      totalScore += bestScore;
    }

    const avgJump = totalScore / COLS;
    const smoothNormY = new Float32Array(COLS);
    for (let c = 0; c < COLS; c++) {
      let s = 0;
      let n = 0;
      for (let d = -2; d <= 2; d++) {
        const idx = Math.max(0, Math.min(COLS - 1, c + d));
        s += seamY[idx];
        n++;
      }
      smoothNormY[c] = (s / n) / SM;
    }

    const active = avgJump > 8;
    const gain = new THREE.Vector3(1, 1, 1);
    const bias = new THREE.Vector3(0, 0, 0);

    if (active) {
      const sumN = [0, 0, 0], sumSqN = [0, 0, 0];
      const sumS = [0, 0, 0], sumSqS = [0, 0, 0];
      let cntN = 0, cntS = 0;
      const bandA = Math.floor(SM * 0.14);
      const bandGap = Math.floor(SM * 0.025);

      for (let c = 0; c < COLS; c++) {
        const sy = Math.round(smoothNormY[c] * SM);
        const xStart = Math.floor(c * colW);
        const xEnd = Math.min(SM, Math.floor((c + 1) * colW));
        for (let y = Math.max(0, sy - bandA); y < Math.max(0, sy - bandGap); y += 3) {
          for (let x = xStart + 2; x < xEnd; x += 4) {
            const o = (y * SM + x) * 4;
            for (let ch = 0; ch < 3; ch++) {
              const v = pix[o + ch] / 255;
              sumN[ch] += v;
              sumSqN[ch] += v * v;
            }
            cntN++;
          }
        }
        for (let y = Math.min(SM - 1, sy + bandGap); y < Math.min(SM, sy + bandA); y += 3) {
          for (let x = xStart + 2; x < xEnd; x += 4) {
            const o = (y * SM + x) * 4;
            for (let ch = 0; ch < 3; ch++) {
              const v = pix[o + ch] / 255;
              sumS[ch] += v;
              sumSqS[ch] += v * v;
            }
            cntS++;
          }
        }
      }

      if (cntN > 100 && cntS > 100) {
        for (let ch = 0; ch < 3; ch++) {
          const meanN = sumN[ch] / cntN;
          const meanS = sumS[ch] / cntS;
          const stdN = Math.sqrt(Math.max(1e-5, sumSqN[ch] / cntN - meanN * meanN));
          const stdS = Math.sqrt(Math.max(1e-5, sumSqS[ch] / cntS - meanS * meanS));
          const g = Math.max(0.68, Math.min(1.32, stdN / stdS));
          const b = Math.max(-0.22, Math.min(0.22, meanN - g * meanS));
          gain.setComponent(ch, g);
          bias.setComponent(ch, b);
        }
      }
    }

    const texBytes = new Uint8Array(COLS * 4);
    for (let c = 0; c < COLS; c++) {
      const byteVal = Math.max(0, Math.min(255, Math.round(smoothNormY[c] * 255)));
      texBytes[c * 4 + 0] = byteVal;
      texBytes[c * 4 + 1] = byteVal;
      texBytes[c * 4 + 2] = byteVal;
      texBytes[c * 4 + 3] = 255;
    }
    const seamTex = new THREE.DataTexture(texBytes, COLS, 1, THREE.RGBAFormat);
    seamTex.minFilter = THREE.LinearFilter;
    seamTex.magFilter = THREE.LinearFilter;
    seamTex.wrapS = THREE.ClampToEdgeWrapping;
    seamTex.wrapT = THREE.ClampToEdgeWrapping;
    seamTex.needsUpdate = true;

    return { active, seamTex, gain, bias };
  }

  const seamHarm = buildSeamHarmonizer();

  // ---------- 4. 全局加密高程网格（384×384）并无缝切分为 4×4 渲染分块 ----------
  const CSEG = 96;
  const SEG = CHUNKS * CSEG; // 384
  const vertCount = (SEG + 1) * (SEG + 1);
  const gPos = new Float32Array(vertCount * 3);
  const gNorm = new Float32Array(vertCount * 3);

  function heightAt(hi, hj) {
    const c = Math.max(0, Math.min(HM - 1, hi));
    const r = Math.max(0, Math.min(HM - 1, hj));
    return heights[r * HM + c];
  }

  function sampleElev(fx, fz) {
    const hx = Math.max(0, Math.min(HM - 1, fx * (HM - 1)));
    const hz = Math.max(0, Math.min(HM - 1, fz * (HM - 1)));
    const i0 = Math.floor(hx);
    const j0 = Math.floor(hz);
    const tx = hx - i0;
    const tz = hz - j0;
    const h00 = heightAt(i0, j0);
    const h10 = heightAt(i0 + 1, j0);
    const h01 = heightAt(i0, j0 + 1);
    const h11 = heightAt(i0 + 1, j0 + 1);
    const h = (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
    return (h - base) * EXAGGERATION;
  }

  for (let j = 0; j <= SEG; j++) {
    for (let i = 0; i <= SEG; i++) {
      const idx = j * (SEG + 1) + i;
      const fx = i / SEG;
      const fz = j / SEG;

      const x = -halfWX + fx * spanX;
      const z = -halfWZ + fz * spanZ;
      const y = sampleElev(fx, fz);

      gPos[idx * 3 + 0] = x;
      gPos[idx * 3 + 1] = y;
      gPos[idx * 3 + 2] = z;
    }
  }

  // 全局中心差分计算法线，确保分块边界零接缝
  const stepX = spanX / SEG;
  const stepZ = spanZ / SEG;
  const nv = new THREE.Vector3();
  for (let j = 0; j <= SEG; j++) {
    const j0 = Math.max(0, j - 1);
    const j1 = Math.min(SEG, j + 1);
    for (let i = 0; i <= SEG; i++) {
      const i0 = Math.max(0, i - 1);
      const i1 = Math.min(SEG, i + 1);
      const hL = gPos[(j * (SEG + 1) + i0) * 3 + 1];
      const hR = gPos[(j * (SEG + 1) + i1) * 3 + 1];
      const hU = gPos[(j0 * (SEG + 1) + i) * 3 + 1];
      const hD = gPos[(j1 * (SEG + 1) + i) * 3 + 1];
      nv.set((hL - hR) / ((i1 - i0) * stepX), 1, (hU - hD) / ((j1 - j0) * stepZ)).normalize();
      const idx = (j * (SEG + 1) + i) * 3;
      gNorm[idx + 0] = nv.x;
      gNorm[idx + 1] = nv.y;
      gNorm[idx + 2] = nv.z;
    }
  }

  const chunkIndices = new Uint32Array(CSEG * CSEG * 6);
  let p = 0;
  for (let j = 0; j < CSEG; j++) {
    for (let i = 0; i < CSEG; i++) {
      const a = j * (CSEG + 1) + i;
      const b = a + 1;
      const c = a + (CSEG + 1);
      const d = c + 1;
      chunkIndices[p++] = a;
      chunkIndices[p++] = c;
      chunkIndices[p++] = b;
      chunkIndices[p++] = b;
      chunkIndices[p++] = c;
      chunkIndices[p++] = d;
    }
  }
  const indexAttr = new THREE.BufferAttribute(chunkIndices, 1);

  const mesh = new THREE.Group();
  mesh.name = 'pengcheng-terrain';

  const cVerts = (CSEG + 1) * (CSEG + 1);
  for (let cj = 0; cj < CHUNKS; cj++) {
    for (let ci = 0; ci < CHUNKS; ci++) {
      const cPos = new Float32Array(cVerts * 3);
      const cNorm = new Float32Array(cVerts * 3);
      const cUv = new Float32Array(cVerts * 2);

      for (let lj = 0; lj <= CSEG; lj++) {
        const gj = cj * CSEG + lj;
        for (let li = 0; li <= CSEG; li++) {
          const gi = ci * CSEG + li;
          const src = (gj * (SEG + 1) + gi) * 3;
          const dst = lj * (CSEG + 1) + li;
          cPos[dst * 3 + 0] = gPos[src + 0];
          cPos[dst * 3 + 1] = gPos[src + 1];
          cPos[dst * 3 + 2] = gPos[src + 2];
          cNorm[dst * 3 + 0] = gNorm[src + 0];
          cNorm[dst * 3 + 1] = gNorm[src + 1];
          cNorm[dst * 3 + 2] = gNorm[src + 2];
          cUv[dst * 2 + 0] = li / CSEG;
          cUv[dst * 2 + 1] = 1 - lj / CSEG;
        }
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(cPos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(cNorm, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(cUv, 2));
      geo.setIndex(indexAttr);

      const mat = new THREE.MeshStandardMaterial({
        map: chunkTextures[cj * CHUNKS + ci],
        color: 0xffffff,
        roughness: 0.96,
        metalness: 0.0,
        transparent: true,
        depthWrite: true,
      });
      mat.customProgramCacheKey = () => 'terrain-edge-alpha-seam-v1';
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uHalfExtent = { value: new THREE.Vector2(halfWX, halfWZ) };
        shader.uniforms.uSeamTex = { value: seamHarm.seamTex };
        shader.uniforms.uSeamGain = { value: seamHarm.gain };
        shader.uniforms.uSeamBias = { value: seamHarm.bias };
        shader.uniforms.uSeamActive = { value: seamHarm.active ? 1.0 : 0.0 };
        shader.vertexShader = shader.vertexShader
          .replace(
            '#include <common>',
            '#include <common>\nuniform vec2 uHalfExtent;\nvarying vec2 vTerrainNormXZ;'
          )
          .replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\nvTerrainNormXZ = position.xz / uHalfExtent;'
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            '#include <common>\nuniform sampler2D uSeamTex;\nuniform vec3 uSeamGain;\nuniform vec3 uSeamBias;\nuniform float uSeamActive;\nvarying vec2 vTerrainNormXZ;'
          )
          .replace(
            '#include <map_fragment>',
            `#include <map_fragment>
             if (uSeamActive > 0.5) {
               vec2 terrainUV = clamp(vTerrainNormXZ * 0.5 + 0.5, 0.0, 1.0);
               float seamY = texture2D(uSeamTex, vec2(terrainUV.x, 0.5)).r;
               float seamMask = smoothstep(seamY - 0.015, seamY + 0.015, terrainUV.y);
               if (seamMask > 0.001) {
                 vec3 srgb = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(1.0 / 2.2));
                 vec3 matched = clamp(srgb * uSeamGain + uSeamBias, 0.0, 1.0);
                 diffuseColor.rgb = pow(mix(srgb, matched, seamMask), vec3(2.2));
               }
             }`
          )
          .replace(
            '#include <dithering_fragment>',
            `float edgeD = max(abs(vTerrainNormXZ.x), abs(vTerrainNormXZ.y));
             float cornerD = length(max(abs(vTerrainNormXZ) - vec2(0.76), vec2(0.0))) / 0.24;
             float edgeAlpha = 1.0 - smoothstep(0.80, 0.99, max(edgeD, 0.76 + cornerD * 0.24));
             if (edgeAlpha < 0.01) discard;
             gl_FragColor.a *= edgeAlpha;
             #include <dithering_fragment>`
          );
      };

      const chunkMesh = new THREE.Mesh(geo, mat);
      chunkMesh.renderOrder = -1;
      chunkMesh.receiveShadow = true;
      mesh.add(chunkMesh);
    }
  }
  scene.add(mesh);

  // 供建筑采样用（复用上面已降采样的 pix）
  function sampleColor(x, z) {
    const u = Math.max(0, Math.min(SM - 1, Math.round((x / spanX + 0.5) * SM)));
    const v = Math.max(0, Math.min(SM - 1, Math.round((z / spanZ + 0.5) * SM)));
    const o = (v * SM + u) * 4;
    return [pix[o], pix[o + 1], pix[o + 2]];
  }

  // ---------- 5. 对外接口 ----------
  function sampleHeight(x, z) {
    const fx = (x + halfWX) / spanX;
    const fz = (z + halfWZ) / spanZ;
    return sampleElev(fx, fz);
  }

  /** 经纬度 → 场景坐标（与贴图严格对齐） */
  function project(lon, lat) {
    const fx = (lon - lonL) / (lonR - lonL);
    const fz = (latT - lat) / (latT - latB);
    return {
      x: (fx - 0.5) * spanX,
      z: (fz - 0.5) * spanZ,
    };
  }

  /** 场景坐标 → 经纬度（project 的逆运算） */
  function unproject(x, z) {
    const fx = x / spanX + 0.5;
    const fz = z / spanZ + 0.5;
    return {
      lon: lonL + fx * (lonR - lonL),
      lat: latT - fz * (latT - latB),
    };
  }

  return {
    mesh,
    texture,
    sampleBuffer: { data: pix, size: SM },
    sampleHeight,
    project,
    unproject,
    sampleColor,
    spanX,
    spanZ,
    bounds: { lonL, lonR, latT, latB },
    elevationRange: { min: minH, max: maxH },
    metersPerPixel: (EARTH_CIRCUM * Math.cos((latMid * Math.PI) / 180)) / (256 * 2 ** imgZoom),
    manifest,
  };
}
