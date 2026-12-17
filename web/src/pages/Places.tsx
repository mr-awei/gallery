import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import TrackPlayer, { type TrackPoint } from '../components/TrackPlayer';
import TripDiary from '../components/TripDiary';
import i18n from '../i18n';

/**
 * 地点视图：按 EXIF 经纬度把素材铺到一张世界地图上。
 *
 * 为什么不用在线地图瓦片：图库是本地优先的，离线时地图不能变成一片灰。
 * 这里画的是等距圆柱投影的简化世界图（有经纬网、有陆地轮廓感），够用来
 * 「看出来照片都拍在哪一带」，点一下就把那一带的素材筛出来。
 *
 * 聚合粒度：0.1°（约 11km）。同一个城市的几百张会落成一个点，而不是糊成一团。
 *
 * #9 足迹地图增强：
 * - 地图可随便拖放：滚轮以光标为锚点缩放（1×–24×），按住拖动平移；右下可重置。
 * - 照片落点：右侧「待定位照片」（没 GPS 的图）可直接拖到地图上，落到指针处的经纬度，
 *   写入库内坐标（不动原图 EXIF 字节），立刻出现在地图上。
 * - 徒步回放：下方 TrackPlayer，按某天（或全部）GPS 照片的拍摄时间连成真实路线，
 *   小人沿线按真实时间戳插值行走，倍速 0.5×–16× 随便调。
 */

interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  /** 选一块区域：直接把 bbox 交给图库筛选（比新开一套列表更省事） */
  onOpenPlace: (bbox: string, label: string) => void;
}

interface GeoPoint {
  lat: number;
  lon: number;
  n: number;
  coverId: number;
}

const W = 960;
const H = 480;

/** 经纬度 → SVG 坐标（等距圆柱投影） */
const px = (lon: number) => ((Number(lon) + 180) / 360) * W;
const py = (lat: number) => ((90 - Number(lat)) / 180) * H;

/** 粗略的陆地轮廓（够看，不追求制图精度）：[经度, 纬度] 顶点序列 */
const LANDMASSES: [number, number][][] = [
  // 欧亚大陆
  [[-10, 36], [-9, 43], [-2, 48], [4, 51], [10, 55], [5, 60], [15, 68], [28, 71], [45, 68], [70, 73], [95, 78], [130, 72], [160, 69], [170, 66], [160, 60], [142, 54], [135, 45], [126, 38], [121, 31], [110, 21], [105, 10], [98, 8], [92, 21], [80, 8], [72, 20], [60, 25], [48, 29], [36, 36], [28, 41], [18, 40], [12, 45], [3, 43], [-9, 37]],
  // 非洲
  [[-16, 20], [-17, 33], [-6, 36], [10, 37], [20, 32], [32, 31], [43, 12], [51, 12], [41, -2], [40, -15], [35, -24], [25, -34], [18, -34], [12, -18], [9, -1], [3, 5], [-8, 4], [-13, 12], [-17, 21]],
  // 北美
  [[-168, 66], [-155, 71], [-130, 70], [-95, 72], [-80, 74], [-60, 60], [-56, 50], [-66, 45], [-70, 41], [-76, 35], [-81, 26], [-90, 29], [-97, 26], [-105, 20], [-115, 30], [-125, 40], [-130, 52], [-142, 60], [-160, 62], [-168, 66]],
  // 南美
  [[-81, 8], [-70, 12], [-60, 10], [-50, 0], [-35, -6], [-38, -22], [-48, -27], [-58, -38], [-63, -52], [-70, -55], [-75, -45], [-73, -30], [-70, -18], [-81, -5], [-81, 8]],
  // 澳洲
  [[113, -22], [114, -34], [129, -32], [140, -38], [150, -37], [154, -28], [146, -19], [142, -11], [132, -11], [122, -17], [113, -22]],
  // 南极（一条横带，表示「这里有照片也算地点」）
  [[-180, -72], [-120, -74], [-60, -70], [0, -70], [60, -68], [120, -70], [180, -72], [180, -88], [-180, -88]],
];

