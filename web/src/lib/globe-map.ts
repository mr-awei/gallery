/**
 * 3D 回忆地图（#11）的纯数学：
 * - 正交球面投影（地球视图）与反投影、可见半球多边形裁剪
 * - Web Mercator 瓦片坐标（街道级瓦片地图）
 * - WGS84 → GCJ-02（高德瓦片是 GCJ-02，照片 EXIF 是 WGS84，叠加前统一换算）
 * - 屏幕空间聚类（球面与平面地图共用）
 * 纯函数、无 DOM 依赖，可直接单测。
 */

export const DEG = Math.PI / 180;
export const TILE = 256;
/** Web Mercator 能表示的最大纬度 */
export const MAX_LAT = 85.05112878;

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** 解析「纬度,经度」或「纬度 经度」；无效或越界返回 null。 */
export function parseLatLon(text: string): { lat: number; lon: number } | null {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)(?:\s*)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

/** 经度归一化到 [-180, 180) */
export function normalizeLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

export interface GlobeView {
  /** 球心正对的经度 / 纬度（视图中心） */
  lon0: number;
  lat0: number;
  /** 画布中心与球半径（像素） */
  cx: number;
  cy: number;
  R: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

/** 经纬度 → 正交投影屏幕坐标（visible=false 表示在球背面） */
export function projectGlobe(lat: number, lon: number, v: GlobeView): { x: number; y: number; visible: boolean } {
  const la = lat * DEG;
  const la0 = v.lat0 * DEG;
  const dl = lon * DEG - v.lon0 * DEG;
  const cl = Math.cos(la);
  const x = cl * Math.sin(dl);
  const y = Math.cos(la0) * Math.sin(la) - Math.sin(la0) * cl * Math.cos(dl);
  const z = Math.sin(la0) * Math.sin(la) + Math.cos(la0) * cl * Math.cos(dl);
  return { x: v.cx + v.R * x, y: v.cy - v.R * y, visible: z >= 0 };
}

/** 屏幕坐标 → 经纬度（落在球外返回 null） */
export function unprojectGlobe(sx: number, sy: number, v: GlobeView): { lat: number; lon: number } | null {
  const x = (sx - v.cx) / v.R;
  const y = -(sy - v.cy) / v.R;
  const rho = Math.hypot(x, y);
  if (rho > 1) return null;
  const c = Math.asin(Math.min(1, rho));
  const la0 = v.lat0 * DEG;
  const lat = Math.asin(Math.cos(c) * Math.sin(la0) + (rho > 0 ? (y * Math.sin(c) * Math.cos(la0)) / rho : 0));
  const lonRad =
    v.lon0 * DEG +
    Math.atan2(x * Math.sin(c), rho * Math.cos(c) * Math.cos(la0) - y * Math.sin(c) * Math.sin(la0));
  return {
    lat: clamp(lat / DEG, -90, 90),
    lon: normalizeLon(lonRad / DEG),
  };
}

/** 把经纬度多边形裁到可见半球（z≥0）并投影成屏幕顶点（Sutherland–Hodgman） */
export function projectRing(ring: ReadonlyArray<readonly [number, number]>, v: GlobeView): ScreenPoint[] {
  const la0 = v.lat0 * DEG;
  const lo0 = v.lon0 * DEG;
  const sin0 = Math.sin(la0);
  const cos0 = Math.cos(la0);
  const pts: { x: number; y: number; z: number }[] = [];
  for (const [lon, lat] of ring) {
    const la = lat * DEG;
    const dl = lon * DEG - lo0;
    const cl = Math.cos(la);
    pts.push({
      x: cl * Math.sin(dl),
      y: cos0 * Math.sin(la) - sin0 * cl * Math.cos(dl),
      z: sin0 * Math.sin(la) + cos0 * cl * Math.cos(dl),
    });
  }
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ain = a.z >= 0;
    const bin = b.z >= 0;
    if (ain) out.push(a);
    if (ain !== bin) {
      const t = a.z / (a.z - b.z);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  }
  return out.map((p) => ({ x: v.cx + v.R * p.x, y: v.cy - v.R * p.y }));
}

/* ------------------------------ Web Mercator ------------------------------ */

/** 经度（GCJ-02 或 WGS84，取决于瓦片坐标系的输入）→ 世界像素 X（z 可为小数，用于连续缩放） */
export function lonToWorldX(lon: number, z: number): number {
  return ((lon + 180) / 360) * TILE * 2 ** z;
}

/** 纬度 → 世界像素 Y */
export function latToWorldY(lat: number, z: number): number {
  const s = Math.sin(clamp(lat, -MAX_LAT, MAX_LAT) * DEG);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * TILE * 2 ** z;
}

export function worldXToLon(x: number, z: number): number {
  return (x / (TILE * 2 ** z)) * 360 - 180;
}

export function worldYToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / (TILE * 2 ** z);
  return Math.atan(Math.sinh(n)) / DEG;
}

