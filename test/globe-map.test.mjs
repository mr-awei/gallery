import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clusterPoints,
  gcj02ToWgs84,
  globeToMapZ,
  latToWorldY,
  lonToWorldX,
  outOfChina,
  parseLatLon,
  projectGlobe,
  projectRing,
  rotateLonByTime,
  unprojectGlobe,
  wgs84ToGcj02,
  worldXToLon,
  worldYToLat,
} from '../web/src/lib/globe-map.ts';

// 3D 回忆地图（#11）纯数学不变量：
// 1) 正交球面投影：球心正对点落在画布中心，背面点不可见；屏幕→经纬度可逆。
// 2) 可见半球多边形裁剪：正面环保留，背面环为空。
// 3) Web Mercator 瓦片坐标可逆、z=0 时世界为 256×256。
// 4) WGS84→GCJ-02：中国境内有几百米偏移、境外不变，往返误差 < 1m。
// 5) 屏幕空间聚类：近点并簇、远点分簇、null 忽略、大簇在前。

const view = { lon0: 113.75, lat0: 23.0, cx: 600, cy: 400, R: 300 };

test('projectGlobe：球心正对点落在画布中心；对跖点在背面；反投影可逆', () => {
  const c = projectGlobe(23.0, 113.75, view);
  assert.ok(Math.abs(c.x - 600) < 1e-6 && Math.abs(c.y - 400) < 1e-6);
  assert.equal(c.visible, true);
  const back = projectGlobe(-23.0, 113.75 - 180, view);
  assert.equal(back.visible, false);

  for (const [lat, lon] of [[30, 120], [10, 100], [23, 114], [-15, 130]]) {
    const p = projectGlobe(lat, lon, view);
    assert.equal(p.visible, true, `${lat},${lon} 应该可见`);
    const back2 = unprojectGlobe(p.x, p.y, view);
    assert.ok(back2, '反投影不应为空');
    assert.ok(Math.abs(back2.lat - lat) < 1e-6, `lat ${lat} → ${back2.lat}`);
    assert.ok(Math.abs(back2.lon - lon) < 1e-6, `lon ${lon} → ${back2.lon}`);
  }
  assert.equal(unprojectGlobe(600 + 301, 400, view), null, '球外返回 null');
});

test('projectRing：正对球心的环完整保留，背面的环裁成空', () => {
  const front = [
    [110, 20],
    [118, 20],
    [118, 26],
    [110, 26],
  ];
  const pf = projectRing(front, view);
  assert.equal(pf.length, 4);
  for (const p of pf) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));

  const back = [
    [-70, -20],
    [-62, -20],
    [-62, -26],
    [-70, -26],
  ];
  assert.equal(projectRing(back, view).length, 0);

  // 横跨可见/不可见边界的环：会被裁剪但仍有顶点（不崩、不空）
  const cross = [
    [60, 0],
    [160, 0],
    [160, 20],
    [60, 20],
  ];
  const pc = projectRing(cross, view);
  assert.ok(pc.length >= 3);
});

test('Web Mercator：z=0 世界 256×256，经纬度 ↔ 世界像素可逆，纬度 0 → y=128', () => {
  assert.equal(lonToWorldX(-180, 0), 0);
  assert.equal(lonToWorldX(180, 0), 256);
  assert.ok(Math.abs(latToWorldY(0, 0) - 128) < 1e-9);
  for (const z of [0, 3.5, 10, 19]) {
    for (const [lat, lon] of [[22.75, 113.75], [-33.86, 151.2], [51.5, -0.12], [0, 0], [60, 179.9]]) {
      const x = lonToWorldX(lon, z);
      const y = latToWorldY(lat, z);
      assert.ok(Math.abs(worldXToLon(x, z) - lon) < 1e-9);
      assert.ok(Math.abs(worldYToLat(y, z) - lat) < 1e-9);
    }
  }
  // 纬度越高 y 越小（北在上）
  assert.ok(latToWorldY(45, 10) < latToWorldY(0, 10));
});

