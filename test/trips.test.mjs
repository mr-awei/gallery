import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 行程档案（#10）核心不变量：
// 1) 纯函数：球面距离、按前后时间线性插值。
// 2) 按天聚合：张数 / GPS 数 / 里程；高光默认取评分高的。
// 3) 无 GPS 照片：只对前后 12 小时内有带 GPS 照片的给出建议，只建议不落库；采用后才写库。
// 4) 游记：未配置 AI 时降级本地模板并存进 trips。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tuku-trips-'));
process.env.TUKU_USER_DATA = tmp;
process.env.TUKU_DATA_DIR = path.join(tmp, 'data');
process.env.TUKU_DEFAULT_STORAGE_DIR = path.join(tmp, 'storage');
process.env.TUKU_THUMB_WIDTH = '320';

const {
  haversineM,
  interpolateGeo,
  listTripDays,
  getTripDetail,
  suggestTripGeo,
  saveTrip,
  generateTripStory,
  applyTripGeo,
  localStory,
} = await import('../server/lib/trips.js');
const { db } = await import('../server/db.js');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* Windows：sqlite 句柄未释放时删不掉 */
  }
});

let seq = 0;
function addPhoto({ title = 'p', takenAt, lat = null, lon = null, rating = 0, favorite = 0 }) {
  seq++;
  const info = db
    .prepare(
      `INSERT INTO images(title, abs_path, created_at, taken_at, gps_lat, gps_lon, media_kind, rating, favorite)
       VALUES (?, ?, ?, ?, ?, ?, 'image', ?, ?)`
    )
    .run(title, `E:/fake/trip-${seq}.jpg`, new Date().toISOString(), takenAt, lat, lon, rating, favorite);
  return Number(info.lastInsertRowid);
}

test('haversineM：纬度 1° 约 111km，同点 0', () => {
  const d = haversineM(22.5, 113.9, 23.5, 113.9);
  assert.ok(d > 110000 && d < 112500, `got ${d}`);
  assert.equal(haversineM(22.5, 113.9, 22.5, 113.9), 0);
});

test('interpolateGeo：前后都有按时间比例插值，只有一侧沿用一侧，都没有返回 null', () => {
  const mid = interpolateGeo(1500, { lat: 10, lon: 20, ms: 1000 }, { lat: 20, lon: 40, ms: 2000 });
  assert.equal(mid.basis, 'interp');
  assert.ok(Math.abs(mid.lat - 15) < 1e-9 && Math.abs(mid.lon - 30) < 1e-9);
  const onlyPrev = interpolateGeo(1500, { lat: 10, lon: 20, ms: 1000 }, null);
  assert.deepEqual(onlyPrev, { lat: 10, lon: 20, basis: 'prev' });
  const onlyNext = interpolateGeo(1500, null, { lat: 20, lon: 40, ms: 2000 });
  assert.deepEqual(onlyNext, { lat: 20, lon: 40, basis: 'next' });
  assert.equal(interpolateGeo(1500, null, null), null);
});

test('按天聚合：张数、GPS 数、里程、自动高光优先评分高的', () => {
  const day = '2026-12-01';
  const a = addPhoto({ title: 'a', takenAt: `${day} 10:00:00`, lat: 22.5, lon: 113.9, rating: 2 });
  const b = addPhoto({ title: 'b', takenAt: `${day} 10:20:00`, lat: 22.5, lon: 113.91, rating: 5 });
  addPhoto({ title: 'c', takenAt: `${day} 10:40:00`, lat: 22.51, lon: 113.91, rating: 3 });
  // 另一天不应混进来
  addPhoto({ title: 'x', takenAt: '2026-12-02 09:00:00', lat: 30, lon: 120 });

  const days = listTripDays();
  const row = days.find((d) => d.day === day);
  assert.equal(row.n, 3);
  assert.equal(row.geo, 3);
  assert.equal(row.startAt, `${day} 10:00:00`);
  assert.equal(row.endAt, `${day} 10:40:00`);

  const detail = getTripDetail(day);
  assert.equal(detail.photos.length, 3);
  assert.ok(detail.stats.distanceM > 1000, `distance ${detail.stats.distanceM}`);
  assert.equal(detail.highlights[0], b, '5 星照片排第一');
  assert.equal(detail.highlights.length, 3);
  assert.ok(detail.photos.some((p) => p.id === a));
});

