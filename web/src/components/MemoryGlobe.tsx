/**
 * 3D 回忆地图（#11）：类「高德白底年底回忆」的年度照片地图，全屏浮层。
 * - 地球视图（Canvas 2D 正交球面投影，无 WebGL / 无第三方依赖）：白底陆地 + 浅蓝海洋 + 经纬网 + 照片点位聚类；
 *   拖动旋转、滚轮拉近，滚轮放大到底自动进入街道地图，双击地球上任意点直接落到街道级。
 * - 街道地图：Esri 全球卫星/路网瓦片（WGS84，全球均有数据），
 *   连续缩放 2.6×（≈ 世界）到 19×（街道/门牌级），拖动平移、滚轮以光标为锚点缩放、双击放大；
 *   瓦片加载失败（离线）自动退化为经纬网格 + 照片点位，不白屏。
 * - 点位聚类：屏幕空间网格聚类（大簇白底橙圈数字，单张显示圆形缩略图），点簇放大、点单张出卡片（可跳图库看这一带）。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import i18n from '../i18n';
import { useEscClose } from '../lib/useEscClose';
import { useSatelliteGlobe } from './SatelliteGlobe';
import { LANDMASSES } from '../lib/landmass';
import {
  clamp,
  clusterPoints,
  globeToMapZ,
  GLOBE_BASE_R,
  latToWorldY,
  lonToWorldX,
  MAX_LAT,
  normalizeLon,
  parseLatLon,
  projectGlobe,
  projectRing,
  rotateLonByTime,
  unprojectGlobe,
  worldXToLon,
  worldYToLat,
  type Cluster,
  type GlobeView,
} from '../lib/globe-map';

interface PhotoPoint {
  id: number;
  title: string;
  lat: number;
  lon: number;
  takenAt: string;
}
type Mode = 'globe' | 'map';
type MapLayer = 'sat' | 'road';
interface ViewState {
  mode: Mode;
  /** 视图中心（WGS84） */
  lon: number;
  lat: number;
  /** 地球视图缩放（1 = 整球完整显示） */
  gz: number;
  /** 街道地图缩放（Web Mercator 级别） */
  mz: number;
  layer: MapLayer;
}
interface Hit {
  x: number;
  y: number;
  r: number;
  cluster: Cluster<PhotoPoint>;
}
interface PopupState {
  photos: PhotoPoint[];
  x: number;
  y: number;
}
interface SearchPin {
  lat: number;
  lon: number;
  label: string;
}
interface RegionParts {
  country?: string;
  state?: string;
  city?: string;
  county?: string;
  district?: string;
  locality?: string;
  suburb?: string;
  street?: string;
  name?: string;
}

function pickRegionLabel(p: RegionParts, z: number, lat: number, lon: number): string {
  const country = p.country || '';
  const state = p.state || '';
  const city = p.city || p.county || '';
  const district = p.district || '';
  const locality = p.locality || p.suburb || '';
  const street = p.street || '';
  const name = p.name || '';
  let chosen: string[];
  if (z < 5.5) chosen = [country];
  else if (z < 7.5) chosen = [country, state];
  else if (z < 10) chosen = [country, state, city];
  else if (z < 12.5) chosen = [state, city, district];
  else if (z < 15) chosen = [city, district, locality || street];
  else chosen = [city, district, street || locality, name];
  const uniq = [...new Set(chosen.filter(Boolean))];
  if (uniq.length) return uniq.join(' · ');
  const all = [...new Set([country, state, city, district, locality, street, name].filter(Boolean))];
  return all.length ? all.join(' · ') : `${lat.toFixed(3)}°, ${lon.toFixed(3)}°`;
}
interface PaintEnv {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  hits: Hit[];
  textured: boolean;
  searchPin?: SearchPin | null;
  getTile: (z: number, x: number, y: number, layer: MapLayer) => HTMLImageElement | null;
  getThumb: (id: number) => HTMLImageElement | null;
}

const MAP_MIN_Z = 2.6;
const MAP_MAX_Z = 19;
const GLOBE_MAX_GZ = 8;

const tileUrl = (x: number, y: number, z: number, layer: MapLayer) =>
  layer === 'sat'
    ? `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`
    : `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`;

const GLOBE_VIEW_KEY = 'tuku.globe.view.v1';

function localDayKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 每天首次打开从中国中心开始；同一天内再次打开恢复上次位置。 */
function loadDailyGlobeStart(): { lon: number; lat: number; gz: number } {
  const today = localDayKey();
  try {
    const raw = localStorage.getItem(GLOBE_VIEW_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as { day?: string; lon?: number; lat?: number; gz?: number };
      if (
        saved?.day === today &&
        Number.isFinite(saved.lon) &&
        Number.isFinite(saved.lat) &&
        Number.isFinite(saved.gz)
      ) {
        return {
          lon: normalizeLon(Number(saved.lon)),
          lat: clamp(Number(saved.lat), -78, 78),
          gz: clamp(Number(saved.gz), 1, GLOBE_MAX_GZ),
        };
      }
    }
    localStorage.setItem(GLOBE_VIEW_KEY, JSON.stringify({ day: today, lon: 105, lat: 25, gz: 1 }));
  } catch {
    /* 隐私模式/存储不可用时退回默认中国中心 */
  }
  return { lon: 105, lat: 25, gz: 1 };
}