function pathOf(poly: [number, number][]) {
  return `${poly.map(([lon, lat], i) => `${i ? 'L' : 'M'}${px(lon).toFixed(1)} ${py(lat).toFixed(1)}`).join(' ')} Z`;
}

/** 0.5° 的框：足够把「这一带拍的」都框进来，又不至于跨到隔壁城市 */
const DELTA = 0.5;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export default function Places({ onToast, onOpenPlace }: Props) {
  const [points, setPoints] = useState<GeoPoint[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [noGeo, setNoGeo] = useState<{ total: number; items: { id: number; title: string }[] }>({ total: 0, items: [] });
  const [days, setDays] = useState<{ day: string; n: number }[]>([]);
  const [day, setDay] = useState('');
  const [track, setTrack] = useState<TrackPoint[]>([]);
  const [trackLoading, setTrackLoading] = useState(false);
  const [view, setView] = useState({ k: 1, tx: 0, ty: 0 });
  const [dragOver, setDragOver] = useState(false);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const panRef = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.geoPoints(1);
      setPoints(r.points || []);
      setTotal(r.total || 0);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadNoGeo = useCallback(() => {
    api
      .imagesNoGeo(48)
      .then((r) => setNoGeo({ total: r.total, items: r.items || [] }))
      .catch(() => {});
  }, []);

  const loadDays = useCallback(() => {
    api
      .geoDays()
      .then((r) => setDays(r.days || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    void load();
    loadNoGeo();
    loadDays();
  }, [load, loadNoGeo, loadDays]);

  // 选了日期就拉那天的轨迹点（空 = 全部 GPS 照片）
  useEffect(() => {
    let alive = true;
    setTrackLoading(true);
    api
      .geoTrack(day)
      .then((r) => {
        if (alive) setTrack(r.points || []);
      })
      .catch(() => {
        if (alive) setTrack([]);
      })
      .finally(() => {
        if (alive) setTrackLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [day]);

  /** 补算历史素材的 GPS：老库导入时没有落经纬度，地图上会是空的 */
  const backfill = async () => {
    setBusy(true);
    try {
      const r = await api.maintenanceGpsBackfill(200);
      const tail = r.remain ? i18n.t('k06106731', { p0: r.remain }) : '';
      onToast(
        r.scanned
          ? i18n.t('k3ae7ff34', { p0: r.scanned, p1: r.found, p2: tail })
          : i18n.t('k84f0d93f')
      );
      await load();
      loadDays();
      loadNoGeo();
    } catch (err) {
      onToast(i18n.t('k0509faed', { p0: (err as Error).message }), 'error');
    } finally {
      setBusy(false);
    }
  };

  /* ------------------------------ 地图缩放 / 平移 ------------------------------ */

  const fixView = (k: number, tx: number, ty: number) => ({
    k,
    tx: Math.min(0, Math.max(W - W * k, tx)),
    ty: Math.min(0, Math.max(H - H * k, ty)),
  });

  const toVb = (clientX: number, clientY: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return { x: 0, y: 0 };
    return { x: ((clientX - rect.left) / rect.width) * W, y: ((clientY - rect.top) / rect.height) * H };
  };

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const { x, y } = toVb(e.clientX, e.clientY);
    setView((v) => {
      const k = clamp(v.k * (e.deltaY < 0 ? 1.25 : 1 / 1.25), 1, 24);
      if (k === v.k) return v;
      const wx = (x - v.tx) / v.k;
      const wy = (y - v.ty) / v.k;
      return fixView(k, x - wx * k, y - wy * k);
    });
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    panRef.current = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = panRef.current;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!d || !rect || !rect.width) return;
    if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 3) d.moved = true;
    if (!d.moved) return;
    const dx = ((e.clientX - d.x) / rect.width) * W;
    const dy = ((e.clientY - d.y) / rect.height) * H;
    setView((v) => fixView(v.k, d.tx + dx, d.ty + dy));
  };
  const onPointerUp = () => {
    panRef.current = null;
  };

  /* ------------------------------ 拖放照片落点 ------------------------------ */

  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('text/plain')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dragOver) setDragOver(true);
  };
  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const id = Number(e.dataTransfer.getData('text/plain'));
    if (!Number.isInteger(id) || id <= 0) return;
    const { x, y } = toVb(e.clientX, e.clientY);
    const wx = (x - view.tx) / view.k;
    const wy = (y - view.ty) / view.k;
    const lon = clamp((wx / W) * 360 - 180, -180, 180);
    const lat = clamp(90 - (wy / H) * 180, -85, 85);
    try {
      await api.setImageGeo([id], lat, lon);
      onToast(i18n.t('kPlDropDone', { p0: lat.toFixed(3), p1: lon.toFixed(3) }));
      await load();
      loadNoGeo();
      loadDays();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const maxN = useMemo(() => points.reduce((m, p) => Math.max(m, p.n), 1), [points]);
  const top = useMemo(() => points.slice(0, 12), [points]);
  const markScale = 1 / Math.sqrt(view.k);
  const radius = (n: number) => (4 + Math.sqrt(n / maxN) * 16) * markScale;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>{i18n.t('kfc1a7d3c')}</h3>
        <span className="hint" style={{ flex: 1 }}>
          {total
            ? i18n.t('k81813f9e', { p0: total, p1: points.length })
            : i18n.t('kc3b1f9c7')}
        </span>
        <button className="btn sm" disabled={busy} onClick={() => void load()}>
          {loading ? i18n.t('kbfb2e454') : i18n.t('k694fc5ef')}
        </button>
        <button
          className="btn sm ghost"
          disabled={busy}
          title={i18n.t('k24acd5d6')}
          onClick={() => void backfill()}
        >
          {busy ? i18n.t('k961476db') : i18n.t('kcf95fe8f')}
        </button>
      </div>

      {error && <div className="danger small" style={{ marginBottom: 10 }}>{i18n.t('ke6a72d57')}{error}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 260px', gap: 16, alignItems: 'start' }}>
        <div className="card" style={{ padding: 10 }}>
          <div
            className={`pl-map${dragOver ? ' dragover' : ''}`}
            onDragOver={onDragOver}
            onDragEnter={onDragOver}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => void onDrop(e)}
          >
            <svg
              ref={svgRef}
              className="pl-svg"
              viewBox={`0 0 ${W} ${H}`}
              style={{ width: '100%', height: 'auto', display: 'block', touchAction: 'none' }}
              role="img"
              aria-label={i18n.t('k4e3ed633')}
              onWheel={onWheel}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onDoubleClick={() => setView({ k: 1, tx: 0, ty: 0 })}
            >
              <rect x={0} y={0} width={W} height={H} fill="var(--panel-strong, #141821)" rx={8} />
              <g transform={`translate(${view.tx} ${view.ty}) scale(${view.k})`}>
                {/* 经纬网：每 30° 一条，够定位又不会糊住图 */}
                {[-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150].map((lon) => (
                  <line key={`v${lon}`} x1={px(lon)} y1={0} x2={px(lon)} y2={H} stroke="rgba(255,255,255,.07)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                ))}
                {[-60, -30, 0, 30, 60].map((lat) => (
                  <line key={`h${lat}`} x1={0} y1={py(lat)} x2={W} y2={py(lat)} stroke="rgba(255,255,255,.07)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                ))}
                {LANDMASSES.map((poly, i) => (
                  <path key={i} d={pathOf(poly)} fill="rgba(255,255,255,.055)" stroke="rgba(255,255,255,.14)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                ))}
                {points.map((p) => (
                  <g
                    key={`${p.lat},${p.lon}`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      const label = `${p.lat.toFixed(1)}°, ${p.lon.toFixed(1)}°`;
                      onOpenPlace(
                        `${p.lat - DELTA},${p.lon - DELTA},${p.lat + DELTA},${p.lon + DELTA}`,
                        label
                      );
                    }}
                  >
                    <circle cx={px(p.lon)} cy={py(p.lat)} r={radius(p.n)} fill="rgba(96,165,250,.35)" stroke="rgba(147,197,253,.9)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
                    <text x={px(p.lon)} y={py(p.lat) + 4 * markScale} textAnchor="middle" fontSize={11 * markScale} fill="#e5e7eb" pointerEvents="none">
                      {p.n}
                    </text>
                  </g>
                ))}
              </g>
            </svg>
            {dragOver && <div className="pl-dropmask">{i18n.t('kPlDropMask')}</div>}
          </div>
          <div className="hint" style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ flex: 1 }}>{i18n.t('k419ac790')}</span>
            <span>{view.k > 1 ? `${view.k.toFixed(1)}×` : ''}</span>
            {view.k > 1 && (
              <button className="btn sm" onClick={() => setView({ k: 1, tx: 0, ty: 0 })}>
                {i18n.t('kPlResetView')}
              </button>
            )}
          </div>
          <div className="hint" style={{ marginTop: 4 }}>{i18n.t('kPlDragHint')}</div>
        </div>

        <div className="card" style={{ padding: 12 }}>
          <b style={{ fontSize: 13 }}>{i18n.t('kb5386cdc')}</b>
          {loading && !points.length && <div className="hint" style={{ marginTop: 8 }}>{i18n.t('k8b5015f0')}</div>}
          {!loading && !points.length && (
            <div className="hint" style={{ marginTop: 8, lineHeight: 1.8 }}>
              {i18n.t('ke3c705a5')}
            </div>
          )}
          {top.map((p) => (
            <button
              key={`${p.lat},${p.lon}`}
              className="btn sm ghost"
              style={{ display: 'flex', justifyContent: 'space-between', width: '100%', marginTop: 6, gap: 8 }}
              title={i18n.t('kea8e7de0')}
              onClick={() =>
                onOpenPlace(
                  `${p.lat - DELTA},${p.lon - DELTA},${p.lat + DELTA},${p.lon + DELTA}`,
                  `${p.lat.toFixed(1)}°, ${p.lon.toFixed(1)}°`
                )
              }
            >
              <span>{p.lat.toFixed(1)}°, {p.lon.toFixed(1)}°</span>
              <span style={{ color: 'var(--muted)' }}>{p.n}</span>
            </button>
          ))}

          <div className="pl-nogeo-sec">
            <b style={{ fontSize: 13 }}>{i18n.t('kPlNoGeoTitle', { p0: noGeo.total })}</b>
            <div className="hint" style={{ margin: '6px 0 8px', lineHeight: 1.7 }}>{i18n.t('kPlNoGeoHint')}</div>
            {noGeo.items.length > 0 && (
              <div className="pl-nogeo">
                {noGeo.items.map((it) => (
                  <img
                    key={it.id}
                    src={`/api/images/${it.id}/thumb`}
                    alt={it.title}
                    title={it.title}
                    loading="lazy"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('text/plain', String(it.id));
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="card" style={{ padding: 12, marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
          <b style={{ fontSize: 13 }}>{i18n.t('kTrTitle')}</b>
          <select
            className="input"
            style={{ width: 'auto', minWidth: 170 }}
            value={day}
            onChange={(e) => setDay(e.target.value)}
            aria-label={i18n.t('kTrPickDay')}
          >
            <option value="">{i18n.t('kTrAll')}</option>
            {days.map((d) => (
              <option key={d.day} value={d.day}>
                {d.day} · {i18n.t('kTrCount', { p0: d.n })}
              </option>
            ))}
          </select>
          <span className="hint" style={{ flex: 1 }}>{i18n.t('kTrHint')}</span>
        </div>
        {trackLoading ? <div className="hint">{i18n.t('k8b5015f0')}</div> : <TrackPlayer points={track} />}
      </div>

      <TripDiary onToast={onToast} onGeoChanged={() => { void load(); loadNoGeo(); loadDays(); }} />
    </div>
  );
}