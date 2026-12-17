/**
 * 行程档案（#10）：挂在「足迹地图」页下方。
 * - 左：有拍摄记录的日期列表；右：当天路线统计 + 照片书（点照片切换高光）+ 本地 AI 游记 + GPS 补齐推荐。
 * - 无 GPS 照片按前后拍摄时间插值 + 附近常拍点给出建议；只建议不落库，点「采用 / 全部采用」才写库内坐标。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import i18n from '../i18n';
import type { TripDetail, TripGeoSuggestion } from '../types';

type DayRow = { day: string; n: number; geo: number; title: string; hasStory: boolean };

const fmtDist = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m} m`);
const fmtTime = (s: string) => (s ? s.slice(11, 16) : '');

export default function TripDiary({
  onToast,
  onGeoChanged,
  reloadKey = 0,
}: {
  onToast: (m: string) => void;
  onGeoChanged?: () => void;
  reloadKey?: number;
}) {
  const [days, setDays] = useState<DayRow[]>([]);
  const [day, setDay] = useState('');
  const [detail, setDetail] = useState<TripDetail | null>(null);
  const [sugg, setSugg] = useState<TripGeoSuggestion[]>([]);
  const [title, setTitle] = useState('');
  const [story, setStory] = useState('');
  const [hl, setHl] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(false);

  const loadDays = useCallback(async () => {
    try {
      const r = await api.trips();
      setDays(r.trips || []);
      setDay((cur) => cur || r.trips?.[0]?.day || '');
    } catch {
      /* 无数据不影响地图 */
    }
  }, []);

  useEffect(() => {
    void loadDays();
  }, [loadDays, reloadKey]);

  const loadDay = useCallback(async (d: string) => {
    if (!d) return;
    setLoading(true);
    try {
      const r = await api.tripDetail(d);
      setDetail(r);
      setSugg(r.suggestions || []);
      setTitle(r.title || '');
      setStory(r.story || '');
      setHl(new Set(r.highlights || []));
    } catch (e) {
      onToast(String((e as Error)?.message || e));
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    if (day) void loadDay(day);
    else setDetail(null);
  }, [day, loadDay, reloadKey]);

  const toggleHl = (id: number) => {
    setHl((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onSave = async () => {
    if (!day || busy) return;
    setBusy('save');
    try {
      await api.tripSave(day, { title, story, highlights: [...hl] });
      onToast(i18n.t('kTripSaved'));
      void loadDays();
    } catch (e) {
      onToast(String((e as Error)?.message || e));
    } finally {
      setBusy('');
    }
  };

  const onStory = async () => {
    if (!day || busy) return;
    setBusy('story');
    try {
      const r = await api.tripStory(day);
      setStory(r.story || '');
      if (r.detail) {
        setDetail(r.detail);
        setHl(new Set(r.detail.highlights || []));
      }
      onToast(i18n.t(r.source === 'ai' ? 'kTripStoryAi' : 'kTripStoryLocal'));
      void loadDays();
    } catch (e) {
      onToast(String((e as Error)?.message || e));
    } finally {
      setBusy('');
    }
  };

  const applyGeo = async (items: { id: number; lat: number; lon: number }[]) => {
    if (!day || !items.length || busy) return;
    setBusy('geo');
    try {
      const r = await api.tripApplyGeo(day, items);
      onToast(i18n.t('kTripGeoApplied', { p0: r.updated }));
      await loadDay(day);
      onGeoChanged?.();
    } catch (e) {
      onToast(String((e as Error)?.message || e));
    } finally {
      setBusy('');
    }
  };

  const basisText = (s: TripGeoSuggestion) => {
    if (s.basis === 'interp') return i18n.t('kTripBasisInterp', { p0: fmtTime(s.prevAt), p1: fmtTime(s.nextAt) });
    if (s.basis === 'prev') return i18n.t('kTripBasisPrev', { p0: fmtTime(s.prevAt) });
    return i18n.t('kTripBasisNext', { p0: fmtTime(s.nextAt) });
  };

  const st = detail?.stats;

  return (
    <div className="card trip-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
        <b style={{ fontSize: 13 }}>{i18n.t('kTripTitle')}</b>
        <select
          className="input"
          style={{ width: 'auto', minWidth: 190 }}
          value={day}
          onChange={(e) => setDay(e.target.value)}
          aria-label={i18n.t('kTripPickDay')}
        >
          {!days.length && <option value="">{i18n.t('kTripEmpty')}</option>}
          {days.map((d) => (
            <option key={d.day} value={d.day}>
              {d.day} · {i18n.t('kTrCount', { p0: d.n })}
              {d.hasStory ? ' · ✎' : ''}
            </option>
          ))}
        </select>
        <span className="hint" style={{ flex: 1 }}>{i18n.t('kTripHint')}</span>
      </div>

      {!days.length ? (
        <div className="hint">{i18n.t('kTripNoDays')}</div>
      ) : loading && !detail ? (
        <div className="hint">{i18n.t('k8b5015f0')}</div>
      ) : detail && st ? (
        <div className="trip-grid">
          <div className="trip-main">
            <input
              className="input"
              style={{ width: '100%', marginBottom: 8 }}
              value={title}
              maxLength={120}
              placeholder={i18n.t('kTripTitlePh')}
              onChange={(e) => setTitle(e.target.value)}
            />
            <div className="trip-stats">
              <span>{i18n.t('kTripStatPhotos', { p0: st.count })}</span>
              <span>{i18n.t('kTripStatGeo', { p0: st.geoCount })}</span>
              <span>{i18n.t('kTripStatDist', { p0: fmtDist(st.distanceM) })}</span>
              <span>
                {fmtTime(st.startAt)} – {fmtTime(st.endAt)}
              </span>
            </div>

            <div className="trip-sec-title">{i18n.t('kTripBookTitle', { p0: hl.size })}</div>
            <div className="trip-book">
              {detail.photos.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`trip-thumb${hl.has(p.id) ? ' on' : ''}`}
                  title={i18n.t('kTripToggleHl')}
                  onClick={() => toggleHl(p.id)}
                >
                  <img src={`/api/images/${p.id}/thumb`} alt={p.title} loading="lazy" />
                  {hl.has(p.id) && <span className="trip-mark">★</span>}
                  {!!p.rating && <span className="trip-rate">{p.rating}</span>}
                  <span className="trip-time">{fmtTime(p.takenAt)}</span>
                </button>
              ))}
            </div>

            <div className="trip-sec-title" style={{ marginTop: 12 }}>
              {i18n.t('kTripStoryTitle')}
            </div>
            <textarea
              className="input trip-story"
              rows={5}
              value={story}
              placeholder={i18n.t('kTripStoryPh')}
              onChange={(e) => setStory(e.target.value)}
            />
            <div className="trip-actions">
              <button className="btn sm primary" disabled={!!busy} onClick={() => void onStory()}>
                {busy === 'story' ? i18n.t('kTripWriting') : i18n.t('kTripWriteAi')}
              </button>
              <button className="btn sm" disabled={!!busy} onClick={() => void onSave()}>
                {busy === 'save' ? i18n.t('k8b5015f0') : i18n.t('kTripSave')}
              </button>
            </div>

            <div className="trip-sec-title" style={{ marginTop: 12 }}>
              {i18n.t('kTripGeoSec', { p0: sugg.length })}
            </div>
            {!sugg.length ? (
              <div className="hint">{i18n.t('kTripGeoNone')}</div>
            ) : (
              <>
                <div className="hint" style={{ marginBottom: 6 }}>{i18n.t('kTripGeoHint')}</div>
                {sugg.length > 1 && (
                  <button
                    className="btn sm"
                    style={{ marginBottom: 8 }}
                    disabled={!!busy}
                    onClick={() => void applyGeo(sugg.map((s) => ({ id: s.id, lat: s.lat, lon: s.lon })))}
                  >
                    {i18n.t('kTripGeoAll', { p0: sugg.length })}
                  </button>
                )}
                <div className="trip-geo-list">
                  {sugg.map((s) => (
                    <div key={s.id} className="trip-geo-row">
                      <img src={`/api/images/${s.id}/thumb`} alt={s.title} loading="lazy" />
                      <div className="trip-geo-info">
                        <div>
                          <b>{fmtTime(s.takenAt) || s.takenAt}</b> · {basisText(s)} → {s.lat.toFixed(5)}°, {s.lon.toFixed(5)}°
                        </div>
                        <div className="hint">
                          {i18n.t('kTripGeoSpot', { p0: s.spot.lat.toFixed(2), p1: s.spot.lon.toFixed(2), p2: s.spot.n })}
                        </div>
                      </div>
                      <button
                        className="btn sm primary"
                        disabled={!!busy}
                        onClick={() => void applyGeo([{ id: s.id, lat: s.lat, lon: s.lon }])}
                      >
                        {i18n.t('kTripGeoUse')}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}