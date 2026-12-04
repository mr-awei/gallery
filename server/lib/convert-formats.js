// @ts-check
// 格式转换的目标格式目录：能力表（是否逐像素无损 / 是否支持透明 / 最高位深 / 尺寸限制）
// 与 ImageMagick 编码参数。前端只拿展示字段，后端只按白名单 key 取参数 —— 两边不会漂移。

/**
 * group：
 * - lossless：逐像素无损（参数都走无损编码）
 * - limited：格式本身有硬限制（灰度 / 1 位 / 256 色 / 图标尺寸）
 * - lossy：有损压缩
 */
export const CONVERT_FORMATS = [
  { key: 'png', label: 'PNG', ext: 'png', mime: 'image/png', group: 'lossless', alpha: true, maxDepth: 16, popular: true, note: '通用无损，体积适中' },
  { key: 'tiff', label: 'TIFF', ext: 'tif', mime: 'image/tiff', group: 'lossless', alpha: true, maxDepth: 16, popular: true, note: '出版/印刷常用，可无损压缩或完全不压缩' },
  { key: 'webp', label: 'WebP', ext: 'webp', mime: 'image/webp', group: 'lossless', alpha: true, maxDepth: 8, popular: true, note: '无损模式，网页常用' },
  { key: 'jxl', label: 'JPEG XL', ext: 'jxl', mime: 'image/jxl', group: 'lossless', alpha: true, maxDepth: 16, popular: true, note: '新一代无损格式' },
  { key: 'bmp', label: 'BMP', ext: 'bmp', mime: 'image/bmp', group: 'lossless', alpha: false, maxDepth: 8, popular: true, note: '无压缩位图，体积通常是 PNG 的 5~10 倍' },
  { key: 'tga', label: 'TGA', ext: 'tga', mime: 'image/x-tga', group: 'lossless', alpha: true, maxDepth: 8, popular: true, note: '游戏贴图常用' },
  { key: 'jp2', label: 'JPEG 2000', ext: 'jp2', mime: 'image/jp2', group: 'lossless', alpha: true, maxDepth: 16, note: '档案 / 医疗影像常用' },
  { key: 'ppm', label: 'PPM', ext: 'ppm', mime: 'image/x-portable-pixmap', group: 'lossless', alpha: false, maxDepth: 16, note: '无压缩，程序处理常用' },
  { key: 'pnm', label: 'PNM', ext: 'pnm', mime: 'image/x-portable-anymap', group: 'lossless', alpha: false, maxDepth: 16, note: 'PNM 通用扩展名' },
  { key: 'pam', label: 'PAM', ext: 'pam', mime: 'image/x-portable-arbitrarymap', group: 'lossless', alpha: true, maxDepth: 16, note: 'PNM 家族，支持透明' },
  { key: 'qoi', label: 'QOI', ext: 'qoi', mime: 'image/qoi', group: 'lossless', alpha: true, maxDepth: 8, note: '极快的无损格式' },
  { key: 'pcx', label: 'PCX', ext: 'pcx', mime: 'image/x-pcx', group: 'lossless', alpha: false, maxDepth: 8, note: '老式无损位图' },
  { key: 'sgi', label: 'SGI', ext: 'sgi', mime: 'image/x-sgi', group: 'lossless', alpha: true, maxDepth: 8, note: 'Silicon Graphics 无损' },
  { key: 'sun', label: 'SUN', ext: 'sun', mime: 'image/x-sun-raster', group: 'lossless', alpha: false, maxDepth: 8, note: 'Sun Raster 无损' },
  { key: 'viff', label: 'VIFF', ext: 'viff', mime: 'image/x-viff', group: 'lossless', alpha: false, maxDepth: 8, note: 'Khoros 可视化格式' },
  { key: 'dpx', label: 'DPX', ext: 'dpx', mime: 'image/x-dpx', group: 'lossless', alpha: true, maxDepth: 16, note: '影视后期序列帧' },
  { key: 'dds', label: 'DDS', ext: 'dds', mime: 'image/vnd-ms.dds', group: 'lossless', alpha: true, maxDepth: 8, note: '游戏纹理' },
  { key: 'psd', label: 'PSD', ext: 'psd', mime: 'image/vnd.adobe.photoshop', group: 'lossless', alpha: true, maxDepth: 16, note: '单图层 PSD，可继续编辑' },

  /* --------------------- 近似无损 / 受限 / 有损：必须用户确认后才转换 --------------------- */
  // 实测这个 libheif 版本的「无损」仍有 ±1 色彩取整，不能宣称逐像素无损
  { key: 'avif', label: 'AVIF', ext: 'avif', mime: 'image/avif', group: 'near', limitation: 'approx', alpha: true, maxDepth: 8, popular: true, note: '高压缩；无损模式仍有 ±1 取整，严格无损请选 PNG/TIFF/JXL/JP2' },
  // EXR 走半精度浮点与线性色彩空间，8 位源回读可能有极小的取整误差
  { key: 'exr', label: 'OpenEXR', ext: 'exr', mime: 'image/x-exr', group: 'near', limitation: 'float', alpha: true, maxDepth: 16, note: '16 位浮点 HDR，适合后期合成；回读可能有极小取整误差' },
  { key: 'hdr', label: 'HDR', ext: 'hdr', mime: 'image/vnd.radiance', group: 'limited', limitation: 'precision', alpha: false, maxDepth: 8, note: 'Radiance RGBE 量化，高光与暗部会被压缩' },
  { key: 'pgm', label: 'PGM', ext: 'pgm', mime: 'image/x-portable-graymap', group: 'limited', limitation: 'grayscale', alpha: false, maxDepth: 8, note: '灰度格式，彩色会丢失' },
  { key: 'pbm', label: 'PBM', ext: 'pbm', mime: 'image/x-portable-bitmap', group: 'limited', limitation: 'bit1', alpha: false, maxDepth: 1, note: '黑白 1 位，彩色与灰阶都会丢失' },
  { key: 'ico', label: 'ICO', ext: 'ico', mime: 'image/x-icon', group: 'limited', limitation: 'max256', alpha: true, maxDepth: 8, maxSide: 256, note: '图标格式，最大 256×256' },
  { key: 'gif', label: 'GIF', ext: 'gif', mime: 'image/gif', group: 'limited', limitation: 'palette256', alpha: true, maxDepth: 8, note: '最多 256 色' },
  { key: 'jpeg', label: 'JPEG', ext: 'jpg', mime: 'image/jpeg', group: 'lossy', limitation: 'lossy', alpha: false, maxDepth: 8, note: '有损压缩，不适合无损归档' },
];

