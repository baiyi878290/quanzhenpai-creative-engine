/* 人像质感 / 打光的本地像素处理（A4 拆包自 canvas.js）
   只做「传进来的 canvas → 改像素 / 合成」这一件事，不读 DOM、不碰画布状态，
   所以能整块搬出首屏脚本：由 ensureExt('pixelOps') 在打开人像质感面板时才注入。
   RT_DIRS / RT_TEMPS 只被这里的打光函数使用，一起搬。 */
(() => {
  const ext = window.qfCanvasExt || (window.qfCanvasExt = {});

  const RT_DIRS = {
    lt: [-0.72, -0.7], t: [0, -1], rt: [0.72, -0.7],
    l: [-1, 0], r: [1, 0],
    lb: [-0.72, 0.7], b: [0, 1], rb: [0.72, 0.7],
  };
  const RT_TEMPS = { cool: [150, 190, 255], neutral: [255, 246, 236], warm: [255, 196, 132] };

  /** 按长边上限等比缩放绘制（不会放大） */
  function scaledCanvas(img, maxLong) {
    const iw = img.naturalWidth || 1;
    const ih = img.naturalHeight || 1;
    const k = Math.min(1, maxLong / Math.max(iw, ih));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(iw * k));
    canvas.height = Math.max(1, Math.round(ih * k));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  /** 低通副本像素：先缩小再放大做模糊（不依赖 ctx.filter，行为在各版本都一致） */
  function blurredPixels(canvas, radius) {
    const k = Math.max(2, Math.round(radius));
    const sw = Math.max(1, Math.round(canvas.width / k));
    const sh = Math.max(1, Math.round(canvas.height / k));
    const small = document.createElement('canvas');
    small.width = sw;
    small.height = sh;
    const sctx = small.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(canvas, 0, 0, sw, sh);
    const layer = document.createElement('canvas');
    layer.width = canvas.width;
    layer.height = canvas.height;
    const ctx = layer.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(small, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  }

  /** 人像质感：边缘保护磨皮 + 肤色冷暖 + 亮度 + 对比度 + 高光柔化，一遍遍历完成 */
  function retouchPortrait(canvas, p) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const smooth = Math.max(0, Math.min(100, p.smooth)) / 100;
    const warm = Math.max(0, Math.min(100, p.warm));
    const bright = Math.max(0, Math.min(100, p.bright));
    const contrast = Math.max(0, Math.min(100, p.contrast));
    const highlight = Math.max(0, Math.min(100, p.highlight)) / 100;
    const frame = ctx.getImageData(0, 0, w, h);
    const data = frame.data;
    const radius = Math.max(1.2, Math.min(w, h) * 0.004 + smooth * Math.min(w, h) * 0.012);
    const blurred = smooth > 0.01 ? blurredPixels(canvas, radius) : null;
    const gain = 1 + ((bright - 50) / 50) * 0.4;
    const contrastK = 0.55 + (contrast / 100) * 0.9; // 50 → 1.0（中性），不改动原图反差
    const tint = ((warm - 50) / 50) * 0.22;
    const knee = 0.72;
    for (let i = 0; i < data.length; i += 4) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];
      if (blurred) {
        const br = blurred[i];
        const bg = blurred[i + 1];
        const bb = blurred[i + 2];
        const diff = (Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb)) / 3;
        // 细节越大越少磨：皮肤纹理被压平，五官边缘保留
        let weight = smooth * (1 - Math.min(1, diff / 34));
        if (highlight > 0) {
          const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
          if (luma > knee) weight = Math.min(1, weight + highlight * ((luma - knee) / (1 - knee)) * 0.8);
        }
        if (weight > 0) {
          r += (br - r) * weight;
          g += (bg - g) * weight;
          b += (bb - b) * weight;
        }
      }
      if (tint !== 0) {
        // 肤色（r>g>b 且不太暗）全量偏移，其余像素按 30% 权重，避免整幅偏色
        const skin = r > 70 && r >= g && g >= b - 6 ? 1 : 0.3;
        r *= 1 + tint * skin;
        g *= 1 + tint * skin * 0.18;
        b *= 1 - tint * skin * 0.75;
      }
      r = (r * gain - 128) * contrastK + 128;
      g = (g * gain - 128) * contrastK + 128;
      b = (b * gain - 128) * contrastK + 128;
      data[i] = r < 0 ? 0 : r > 255 ? 255 : r;
      data[i + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
      data[i + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    }
    ctx.putImageData(frame, 0, 0);
    return canvas;
  }

  /** 局部画布：径向渐变层，alpha 随半径衰减 */
  function lightLayer(w, h, cx, cy, radius, rgb, alpha) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.min(1, alpha).toFixed(3)})`);
    grad.addColorStop(0.45, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.min(1, alpha * 0.55).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return canvas;
  }

  /** 打光：径向渐变 screen / overlay 叠加 + 对侧 multiply 压暗 + 可选边缘光（纯合成，不读像素） */
  function relightCanvas(canvas, p) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const dir = RT_DIRS[p.dir] || RT_DIRS.l;
    const power = Math.max(0, Math.min(100, p.power)) / 100;
    if (power <= 0.01) return canvas;
    const rgb = RT_TEMPS[p.temp] || RT_TEMPS.neutral;
    const diag = Math.hypot(w, h);
    const cx = w / 2 + dir[0] * w * 0.62;
    const cy = h / 2 + dir[1] * h * 0.62;
    const radius = diag * (0.62 + power * 0.18);
    const light = lightLayer(w, h, cx, cy, radius, rgb, 0.22 + power * 0.55);
    ctx.save();
    // 主光：screen 提亮
    ctx.globalCompositeOperation = 'screen';
    ctx.drawImage(light, 0, 0);
    // 层次：overlay 让亮部更有质感，暗部不过曝
    ctx.globalCompositeOperation = 'overlay';
    ctx.globalAlpha = 0.35 * power;
    ctx.drawImage(light, 0, 0);
    ctx.globalAlpha = 1;
    // 对侧压暗：制造方向感与体积
    const darkLayer = lightLayer(w, h, w - cx, h - cy, radius * 0.95, [10, 12, 16], 0.35 * power);
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(darkLayer, 0, 0);
    if (p.rim) {
      // 边缘光：沿画面外圈勾一圈，靠光源一侧更亮
      const ring = document.createElement('canvas');
      ring.width = w;
      ring.height = h;
      const rctx = ring.getContext('2d');
      const outer = diag / 2;
      const grad = rctx.createRadialGradient(w / 2, h / 2, outer * 0.55, w / 2, h / 2, outer);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(0.72, 'rgba(0,0,0,0)');
      grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(0.55 * power).toFixed(3)})`);
      rctx.fillStyle = grad;
      rctx.fillRect(0, 0, w, h);
      rctx.globalCompositeOperation = 'destination-in';
      const mask = rctx.createLinearGradient(
        w / 2 - dir[0] * w * 0.5, h / 2 - dir[1] * h * 0.5,
        w / 2 + dir[0] * w * 0.5, h / 2 + dir[1] * h * 0.5,
      );
      mask.addColorStop(0, 'rgba(0,0,0,0)');
      mask.addColorStop(1, '#ffffff');
      rctx.fillStyle = mask;
      rctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'screen';
      ctx.drawImage(ring, 0, 0);
    }
    ctx.restore();
    return canvas;
  }

  function applyRetouchOp(canvas, mode, params) {
    return mode === 'light' ? relightCanvas(canvas, params) : retouchPortrait(canvas, params);
  }
  ext.pixelOps = {
    RT_DIRS,
    RT_TEMPS,
    scaledCanvas,
    blurredPixels,
    retouchPortrait,
    lightLayer,
    relightCanvas,
    applyRetouchOp,
  };
})();
