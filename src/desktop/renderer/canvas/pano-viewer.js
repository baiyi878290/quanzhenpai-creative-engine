/* 全景浏览：等距圆柱投影片元取样（A4 拆包自 canvas.js）
   WebGL 自研，不引三方库：把等距圆柱（equirectangular）全景图交给片元着色器
   按当前视角取样，拖拽改偏航/俯仰、滚轮改 FOV，只在视角变化后重绘一帧。
   这里不读 canvas.js 的私有符号（$() / cv.nodes / toast）：画布元素、浮层元素、
   图片和状态文案都由调用方传进来，所以能整块搬出首屏脚本——
   点「720 度全景图」时 ensureExt('panoViewer') 才注入本文件。 */
(() => {
  const ext = window.qfCanvasExt || (window.qfCanvasExt = {});

  const FOV_MIN = 30;
  const FOV_MAX = 100;
  const PITCH_LIMIT = 85;
  // 打开与关闭都回到这句提示（文案与拆包前逐字一致）
  const HINT = `拖拽旋转 · 滚轮缩放 FOV ${FOV_MIN}–${FOV_MAX} · Esc 退出`;
  const VS = 'attribute vec2 aPos;void main(){gl_Position=vec4(aPos,0.0,1.0);}';
  const FS = [
    'precision mediump float;',
    'uniform sampler2D uTex;',
    'uniform vec2 uRes;',
    'uniform float uYaw;',
    'uniform float uPitch;',
    'uniform float uFov;',
    'uniform float uAspect;',
    'const float PI = 3.14159265;',
    'void main(){',
    '  vec2 p = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;',
    '  p.x *= uAspect;',
    '  float t = tan(radians(uFov) * 0.5);',
    '  vec3 dir = normalize(vec3(p.x * t, p.y * t, -1.0));',
    '  float cp = cos(uPitch), sp = sin(uPitch);',
    '  dir = vec3(dir.x, dir.y * cp - dir.z * sp, dir.y * sp + dir.z * cp);',
    '  float cy = cos(uYaw), sy = sin(uYaw);',
    '  dir = vec3(dir.x * cy + dir.z * sy, dir.y, dir.z * cy - dir.x * sy);',
    '  float lon = atan(dir.x, -dir.z);',
    '  float lat = asin(clamp(dir.y, -1.0, 1.0));',
    '  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);',
    '  uv.y = clamp(uv.y, 0.0015, 0.9985);',
    '  gl_FragColor = texture2D(uTex, uv);',
    '}',
  ].join('\n');

  let st = null; // 当前 GL 状态；null 表示没有在渲染
  let pointerBound = false; // 指针/滚轮监听只绑一次（canvas 元素跨次复用）
  let resizeHandler = null;
  let stageRef = null;
  let statusHook = null;

  function shader(gl, type, source) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('全景着色器编译失败：' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }

  /** 贴图取 2 的幂并水平 REPEAT：全景左右环绕没有接缝 */
  function texture(gl, img) {
    const max = Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
    const pot = (value) => {
      let size = 2;
      const want = Math.max(2, value);
      while (size < want && size < max) size *= 2;
      return Math.min(max, size);
    };
    const w = pot(img.naturalWidth || 2);
    const h = pot(img.naturalHeight || 2);
    const stage = document.createElement('canvas');
    stage.width = w;
    stage.height = h;
    const ctx = stage.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, w, h);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  function init(canvas, img) {
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: true });
    if (!gl) return null;
    const program = gl.createProgram();
    gl.attachShader(program, shader(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(program, shader(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('全景着色器链接失败：' + gl.getProgramInfoLog(program));
    }
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const tex = texture(gl, img);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const state = {
      canvas,
      gl,
      program,
      tex,
      uTex: gl.getUniformLocation(program, 'uTex'),
      uRes: gl.getUniformLocation(program, 'uRes'),
      uAspect: gl.getUniformLocation(program, 'uAspect'),
      uYaw: gl.getUniformLocation(program, 'uYaw'),
      uPitch: gl.getUniformLocation(program, 'uPitch'),
      uFov: gl.getUniformLocation(program, 'uFov'),
      yaw: 0,
      pitch: 0,
      fov: 75,
      dirty: true,
      frames: 0,
      drag: null,
      raf: 0,
    };
    gl.uniform1i(state.uTex, 0);
    return state;
  }

  /** 只在视角变化后重绘（rAF 驱动），避免空转与撕裂 */
  function render() {
    const cur = st;
    if (!cur) return;
    const { gl, canvas } = cur;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round((rect.width || 1) * dpr));
    const h = Math.max(1, Math.round((rect.height || 1) * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.uniform2f(cur.uRes, w, h);
    gl.uniform1f(cur.uAspect, w / h);
    gl.uniform1f(cur.uYaw, (cur.yaw * Math.PI) / 180);
    gl.uniform1f(cur.uPitch, (cur.pitch * Math.PI) / 180);
    gl.uniform1f(cur.uFov, cur.fov);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    cur.frames += 1;
    cur.dirty = false;
    // 自检可读：当前视角与累计渲染帧数
    canvas.dataset.yaw = cur.yaw.toFixed(2);
    canvas.dataset.pitch = cur.pitch.toFixed(2);
    canvas.dataset.fov = cur.fov.toFixed(0);
    canvas.dataset.frames = String(cur.frames);
  }

  function loop() {
    if (!st) return;
    if (st.dirty) render();
    st.raf = requestAnimationFrame(loop);
  }

  /** 交互即重绘：窗口被遮挡时 rAF 会被节流，直接补一帧保证拖拽不断帧 */
  function kick() {
    if (!st) return;
    st.dirty = true;
    render();
  }

  function bindEvents(canvas) {
    if (pointerBound) return;
    pointerBound = true;
    canvas.addEventListener('pointerdown', (e) => {
      if (!st) return;
      st.drag = { x: e.clientX, y: e.clientY };
      canvas.style.cursor = 'grabbing';
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* 合成事件没有真实 pointerId，忽略 */
      }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!st || !st.drag) return;
      const rect = canvas.getBoundingClientRect();
      const k = (st.fov / Math.max(1, rect.height)) * 0.9;
      st.yaw -= (e.clientX - st.drag.x) * k;
      st.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, st.pitch + (e.clientY - st.drag.y) * k));
      st.drag = { x: e.clientX, y: e.clientY };
      kick();
    });
    const end = () => {
      if (st) st.drag = null;
      canvas.style.cursor = 'grab';
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', end);
    canvas.addEventListener('wheel', (e) => {
      if (!st) return;
      e.preventDefault();
      st.fov = Math.max(FOV_MIN, Math.min(FOV_MAX, st.fov + (e.deltaY > 0 ? 4 : -4)));
      kick();
    }, { passive: false });
  }

  /**
   * 打开全景浏览：view = { canvas, stage, image, onStatus }
   * - canvas：渲染用的 <canvas>；stage：要收起的浮层元素
   * - image：已解码的全景图；onStatus：状态文案回调（传 text）
   * 接管失败（例如当前环境不支持 WebGL）时抛错，由调用方统一出提示文案。
   */
  function open(view) {
    const { canvas, stage, image, onStatus } = view;
    stageRef = stage || null;
    statusHook = typeof onStatus === 'function' ? onStatus : null;
    const next = init(canvas, image);
    if (!next) throw new Error('当前环境不支持 WebGL，无法进行全景浏览');
    st = next;
    bindEvents(canvas);
    if (!resizeHandler) {
      resizeHandler = () => {
        if (st) kick();
      };
      window.addEventListener('resize', resizeHandler);
    }
    render();
    st.raf = requestAnimationFrame(loop);
    if (statusHook) statusHook(HINT);
  }

  /** 拆掉 GL 对象与 rAF，不动浮层与文案 */
  function teardown() {
    const cur = st;
    st = null;
    if (!cur) return;
    cancelAnimationFrame(cur.raf);
    try {
      if (cur.tex) cur.gl.deleteTexture(cur.tex);
      cur.gl.deleteProgram(cur.program);
    } catch {
      /* 上下文可能已丢失 */
    }
  }

  /** 同步关闭：返回「是否真的关掉了」，onKey 拿它判断这次 Esc 有没有被消费 */
  function close() {
    const stage = stageRef;
    if (!stage || !stage.classList.contains('show')) return false;
    teardown();
    stage.classList.remove('show');
    if (statusHook) statusHook(HINT);
    return true;
  }

  function isOpen() {
    return !!st;
  }

  /** 视角回正（回正按钮用） */
  function reset() {
    if (!st) return false;
    st.yaw = 0;
    st.pitch = 0;
    st.fov = 75;
    kick();
    return true;
  }

  /** 彻底释放：rAF + GL 资源（指针监听留在 canvas 上，st 为空时自动空转） */
  function dispose() {
    teardown();
    stageRef = null;
    statusHook = null;
    if (resizeHandler) {
      window.removeEventListener('resize', resizeHandler);
      resizeHandler = null;
    }
  }

  ext.panoViewer = { FOV_MIN, FOV_MAX, PITCH_LIMIT, HINT, open, close, isOpen, reset, dispose };
})();