const BY_KEY = new Map(CONVERT_FORMATS.map((f) => [f.key, f]));

/** 扩展名 → 目录 key（同一格式的多种写法收敛成一个） */
const EXT_ALIAS = {
  jpg: 'jpeg',
  jpe: 'jpeg',
  jfif: 'jpeg',
  tif: 'tiff',
  heic: 'heic',
  heif: 'heic',
  pnm: 'pnm',
  pfm: 'pnm',
  ppm: 'ppm',
  pgm: 'pgm',
  pbm: 'pbm',
  pam: 'pam',
  exr: 'exr',
  hdr: 'hdr',
  pic: 'pcx',
  rgb: 'sgi',
  rgba: 'sgi',
  rs: 'sun',
  ras: 'sun',
  fit: 'fits',
  fts: 'fits',
  j2k: 'jp2',
  j2c: 'jp2',
};

/** 源图的实际格式 key（mime 优先，其次扩展名） */
export function normalizeSourceKey(row) {
  const mime = String(row?.mime || '').toLowerCase();
  if (mime.startsWith('image/')) {
    const sub = mime.slice(6);
    if (sub === 'x-tga') return 'tga';
    if (sub === 'x-icon' || sub === 'vnd.microsoft.icon') return 'ico';
    if (sub === 'vnd.adobe.photoshop') return 'psd';
    if (sub === 'x-exr') return 'exr';
    if (sub === 'vnd-ms.dds') return 'dds';
    if (sub === 'x-pcx') return 'pcx';
    if (sub === 'x-sgi') return 'sgi';
    if (sub === 'x-sun-raster') return 'sun';
    if (sub === 'x-viff') return 'viff';
    if (sub === 'x-dpx') return 'dpx';
    if (sub === 'x-portable-pixmap') return 'ppm';
    if (sub === 'x-portable-graymap') return 'pgm';
    if (sub === 'x-portable-bitmap') return 'pbm';
    if (sub === 'x-portable-anymap') return 'pnm';
    if (sub === 'x-portable-arbitrarymap') return 'pam';
    if (sub === 'x-portable-floatmap') return 'pnm';
    if (sub === 'vnd.radiance') return 'hdr';
    if (sub === 'jpeg' || sub === 'jpg') return 'jpeg';
    if (sub === 'tiff' || sub === 'tif') return 'tiff';
    return EXT_ALIAS[sub] || sub;
  }
  const ext = String(row?.abs_path || '').toLowerCase().replace(/^.*\./, '');
  return EXT_ALIAS[ext] || ext;
}

export function extOfKey(key) {
  return BY_KEY.get(key)?.ext || key;
}