/* ------------------------------ WGS84 ↔ GCJ-02 ------------------------------ */

const A = 6378245.0;
const EE = 0.00669342162296594323;

export function outOfChina(lat: number, lon: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function tLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}

function tLon(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}

/** WGS84（EXIF GPS）→ GCJ-02（高德瓦片）；中国境外原样返回 */
export function wgs84ToGcj02(lat: number, lon: number): { lat: number; lon: number } {
  if (outOfChina(lat, lon)) return { lat, lon };
  let dLat = tLat(lon - 105, lat - 35);
  let dLon = tLon(lon - 105, lat - 35);
  const rad = lat * DEG;
  let magic = Math.sin(rad);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((A * (1 - EE)) / (magic * sqrtMagic)) * Math.PI);
  dLon = (dLon * 180) / ((A / sqrtMagic) * Math.cos(rad) * Math.PI);
  return { lat: lat + dLat, lon: lon + dLon };
}

/** GCJ-02 → WGS84（一步近似，误差 < 1m，足够地图中心换算） */
export function gcj02ToWgs84(lat: number, lon: number): { lat: number; lon: number } {
  if (outOfChina(lat, lon)) return { lat, lon };
  const g = wgs84ToGcj02(lat, lon);
  return { lat: lat * 2 - g.lat, lon: lon * 2 - g.lon };
}

/* ------------------------------ 球面 → 平面衔接 ------------------------------ */

/** 地球视图球面半径系数（与 MemoryGlobe 一致） */
export const GLOBE_BASE_R = 0.34;

/** 地球自转速度：1 分钟一圈（经度每秒 +6°，视角中心向东移动）。 */
export const GLOBE_ROTATION_DEG_PER_MS = 360 / 60000;

export function rotateLonByTime(lon: number, dtMs: number): number {
  return normalizeLon(lon + GLOBE_ROTATION_DEG_PER_MS * Math.max(0, dtMs));
}

/**
 * 地球视图放大到 gz 倍准备切街道地图时，取一个视觉尺度连续的 Mercator 级别：
 * 让屏幕水平方向覆盖的经度范围与球面视图一致，避免切换瞬间「跳一下」。
 */
export function globeToMapZ(w: number, h: number, gz: number, lat: number): number {
  const R = Math.min(w, h) * GLOBE_BASE_R * gz;
  const s = clamp(w / 2 / Math.max(1, R), 0.01, 0.999);
  const halfDeg = Math.asin(s) / DEG;
  const dLon = halfDeg / Math.max(0.25, Math.cos(clamp(lat, -80, 80) * DEG));
  const spanLon = 2 * dLon;
  const z = Math.log2((w * 360) / (TILE * Math.max(1e-6, spanLon)));
  return clamp(z, 2.6, 8);
}

/* ------------------------------ 屏幕空间聚类 ------------------------------ */

export interface Cluster<T> {
  x: number;
  y: number;
  lat: number;
  lon: number;
  count: number;
  photos: T[];
}

/** 把投影到屏幕上的点按 cell 像素网格聚成簇；投影返回 null 的点忽略 */
export function clusterPoints<T extends { lat: number; lon: number }>(
  items: readonly T[],
  project: (p: T) => ScreenPoint | null,
  cell = 44
): Cluster<T>[] {
  const buckets = new Map<string, Cluster<T> & { sx: number; sy: number }>();
  for (const it of items) {
    const sp = project(it);
    if (!sp) continue;
    // 屏幕外（留 60px 余量）不参与
    const key = `${Math.floor(sp.x / cell)},${Math.floor(sp.y / cell)}`;
    const b = buckets.get(key);
    if (b) {
      b.count++;
      b.photos.push(it);
      b.sx += sp.x;
      b.sy += sp.y;
    } else {
      buckets.set(key, { x: 0, y: 0, sx: sp.x, sy: sp.y, lat: it.lat, lon: it.lon, count: 1, photos: [it] });
    }
  }
  const out: Cluster<T>[] = [];
  for (const b of buckets.values()) {
    // 簇坐标取成员屏幕位置均值；经纬度取成员均值（用于放大时重新居中）
    let lat = 0;
    let lon = 0;
    for (const p of b.photos) {
      lat += p.lat;
      lon += p.lon;
    }
    out.push({
      x: b.sx / b.count,
      y: b.sy / b.count,
      lat: lat / b.count,
      lon: lon / b.count,
      count: b.count,
      photos: b.photos,
    });
  }
  // 大簇先画，小簇/单点压在上面
  out.sort((a, b) => b.count - a.count);
  return out;
}