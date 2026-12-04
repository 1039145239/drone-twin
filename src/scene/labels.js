import * as THREE from 'three';

/**
 * 轻量 DOM 标签层：把三维点投到屏幕，用 div 显示。
 * 比 CSS2DRenderer 少一个依赖，够用且好调样式。
 */
export function createLabels(root) {
  const layer = document.createElement('div');
  layer.className = 'label-layer';
  root.appendChild(layer);

  const items = [];
  const v = new THREE.Vector3();

  function add(text, position, opts = {}) {
    const el = document.createElement('div');
    el.className = 'map-label ' + (opts.cls || '');
    el.textContent = text;
    if (opts.onClick) {
      el.style.pointerEvents = 'auto';
      el.style.cursor = 'pointer';
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        opts.onClick(e);
      });
    }
    layer.appendChild(el);
    const item = {
      el,
      pos: position.clone(),
      maxDist: opts.maxDist || 6000,
      minDist: opts.minDist || 0,
      offsetY: opts.offsetY || 0,
      anchor: opts.anchor || '-100%', // 默认底部尖端锚定地面点，避免高空视差偏移
      offsetPxY: opts.offsetPxY || 0,
      lx: NaN,
      ly: NaN,
      lo: -1,
      shown: null,
    };
    items.push(item);
    return item;
  }

  function update(camera, width, height) {
    for (const it of items) {
      if (it.hidden) {
        if (it.shown !== false) {
          it.el.style.display = 'none';
          it.shown = false;
        }
        continue;
      }

      v.copy(it.pos);
      const dist = v.distanceTo(camera.position);
      if (dist >= it.maxDist || dist <= it.minDist) {
        if (it.shown !== false) {
          it.el.style.display = 'none';
          it.shown = false;
        }
        continue;
      }

      v.y += it.offsetY;
      v.project(camera);

      if (v.z >= 1 || v.x < -1.35 || v.x > 1.35 || v.y < -1.35 || v.y > 1.35) {
        if (it.shown !== false) {
          it.el.style.display = 'none';
          it.shown = false;
        }
        continue;
      }

      const x = (v.x * 0.5 + 0.5) * width;
      const y = (-v.y * 0.5 + 0.5) * height + it.offsetPxY;

      // 仅在标签完全移出浏览器视口外再隐藏，避免未到边缘就提前消失（layer 已设 overflow:hidden 与 z-index:8）
      if (x < -120 || x > width + 120 || y < -80 || y > height + 80) {
        if (it.shown !== false) {
          it.el.style.display = 'none';
          it.shown = false;
        }
        continue;
      }

      if (it.shown !== true) {
        it.el.style.display = 'block';
        it.shown = true;
      }
      if (Math.abs(x - it.lx) > 0.15 || Math.abs(y - it.ly) > 0.15 || Number.isNaN(it.lx)) {
        it.lx = x;
        it.ly = y;
        it.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, ${it.anchor})`;
      }
      const op = Math.round(Math.max(0.58, Math.min(1, 1.3 - dist / it.maxDist)) * 20) / 20;
      if (op !== it.lo) {
        it.lo = op;
        it.el.style.opacity = String(op);
      }
    }
  }

  function dispose() {
    layer.remove();
    items.length = 0;
  }

  return { add, update, dispose, layer };
}

