import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFaceLandmarks, normalizeLandmarks, parseLandmarks } from '../server/face/landmarks.js';

test('normalizeLandmarks：SCRFD 像素点归一化，坏输入不写库', () => {
  const points = normalizeLandmarks([[100, 80], [200, 80], [150, 130]], 400, 300);
  assert.deepEqual(points[0], [0.25, 80 / 300]);
  assert.deepEqual(points[1], [0.5, 80 / 300]);
  assert.equal(normalizeLandmarks([], 400, 300), null);
  assert.equal(normalizeLandmarks([[100, 80]], 0, 300), null);
  assert.deepEqual(parseLandmarks(JSON.stringify(points)), points);
  assert.equal(parseLandmarks('{broken'), null);
  assert.equal(parseLandmarks('[1,2]'), null);
});

test('matchFaceLandmarks：最高 IoU 一对一匹配，只更新已有 face id', () => {
  const existing = [
    { id: 11, box: [0.1, 0.1, 0.3, 0.4] },
    { id: 12, box: [0.6, 0.1, 0.8, 0.4] },
  ];
  const detected = [
    { box: [0.61, 0.11, 0.81, 0.41], kps: [[256, 80], [296, 80]] },
    { box: [0.11, 0.11, 0.31, 0.41], kps: [[56, 80], [96, 80]] },
  ];
  const matches = matchFaceLandmarks(existing, detected, 400, 300);
  assert.equal(matches.length, 2);
  assert.equal(matches.find((m) => m.id === 11).landmarks[0][0], 56 / 400);
  assert.equal(matches.find((m) => m.id === 12).landmarks[0][0], 256 / 400);
});

test('matchFaceLandmarks：低重叠不指错眼位，同一张检测脸不重复使用', () => {
  const existing = [
    { id: 1, box: [0.1, 0.1, 0.3, 0.4] },
    { id: 2, box: [0.12, 0.12, 0.32, 0.42] },
  ];
  const detected = [{ box: [0.1, 0.1, 0.3, 0.4], kps: [[56, 80], [96, 80]] }];
  assert.equal(matchFaceLandmarks(existing, detected, 400, 300).length, 1);
  assert.equal(matchFaceLandmarks([{ id: 3, box: [0.7, 0.7, 0.9, 0.9] }], detected, 400, 300).length, 0);
});
