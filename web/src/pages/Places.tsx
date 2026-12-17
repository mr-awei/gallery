import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import TrackPlayer, { type TrackPoint } from '../components/TrackPlayer';
import TripDiary from '../components/TripDiary';
import MemoryGlobe from '../components/MemoryGlobe';
import i18n from '../i18n';

/** 地点：真实瓦片地图、拖放补 GPS、每日轨迹与行程档案共用同一份库内坐标。 */
interface Props {
  onToast: (msg: string, kind?: 'info' | 'error') => void;
  onOpenPlace: (bbox: string, label: string) => void;
}

interface GeoPoint {
  lat: number;
  lon: number;
  n: number;
  coverId: number;
}

/** 0.5° 的框：足够把「这一带拍的」都框进来，又不至于跨到隔壁城市 */
const DELTA = 0.5;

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
  const [globeOpen, setGlobeOpen] = useState(false);
  const [geoRevision, setGeoRevision] = useState(0);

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
    api.imagesNoGeo(48).then((r) => setNoGeo({ total: r.total, items: r.items || [] })).catch(() => {});
  }, []);

  const loadDays = useCallback(() => {
    api.geoDays().then((r) => setDays(r.days || [])).catch(() => {});
  }, []);

  useEffect(() => {
    void load();
    loadNoGeo();
    loadDays();
  }, [load, loadNoGeo, loadDays]);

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
  }, [day, geoRevision]);

  const refreshGeo = useCallback(async () => {
    await load();
    loadNoGeo();
    loadDays();
    setGeoRevision((n) => n + 1);
  }, [load, loadNoGeo, loadDays]);

  /** 补算历史素材的 GPS：老库导入时没有落经纬度 */
  const backfill = async () => {
    setBusy(true);
    try {
      const r = await api.maintenanceGpsBackfill(200);
      const tail = r.remain ? i18n.t('k06106731', { p0: r.remain }) : '';
      onToast(r.scanned ? i18n.t('k3ae7ff34', { p0: r.scanned, p1: r.found, p2: tail }) : i18n.t('k84f0d93f'));
      await refreshGeo();
    } catch (err) {
      onToast(i18n.t('k0509faed', { p0: (err as Error).message }), 'error');
    } finally {
      setBusy(false);
    }
  };

  const assignGeo = async (id: number, lat: number, lon: number) => {
    try {
      await api.setImageGeo([id], lat, lon);
      onToast(i18n.t('kPlDropDone', { p0: lat.toFixed(3), p1: lon.toFixed(3) }));
      await refreshGeo();
    } catch (err) {
      onToast((err as Error).message, 'error');
    }
  };

  const top = useMemo(() => points.slice(0, 12), [points]);

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>{i18n.t('kfc1a7d3c')}</h3>
        <span className="hint" style={{ flex: 1 }}>
          {total ? i18n.t('k81813f9e', { p0: total, p1: points.length }) : '还没有 GPS 照片 · 可直接搜索地点，或拖放右侧照片补点'}
        </span>
        <button className="btn sm primary" title={i18n.t('kMgOpenHint')} onClick={() => setGlobeOpen(true)}>{i18n.t('kMgOpen')}</button>
        <button className="btn sm" disabled={busy || loading} onClick={() => void refreshGeo()}>{loading ? i18n.t('kbfb2e454') : i18n.t('k694fc5ef')}</button>
        <button className="btn sm ghost" disabled={busy} title={i18n.t('k24acd5d6')} onClick={() => void backfill()}>
          {busy ? i18n.t('k961476db') : i18n.t('kcf95fe8f')}
        </button>
      </div>

      {error && <div className="danger small" style={{ marginBottom: 10 }}>{i18n.t('ke6a72d57')}{error}</div>}

      <div className="pl-layout">
        <div className="card pl-map-card">
          <div className="pl-map pl-live">
            <MemoryGlobe embedded initialMode="map" reloadKey={geoRevision} onDropPhoto={assignGeo} onOpenPlace={onOpenPlace} />
          </div>
          <div className="hint pl-map-note">只写库内 GPS，不修改原图 EXIF；地点名搜索需联网，经纬度定位可直接使用</div>
        </div>

        <div className="card pl-place-list">
          <b style={{ fontSize: 13 }}>{i18n.t('kb5386cdc')}</b>
          {loading && !points.length && <div className="hint" style={{ marginTop: 8 }}>{i18n.t('k8b5015f0')}</div>}
          {!loading && !points.length && <div className="hint" style={{ marginTop: 8, lineHeight: 1.8 }}>{i18n.t('ke3c705a5')}</div>}
          {top.map((p) => (
            <button
              key={`${p.lat},${p.lon}`}
              className="btn sm ghost"
              style={{ display: 'flex', justifyContent: 'space-between', width: '100%', marginTop: 6, gap: 8 }}
              title={i18n.t('kea8e7de0')}
              onClick={() => onOpenPlace(`${p.lat - DELTA},${p.lon - DELTA},${p.lat + DELTA},${p.lon + DELTA}`, `${p.lat.toFixed(1)}°, ${p.lon.toFixed(1)}°`)}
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
          <select className="input" style={{ width: 'auto', minWidth: 170 }} value={day} onChange={(e) => setDay(e.target.value)} aria-label={i18n.t('kTrPickDay')}>
            <option value="">{i18n.t('kTrAll')}</option>
            {days.map((d) => <option key={d.day} value={d.day}>{d.day} · {i18n.t('kTrCount', { p0: d.n })}</option>)}
          </select>
          <span className="hint" style={{ flex: 1 }}>{i18n.t('kTrHint')}</span>
        </div>
        {trackLoading ? <div className="hint">{i18n.t('k8b5015f0')}</div> : <TrackPlayer points={track} />}
      </div>

      <TripDiary reloadKey={geoRevision} onToast={onToast} onGeoChanged={() => { void refreshGeo(); }} />
      {globeOpen && <MemoryGlobe onClose={() => setGlobeOpen(false)} onOpenPlace={onOpenPlace} />}
    </div>
  );
}