test('WGS84→GCJ-02：东莞境内有几百米偏移、境外不变；往返误差足够小', () => {
  const lat = 22.75;
  const lon = 113.75;
  assert.equal(outOfChina(lat, lon), false);
  const g = wgs84ToGcj02(lat, lon);
  const dLatM = (g.lat - lat) * 111320;
  const dLonM = (g.lon - lon) * 111320 * Math.cos((lat * Math.PI) / 180);
  const dist = Math.hypot(dLatM, dLonM);
  assert.ok(dist > 100 && dist < 900, `offset ${dist}m`);

  const back = gcj02ToWgs84(g.lat, g.lon);
  assert.ok(Math.abs(back.lat - lat) < 1e-5, `lat back ${back.lat}`);
  assert.ok(Math.abs(back.lon - lon) < 1e-5, `lon back ${back.lon}`);

  // 东京：境外原样返回
  assert.deepEqual(wgs84ToGcj02(35.68, 139.69), { lat: 35.68, lon: 139.69 });
  assert.deepEqual(gcj02ToWgs84(35.68, 139.69), { lat: 35.68, lon: 139.69 });
});

test('globeToMapZ：地球放大到上限切街道地图时，Mercator 级别落在合理的 5~8 级且随放大倍数单调', () => {
  const z8 = globeToMapZ(1200, 800, 8, 23);
  assert.ok(z8 >= 5 && z8 <= 8, `z=${z8}`);
  const z6 = globeToMapZ(1200, 800, 6, 23);
  assert.ok(z6 < z8, '球面放大越多，切过去的级别越高');
  assert.ok(globeToMapZ(800, 500, 8, 23) >= 2.6);
  assert.ok(globeToMapZ(1920, 1080, 8, 0) <= 8);
});

test('rotateLonByTime：地球自转方向经度递增，1 分钟正好一圈并跨 180° 归一化', () => {
  assert.ok(Math.abs(rotateLonByTime(105, 60000) - 105) < 1e-9);
  assert.ok(Math.abs(rotateLonByTime(105, 15000) - 195) < 1e-9 || Math.abs(rotateLonByTime(105, 15000) + 165) < 1e-9);
  assert.ok(Math.abs(rotateLonByTime(170, 5000) + 160) < 1e-9);
  assert.equal(rotateLonByTime(105, -1000), 105);
});

test('parseLatLon：支持逗号/中文逗号/空格，拒绝地名与越界坐标', () => {
  assert.deepEqual(parseLatLon('23.02067,113.7518'), { lat: 23.02067, lon: 113.7518 });
  assert.deepEqual(parseLatLon('23.02067，113.7518'), { lat: 23.02067, lon: 113.7518 });
  assert.deepEqual(parseLatLon('-33.8688 151.2093'), { lat: -33.8688, lon: 151.2093 });
  assert.equal(parseLatLon('广州塔'), null);
  assert.equal(parseLatLon('91,113'), null);
  assert.equal(parseLatLon('23,181'), null);
});

test('clusterPoints：近点并簇、远点分簇、null 剔除、大簇排前且坐标取均值', () => {
  const pts = [
    { id: 1, lat: 20, lon: 100 },
    { id: 2, lat: 20.0001, lon: 100.0001 },
    { id: 3, lat: 21, lon: 101 },
    { id: 4, lat: 22, lon: 102 },
    { id: 5, lat: 30, lon: 110 },
  ];
  const project = (p) => (p.id === 5 ? null : { x: (p.lon - 100) * 100, y: (p.lat - 20) * 100 });
  const cs = clusterPoints(pts, project, 44);
  assert.equal(cs.length, 3);
  assert.equal(cs[0].count, 2, '最大的簇排在最前');
  assert.deepEqual(
    cs[0].photos.map((p) => p.id).sort(),
    [1, 2]
  );
  assert.ok(Math.abs(cs[0].lat - 20.00005) < 1e-9);
  assert.ok(Math.abs(cs[0].x - 0.005) < 1e-6, '簇屏幕坐标取成员均值');
  assert.ok(!cs.some((c) => c.photos.some((p) => p.id === 5)), '投影为 null 的点被剔除');
});