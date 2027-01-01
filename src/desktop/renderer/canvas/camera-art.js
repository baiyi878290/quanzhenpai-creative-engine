/* 相机设置弹窗的矢量美术（A4 拆包自 canvas.js）
   机身 / 镜头 / 光圈叶片的等效 SVG、品牌型号到机型的回退映射，以及 cameraVectorArt 入口。
   纯字符串与纯映射，不碰 DOM 状态也不读画布数据；
   只在打开「相机设置」弹窗建滚轮时用到，因此从首屏脚本里拆出来，由 ensureExt('cameraArt') 按需注入。 */
(() => {
  const ext = window.qfCanvasExt || (window.qfCanvasExt = {});

  /* ── 滚轮矢量图：机身 / 镜头 / 光圈叶片（参照画布原图为远端素材，这里用等效矢量图） ── */
  function cameraArtSvg(inner) {
    return `<svg viewBox="0 0 64 44" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }

  const CAMERA_BODY_ART = {
    auto: () => cameraArtSvg('<rect x="8" y="16" width="48" height="20" rx="3.5" fill="rgba(255,255,255,.10)"/><path d="M24 16v-4h9l2 4"/><circle cx="30" cy="26" r="6.4"/><circle cx="30" cy="26" r="2.7"/><path d="M45 19h6"/>'),
    fullframe: () => cameraArtSvg('<path d="M5 20h54v14.5a3.5 3.5 0 0 1-3.5 3.5h-47A3.5 3.5 0 0 1 5 34.5z" fill="rgba(255,255,255,.10)"/><path d="M23 20v-5.5h18V20"/><circle cx="32" cy="28.5" r="7.4" fill="rgba(255,255,255,.16)"/><circle cx="32" cy="28.5" r="3.1"/><path d="M51 22.5h5.5v8H51"/>'),
    mediumformat: () => cameraArtSvg('<rect x="8" y="13" width="48" height="24" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="32" cy="25" r="9" fill="rgba(255,255,255,.16)"/><circle cx="32" cy="25" r="4"/><path d="M25 13V9h14v4"/><path d="M8 20h-4v10h4"/>'),
    cinema: () => cameraArtSvg('<rect x="9" y="16" width="40" height="20" rx="3" fill="rgba(255,255,255,.10)"/><path d="M14 16V11h26v5"/><path d="M14 12h26"/><circle cx="41" cy="26" r="6.5" fill="rgba(255,255,255,.16)"/><circle cx="41" cy="26" r="2.6"/><path d="M49 20h6v12h-6"/>'),
    mirrorless: () => cameraArtSvg('<path d="M7 21h50v13a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3z" fill="rgba(255,255,255,.10)"/><circle cx="34" cy="28.5" r="7.6" fill="rgba(255,255,255,.16)"/><circle cx="34" cy="28.5" r="3.2"/><path d="M11 21v-5h9v5"/><path d="M45 22h6"/>'),
    super35: () => cameraArtSvg('<rect x="10" y="17" width="38" height="18" rx="2.5" fill="rgba(255,255,255,.10)"/><path d="M15 17v-4h24v4"/><circle cx="42" cy="26" r="6" fill="rgba(255,255,255,.16)"/><circle cx="42" cy="26" r="2.4"/><path d="M48 21h6v10h-6"/>'),
    film16: () => cameraArtSvg('<rect x="14" y="20" width="34" height="13" rx="2.5" fill="rgba(255,255,255,.10)"/><circle cx="23" cy="13" r="6"/><circle cx="43" cy="13" r="5"/><circle cx="49" cy="26" r="4.5"/><path d="M14 24h-4v6h4"/>'),
    imax65: () => cameraArtSvg('<rect x="6" y="14" width="44" height="22" rx="3" fill="rgba(255,255,255,.10)"/><circle cx="20" cy="11" r="6"/><circle cx="38" cy="11" r="5"/><circle cx="44" cy="25" r="7" fill="rgba(255,255,255,.16)"/><circle cx="44" cy="25" r="3"/><path d="M50 19h7v12h-7"/>'),
    polaroid: () => cameraArtSvg('<rect x="12" y="12" width="40" height="26" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="32" cy="23" r="6.5"/><circle cx="32" cy="23" r="2.8"/><rect x="20" y="32" width="24" height="3" rx="1.5"/>'),
    ccd: () => cameraArtSvg('<rect x="8" y="16" width="48" height="18" rx="3.5" fill="rgba(255,255,255,.10)"/><circle cx="30" cy="25" r="6" fill="rgba(255,255,255,.16)"/><circle cx="30" cy="25" r="2.6"/><rect x="43" y="19" width="8" height="4" rx="1.4"/>'),
    bwfilm: () => cameraArtSvg('<path d="M7 22h50v12a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3z" fill="rgba(255,255,255,.10)"/><circle cx="30" cy="28.5" r="6.6" fill="rgba(255,255,255,.16)"/><circle cx="30" cy="28.5" r="2.8"/><circle cx="47" cy="19" r="4"/><circle cx="16" cy="19" r="3"/>'),
  };

  /** 镜头图按「筒长 + 口径 + 特殊结构」参数化，鱼眼/移轴/变形宽银幕/探针各有区分 */
  const CAMERA_LENS_ART = {
    'zoom-14-24': { len: 16, r: 12 },
    'zoom-16-35': { len: 20, r: 10.5 },
    'zoom-24-70': { len: 26, r: 9.5 },
    'zoom-70-200': { len: 32, r: 9.5, collar: true },
    'prime-35': { len: 20, r: 8.5 },
    'prime-50': { len: 22, r: 8 },
    'prime-85': { len: 26, r: 8.5 },
    'prime-135': { len: 30, r: 8.5 },
    'macro-100': { len: 28, r: 7.6, macro: true },
    'fisheye-8': { len: 15, r: 13, fisheye: true },
    'tilt-90': { len: 22, r: 8.4, tilt: true },
    'anamorphic-40': { len: 32, r: 9, square: true },
    'probe-macro': { len: 34, r: 4.2, probe: true },
  };

  function cameraLensArt(id) {
    const cfg = CAMERA_LENS_ART[id];
    if (!cfg) {
      return cameraArtSvg('<rect x="52" y="17.5" width="5" height="9" rx="1.5"/><rect x="20" y="15" width="32" height="14" rx="2.5" fill="rgba(255,255,255,.10)"/><circle cx="20" cy="22" r="8.4" fill="rgba(255,255,255,.14)"/><circle cx="20" cy="22" r="3.6"/>');
    }
    const cy = 22;
    const x = 52 - cfg.len;
    const bodyH = cfg.r * 1.6;
    let s = `<rect x="52" y="${cy - 4.5}" width="5" height="9" rx="1.5" fill="rgba(255,255,255,.10)"/>`;
    s += `<rect x="${x}" y="${cy - bodyH / 2}" width="${cfg.len}" height="${bodyH}" rx="2.5" fill="rgba(255,255,255,.10)"/>`;
    s += `<rect x="${x + cfg.len * 0.46}" y="${cy - bodyH / 2 - 1}" width="3" height="${bodyH + 2}" rx="1.2"/>`;
    s += `<circle cx="${x}" cy="${cy}" r="${cfg.r}" fill="rgba(255,255,255,.14)"/>`;
    s += `<circle cx="${x}" cy="${cy}" r="${Math.max(2.6, cfg.r * 0.46)}"/>`;
    if (cfg.fisheye) s += `<path d="M${x - cfg.r + 4} ${cy - cfg.r * 0.55}a${cfg.r} ${cfg.r} 0 0 1 ${cfg.r * 0.6} ${-cfg.r * 0.5}"/>`;
    if (cfg.macro) s += `<path d="M${x + 7} ${cy - bodyH / 2 + 1}v${bodyH - 2}"/>`;
    if (cfg.collar) s += `<rect x="${x + cfg.len - 10}" y="${cy - bodyH / 2 - 2}" width="5" height="${bodyH + 4}" rx="1.6"/>`;
    if (cfg.tilt) s += `<path d="M${x} ${cy + cfg.r}l5 7h${cfg.len + 1}"/>`;
    if (cfg.square) s += `<rect x="${x - 4}" y="${cy - cfg.r - 3}" width="8" height="${cfg.r * 2 + 6}" rx="1.6"/>`;
    if (cfg.probe) s += `<rect x="${x - 14}" y="${cy - 2.6}" width="16" height="5.2" rx="2.6"/>`;
    return cameraArtSvg(s);
  }

  /** 光圈图：6 片叶片，开孔随 f 值变化（f0.95 全开 → f22 极小孔） */
  const CAMERA_APERTURE_HOLE = {
    '': 11,
    '0.95': 13.4,
    '1.0': 13,
    '1.2': 12.2,
    '1.4': 11.4,
    '1.8': 10.4,
    '2': 9.8,
    '2.8': 8.6,
    '3.5': 7.8,
    '4': 7.2,
    '5.6': 6.2,
    '6.3': 5.6,
    '8': 4.8,
    '11': 3.9,
    '16': 3,
    '22': 2.2,
  };

  function cameraApertureArt(id) {
    const hole = CAMERA_APERTURE_HOLE[id] == null ? 8 : CAMERA_APERTURE_HOLE[id];
    const r = 15;
    const cx = 32;
    const cy = 22;
    const point = (angle, radius) => [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius];
    let d = '';
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i - Math.PI / 2;
      const inner = point(a, hole);
      const outer = point(a, r);
      const next = point(a + Math.PI / 3, hole);
      d += `${i ? 'L' : 'M'}${inner[0].toFixed(1)} ${inner[1].toFixed(1)}L${outer[0].toFixed(1)} ${outer[1].toFixed(1)}L${next[0].toFixed(1)} ${next[1].toFixed(1)}`;
    }
    return cameraArtSvg(`<circle cx="${cx}" cy="${cy}" r="${r}"/><path d="${d}Z" fill="rgba(255,255,255,.14)"/>`);
  }

  /** 品牌型号找不到实拍图时，按机型归类的矢量回退 */
  const CAMERA_ART_FALLBACK = {
    'arri-alexa-35': 'cinema',
    'arri-alexa-mini-lf': 'cinema',
    'sony-venice-2': 'cinema',
    'sony-fx9': 'cinema',
    'sony-fx3': 'cinema',
    'red-v-raptor': 'cinema',
    'red-komodo-x': 'cinema',
    'bmd-ursa-12k': 'cinema',
    'bmd-pocket-6k': 'cinema',
    'canon-eos-c400': 'cinema',
    'canon-eos-c70': 'cinema',
    'panasonic-varicam': 'cinema',
    'kodak-16mm': 'film16',
    'imax-65': 'imax65',
  };

  const CAMERA_LENS_ART_FALLBACK = {
    'arri-signature-47': 'prime-50',
    'arri-ultra-24': 'prime-35',
    'cooke-s4-50': 'prime-50',
    'cooke-s5-32': 'prime-35',
    'zeiss-supreme-35': 'prime-35',
    'zeiss-cp3-50': 'prime-50',
    'angenieux-24-290': 'zoom-70-200',
    'angenieux-15-40': 'zoom-16-35',
    'sony-cinealta-50': 'prime-50',
    'canon-cne-50': 'prime-50',
    'sigma-cine-35': 'prime-35',
    'dzofilm-vespid-25': 'prime-35',
    'tokina-vista-50': 'prime-50',
    'panavision-anamorphic': 'anamorphic-40',
    'laowa-24-probe': 'probe-macro',
    'laowa-8-fisheye': 'fisheye-8',
  };

  function cameraVectorArt(groupKey, option) {
    if (groupKey === 'body') {
      const id = CAMERA_ART_FALLBACK[option.id] || option.id;
      return (CAMERA_BODY_ART[id] || CAMERA_BODY_ART.auto)();
    }
    if (groupKey === 'lens') return cameraLensArt(CAMERA_LENS_ART_FALLBACK[option.id] || option.id);
    return cameraApertureArt(option.id);
  }
  ext.cameraArt = { cameraVectorArt };
})();