/* --------------------------------- 地球视图绘制 --------------------------------- */

function paintGlobe(env: PaintEnv, v: ViewState, pts: PhotoPoint[]): void {
  const { ctx, w, h, hits } = env;
  hits.length = 0;
  const R = Math.min(w, h) * GLOBE_BASE_R * v.gz;
  const cx = w / 2;
  const cy = h / 2;
  const gv: GlobeView = { lon0: v.lon, lat0: v.lat, cx, cy, R };
  if (!env.textured) {
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#071827');
    bg.addColorStop(1, '#020911');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // 球体投影阴影 + 海洋
    ctx.save();
  ctx.shadowColor = 'rgba(30, 60, 100, 0.28)';
  ctx.shadowBlur = Math.min(70, 16 + R * 0.08);
  ctx.shadowOffsetY = Math.min(26, 5 + R * 0.03);
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = '#0b5678';
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.clip();

  // 经纬网
  const strokeLine = (pts2: { x: number; y: number; visible: boolean }[]) => {
    ctx.beginPath();
    let pen = false;
    for (const p of pts2) {
      if (!p.visible) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(p.x, p.y);
      else {
        ctx.moveTo(p.x, p.y);
        pen = true;
      }
    }
    ctx.stroke();
  };
  ctx.strokeStyle = 'rgba(90, 120, 160, 0.16)';
  ctx.lineWidth = 1;
  for (let lon = -180; lon < 180; lon += 30) {
    const arr = [];
    for (let lat = -80; lat <= 80; lat += 5) arr.push(projectGlobe(lat, lon, gv));
    strokeLine(arr);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const arr = [];
    for (let lon = -180; lon <= 180; lon += 4) arr.push(projectGlobe(lat, lon, gv));
    strokeLine(arr);
  }

  // 陆地（白底 + 淡灰蓝描边）
  for (const ring of LANDMASSES) {
    const p = projectRing(ring, gv);
    if (p.length < 3) continue;
    ctx.beginPath();
    ctx.moveTo(p[0].x, p[0].y);
    for (let i = 1; i < p.length; i++) ctx.lineTo(p[i].x, p[i].y);
    ctx.closePath();
    ctx.fillStyle = '#3f7868';
    ctx.fill();
    ctx.strokeStyle = 'rgba(173, 221, 188, 0.62)';
    ctx.lineWidth = Math.max(0.6, Math.min(1.6, R / 260));
    ctx.stroke();
  }

  // 球面立体感：左上高光 + 边缘内阴影
  const edge = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.35, R * 0.08, cx, cy, R);
  edge.addColorStop(0, 'rgba(255, 255, 255, 0.5)');
  edge.addColorStop(0.55, 'rgba(255, 255, 255, 0)');
  edge.addColorStop(1, 'rgba(30, 70, 120, 0.22)');
  ctx.fillStyle = edge;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = 'rgba(130, 207, 224, 0.72)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.stroke();
  }

  // 照片点位（可见半球 + 屏幕内；屏幕空间聚类）
  const clusters = clusterPoints(
    pts,
    (p) => {
      const pr = projectGlobe(p.lat, p.lon, gv);
      if (!pr.visible) return null;
      if (pr.x < -40 || pr.x > w + 40 || pr.y < -40 || pr.y > h + 40) return null;
      return { x: pr.x, y: pr.y };
    },
    34
  );
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const c of clusters) {
    if (c.count === 1) {
      const r = Math.max(4.5, Math.min(13, R / 46));
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ff6a3d';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      hits.push({ x: c.x, y: c.y, r: r + 6, cluster: c });
    } else {
      const r = 9 + Math.min(11, Math.sqrt(c.count) * 2.2);
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ff6a3d';
      ctx.stroke();
      ctx.fillStyle = '#e64a19';
      ctx.font = `600 ${c.count > 999 ? 10 : 11}px system-ui, sans-serif`;
      ctx.fillText(c.count > 999 ? '999+' : String(c.count), c.x, c.y + 0.5);
      hits.push({ x: c.x, y: c.y, r: r + 4, cluster: c });
    }
  }
}

/* --------------------------------- 街道地图绘制 --------------------------------- */

