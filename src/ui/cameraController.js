// 3D 相机平滑飞行、射线选机、聚焦模式与 Chase/FPV 第一人称跟随

export function createCameraController({
  THREE,
  scene,
  canvas,
  camera,
  controls,
  raycaster,
  ndc,
  getTerrain,
  getFleet,
  isPlacingNfz,
  onStopNfzDrawing,
}) {
  let camTween = null;
  let selectedId = null;
  const selRingUniforms = {
    uTime: { value: 0 },
    uOpacity: { value: 0.72 },
  };
  const selRing = new THREE.Mesh(
    new THREE.PlaneGeometry(18, 18),
    new THREE.ShaderMaterial({
      uniforms: selRingUniforms,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uOpacity;
        varying vec2 vUv;
        void main() {
          vec2 p = (vUv - 0.5) * 2.0;
          float r = length(p);
          if (r > 1.0) discard;

          float ang = atan(p.y, p.x) + uTime * 0.55;
          // 4 段纤细精密航空锁定括弧 + 极淡外光晕（绝不遮挡机身和旋翼）
          float arcSeg = smoothstep(0.18, 0.34, cos(ang * 4.0));
          float ringR = 0.74;
          float fineLine = (1.0 - smoothstep(0.012, 0.036, abs(r - ringR))) * (0.18 + 0.82 * arcSeg);
          float softHalo = exp(-pow((r - ringR) / 0.085, 2.0)) * 0.22 * (0.35 + 0.65 * arcSeg);
          float innerTick = (1.0 - smoothstep(0.010, 0.028, abs(r - 0.52))) * smoothstep(0.62, 0.78, cos((ang - uTime * 0.85) * 4.0)) * 0.45;
          float fade = 1.0 - smoothstep(0.88, 1.0, r);

          float a = (fineLine * 0.92 + softHalo + innerTick) * fade * uOpacity;
          if (a < 0.01) discard;
          vec3 col = mix(vec3(0.16, 0.84, 1.0), vec3(0.72, 0.97, 1.0), fineLine * 0.65);
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    })
  );
  selRing.rotation.x = -Math.PI / 2;
  selRing.visible = false;
  selRing.renderOrder = 4;
  scene.add(selRing);

  let followId = null;
  let followMode = 'chase'; // chase | fpv
  let chaseHeading = null;
  const _chaseTarget = new THREE.Vector3();
  const _chaseBack = new THREE.Vector3();
  const _lastFollowPos = new THREE.Vector3();
  let hasLastFollowPos = false;
  const _tmpOffset = new THREE.Vector3();
  const _tmpSph = new THREE.Spherical();
  const DEFAULT_MIN_DISTANCE = 30;
  const EXIT_FOLLOW_MIN_DISTANCE = 22;
  const DEFAULT_MAX_POLAR = Math.PI * 0.4;
  const cockpit = document.getElementById('cockpit');
  const fpvReticle = document.getElementById('fpv-reticle');
  const focusBtn = document.getElementById('focus-btn');

  function toggleFocus() {
    const on = document.body.classList.toggle('focus');
    if (focusBtn) {
      focusBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      const label = focusBtn.querySelector('span');
      if (label) label.textContent = on ? '退出沉浸' : '沉浸';
    }
  }
  focusBtn?.addEventListener('click', toggleFocus);

  function animateCameraTo(toPos, toTarget, dur = 1100, easing = 'easeInOut') {
    camTween = {
      fromPos: camera.position.clone(),
      toPos: toPos.clone(),
      fromTarget: controls.target.clone(),
      toTarget: toTarget.clone(),
      start: performance.now(),
      dur,
      easing,
    };
  }

  // 最大拉远视距与当前屏幕比例下的「全景」构图严格对齐，防止继续拉远把彭城坝缩成浮空小块
  function getMaxFreeDistance() {
    const terrain = getTerrain();
    const sx = terrain?.spanX || 4172;
    const sz = terrain?.spanZ || 4144;
    const narrowBoost = camera.aspect && camera.aspect < 1.35 ? 1.2 / camera.aspect : 1;
    const dx = sx * (0.59 * narrowBoost - 0.186);
    const dy = sx * 0.35 * narrowBoost;
    const dz = sz * (-0.021 * narrowBoost - 0.077);
    return Math.hypot(dx, dy, dz);
  }

  // 防止退出跟随或过渡期间 OrbitControls 立刻把 minDistance/maxPolarAngle 卡死导致镜头单帧跳变，
  // 同时保证自由视角下只允许限制单调收紧回默认阈值，绝不随滚轮放大向内松动，并锁定最大拉远至全景构图
  function syncFreeControlLimits(resetFromCurrent = false) {
    if (followId) return;
    _tmpOffset.copy(camera.position).sub(controls.target);
    const curDist = _tmpOffset.length();
    const maxFreeDist = getMaxFreeDistance();
    controls.maxDistance = camTween ? Math.max(maxFreeDist, curDist + 5) : maxFreeDist;
    if (curDist > 1e-3) {
      _tmpSph.setFromVector3(_tmpOffset);
      if (resetFromCurrent) {
        controls.minDistance = Math.min(DEFAULT_MIN_DISTANCE, Math.max(EXIT_FOLLOW_MIN_DISTANCE, curDist));
        controls.maxPolarAngle = Math.max(DEFAULT_MAX_POLAR, Math.min(Math.PI * 0.85, _tmpSph.phi));
      } else {
        controls.minDistance = curDist >= DEFAULT_MIN_DISTANCE
          ? DEFAULT_MIN_DISTANCE
          : Math.min(DEFAULT_MIN_DISTANCE, Math.max(controls.minDistance, curDist));
        controls.maxPolarAngle = _tmpSph.phi <= DEFAULT_MAX_POLAR
          ? DEFAULT_MAX_POLAR
          : Math.max(DEFAULT_MAX_POLAR, Math.min(controls.maxPolarAngle, _tmpSph.phi));
      }
    } else {
      controls.minDistance = DEFAULT_MIN_DISTANCE;
      controls.maxPolarAngle = DEFAULT_MAX_POLAR;
    }
  }

  function clampAfterControlsUpdate() {
    if (followId || camTween) return;
    const terrain = getTerrain();
    if (!terrain) return;
    const targetGround = terrain.sampleHeight(controls.target.x, controls.target.z);
    if (Number.isFinite(targetGround) && controls.target.y < targetGround) {
      const dy = targetGround - controls.target.y;
      controls.target.y = targetGround;
      camera.position.y += dy;
    }
    const camGround = terrain.sampleHeight(camera.position.x, camera.position.z);
    if (Number.isFinite(camGround)) {
      const minCamY = camGround + 6;
      if (camera.position.y < minCamY) {
        camera.position.y = minCamY;
      }
    }
  }

  function getPanoramaView() {
    const terrain = getTerrain();
    const sx = terrain?.spanX || 4172;
    const sz = terrain?.spanZ || 4144;
    const tx = sx * 0.186;
    const tz = sz * 0.077;
    const ty = (terrain?.sampleHeight(tx, tz) ?? terrain?.sampleHeight(0, 0) ?? 0) + 60;
    const narrowBoost = camera.aspect && camera.aspect < 1.35 ? 1.2 / camera.aspect : 1;
    return {
      target: new THREE.Vector3(tx, ty, tz),
      pos: new THREE.Vector3(sx * 0.59 * narrowBoost, ty + sx * 0.35 * narrowBoost, -sz * 0.021 * narrowBoost),
    };
  }

  function exitFollow(notify = true, { smooth = true } = {}) {
    const wasFollowing = !!followId;
    const prevMode = followMode;
    followId = null;
    chaseHeading = null;
    cockpit?.classList.remove('on');
    fpvReticle?.classList.remove('on');
    syncFreeControlLimits(true);

    if (wasFollowing && smooth) {
      const terrain = getTerrain();
      const pivot = prevMode === 'fpv' && hasLastFollowPos
        ? _lastFollowPos.clone()
        : controls.target.clone();
      _tmpOffset.copy(camera.position).sub(pivot);
      if (_tmpOffset.lengthSq() < 1) {
        _tmpOffset.set(0, 24, 64);
      }
      _tmpSph.setFromVector3(_tmpOffset);
      const targetRadius = Math.max(_tmpSph.radius, DEFAULT_MIN_DISTANCE);
      const targetPhi = Math.min(Math.max(_tmpSph.phi, Math.PI * 0.22), Math.PI * 0.35);
      const toPos = pivot.clone().add(
        new THREE.Vector3().setFromSphericalCoords(targetRadius, targetPhi, _tmpSph.theta)
      );
      if (terrain) {
        const groundY = terrain.sampleHeight(toPos.x, toPos.z);
        toPos.y = Math.max(toPos.y, groundY + 20);
      }
      animateCameraTo(toPos, pivot, 720, 'easeOut');
    }

    if (notify && wasFollowing) {
      window.dispatchEvent(new CustomEvent('twin:follow-changed', { detail: { id: null, mode: null } }));
    }
  }

  function flyToPanorama(dur = 1250) {
    exitFollow(true, { smooth: false });
    const view = getPanoramaView();
    animateCameraTo(view.pos, view.target, dur);
  }

  function flyToPoint(x, y, z, dist = 420) {
    const toPos = new THREE.Vector3(x + dist * 0.55, y + dist * 0.62, z + dist * 0.7);
    animateCameraTo(toPos, new THREE.Vector3(x, y, z), 1100);
  }

  function pickDrone(clientX, clientY) {
    const fleet = getFleet();
    const terrain = getTerrain();
    if (!fleet || !terrain) return null;
    const rect = canvas.getBoundingClientRect();
    ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);

    const hit = raycaster.intersectObject(fleet.mesh, false)[0];
    if (hit && hit.instanceId != null && fleet.ids[hit.instanceId]) {
      return fleet.ids[hit.instanceId];
    }

    // 兜底：找屏幕上离点击点最近的机（模型很小的时候点不准）
    const latest = fleet.latest;
    if (!latest) return null;
    let best = null;
    let bestD = 60;
    for (const d of latest.drones) {
      const p = terrain.project(d.lon, d.lat);
      const gy = terrain.sampleHeight(p.x, p.z) + (d.alt || 0);
      const v = new THREE.Vector3(p.x, gy, p.z).project(camera);
      if (v.z >= 1) continue;
      const sx = (v.x * 0.5 + 0.5) * rect.width;
      const sy = (-v.y * 0.5 + 0.5) * rect.height;
      const dist = Math.hypot(sx - (clientX - rect.left), sy - (clientY - rect.top));
      if (dist < bestD) {
        bestD = dist;
        best = d.id;
      }
    }
    return best;
  }

  let ptrDownX = 0;
  let ptrDownY = 0;
  canvas.addEventListener('pointerdown', (e) => {
    ptrDownX = e.clientX;
    ptrDownY = e.clientY;
  });

  canvas.addEventListener('click', (e) => {
    if (isPlacingNfz?.()) return;
    if (Math.hypot(e.clientX - ptrDownX, e.clientY - ptrDownY) > 6) return;
    const id = pickDrone(e.clientX, e.clientY);
    if (!id && followId) exitFollow();
    window.dispatchEvent(new CustomEvent('twin:select', { detail: { id, fromScene: true } }));
  });

  window.addEventListener('twin:select', (e) => {
    const id = e?.detail?.id ?? null;
    selectedId = id;
    selRing.visible = !!id;
    const fleet = getFleet();
    const terrain = getTerrain();
    if (id && e?.detail?.fly && fleet && terrain) {
      if (followId && followId !== id) {
        exitFollow(true, { smooth: false });
      }
      const snap = fleet.latest;
      const d = snap?.drones?.find((x) => x.id === id);
      if (d) {
        const p = terrain.project(d.lon, d.lat);
        flyToPoint(p.x, terrain.sampleHeight(p.x, p.z) + (d.alt || 0), p.z, 320);
      }
    }
  });

  const panoramaBtn = document.getElementById('panorama-btn');
  panoramaBtn?.addEventListener('click', () => {
    panoramaBtn.classList.remove('is-pulse');
    void panoramaBtn.offsetWidth;
    panoramaBtn.classList.add('is-pulse');
    window.setTimeout(() => panoramaBtn.classList.remove('is-pulse'), 520);
    flyToPanorama();
  });

  controls.addEventListener('start', () => {
    camTween = null;
    if (followId && followMode === 'chase') {
      exitFollow(true, { smooth: false });
    }
  });

  window.addEventListener('twin:follow', (e) => {
    const id = e?.detail?.id || null;
    const mode = e?.detail?.mode || 'chase';
    if (!id) {
      exitFollow(false);
      return;
    }
    const sameTarget = followId === id;
    followId = id;
    followMode = mode;
    camTween = null;
    if (!sameTarget) chaseHeading = null;
    controls.autoRotate = false;
    controls.minDistance = mode === 'fpv' ? 5 : 22;
    controls.maxPolarAngle = mode === 'fpv' ? Math.PI * 0.85 : Math.PI * 0.48;
    const onFpv = mode === 'fpv';
    cockpit?.classList.toggle('on', onFpv);
    fpvReticle?.classList.toggle('on', onFpv);
  });

  window.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const isEditing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
    if (e.code === 'KeyF' && isEditing) return;
    if (e.code === 'KeyF' || e.code === 'Escape') {
      exitFollow();
      onStopNfzDrawing?.();
    }
  });

  function updateFrame(placed, dt, latestZoneByDrone) {
    const terrain = getTerrain();
    if (placed && terrain) {
      if (selectedId && !(followId === selectedId && followMode === 'fpv')) {
        const t = placed.find((p) => p.id === selectedId);
        if (t) {
          selRingUniforms.uTime.value = performance.now() * 0.001;
          const gy = terrain.sampleHeight(t.x, t.z);
          selRing.position.set(t.x, gy + 0.35, t.z);
          const camDist = camera.position.distanceTo(t.pos);
          // 近景时贴地纤细框住起落架，远景平滑放大方便全局辨识
          const ringScale = Math.max(0.88, Math.min(2.1, camDist / 160));
          selRing.scale.setScalar(ringScale);
          selRingUniforms.uOpacity.value = camDist < 85 ? 0.42 : 0.76;
          selRing.visible = true;
        } else {
          selRing.visible = false;
        }
      } else {
        selRing.visible = false;
      }

      if (followId) {
        const t = placed.find((x) => x.id === followId);
        if (t) {
          _lastFollowPos.copy(t.pos);
          hasLastFollowPos = true;
          if (followMode === 'fpv') {
            const h = THREE.MathUtils.degToRad(t.heading || 0);
            const fx = Math.sin(h);
            const fz = -Math.cos(h);
            const eye = new THREE.Vector3(t.pos.x + fx * 6, t.pos.y + 7, t.pos.z + fz * 6);
            const look = new THREE.Vector3(t.pos.x + fx * 320, t.pos.y - 26, t.pos.z + fz * 320);
            camera.position.lerp(eye, 0.35);
            controls.target.lerp(look, 0.35);
            if (cockpit) {
              const spdMps = Number(t.speedMps ?? 0);
              cockpit.querySelector('.cp-alt').textContent = Math.round(t.pos.y - terrain.sampleHeight(t.x, t.z)) + ' m';
              cockpit.querySelector('.cp-hdg').textContent = String(Math.round(t.heading || 0)).padStart(3, '0') + '°';
              cockpit.querySelector('.cp-spd').textContent = `${(spdMps * 3.6).toFixed(1)} km/h (${spdMps.toFixed(1)} m/s)`;
              cockpit.querySelector('.cp-bat').textContent = Number(t.battery).toFixed(1) + '%';
              const zName = latestZoneByDrone?.get(t.id);
              cockpit.querySelector('.cp-id').textContent = t.id + (t.offRoute ? ` ⚠禁飞区(${zName || '越界'})` : '');
              const distEl = cockpit.querySelector('.cp-dist');
              if (distEl) distEl.textContent = `${t.stationDistM || 0} / ${t.cumDistM || 0} m`;
            }
          } else {
            const airborne = t.status !== 'idle' && t.status !== 'charging' && t.status !== 'fault' && t.status !== 'landed';
            const rawH = Number.isFinite(t.heading) ? t.heading : 0;
            if (chaseHeading === null) chaseHeading = rawH;
            const dAng = ((rawH - chaseHeading + 540) % 360) - 180;
            chaseHeading = ((chaseHeading + dAng * Math.min(1, 1 - Math.exp(-2.8 * dt))) % 360 + 360) % 360;

            const rad = THREE.MathUtils.degToRad(chaseHeading + (airborne ? 0 : 32));
            const bx = -Math.sin(rad);
            const bz = Math.cos(rad);
            const backDist = airborne ? 64 : 42;
            const backUp = airborne ? 21 : 17;
            const camX = t.pos.x + bx * backDist;
            const camZ = t.pos.z + bz * backDist;
            const groundUnderCam = terrain ? terrain.sampleHeight(camX, camZ) : 0;
            const camY = Math.max(t.pos.y + backUp, groundUnderCam + 6);

            _chaseTarget.set(t.pos.x, t.pos.y + (airborne ? 2.5 : 1.5), t.pos.z);
            _chaseBack.set(camX, camY, camZ);
            controls.target.lerp(_chaseTarget, 1 - Math.exp(-9.0 * dt));
            camera.position.lerp(_chaseBack, 1 - Math.exp(-4.8 * dt));
          }
        }
      }
    }

    if (camTween) {
      const k = Math.min(1, (performance.now() - camTween.start) / camTween.dur);
      const e = camTween.easing === 'easeOut'
        ? 1 - Math.pow(1 - k, 3)
        : k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      camera.position.lerpVectors(camTween.fromPos, camTween.toPos, e);
      controls.target.lerpVectors(camTween.fromTarget, camTween.toTarget, e);
      if (k >= 1) camTween = null;
    }

    syncFreeControlLimits();
  }

  return {
    animateCameraTo,
    getPanoramaView,
    flyToPanorama,
    flyToPoint,
    exitFollow,
    updateFrame,
    clampAfterControlsUpdate,
  };
}
