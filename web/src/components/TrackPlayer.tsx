/**
 * 徒步回放（#9）：按某天（或全部）带 GPS 的照片，按拍摄时间升序连成真实路线，
 * 小人沿路线按真实时间戳插值行走，倍速 0.5×–16× 随便调。
 *
 * 速度口径：1× = 60 倍实时（1 分钟路程约 1 秒走完）；若当天所有点时间相同（没拍时间），
 * 退化成「每点 1 秒」的等速走法。全程纯前端 rAF 插值，不请求服务器。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import i18n from '../i18n';

export interface TrackPoint {
  id: number;
  title: string;
  lat: number;
  lon: number;
  takenAt: string;
}

interface Props {
  points: TrackPoint[];
}

const W = 600;
const H = 300;
const SPEEDS = [0.5, 1, 2, 4, 8, 16];
const BASE_FACTOR = 60; // 1× = 60× 实时

const parseTime = (s: string): number => {
  const t = Date.parse(String(s || '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : NaN;
};

/** 两点球面距离（米） */
function haversine(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371000;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const fmtTime = (s: string) => {
  const t = parseTime(s);
  if (!Number.isFinite(t)) return String(s || '');
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

export default function TrackPlayer({ points }: Props) {
  const pts = useMemo(
    () => points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)),
    [points]
  );
  const times = useMemo(() => pts.map((p) => parseTime(p.takenAt)), [pts]);
  const parsedCount = times.filter((t) => Number.isFinite(t)).length;
  /** 时间戳全部有效且跨度 > 0 才按真实时间插值，否则退化为「每点 1 秒」 */
  const useSeq = pts.length > 1 && !(parsedCount === pts.length && times[times.length - 1] - times[0] > 0);
  const duration = useMemo(() => {
    if (pts.length < 2) return 0;
    if (useSeq) return (pts.length - 1) * 1000;
    return times[times.length - 1] - times[0];
  }, [pts, times, useSeq]);

  const [t, setT] = useState(0);
  const tRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);

  // 换轨迹：重置进度与播放状态
  useEffect(() => {
    tRef.current = 0;
    setT(0);
    setPlaying(false);
  }, [pts]);

  // 播放循环：rAF 推进进度，到终点自动停
  useEffect(() => {
    if (!playing || duration <= 0) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(120, now - last);
      last = now;
      const step = useSeq ? dt * speed * 1000 : dt * BASE_FACTOR * speed;
      const next = Math.min(duration, tRef.current + step);
      tRef.current = next;
      setT(next);
      if (next >= duration) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, duration, useSeq]);

  const distM = useMemo(() => {
    let d = 0;
    for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    return d;
  }, [pts]);

  /** 等距圆柱投影 → 自适应边界（经度按 midLat 余弦压缩，避免高纬度拉伸） */
  const project = useMemo(() => {
    if (!pts.length) return null;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (const p of pts) {
      minLat = Math.min(minLat, p.lat);
      maxLat = Math.max(maxLat, p.lat);
      minLon = Math.min(minLon, p.lon);
      maxLon = Math.max(maxLon, p.lon);
    }
    const midLat = (minLat + maxLat) / 2;
    const kx = Math.max(0.05, Math.cos((midLat * Math.PI) / 180));
    const xs = [minLon * kx, maxLon * kx];
    const ys = [-maxLat, -minLat];
    const spanX = Math.max(1e-6, xs[1] - xs[0]);
    const spanY = Math.max(1e-6, ys[1] - ys[0]);
    const pad = 28;
    const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanY);
    const cx = W / 2 - ((xs[0] + xs[1]) / 2) * scale;
    const cy = H / 2 - ((ys[0] + ys[1]) / 2) * scale;
    return (lat: number, lon: number) => ({ x: cx + lon * kx * scale, y: cy - lat * scale });
  }, [pts]);

  /** 当前进度对应的位置 + 正经过的照片 */
  const cur = useMemo(() => {
    if (!pts.length) return null;
    if (pts.length === 1) return { lat: pts[0].lat, lon: pts[0].lon, idx: 0, p: pts[0] };
    let i = 0;
    let frac = 0;
    if (useSeq) {
      const f = Math.min(pts.length - 1, t / 1000);
      i = Math.min(pts.length - 2, Math.floor(f));
      frac = Math.min(1, Math.max(0, f - i));
    } else {
      const target = times[0] + Math.min(duration, Math.max(0, t));
      // 时间升序，线性找即可（轨迹点 ≤ 2000）
      while (i < pts.length - 2 && times[i + 1] <= target) i++;
      const seg = times[i + 1] - times[i];
      frac = seg > 0 ? Math.min(1, Math.max(0, (target - times[i]) / seg)) : 0;
    }
    const a = pts[i];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    return {
      lat: a.lat + (b.lat - a.lat) * frac,
      lon: a.lon + (b.lon - a.lon) * frac,
      idx: frac >= 0.5 ? i + 1 : i,
      p: frac >= 0.5 ? b : a,
    };
  }, [pts, times, t, duration, useSeq]);

  if (!pts.length) {
    return <div className="hint">{i18n.t('kTrEmpty')}</div>;
  }

  const pos = cur && project ? project(cur.lat, cur.lon) : null;
  const pathD = project
    ? pts.map((p, i) => `${i ? 'L' : 'M'}${project(p.lat, p.lon).x.toFixed(1)} ${project(p.lat, p.lon).y.toFixed(1)}`).join(' ')
    : '';
  const start = project ? project(pts[0].lat, pts[0].lon) : null;
  const end = project ? project(pts[pts.length - 1].lat, pts[pts.length - 1].lon) : null;
  const elapsedText = cur && !useSeq && parsedCount === pts.length ? fmtTime(cur.p.takenAt) : '';

  const toggle = () => {
    if (duration <= 0) return;
    if (!playing && tRef.current >= duration) {
      tRef.current = 0;
      setT(0);
    }
    setPlaying((v) => !v);
  };
  const restart = () => {
    tRef.current = 0;
    setT(0);
    setPlaying(true);
  };
  const scrub = (v: number) => {
    tRef.current = v;
    setT(v);
  };

  return (
    <div className="tr-wrap">
      <div className="tr-meta">
        <span>
          {i18n.t('kTrPoints', { p0: pts.length })}
          {` · ${(distM / 1000).toFixed(2)} km`}
          {duration > 0 && !useSeq ? ` · ${i18n.t('kTrSpan', { p0: Math.round(duration / 60000) })}` : ''}
        </span>
        {elapsedText && <span className="tr-time">{elapsedText}</span>}
      </div>

      <svg className="tr-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={i18n.t('kTrTitle')}>
        <rect x={0} y={0} width={W} height={H} rx={8} fill="var(--panel-strong, #141821)" />
        {pts.length > 1 && (
          <path d={pathD} fill="none" stroke="rgba(96,165,250,.85)" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
        )}
        {pts.map((p, i) => {
          const xy = project!(p.lat, p.lon);
          return <circle key={`${p.id}-${i}`} cx={xy.x} cy={xy.y} r={2.5} fill="#93c5fd" opacity={0.9} />;
        })}
        {start && <circle cx={start.x} cy={start.y} r={6} fill="#30a46c" stroke="#fff" strokeWidth={1.5} />}
        {end && pts.length > 1 && <circle cx={end.x} cy={end.y} r={6} fill="#e5484d" stroke="#fff" strokeWidth={1.5} />}
        {pos && (
          <text x={pos.x} y={pos.y} textAnchor="middle" dominantBaseline="central" fontSize={26} style={{ pointerEvents: 'none' }}>
            🚶
          </text>
        )}
      </svg>

      <div className="tr-controls">
        <button className="btn sm primary" onClick={toggle} disabled={duration <= 0} title={i18n.t('kTrPlayTip')}>
          {playing ? i18n.t('kTrPause') : i18n.t('kTrPlay')}
        </button>
        <button className="btn sm" onClick={restart} disabled={duration <= 0} title={i18n.t('kTrRestartTip')}>
          {i18n.t('kTrRestart')}
        </button>
        <input
          className="tr-range"
          type="range"
          min={0}
          max={Math.max(1, duration)}
          step={Math.max(1, Math.floor(duration / 500) || 1)}
          value={t}
          onChange={(e) => scrub(Number(e.target.value))}
          aria-label={i18n.t('kTrProgress')}
        />
        <div className="tr-speeds" role="group" aria-label={i18n.t('kTrSpeed')}>
          {SPEEDS.map((s) => (
            <button
              key={s}
              className={`btn sm${speed === s ? ' primary' : ''}`}
              onClick={() => setSpeed(s)}
              title={i18n.t('kTrSpeedTip', { p0: s })}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      {cur && (
        <div className="tr-now">
          <img src={`/api/images/${cur.p.id}/thumb`} alt="" draggable={false} />
          <div>
            <b title={cur.p.title}>{cur.p.title}</b>
            <span>
              {i18n.t('kTrAt', { p0: cur.lat.toFixed(4), p1: cur.lon.toFixed(4) })}
              {` · ${fmtTime(cur.p.takenAt)} · ${cur.idx + 1}/${pts.length}`}
            </span>
          </div>
        </div>
      )}
      <div className="hint tr-hint">{i18n.t('kTrSpeedHint')}</div>
    </div>
  );
}