function paintMap(env: PaintEnv, v: ViewState, pts: PhotoPoint[]): void {
  const { ctx, w, h, hits } = env;
  hits.length = 0;
  const z = v.mz;
  // Esri 全球瓦片为 WGS84，中心点直接求世界像素
  const wx = lonToWorldX(v.lon, z);
  const wy = latToWorldY(v.lat, z);
  const halfW = w / 2;
  const halfH = h / 2;

  ctx.fillStyle = '#f2f4f7';
  ctx.fillRect(0, 0, w, h);

  // 瓦片（z 取整级瓦片，按 2^(z-zInt) 缩放贴图）
  const zInt = Math.round(z);
  const scale = 2 ** (z - zInt);
  const cxPx = wx * 2 ** (zInt - z);
  const cyPx = wy * 2 ** (zInt - z);
  const ts = 256 * scale;
  const n = 2 ** zInt;
  const tx0 = Math.floor((cxPx - halfW / scale) / 256);
  const tx1 = Math.floor((cxPx + halfW / scale) / 256);
  const ty0 = Math.max(0, Math.floor((cyPx - halfH / scale) / 256));
  const ty1 = Math.min(n - 1, Math.floor((cyPx + halfH / scale) / 256));
  let drawn = 0;
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const img = env.getTile(zInt, ((tx % n) + n) % n, ty, v.layer);
      const sx = halfW + (tx * 256 - cxPx) * scale;
      const sy = halfH + (ty * 256 - cyPx) * scale;
      if (img) {
        ctx.drawImage(img, sx, sy, ts + 0.6, ts + 0.6);
        drawn++;
      } else {
        ctx.fillStyle = '#eef2f6';
        ctx.fillRect(sx, sy, ts + 0.6, ts + 0.6);
      }
    }
  }

  // 离线兜底：一张瓦片都没画出来时，画经纬网当底图，至少知道大概方位
  if (drawn === 0) {
    const stepDeg = z > 12 ? 0.005 : z > 10 ? 0.02 : z > 8 ? 0.1 : z > 5 ? 0.5 : z > 3.5 ? 2 : 10;
    const lonL = worldXToLon(wx - halfW, z);
    const lonR = worldXToLon(wx + halfW, z);
    const latB = worldYToLat(wy + halfH, z);
    const latT = worldYToLat(wy - halfH, z);
    ctx.strokeStyle = 'rgba(110, 140, 175, 0.22)';
    ctx.lineWidth = 1;
    if ((lonR - lonL) / stepDeg < 200) {
      for (let lo = Math.ceil(lonL / stepDeg) * stepDeg; lo <= lonR; lo += stepDeg) {
        const sx = halfW + (lonToWorldX(lo, z) - wx);
        ctx.beginPath();
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, h);
        ctx.stroke();
      }
    }
    if ((latT - latB) / stepDeg < 200) {
      for (let la = Math.ceil(latB / stepDeg) * stepDeg; la <= latT; la += stepDeg) {
        const sy = halfH + (latToWorldY(la, z) - wy);
        ctx.beginPath();
        ctx.moveTo(0, sy);
        ctx.lineTo(w, sy);
        ctx.stroke();
      }
    }
  }

  // 照片点位聚类
  const clusters = clusterPoints(
    pts,
    (p) => {
      const sx = halfW + (lonToWorldX(p.lon, z) - wx);
      const sy = halfH + (latToWorldY(p.lat, z) - wy);
      if (sx < -40 || sx > w + 40 || sy < -40 || sy > h + 40) return null;
      return { x: sx, y: sy };
    },
    46
  );
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const c of clusters) {
    if (c.count === 1) {
      const r = 17;
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ff6a3d';
      ctx.fill();
      ctx.restore();
      const img = env.getThumb(c.photos[0].id);
      if (img) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, c.x - r, c.y - r, r * 2, r * 2);
        ctx.restore();
      }
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      hits.push({ x: c.x, y: c.y, r: r + 4, cluster: c });
    } else {
      const r = 14 + Math.min(16, Math.sqrt(c.count) * 2.4);
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.25)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#ff6a3d';
      ctx.stroke();
      ctx.fillStyle = '#e64a19';
      ctx.font = `700 ${r > 20 ? 13 : 12}px system-ui, sans-serif`;
      ctx.fillText(c.count > 999 ? '999+' : String(c.count), c.x, c.y + 0.5);
      hits.push({ x: c.x, y: c.y, r: r + 4, cluster: c });
    }
  }

  // 搜索命中点：高对比大头针 + 底部落点环 + 标签气泡（始终画在照片点位之上）
  const pin = env.searchPin;
  if (pin) {
    const sx = halfW + (lonToWorldX(pin.lon, z) - wx);
    const sy = halfH + (latToWorldY(pin.lat, z) - wy);
    if (sx > -80 && sx < w + 80 && sy > -80 && sy < h + 80) {
      const drawRoundRect = (x: number, y: number, rw: number, rh: number, rr: number) => {
        ctx.beginPath();
        ctx.moveTo(x + rr, y);
        ctx.arcTo(x + rw, y, x + rw, y + rh, rr);
        ctx.arcTo(x + rw, y + rh, x, y + rh, rr);
        ctx.arcTo(x, y + rh, x, y, rr);
        ctx.arcTo(x, y, x + rw, y, rr);
        ctx.closePath();
      };

      // 落点环
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 22, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 45, 119, 0.22)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, 13, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ff2d77';
      ctx.fill();
      ctx.restore();

      // 大头针：圆头 + 朝下落点尖端
      const headY = sy - 34;
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
      ctx.beginPath();
      ctx.arc(sx, headY, 15, Math.PI * 0.86, Math.PI * 0.14, false);
      ctx.lineTo(sx, sy - 8);
      ctx.closePath();
      ctx.fillStyle = '#ff2d77';
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.arc(sx, headY, 15, Math.PI * 0.86, Math.PI * 0.14, false);
      ctx.lineTo(sx, sy - 8);
      ctx.closePath();
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, headY, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // 标签气泡：深色底 + 亮描边 + 白色粗体，避免在卫星/路网底图上糊成一片
      ctx.font = '700 14px system-ui, -apple-system, "Segoe UI", sans-serif';
      const maxLabelW = Math.max(80, Math.min(380, w - 48));
      let label = pin.label;
      if (ctx.measureText(label).width > maxLabelW) {
        while (label.length > 4 && ctx.measureText(`${label}…`).width > maxLabelW) label = label.slice(0, -1);
        label = `${label}…`;
      }
      const tw = ctx.measureText(label).width;
      const bw = tw + 26;
      const bh = 32;
      const bx = clamp(sx - bw / 2, 10, Math.max(10, w - bw - 10));
      const by = Math.max(12, headY - 22 - bh);
      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.4)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      drawRoundRect(bx, by, bw, bh, 8);
      ctx.fillStyle = 'rgba(8, 18, 32, 0.95)';
      ctx.fill();
      ctx.restore();
      drawRoundRect(bx, by, bw, bh, 8);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ff6b9a';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + bw / 2, by + bh / 2 + 0.5);
    }
  }

  // 比例尺：右下角，随纬度与缩放实时换算成易读的 1/2/5 进位距离
  {
    const mpp =
      (156543.03392 * Math.max(0.05, Math.cos((clamp(v.lat, -85, 85) * Math.PI) / 180))) / 2 ** z;
    const target = mpp * 110;
    const base = 10 ** Math.floor(Math.log10(Math.max(target, 1e-6)));
    const nice = [1, 2, 5, 10].map((k) => k * base).filter((m) => m <= target);
    const meters = nice.length ? nice[nice.length - 1] : base;
    const barPx = Math.max(20, meters / mpp);
    const distText = meters >= 1000 ? `${Math.round(meters / 1000)} km` : `${Math.round(meters)} m`;
    ctx.font = '700 12px system-ui, -apple-system, "Segoe UI", sans-serif';
    const tw = ctx.measureText(distText).width;
    const boxW = Math.max(barPx, tw) + 26;
    const boxH = 40;
    const bx = w - boxW - 16;
    const by = h - 54;
    const rr = 8;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.moveTo(bx + rr, by);
    ctx.arcTo(bx + boxW, by, bx + boxW, by + boxH, rr);
    ctx.arcTo(bx + boxW, by + boxH, bx, by + boxH, rr);
    ctx.arcTo(bx, by + boxH, bx, by, rr);
    ctx.arcTo(bx, by, bx + boxW, by, rr);
    ctx.closePath();
    ctx.fillStyle = 'rgba(6, 17, 30, 0.86)';
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(bx + rr, by);
    ctx.arcTo(bx + boxW, by, bx + boxW, by + boxH, rr);
    ctx.arcTo(bx + boxW, by + boxH, bx, by + boxH, rr);
    ctx.arcTo(bx, by + boxH, bx, by, rr);
    ctx.arcTo(bx, by, bx + boxW, by, rr);
    ctx.closePath();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(distText, bx + boxW / 2, by + 12);
    const lineY = by + 28;
    const x0 = bx + (boxW - barPx) / 2;
    const x1 = x0 + barPx;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x0, lineY);
    ctx.lineTo(x1, lineY);
    ctx.moveTo(x0, lineY - 5);
    ctx.lineTo(x0, lineY + 5);
    ctx.moveTo(x1, lineY - 5);
    ctx.lineTo(x1, lineY + 5);
    ctx.stroke();
  }
}

