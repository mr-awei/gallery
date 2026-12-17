// @ts-check
/**
 * 行程档案（#10）：每天一条 —— 路线与里程、照片书（当天全部照片 + 高光）、GPS 补齐建议、
 * 本地 AI 游记（配置了 OpenAI 兼容的本地/私有 AI 就走模型，否则用确定性模板，离线也能出稿）。
 *
 * 设计取舍：
 * - 不落磁盘文件：路线/统计从 images 现算（gps_lat/gps_lon/taken_at），文字与高光选择存 trips 表。
 * - 无 GPS 照片的补齐建议（suggestTripGeo）：找时间上最近的前、后两张有 GPS 的照片，
 *   按拍摄时间做线性插值（只在前后各 ≤12 小时内才给出，避免跨天瞎猜）；
 *   同时给出「附近常拍点」（按时间锚点坐标聚到 0.05°，约 5km）作为景点参考信息。
 *   一律只给建议，用户点「采用」才写库（写入库内坐标，不改原图 EXIF 字节）。
 */
import { db } from '../db.js';
import { aiStatus, chat } from '../ai.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(s) {
  return DAY_RE.test(String(s || ''));
}

/** 两点球面距离（米） */
export function haversineM(aLat, aLon, bLat, bLon) {
  const R = 6371000;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** 'YYYY-MM-DD HH:MM:SS' → 毫秒（按本地时间解析；无效返回 NaN） */
export function parseMs(s) {
  const t = Date.parse(String(s || '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : NaN;
}

/** 按前后两张有 GPS 的照片时间戳线性插值（纯函数，便于单测） */
export function interpolateGeo(targetMs, prev, next) {
  if (!prev && !next) return null;
  if (!prev) return { lat: next.lat, lon: next.lon, basis: 'next' };
  if (!next) return { lat: prev.lat, lon: prev.lon, basis: 'prev' };
  const span = next.ms - prev.ms;
  const f = span > 0 ? Math.min(1, Math.max(0, (targetMs - prev.ms) / span)) : 0.5;
  return { lat: prev.lat + (next.lat - prev.lat) * f, lon: prev.lon + (next.lon - prev.lon) * f, basis: 'interp' };
}

const r6 = (v) => Math.round(v * 1e6) / 1e6;
const hhmm = (s) => String(s || '').slice(11, 16);

/** 每天一行：张数 / 有 GPS 数 / 高光候选数 / 起止时间 / 封面 / 已存标题与游记 */
export function listTripDays() {
  const rows = db
    .prepare(
      `SELECT substr(taken_at, 1, 10) AS day, COUNT(*) AS n,
              SUM(CASE WHEN gps_lat IS NOT NULL AND gps_lon IS NOT NULL THEN 1 ELSE 0 END) AS geo,
              SUM(CASE WHEN rating >= 4 OR favorite = 1 THEN 1 ELSE 0 END) AS hi,
              MIN(taken_at) AS startAt, MAX(taken_at) AS endAt, MIN(id) AS coverId
         FROM images
        WHERE taken_at <> '' AND media_kind = 'image'
        GROUP BY day
        ORDER BY day DESC
        LIMIT 400`
    )
    .all();
  const saved = new Map(db.prepare('SELECT day, title, story FROM trips').all().map((r) => [r.day, r]));
  return rows.map((r) => ({
    ...r,
    title: saved.get(r.day)?.title || '',
    hasStory: !!String(saved.get(r.day)?.story || '').trim(),
  }));
}

/** 当天行程详情：照片书 + 路线统计 + 高光；saved 里的标题/游记/高光优先 */
export function getTripDetail(day) {
  const photos = db
    .prepare(
      `SELECT i.id, i.title, i.taken_at AS takenAt, i.gps_lat AS lat, i.gps_lon AS lon,
              i.rating, i.favorite, i.width, i.height, s.overall AS pickOverall, s.recommend AS pickRecommend
         FROM images i LEFT JOIN image_scores s ON s.image_id = i.id
        WHERE substr(i.taken_at, 1, 10) = ? AND i.media_kind = 'image'
        ORDER BY i.taken_at ASC, i.id ASC
        LIMIT 500`
    )
    .all(day);
  const geo = photos.filter((p) => p.lat != null && p.lon != null);
  let distanceM = 0;
  for (let i = 1; i < geo.length; i++) distanceM += haversineM(geo[i - 1].lat, geo[i - 1].lon, geo[i].lat, geo[i].lon);
  const saved = db.prepare('SELECT * FROM trips WHERE day = ?').get(day);
  let highlights = [];
  if (saved?.highlights) {
    try {
      highlights = (JSON.parse(saved.highlights) || []).map(Number).filter(Number.isInteger);
    } catch {
      highlights = [];
    }
  }
  // 只有从未保存过高光（highlights 为空串）才自动挑；显式保存成 [] 表示用户清空了，不再回填
  if (saved?.highlights === '' || !saved?.highlights) {
    // 自动高光：评分高 / 收藏 / 离线 AI 推荐优先，取前 6
    highlights = photos
      .slice()
      .sort(
        (a, b) =>
          b.rating - a.rating ||
          Number(!!b.pickRecommend) - Number(!!a.pickRecommend) ||
          (b.pickOverall || 0) - (a.pickOverall || 0) ||
          Number(!!b.favorite) - Number(!!a.favorite)
      )
      .slice(0, Math.min(6, photos.length))
      .map((p) => p.id);
  }
  return {
    day,
    title: saved?.title || '',
    story: saved?.story || '',
    photos,
    highlights,
    stats: {
      count: photos.length,
      geoCount: geo.length,
      distanceM: Math.round(distanceM),
      startAt: photos[0]?.takenAt || '',
      endAt: photos[photos.length - 1]?.takenAt || '',
      start: geo[0] ? { lat: geo[0].lat, lon: geo[0].lon } : null,
      end: geo.length ? { lat: geo[geo.length - 1].lat, lon: geo[geo.length - 1].lon } : null,
    },
  };
}

/**
 * 无 GPS 照片的补齐建议（只建议不落库）：
 * 找时间上最近的前、后两张带 GPS 的照片（各 ≤ maxGapHours 小时），按时间线性插值；
 * 另附「附近常拍点」：以时间锚点坐标聚到 0.05° 的已有 GPS 照片数（景点热度参考）。
 */
export function suggestTripGeo(day, { maxGapHours = 12 } = {}) {
  const missing = db
    .prepare(
      `SELECT id, title, taken_at AS takenAt FROM images
        WHERE substr(taken_at, 1, 10) = ? AND media_kind = 'image' AND taken_at <> ''
          AND (gps_lat IS NULL OR gps_lon IS NULL)
        ORDER BY taken_at ASC, id ASC`
    )
    .all(day);
  if (!missing.length) return [];
  const maxGap = maxGapHours * 3600 * 1000;
  const geoAll = db
    .prepare(
      `SELECT id, title, gps_lat AS lat, gps_lon AS lon, taken_at AS takenAt FROM images
        WHERE gps_lat IS NOT NULL AND gps_lon IS NOT NULL AND taken_at <> ''
          AND substr(taken_at, 1, 10) BETWEEN date(?, '-1 day') AND date(?, '+1 day')
        ORDER BY taken_at ASC, id ASC`
    )
    .all(day, day);
  if (!geoAll.length) return [];
  const gt = geoAll.map((g) => parseMs(g.takenAt));
  const countSpot = db.prepare(
    `SELECT COUNT(*) AS n FROM images WHERE gps_lat BETWEEN ? AND ? AND gps_lon BETWEEN ? AND ?`
  );
  const out = [];
  for (const m of missing) {
    const t = parseMs(m.takenAt);
    if (!Number.isFinite(t)) continue;
    let prev = null;
    let next = null;
    for (let i = 0; i < geoAll.length; i++) {
      if (!Number.isFinite(gt[i]) || gt[i] === t) continue;
      if (gt[i] < t) prev = geoAll[i];
      else if (gt[i] > t) {
        next = geoAll[i];
        break;
      }
    }
    if (prev && t - parseMs(prev.takenAt) > maxGap) prev = null;
    if (next && parseMs(next.takenAt) - t > maxGap) next = null;
    if (!prev && !next) continue;
    const s = interpolateGeo(
      t,
      prev ? { lat: prev.lat, lon: prev.lon, ms: parseMs(prev.takenAt) } : null,
      next ? { lat: next.lat, lon: next.lon, ms: parseMs(next.takenAt) } : null
    );
    if (!s) continue;
    // 附近常拍点（景点热度参考）：以时间锚点坐标聚到 0.05°（约 5km）
    const anchor = prev || next;
    const cellLat = Math.round(anchor.lat / 0.05) * 0.05;
    const cellLon = Math.round(anchor.lon / 0.05) * 0.05;
    const nearby = Number(countSpot.get(cellLat - 0.05, cellLat + 0.05, cellLon - 0.05, cellLon + 0.05)?.n || 0);
    out.push({
      id: m.id,
      title: m.title,
      takenAt: m.takenAt,
      lat: r6(s.lat),
      lon: r6(s.lon),
      basis: s.basis,
      prevAt: prev?.takenAt || '',
      nextAt: next?.takenAt || '',
      anchorTitle: anchor.title || '',
      spot: { lat: Math.round(cellLat * 100) / 100, lon: Math.round(cellLon * 100) / 100, n: nearby },
    });
  }
  return out;
}

/** 保存每天的文字/标题/高光（未传的字段保持原值） */
export function saveTrip(day, patch = {}) {
  const cur = db.prepare('SELECT * FROM trips WHERE day = ?').get(day);
  const now = new Date().toISOString();
  const title = patch.title !== undefined ? String(patch.title).slice(0, 120) : cur?.title || '';
  const story = patch.story !== undefined ? String(patch.story).slice(0, 20000) : cur?.story || '';
  const highlights =
    patch.highlights !== undefined
      ? JSON.stringify(
          (Array.isArray(patch.highlights) ? patch.highlights : [])
            .map(Number)
            .filter((n) => Number.isInteger(n) && n > 0)
            .slice(0, 30)
        )
      : cur?.highlights || '';
  const detail = getTripDetail(day);
  db.prepare(
    `INSERT INTO trips(day, title, story, highlights, distance_m, photo_count, created_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(day) DO UPDATE SET
       title=excluded.title, story=excluded.story, highlights=excluded.highlights,
       distance_m=excluded.distance_m, photo_count=excluded.photo_count`
  ).run(day, title, story, highlights, detail.stats.distanceM, detail.stats.count, now);
  return getTripDetail(day);
}

/** 无 AI 时的确定性游记模板（纯函数，可单测）：只陈述事实，不编地名 */
export function localStory(detail) {
  const s = detail.stats;
  if (!s.count) return '这一天没有留下照片。';
  const parts = [];
  const span = hhmm(s.startAt) && hhmm(s.endAt) ? `，从 ${hhmm(s.startAt)} 一直延续到 ${hhmm(s.endAt)}` : '';
  parts.push(`这一天共拍了 ${s.count} 张照片${span}，其中 ${s.geoCount} 张带有 GPS 定位。`);
  if (s.distanceM > 0) parts.push(`按拍摄顺序连起来，行程移动约 ${(s.distanceM / 1000).toFixed(2)} 公里。`);
  const ids = new Set(detail.highlights || []);
  const hls = detail.photos.filter((p) => ids.has(p.id)).slice(0, 6);
  if (hls.length) {
    const bits = hls.map((p) => {
      const tags = [];
      if (p.rating >= 4) tags.push(`★${p.rating}`);
      if (p.pickRecommend) tags.push('离线 AI 推荐');
      else if (p.favorite) tags.push('收藏');
      return `${hhmm(p.takenAt) || p.title}${tags.length ? `（${tags.join(' · ')}）` : ''}`;
    });
    parts.push(`高光时刻落在 ${bits.join('、')}。`);
  }
  return parts.join('');
}

/** 本地 AI 写游记：配置了可用的本地/私有 AI 就调模型（失败降级），否则走确定性模板；写完即保存 */
export async function generateTripStory(day) {
  const detail = getTripDetail(day);
  let story = '';
  let source = 'local';
  if (aiStatus().ready) {
    try {
      const facts = {
        day,
        photos: detail.stats.count,
        geoPhotos: detail.stats.geoCount,
        distanceKm: Math.round((detail.stats.distanceM / 1000) * 100) / 100,
        from: detail.stats.startAt,
        to: detail.stats.endAt,
        highlightTimes: detail.photos
          .filter((p) => detail.highlights.includes(p.id))
          .slice(0, 8)
          .map((p) => ({ time: p.takenAt, rating: p.rating, favorite: !!p.favorite, pick: p.pickRecommend ? 'recommended' : '' })),
      };
      const content = await chat(
        [
          {
            role: 'system',
            content:
              '你是摄影师的旅行编辑。根据给定的事实数据，用中文写一段 150~250 字的当天游记，突出路线节奏与高光照片。只能引用给定数据，不要编造具体地名或未发生的事件。',
          },
          { role: 'user', content: JSON.stringify(facts) },
        ],
        { timeout: 60000 }
      );
      story = String(content || '').trim();
      if (story) source = 'ai';
    } catch {
      /* AI 不可用/超时：降级本地模板 */
    }
  }
  if (!story) story = localStory(detail);
  saveTrip(day, { story });
  return { ok: true, day, story, source };
}

/** 把用户确认的补齐点位写进库内坐标（不改原图 EXIF 字节） */
export function applyTripGeo(items) {
  const stmt = db.prepare('UPDATE images SET gps_lat = ?, gps_lon = ?, gps_checked = 1 WHERE id = ?');
  let updated = 0;
  for (const it of Array.isArray(items) ? items.slice(0, 200) : []) {
    const id = Number(it?.id);
    const lat = Number(it?.lat);
    const lon = Number(it?.lon);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    updated += stmt.run(r6(lat), r6(lon), id).changes;
  }
  return { ok: true, updated };
}