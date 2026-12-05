// 禁飞区 3D 空域渲染、手绘任意多边形标注与自动绕飞路径渲染

function disposeGroupChildren(group) {
  while (group.children.length) {
    const ch = group.children.pop();
    ch.geometry?.dispose?.();
    ch.material?.dispose?.();
  }
}

export function createNfzController({ THREE, scene, canvas, camera, raycaster, ndc, getTerrain, stopPlacingHouse }) {
  const nfzGroup = new THREE.Group();
  const nfzDraftGroup = new THREE.Group();
  const detourLinesGroup = new THREE.Group();
  scene.add(nfzGroup);
  scene.add(nfzDraftGroup);
  scene.add(detourLinesGroup);

  let lastNfzSig = '';
  let lastDetourSig = '';
  let placingNfz = false;
  let nfzDraftPoints = [];
  let nfzHoverPoint = null;
  let nfzPointerDown = null;
  let nfzReturnRole = null;

  const nfzDrawBar = document.getElementById('nfz-draw-bar');
  const nfzDrawStatus = document.getElementById('nfz-draw-status');
  const nfzDrawName = document.getElementById('nfz-draw-name');
  const nfzDrawDone = document.getElementById('nfz-draw-done');
  const nfzDrawUndo = document.getElementById('nfz-draw-undo');
  const nfzDrawCancel = document.getElementById('nfz-draw-cancel');

  function buildPolygonZoneMeshes(group, rawPts, { fillColor = 0xff3b52, lineColor = 0xff4d5e, wallOpacity = 0.22, fillOpacity = 0.16, closed = true } = {}) {
    const terrain = getTerrain();
    if (!terrain || rawPts.length < 1) return;
    const pts = rawPts.map((pt) => {
      const p = pt.x != null ? pt : terrain.project(Number(pt.lon), Number(pt.lat));
      const gy = terrain.sampleHeight(p.x, p.z);
      return { x: p.x, z: p.z, gy };
    });

    const minY = Math.min(...pts.map((p) => p.gy)) - 12;
    const maxY = Math.max(...pts.map((p) => p.gy));
    const groundY = maxY + 6;
    const topY = maxY + 190;

    if (closed && pts.length >= 3) {
      const wallVerts = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        wallVerts.push(
          a.x, minY, a.z, b.x, minY, b.z, b.x, topY, b.z,
          a.x, minY, a.z, b.x, topY, b.z, a.x, topY, a.z
        );
      }
      const wallGeo = new THREE.BufferGeometry();
      wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallVerts, 3));
      const wallMat = new THREE.MeshBasicMaterial({
        color: fillColor,
        transparent: true,
        opacity: wallOpacity,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      group.add(new THREE.Mesh(wallGeo, wallMat));

      const contour = pts.map((p) => new THREE.Vector2(p.x, p.z));
      const faces = THREE.ShapeUtils.triangulateShape(contour, []);
      if (faces.length) {
        const fillVerts = [];
        for (const [i0, i1, i2] of faces) {
          const p0 = pts[i0], p1 = pts[i1], p2 = pts[i2];
          fillVerts.push(p0.x, groundY, p0.z, p1.x, groundY, p1.z, p2.x, groundY, p2.z);
        }
        const fillGeo = new THREE.BufferGeometry();
        fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(fillVerts, 3));
        const fillMat = new THREE.MeshBasicMaterial({
          color: fillColor,
          transparent: true,
          opacity: fillOpacity,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        group.add(new THREE.Mesh(fillGeo, fillMat));
      }

      for (const yLevel of [groundY + 0.5, topY]) {
        const lineGeo = new THREE.BufferGeometry().setFromPoints(
          pts.map((p) => new THREE.Vector3(p.x, yLevel, p.z))
        );
        const lineMat = new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: yLevel === topY ? 0.55 : 0.92 });
        group.add(new THREE.LineLoop(lineGeo, lineMat));
      }
    } else if (pts.length >= 2) {
      const lineGeo = new THREE.BufferGeometry().setFromPoints(
        pts.map((p) => new THREE.Vector3(p.x, p.gy + 8, p.z))
      );
      group.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: 0.9 })));
    }
  }

  function updateNoFlyZones(zones) {
    const terrain = getTerrain();
    if (!terrain) return;
    const sig = JSON.stringify(zones || []);
    if (sig === lastNfzSig) return;
    lastNfzSig = sig;
    disposeGroupChildren(nfzGroup);
    for (const z of zones || []) {
      if (!z.active) continue;
      if (z.shape === 'polygon' && Array.isArray(z.polygon) && z.polygon.length >= 3) {
        buildPolygonZoneMeshes(nfzGroup, z.polygon, {
          fillColor: 0xff3b52,
          lineColor: 0xff4d5e,
          wallOpacity: 0.24,
          fillOpacity: 0.18,
          closed: true,
        });
        continue;
      }
      const p = terrain.project(Number(z.lon), Number(z.lat));
      const gy = terrain.sampleHeight(p.x, p.z);
      const cylGeo = new THREE.CylinderGeometry(z.radiusM, z.radiusM, 190, 32, 1, true);
      const cylMat = new THREE.MeshBasicMaterial({
        color: 0xff3b52,
        transparent: true,
        opacity: 0.22,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const dome = new THREE.Mesh(cylGeo, cylMat);
      dome.position.set(p.x, gy + 95, p.z);
      nfzGroup.add(dome);

      const ringGeo = new THREE.RingGeometry(Math.max(4, z.radiusM - 4), z.radiusM, 40);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(p.x, gy + 6, p.z);
      nfzGroup.add(ring);
    }
  }

  function syncNfzDrawBar() {
    if (!nfzDrawBar) return;
    nfzDrawBar.classList.toggle('on', placingNfz);
    const cnt = nfzDraftPoints.length;
    if (nfzDrawStatus) {
      nfzDrawStatus.textContent = cnt < 3
        ? `手绘禁飞区：已标 ${cnt} 个顶点（左键点击地图加点，至少 3 个点）`
        : `手绘禁飞区：已标 ${cnt} 个顶点（双击地图或点「完成闭合」生成）`;
    }
    if (nfzDrawDone) nfzDrawDone.disabled = cnt < 3;
    if (nfzDrawUndo) nfzDrawUndo.disabled = cnt === 0;
  }

  function renderNfzDraft() {
    disposeGroupChildren(nfzDraftGroup);
    const terrain = getTerrain();
    if (!placingNfz || !terrain) return;
    for (let i = 0; i < nfzDraftPoints.length; i++) {
      const pt = nfzDraftPoints[i];
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(7, 12, 12),
        new THREE.MeshBasicMaterial({ color: i === 0 ? 0x2be08a : 0x28d7ff })
      );
      dot.position.set(pt.x, pt.gy + 10, pt.z);
      nfzDraftGroup.add(dot);
    }
    const previewPts = nfzHoverPoint ? [...nfzDraftPoints, nfzHoverPoint] : [...nfzDraftPoints];
    if (previewPts.length >= 2) {
      buildPolygonZoneMeshes(nfzDraftGroup, previewPts, {
        fillColor: 0x28d7ff,
        lineColor: 0x6bf2c6,
        wallOpacity: 0.14,
        fillOpacity: 0.14,
        closed: previewPts.length >= 3,
      });
    }
  }

  function stopDrawing() {
    placingNfz = false;
    nfzDraftPoints = [];
    nfzHoverPoint = null;
    nfzPointerDown = null;
    canvas.style.cursor = '';
    disposeGroupChildren(nfzDraftGroup);
    syncNfzDrawBar();
    const coordEl = document.getElementById('coord');
    if (coordEl && coordEl.textContent.includes('手绘禁飞区')) coordEl.classList.remove('on');
    document.body.classList.remove('nfz-drawing-overlay');
    if (nfzReturnRole === 'D') {
      nfzReturnRole = null;
      window.dispatchEvent(new CustomEvent('twin:nfz-done'));
    }
  }

  function updateDetourRoutes(drones = []) {
    const terrain = getTerrain();
    if (!terrain) return;
    const detours = drones.filter(
      (d) => (d.status === 'enroute' || d.status === 'returning')
        && Array.isArray(d.routeWaypoints)
        && d.routeWaypoints.length > 2
    );
    const sig = detours.map((d) => `${d.id}:${d.routeWaypoints.map((p) => p.join(',')).join(';')}`).join('|');
    if (sig === lastDetourSig) return;
    lastDetourSig = sig;
    disposeGroupChildren(detourLinesGroup);
    for (const d of detours) {
      const pts = [];
      const baseAlt = Math.max(36, Number(d.alt || 48));
      for (let i = 0; i < d.routeWaypoints.length; i++) {
        const [lon, lat] = d.routeWaypoints[i];
        const p = terrain.project(lon, lat);
        const gy = terrain.sampleHeight(p.x, p.z);
        const arch = i > 0 && i < d.routeWaypoints.length - 1 ? 16 : 6;
        pts.push(new THREE.Vector3(p.x, gy + Math.max(baseAlt, 42) + arch, p.z));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      const line = new THREE.Line(
        geo,
        new THREE.LineBasicMaterial({ color: 0x28d7ff, transparent: true, opacity: 0.92 })
      );
      line.renderOrder = 6;
      detourLinesGroup.add(line);
      for (let i = 1; i < pts.length - 1; i++) {
        const wpDot = new THREE.Mesh(
          new THREE.SphereGeometry(4.5, 10, 10),
          new THREE.MeshBasicMaterial({ color: 0xffd176 })
        );
        wpDot.position.copy(pts[i]);
        detourLinesGroup.add(wpDot);
      }
    }
  }

  function undoPoint() {
    if (!nfzDraftPoints.length) return;
    nfzDraftPoints.pop();
    syncNfzDrawBar();
    renderNfzDraft();
  }

  async function finishDrawing() {
    if (nfzDraftPoints.length < 3) return;
    const polygon = nfzDraftPoints.map((p) => ({ lon: p.lon, lat: p.lat }));
    const name = (nfzDrawName?.value || '').trim();
    const prevReturn = nfzReturnRole;
    if (nfzDrawName) nfzDrawName.value = '';
    try {
      const r = await fetch('/api/zones/add', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, polygon }),
      });
      const data = await r.json();
      const banner = document.getElementById('role-switch-banner');
      if (banner && data?.zone) {
        banner.textContent = prevReturn === 'D'
          ? `✓ 已生成自定义禁飞区「${data.zone.name}」(${data.zone.id})`
          : `✓ 已生成自定义禁飞区「${data.zone.name}」(${data.zone.id}) · 切至 D 岗可管理`;
        banner.classList.add('show');
        setTimeout(() => banner.classList.remove('show'), 2200);
      }
    } catch {}
    stopDrawing();
  }

  function pickTerrainPoint(e) {
    const terrain = getTerrain();
    if (!terrain) return null;
    const rect = canvas.getBoundingClientRect();
    ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(ndc, camera);
    const hit = raycaster.intersectObject(terrain.mesh, true)[0];
    if (!hit) return null;
    const g = terrain.unproject(hit.point.x, hit.point.z);
    const gy = terrain.sampleHeight(hit.point.x, hit.point.z);
    return { lon: g.lon, lat: g.lat, x: hit.point.x, z: hit.point.z, gy };
  }

  window.addEventListener('twin:nfz-place', (e) => {
    const next = e?.detail?.on != null ? !!e.detail.on : !placingNfz;
    if (!next) {
      stopDrawing();
      return;
    }
    stopPlacingHouse?.();
    placingNfz = true;
    nfzReturnRole = e?.detail?.returnRole || null;
    document.body.classList.toggle('nfz-drawing-overlay', nfzReturnRole === 'D');
    nfzDraftPoints = [];
    nfzHoverPoint = null;
    canvas.style.cursor = 'crosshair';
    if (nfzDrawName) nfzDrawName.value = '';
    syncNfzDrawBar();
    renderNfzDraft();
  });

  nfzDrawDone?.addEventListener('click', finishDrawing);
  nfzDrawUndo?.addEventListener('click', undoPoint);
  nfzDrawCancel?.addEventListener('click', stopDrawing);

  canvas.addEventListener('pointerdown', (e) => {
    if (!placingNfz) return;
    nfzPointerDown = { x: e.clientX, y: e.clientY };
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!placingNfz || !getTerrain() || !nfzDraftPoints.length) return;
    const pt = pickTerrainPoint(e);
    if (pt) {
      nfzHoverPoint = pt;
      renderNfzDraft();
    }
  });

  canvas.addEventListener('contextmenu', (e) => {
    if (!placingNfz) return;
    e.preventDefault();
    undoPoint();
  });

  canvas.addEventListener('click', (e) => {
    if (!placingNfz || !getTerrain()) return;
    if (nfzPointerDown && Math.hypot(e.clientX - nfzPointerDown.x, e.clientY - nfzPointerDown.y) > 6) {
      return;
    }
    const pt = pickTerrainPoint(e);
    if (!pt) return;
    const prev = nfzDraftPoints[nfzDraftPoints.length - 1];
    if (prev && Math.hypot(pt.x - prev.x, pt.z - prev.z) < 4) return;
    nfzDraftPoints.push(pt);
    syncNfzDrawBar();
    renderNfzDraft();
  });

  canvas.addEventListener('dblclick', (e) => {
    if (!placingNfz) return;
    e.preventDefault();
    if (nfzDraftPoints.length >= 3) finishDrawing();
  });

  return {
    isPlacing: () => placingNfz,
    stopDrawing,
    undoPoint,
    updateNoFlyZones,
    updateDetourRoutes,
    setDetourRoutesVisible(visible) {
      detourLinesGroup.visible = visible;
    },
  };
}