/* ------------------------------------ 组件 ------------------------------------ */

export default function MemoryGlobe({
  onClose,
  onOpenPlace,
  embedded = false,
  initialMode = 'globe',
  reloadKey = 0,
  onDropPhoto,
}: {
  onClose?: () => void;
  onOpenPlace: (bbox: string, label: string) => void;
  embedded?: boolean;
  initialMode?: Mode;
  reloadKey?: number;
  onDropPhoto?: (id: number, lat: number, lon: number) => void | Promise<void>;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const globeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [years, setYears] = useState<{ year: string; n: number }[]>([]);
  const [year, setYear] = useState('');
  const [mode, setMode] = useState<Mode>(initialMode);
  const [layer, setLayer] = useState<MapLayer>('sat');
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState('');
  const [popup, setPopup] = useState<PopupState | null>(null);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchNote, setSearchNote] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [regionText, setRegionText] = useState('');
  const searchPinRef = useRef<SearchPin | null>(null);
  const regionKeyRef = useRef('');
  const regionTimerRef = useRef<number | null>(null);
  const regionSeqRef = useRef(0);

  const dailyStartRef = useRef<{ lon: number; lat: number; gz: number } | null>(null);
  if (!dailyStartRef.current) {
    dailyStartRef.current = !embedded && initialMode === 'globe' ? loadDailyGlobeStart() : { lon: 105, lat: initialMode === 'map' ? 34 : 25, gz: 1 };
  }
  const viewRef = useRef<ViewState>({
    mode: initialMode,
    lon: dailyStartRef.current.lon,
    lat: dailyStartRef.current.lat,
    gz: dailyStartRef.current.gz,
    mz: 4.2,
    layer: 'sat',
  });
  const ptsRef = useRef<PhotoPoint[]>([]);
  const hitsRef = useRef<Hit[]>([]);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const dirtyRef = useRef(true);
  const popupRef = useRef<PopupState | null>(null);
  const tileRef = useRef<Map<string, HTMLImageElement | null>>(new Map());
  const thumbRef = useRef<Map<number, HTMLImageElement | null>>(new Map());
  const failRef = useRef({ fail: 0, ok: 0 });
  const satellite = useSatelliteGlobe(globeCanvasRef, !embedded);
  const dragRef = useRef<{
    x: number;
    y: number;
    moved: boolean;
    lon: number;
    lat: number;
    wx: number;
    wy: number;
  } | null>(null);

  const closePopup = useCallback(() => {
    popupRef.current = null;
    setPopup(null);
  }, []);

  const showPopup = (p: PopupState) => {
    popupRef.current = p;
    setPopup(p);
    dirtyRef.current = true;
  };

  const switchToMap = useCallback((lat: number, lon: number, z: number) => {
    const v = viewRef.current;
    v.mode = 'map';
    v.lat = clamp(lat, -MAX_LAT, MAX_LAT);
    v.lon = normalizeLon(lon);
    v.mz = clamp(z, MAP_MIN_Z, MAP_MAX_Z);
    setMode('map');
    dirtyRef.current = true;
  }, []);

  const switchToGlobe = useCallback((lat?: number, lon?: number, gz = 1) => {
    const v = viewRef.current;
    v.mode = 'globe';
    v.gz = clamp(gz, 1, GLOBE_MAX_GZ);
    if (lat !== undefined && lon !== undefined) {
      v.lat = clamp(lat, -78, 78);
      v.lon = normalizeLon(lon);
    }
    setMode('globe');
    dirtyRef.current = true;
  }, []);

  /** 以画布内 (sx, sy) 为锚点把街道地图缩放到 nz；缩小到世界级以下自动回到地球视图 */
  const zoomMapAt = useCallback(
    (sx: number, sy: number, nz: number) => {
      const v = viewRef.current;
      const { w, h } = sizeRef.current;
      if (nz <= MAP_MIN_Z - 0.4) {
        v.mode = 'globe';
        v.gz = 1;
        setMode('globe');
        dirtyRef.current = true;
        return;
      }
      const z = v.mz;
      const wx = lonToWorldX(v.lon, z);
      const wy = latToWorldY(v.lat, z);
      const gx = worldXToLon(wx + (sx - w / 2), z);
      const gy = worldYToLat(wy + (sy - h / 2), z);
      const z2 = clamp(nz, MAP_MIN_Z, MAP_MAX_Z);
      const nx = lonToWorldX(gx, z2);
      const ny = latToWorldY(gy, z2);
      v.mz = z2;
      v.lon = normalizeLon(worldXToLon(nx - (sx - w / 2), z2));
      v.lat = clamp(worldYToLat(ny - (sy - h / 2), z2), -MAX_LAT, MAX_LAT);
      dirtyRef.current = true;
    },
    []
  );

  // 瓦片 / 缩略图按需加载（onload / onerror 只标脏，下一帧 rAF 重绘）
  const getTile = (z: number, x: number, y: number, layer: MapLayer): HTMLImageElement | null => {
    const key = `${layer}/${z}/${x}/${y}`;
    const cur = tileRef.current.get(key);
    if (cur === null) return null;
    if (cur) return cur.complete && cur.naturalWidth > 0 ? cur : null;
    if (tileRef.current.size > 600) {
      let n = 0;
      for (const k of tileRef.current.keys()) {
        tileRef.current.delete(k);
        if (++n > 300) break;
      }
    }
    const img = new Image();
    tileRef.current.set(key, img);
    img.onload = () => {
      failRef.current.ok++;
      if (failRef.current.ok === 1) setOffline(false);
      dirtyRef.current = true;
    };
    img.onerror = () => {
      tileRef.current.set(key, null);
      failRef.current.fail++;
      if (failRef.current.fail >= 6 && failRef.current.ok === 0) setOffline(true);
      dirtyRef.current = true;
    };
    img.src = tileUrl(x, y, z, layer);
    return null;
  };

  const getThumb = (id: number): HTMLImageElement | null => {
    const cur = thumbRef.current.get(id);
    if (cur === null) return null;
    if (cur) return cur.complete && cur.naturalWidth > 0 ? cur : null;
    if (thumbRef.current.size > 400) thumbRef.current.clear();
    const img = new Image();
    thumbRef.current.set(id, img);
    img.onload = () => {
      dirtyRef.current = true;
    };
    img.onerror = () => {
      thumbRef.current.set(id, null);
    };
    img.src = `/api/images/${id}/thumb`;
    return null;
  };

  const drawRef = useRef<() => void>(() => {});
  drawRef.current = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const { w, h, dpr } = sizeRef.current;
    if (!canvas || !ctx || !w || !h) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const env: PaintEnv = {
      ctx,
      w,
      h,
      hits: hitsRef.current,
      textured: satellite.ready,
      searchPin: searchPinRef.current,
      getTile,
      getThumb,
    };
    const v = viewRef.current;
    if (v.mode === 'globe') paintGlobe(env, v, ptsRef.current);
    else paintMap(env, v, ptsRef.current);
  };

  /* --------------------------- 尺寸 / 数据 / 动画循环 --------------------------- */
  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    if (!root || !canvas) return;
    const apply = () => {
      const r = root.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.floor(r.width));
      const h = Math.max(1, Math.floor(r.height));
      sizeRef.current = { w, h, dpr };
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      dirtyRef.current = true;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(root);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let alive = true;
    api
      .geoMemory(embedded ? 'all' : '')
      .then((r) => {
        if (!alive) return;
        setYears(r.years || []);
        setYear(embedded ? 'all' : r.year || '');
        ptsRef.current = r.photos || [];
        setCount(ptsRef.current.length);
        // 默认固定中国中心；照片只叠加，不再抢走初始视角。
        setLoading(false);
        dirtyRef.current = true;
      })
      .catch((e) => {
        if (!alive) return;
        setError(String((e as Error)?.message || e));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [embedded, reloadKey]);

  useEffect(() => {
    dirtyRef.current = true;
  }, [satellite.ready, mode, layer]);

  useEffect(() => {
    let raf = 0;
    let lastTs = 0;
    const tick = (ts: number) => {
      const dt = lastTs ? Math.min(100, Math.max(0, ts - lastTs)) : 0;
      lastTs = ts;
      const v = viewRef.current;
      if (!embedded && v.mode === 'globe' && v.gz <= 1.02 && !dragRef.current && !popupRef.current && dt > 0) {
        // 沿地球自转方向自动旋转（1 分钟一圈）；放大离开整球或进入街道地图后停止
        v.lon = rotateLonByTime(v.lon, dt);
        dirtyRef.current = true;
      }
      // 街道地图：当前视野中心区域名（国家/省/市/区县/街道），拖动/缩放停下后刷新
      if (v.mode === 'map') {
        const key = `${v.lat.toFixed(3)},${v.lon.toFixed(3)},${Math.round(v.mz * 2)}`;
        if (key !== regionKeyRef.current) {
          regionKeyRef.current = key;
          if (regionTimerRef.current) window.clearTimeout(regionTimerRef.current);
          const latSnap = v.lat;
          const lonSnap = v.lon;
          const zSnap = v.mz;
          regionTimerRef.current = window.setTimeout(() => {
            const seq = ++regionSeqRef.current;
            api
              .geoReverse(latSnap, lonSnap)
              .then((r) => {
                if (regionSeqRef.current !== seq || regionKeyRef.current !== key) return;
                setRegionText(pickRegionLabel(r.parts || {}, zSnap, latSnap, lonSnap));
              })
              .catch(() => {
                if (regionSeqRef.current !== seq || regionKeyRef.current !== key) return;
                setRegionText(`${latSnap.toFixed(3)}°, ${lonSnap.toFixed(3)}°`);
              });
          }, 380);
        }
      } else {
        regionKeyRef.current = '';
      }
      if (dirtyRef.current) {
        dirtyRef.current = false;
        const { w, h } = sizeRef.current;
        if (v.mode === 'globe' && satellite.ready) satellite.render(v, w, h);
        drawRef.current();
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      if (regionTimerRef.current) window.clearTimeout(regionTimerRef.current);
    };
  }, [embedded, satellite.ready, satellite.render]);

  useEffect(() => {
    if (mode === 'globe') setRegionText('');
  }, [mode]);

  // 关闭浮层时记住当天视图；第二天首次打开自动回到中国中心
  useEffect(() => {
    if (embedded) return;
    return () => {
      const v = viewRef.current;
      try {
        localStorage.setItem(
          GLOBE_VIEW_KEY,
          JSON.stringify({ day: localDayKey(), lon: v.lon, lat: v.lat, gz: v.gz })
        );
      } catch {
        /* 存储不可用时忽略 */
      }
    };
  }, [embedded]);

  // 滚轮：必须 non-passive 才能 preventDefault
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const { w, h } = sizeRef.current;
      const v = viewRef.current;
      closePopup();
      if (v.mode === 'globe') {
        const next = v.gz * Math.exp(-e.deltaY * 0.0012);
        if (next > GLOBE_MAX_GZ) {
          // 按当前球面放大倍数换算到视觉连续的街道地图级别，避免切换瞬间跳尺度
          switchToMap(v.lat, v.lon, globeToMapZ(w, h, GLOBE_MAX_GZ, v.lat));
          return;
        }
        v.gz = clamp(next, 1, GLOBE_MAX_GZ);
        dirtyRef.current = true;
      } else {
        zoomMapAt(sx, sy, v.mz - e.deltaY * 0.0016);
      }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [closePopup, switchToMap, zoomMapAt]);

  useEscClose(() => {
    if (popupRef.current) closePopup();
    else if (!embedded) onClose?.();
  });

  /* --------------------------------- 交互事件 --------------------------------- */

  const localPos = (e: React.PointerEvent | React.MouseEvent) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left || 0), y: e.clientY - (rect?.top || 0) };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const { x, y } = localPos(e);
    const v = viewRef.current;
    let wx = 0;
    let wy = 0;
    if (v.mode === 'map') {
      wx = lonToWorldX(v.lon, v.mz);
      wy = latToWorldY(v.lat, v.mz);
    }
    dragRef.current = { x, y, moved: false, lon: v.lon, lat: v.lat, wx, wy };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const { x, y } = localPos(e);
    const dx = x - d.x;
    const dy = y - d.y;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
    if (!d.moved) {
      d.moved = true;
      closePopup();
    }
    const v = viewRef.current;
    if (v.mode === 'globe') {
      v.lon = normalizeLon(d.lon - (dx * 0.3) / v.gz);
      v.lat = clamp(d.lat + (dy * 0.3) / v.gz, -78, 78);
    } else {
      const wx = d.wx - dx;
      const wy = d.wy - dy;
      v.lon = normalizeLon(worldXToLon(wx, v.mz));
      v.lat = clamp(worldYToLat(wy, v.mz), -MAX_LAT, MAX_LAT);
    }
    dirtyRef.current = true;
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* 已释放 */
    }
    if (!d || d.moved) return;
    const { x, y } = localPos(e);
    const hits = hitsRef.current;
    for (let i = hits.length - 1; i >= 0; i--) {
      const h = hits[i];
      if (Math.hypot(x - h.x, y - h.y) > h.r) continue;
      const v = viewRef.current;
      const c = h.cluster;
      if (c.count > 1) {
        if (v.mode === 'globe') switchToMap(c.lat, c.lon, 11);
        else {
          v.lat = clamp(c.lat, -MAX_LAT, MAX_LAT);
          v.lon = normalizeLon(c.lon);
          v.mz = clamp(v.mz + 2.2, MAP_MIN_Z, MAP_MAX_Z);
          dirtyRef.current = true;
        }
      } else {
        showPopup({ photos: c.photos, x, y });
      }
      return;
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y } = localPos(e);
    const v = viewRef.current;
    closePopup();
    if (v.mode === 'globe') {
      const { w, h } = sizeRef.current;
      const R = Math.min(w, h) * GLOBE_BASE_R * v.gz;
      const pt = unprojectGlobe(x, y, { lon0: v.lon, lat0: v.lat, cx: w / 2, cy: h / 2, R });
      if (pt) switchToMap(pt.lat, pt.lon, 13.5);
    } else {
      zoomMapAt(x, y, v.mz + 1.6);
    }
  };

  const zoomBy = (dir: 1 | -1) => {
    const v = viewRef.current;
    const { w, h } = sizeRef.current;
    closePopup();
    if (v.mode === 'globe') {
      const next = v.gz * (dir > 0 ? 1.5 : 1 / 1.5);
      if (next > GLOBE_MAX_GZ) switchToMap(v.lat, v.lon, globeToMapZ(w, h, GLOBE_MAX_GZ, v.lat));
      else if (next < 1) v.gz = 1;
      else v.gz = next;
      dirtyRef.current = true;
    } else {
      zoomMapAt(w / 2, h / 2, v.mz + dir);
    }
  };

  const chooseLayer = (next: MapLayer) => {
    viewRef.current.layer = next;
    setLayer(next);
    dirtyRef.current = true;
  };

  const goChina = () => {
    closePopup();
    searchPinRef.current = null;
    if (viewRef.current.mode === 'globe') switchToGlobe(25, 105, 1);
    else switchToMap(34, 105, 4.2);
  };

  const searchPlace = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = query.trim();
    if (!text || searching) return;
    setSearchNote('');
    searchPinRef.current = null;
    const coordinates = parseLatLon(text);
    if (coordinates) {
      searchPinRef.current = { lat: coordinates.lat, lon: coordinates.lon, label: `${coordinates.lat.toFixed(5)}, ${coordinates.lon.toFixed(5)}` };
      switchToMap(coordinates.lat, coordinates.lon, 15.5);
      setSearchNote(`已定位：${coordinates.lat.toFixed(5)}, ${coordinates.lon.toFixed(5)}`);
      return;
    }
    setSearching(true);
    try {
      const body = await api.geoSearch(text);
      const rows = body.results || [];
      const hit = rows[0];
      const lat = Number(hit?.lat);
      const lon = Number(hit?.lon);
      if (!hit || !Number.isFinite(lat) || !Number.isFinite(lon)) {
        setSearchNote('未找到，可尝试更完整地名或直接输入经纬度');
        return;
      }
      const label = hit.label || text;
      searchPinRef.current = { lat, lon, label };
      // 地标/街道放大到能看清建筑，城市/省份保留周边上下文
      switchToMap(lat, lon, Number.isFinite(Number(hit.zoom)) ? clamp(Number(hit.zoom), MAP_MIN_Z, MAP_MAX_Z) : 15);
      setSearchNote(`已定位：${label}`);
    } catch {
      setSearchNote('地点搜索需联网；可直接输入「纬度,经度」');
    } finally {
      setSearching(false);
    }
  };

  const dropPoint = (e: React.DragEvent): { lat: number; lon: number } | null => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const v = viewRef.current;
    if (v.mode === 'globe') {
      const { w, h } = sizeRef.current;
      return unprojectGlobe(x, y, { lon0: v.lon, lat0: v.lat, cx: w / 2, cy: h / 2, R: Math.min(w, h) * GLOBE_BASE_R * v.gz });
    }
    const z = v.mz;
    const gx = worldXToLon(lonToWorldX(v.lon, z) + x - sizeRef.current.w / 2, z);
    const gy = worldYToLat(latToWorldY(v.lat, z) + y - sizeRef.current.h / 2, z);
    return { lat: clamp(gy, -MAX_LAT, MAX_LAT), lon: normalizeLon(gx) };
  };

  const zoomToPhoto = (p: PhotoPoint) => {
    closePopup();
    searchPinRef.current = null;
    const v = viewRef.current;
    if (v.mode === 'globe') switchToMap(p.lat, p.lon, 15.5);
    else {
      v.lat = clamp(p.lat, -MAX_LAT, MAX_LAT);
      v.lon = normalizeLon(p.lon);
      v.mz = clamp(Math.max(v.mz, 15.5), MAP_MIN_Z, MAP_MAX_Z);
      dirtyRef.current = true;
    }
  };

  const onYear = async (y: string) => {
    setYear(y);
    setLoading(true);
    setError('');
    closePopup();
    searchPinRef.current = null;
    try {
      const r = await api.geoMemory(y);
      ptsRef.current = r.photos || [];
      setYears(r.years || []);
      setCount(ptsRef.current.length);
    } catch (e) {
      setError(String((e as Error)?.message || e));
    } finally {
      setLoading(false);
      dirtyRef.current = true;
    }
  };

  const p0 = popup?.photos[0];
  const { w: cw, h: ch } = sizeRef.current;
  const popLeft = popup ? Math.max(8, Math.min(popup.x + 16, Math.max(8, cw - 272))) : 0;
  const popTop = popup ? Math.max(64, Math.min(popup.y - 24, Math.max(64, ch - 300))) : 0;

  return (
    <div
      className={`mg-root${embedded ? ' mg-embedded' : ''}${dropActive ? ' dragover' : ''}`}
      ref={rootRef}
      onDragOver={(e) => {
        if (!onDropPhoto) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(e) => {
        if (!onDropPhoto) return;
        e.preventDefault();
        setDropActive(false);
        const id = Number(e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('application/x-tuku-image'));
        const pt = dropPoint(e);
        if (Number.isInteger(id) && id > 0 && pt) void onDropPhoto(id, pt.lat, pt.lon);
      }}
    >
      <canvas ref={globeCanvasRef} className="mg-texture-canvas" style={{ visibility: mode === 'globe' && satellite.ready ? 'visible' : 'hidden' }} />
      <canvas
        ref={canvasRef}
        className="mg-canvas"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        onDoubleClick={onDoubleClick}
      />

      <div className="mg-head">
        {!embedded && <b className="mg-title">{i18n.t('kMgTitle')}</b>}
        {!embedded && (
          <select
            className="input mg-year"
            value={year}
            onChange={(e) => void onYear(e.target.value)}
            aria-label={i18n.t('kMgYear')}
          >
            {years.length === 0 && <option value="">{i18n.t('kMgNoData')}</option>}
            {years.map((y) => (
              <option key={y.year} value={y.year}>
                {y.year === 'undated' ? i18n.t('kMgUndated') : y.year} · {y.n}
              </option>
            ))}
          </select>
        )}
        <form className="mg-search" onSubmit={searchPlace}>
          <input className="input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索地点或 纬度,经度" aria-label="搜索地点或经纬度" />
          <button className="btn sm primary" type="submit" disabled={searching || !query.trim()}>{searching ? '搜索中' : '搜索'}</button>
        </form>
      </div>
      {searchNote && <div className="mg-search-note" title={searchNote}>{searchNote}</div>}
      <div className="mg-hintbar">
        {embedded ? '拖动平移 · 滚轮缩放 · 从右侧拖入照片补 GPS · 双击放大' : mode === 'globe' ? i18n.t('kMgHintGlobe') : i18n.t('kMgHintMap')}
      </div>
      <div className="mg-actions">
        {!embedded && <button className="btn sm" onClick={() => switchToGlobe()} title={i18n.t('kMgEarth')}>🌍</button>}
        <button className={`btn sm${layer === 'sat' ? ' primary' : ''}`} onClick={() => chooseLayer('sat')}>卫星</button>
        <button className={`btn sm${layer === 'road' ? ' primary' : ''}`} onClick={() => chooseLayer('road')}>路网</button>
        <button className="btn sm" onClick={goChina} title="回到中国">中国</button>
        <button className="btn sm" onClick={() => zoomBy(1)} title={i18n.t('kMgZoomIn')}>＋</button>
        <button className="btn sm" onClick={() => zoomBy(-1)} title={i18n.t('kMgZoomOut')}>－</button>
        {!embedded && <button className="btn sm" onClick={onClose} title={i18n.t('kMgClose')}>✕</button>}
      </div>

      {mode === 'map' && regionText && (
        <div className="mg-region" title={regionText}>
          📍 {regionText}
        </div>
      )}
      <div className="mg-legend">{i18n.t('kMgCount', { p0: count })}</div>
      {offline && <div className="mg-offline">{i18n.t('kMgOffline')}</div>}
      {dropActive && <div className="mg-drop-tip">松手，把照片放在这里</div>}
      {loading && <div className="mg-empty">{i18n.t('k8b5015f0')}</div>}
      {!embedded && !loading && !error && count === 0 && <div className="mg-empty mg-no-data">{i18n.t('kMgEmpty')}</div>}
      {error && <div className="mg-empty">{error}</div>}

      {popup && p0 && (
        <div className="mg-pop" style={{ left: popLeft, top: popTop }}>
          <img src={`/api/images/${p0.id}/thumb`} alt={p0.title} />
          <div className="mg-pop-info">
            <b title={p0.title}>{p0.title}</b>
            <div className="hint">{p0.takenAt || '—'}</div>
            <div className="hint">
              {p0.lat.toFixed(5)}°, {p0.lon.toFixed(5)}°
              {popup.photos.length > 1 ? ` · +${popup.photos.length - 1}` : ''}
            </div>
            <div className="mg-pop-actions">
              <button className="btn sm" onClick={() => zoomToPhoto(p0)}>
                {i18n.t('kMgZoomIn')}
              </button>
              <button
                className="btn sm primary"
                onClick={() => {
                  const d = 0.004;
                  onOpenPlace(
                    `${p0.lat - d},${p0.lon - d},${p0.lat + d},${p0.lon + d}`,
                    `${p0.lat.toFixed(3)}°, ${p0.lon.toFixed(3)}°`
                  );
                  onClose?.();
                }}
              >
                {i18n.t('kMgOpenGallery')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}