/** ImageMagick 的 `%m` 名字 → 库内统一 key（PNM 家族按真实容器区分） */
export function normalizeMagickFormat(raw) {
  const k = String(raw || '').toLowerCase();
  const map = {
    jpg: 'jpeg',
    jpe: 'jpeg',
    tif: 'tiff',
    pnm: 'pnm',
    ppm: 'ppm',
    pgm: 'pgm',
    pbm: 'pbm',
    pam: 'pam',
    icon: 'ico',
    j2k: 'jp2',
    ico: 'ico',
  };
  return map[k] || k;
}

export function getFormat(key) {
  return BY_KEY.get(String(key || '').toLowerCase()) || null;
}

/**
 * 源图属性里有哪些「换这个格式就会变样」的地方。
 * 前端据此弹出确认框；没有确认就不能开始转换（不静默降级）。
 */
export function formatWarnings(info, target) {
  const out = [];
  if (!info || info.error) return out;
  if ((info.frames || 1) > 1) {
    out.push({ code: 'animation', message: `${info.frames} 帧动图：只转换第一帧，其余帧不会保留` });
  }
  if (info.hasAlpha && !target.alpha) {
    out.push({ code: 'alpha', message: '含透明通道：目标格式不支持透明，透明区域会填成背景色' });
  }
  if (target.maxDepth && Number(info.depth) > target.maxDepth) {
    out.push({ code: 'depth', message: `源图 ${info.depth} 位/通道，目标最高 ${target.maxDepth} 位，精度会下降` });
  }
  if (target.maxSide && Math.max(Number(info.width) || 0, Number(info.height) || 0) > target.maxSide) {
    out.push({ code: 'resize', message: `会缩放到 ${target.maxSide}×${target.maxSide} 以内` });
  }
  if (target.limitation) {
    out.push({ code: 'limited', limitation: target.limitation, message: target.note });
  }
  return out;
}

/**
 * 生成 ImageMagick 编码参数（放在输出文件之前）。
 * @param {any} target
 * @param {{info?:any, noCompression?:boolean, background?:string}} [opts]
 */
export function buildEncodeArgs(target, { info = null, noCompression = false, background = '#ffffff' } = {}) {
  const args = [];
  // CMYK / Lab 源：不转 sRGB 会明显偏暗偏色
  const cs = String(info?.colorspace || '');
  if (/cmyk|lab|ycbcr|ycc/i.test(cs)) args.push('-colorspace', 'sRGB');

  // 目标不支持透明：按用户选的背景色压平（默认白）
  if (!target.alpha) {
    args.push('-background', background, '-alpha', 'remove', '-alpha', 'off');
  }

  // 源位深高于目标能力时，输出按目标上限走；低的不主动提升（无损不涉及精度）
  const depth = Math.min(Number(info?.depth) || 8, target.maxDepth || 8);

  switch (target.key) {
    case 'png':
      if (depth > 8) args.push('-depth', String(depth));
      args.push('-define', `png:compression-level=${noCompression ? 0 : 9}`);
      break;
    case 'tiff':
      if (depth > 8) args.push('-depth', String(depth));
      args.push('-compress', noCompression ? 'none' : 'zip');
      break;
    case 'webp':
      // libwebp 无损：像素完全可逆，体积仍然会压缩（这是无损压缩，不是有损）
      args.push('-define', 'webp:lossless=true', '-quality', '100');
      break;
    case 'avif':
      // 4:4:4 是 AVIF 接近无损的前提；这个 libheif 版本仍会有 ±1 取整，所以归到「近似无损」
      args.push('-quality', '100', '-define', 'heic:lossless=true', '-define', 'heic:chroma=444');
      break;
    case 'jxl':
      args.push('-quality', '100', '-define', 'jxl:lossless=true');
      break;
    case 'jp2':
      // JPEG 2000 只有 quality=0 才是数学无损
      args.push('-quality', '0');
      break;
    case 'bmp':
      args.push('-compress', 'none');
      break;
    case 'tga':
      if (noCompression) args.push('-compress', 'none');
      break;
    case 'dds':
      args.push('-compress', 'none');
      break;
    case 'psd':
      args.push('-compress', noCompression ? 'none' : 'rle');
      break;
    case 'exr':
      args.push('-compress', 'zip');
      break;
    case 'pgm':
      args.push('-colorspace', 'Gray');
      break;
    case 'pbm':
      args.push('-monochrome');
      break;
    case 'gif':
      args.push('-colors', '256');
      break;
    case 'ico':
      args.push('-resize', '256x256>');
      break;
    case 'jpeg':
      args.push('-quality', '95', '-sampling-factor', '4:4:4');
      break;
    default:
      break;
  }
  return args;
}