test('无 GPS 补齐建议：前后 12 小时内的按时间插值 + 附近常拍点；太远的直接不给；只建议不落库', () => {
  const day = '2026-12-03';
  addPhoto({ title: 'g1', takenAt: `${day} 10:00:00`, lat: 22.5, lon: 113.9 });
  const mid = addPhoto({ title: 'm', takenAt: `${day} 10:30:00` });
  addPhoto({ title: 'g2', takenAt: `${day} 11:00:00`, lat: 22.6, lon: 114.0 });
  // 第二天下午的未定位照片：前后 12h 内没有任何 GPS 照片 → 不给建议
  const far = addPhoto({ title: 'far', takenAt: '2026-12-05 12:00:00' });

  const sugg = suggestTripGeo(day);
  assert.equal(sugg.length, 1);
  const s = sugg[0];
  assert.equal(s.id, mid);
  assert.equal(s.basis, 'interp');
  assert.ok(Math.abs(s.lat - 22.55) < 1e-3, `lat ${s.lat}`);
  assert.ok(Math.abs(s.lon - 113.95) < 1e-3, `lon ${s.lon}`);
  assert.ok(s.spot.n >= 2, `nearby hotspot ${s.spot.n}`);

  const before = db.prepare('SELECT gps_lat FROM images WHERE id = ?').get(mid);
  assert.equal(before.gps_lat, null, '只建议不落库');
  assert.equal(suggestTripGeo('2026-12-05').length, 0);
  assert.ok(far > 0);
});

test('无 GPS 补齐建议：跨午夜也能用前后 12 小时内的锚点', () => {
  const day = '2026-12-10';
  addPhoto({ title: 'prev', takenAt: '2026-12-09 23:30:00', lat: 10, lon: 20 });
  const mid = addPhoto({ title: 'mid', takenAt: `${day} 00:30:00` });
  addPhoto({ title: 'next', takenAt: `${day} 01:30:00`, lat: 12, lon: 24 });
  const s = suggestTripGeo(day).find((x) => x.id === mid);
  assert.ok(s, '跨午夜锚点应给出建议');
  assert.equal(s.basis, 'interp');
  assert.ok(Math.abs(s.lat - 11) < 1e-3 && Math.abs(s.lon - 22) < 1e-3, JSON.stringify(s));
});

test('采用补齐建议：写入库内坐标并标记 gps_checked，之后不再出现在建议里', () => {
  const day = '2026-12-03';
  const s = suggestTripGeo(day)[0];
  const r = applyTripGeo([{ id: s.id, lat: s.lat, lon: s.lon }, { id: 999999, lat: 1, lon: 2 }, { id: s.id, lat: 200, lon: 0 }]);
  assert.equal(r.updated, 1);
  const row = db.prepare('SELECT gps_lat, gps_lon, gps_checked FROM images WHERE id = ?').get(s.id);
  assert.ok(Math.abs(row.gps_lat - s.lat) < 1e-6);
  assert.equal(row.gps_checked, 1);
  assert.equal(suggestTripGeo(day).length, 0);
});

test('保存行程 + 未配置 AI 时本地模板写游记并自动落库', async () => {
  const day = '2026-12-01';
  saveTrip(day, { title: '海边', highlights: [] });
  const d1 = getTripDetail(day);
  assert.equal(d1.title, '海边');
  assert.equal(d1.highlights.length, 0, '显式保存空高光后不再自动填充');

  const r = await generateTripStory(day);
  assert.equal(r.source, 'local');
  assert.ok(r.story.includes('3 张'), r.story);
  assert.ok(localStory(d1).includes('公里') || localStory(d1).includes('GPS'));
  const saved = db.prepare('SELECT story FROM trips WHERE day = ?').get(day);
  assert.equal(saved.story, r.story);
  assert.ok(listTripDays().find((x) => x.day === day).hasStory);

  // 部分更新：只改标题，不动游记
  saveTrip(day, { title: '海边日落' });
  assert.equal(db.prepare('SELECT story FROM trips WHERE day = ?').get(day).story, r.story);
});