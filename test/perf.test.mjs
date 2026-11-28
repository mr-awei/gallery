import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpuPercent,
  isAutoTune,
  loadLevel,
  perfSnapshot,
  resetPerfSampling,
  setAutoTune,
  tunedConcurrency,
} from '../server/lib/perf.js';

test('cpuPercent 首次采样为 0，之后永远落在 0-100', () => {
  resetPerfSampling();
  assert.equal(cpuPercent(), 0, '没有上一份样本时不能瞎报数字');
  for (let i = 0; i < 5; i += 1) {
    const v = cpuPercent();
    assert.ok(v >= 0 && v <= 100, `使用率越界：${v}`);
  }
});

test('loadLevel 只返回四种等级', () => {
  for (let i = 0; i < 3; i += 1) {
    assert.ok(['idle', 'normal', 'busy', 'hot'].includes(loadLevel()));
  }
});

test('关闭自动调优时并发就是基准值，不随负载浮动', () => {
  setAutoTune(false);
  assert.equal(isAutoTune(), false);
  const cases = [
    [1, { min: 1, max: 3 }],
    [2, { min: 1, max: 3 }],
    [4, { min: 1, max: 4 }],
  ];
  for (const [base, opts] of cases) {
    assert.equal(tunedConcurrency(base, opts), base);
  }
  setAutoTune(true);
});

test('开启自动调优时并发被夹在 min-max 内', () => {
  setAutoTune(true);
  const cases = [
    [2, { min: 1, max: 3 }],
    [2, { min: 1, max: 4 }],
    [4, { min: 2, max: 4 }],
    [1, { min: 1, max: 1 }],
  ];
  for (const [base, opts] of cases) {
    const n = tunedConcurrency(base, opts);
    assert.ok(n >= opts.min && n <= opts.max, `并发越界：base=${base} → ${n}`);
    assert.ok(Number.isInteger(n), '并发必须是整数');
  }
});

test('非法并发参数会被兜底，不会算出 0 或负数', () => {
  setAutoTune(true);
  assert.ok(tunedConcurrency(0) >= 1);
  assert.ok(tunedConcurrency(-5, { min: 1, max: 2 }) >= 1);
  // min 大于 max 时以 min 为准，仍要能开出至少 1 路
  assert.ok(tunedConcurrency(1, { min: 3, max: 1 }) >= 1);
});

test('perfSnapshot 的字段口径完整（不编 GPU 利用率这类拿不到的数）', () => {
  const s = perfSnapshot();
  assert.equal(typeof s.ts, 'number');
  assert.ok(s.cpu.cores >= 1);
  assert.ok(s.cpu.percent >= 0 && s.cpu.percent <= 100);
  assert.ok(s.mem.totalMB > 0);
  assert.ok(s.mem.usedPercent >= 0 && s.mem.usedPercent <= 100);
  assert.ok(s.mem.processRssMB > 0, '服务进程自身 RSS 必须是正数');
  assert.ok(s.eventLoop.meanMs >= 0);
  assert.ok(s.eventLoop.p99Ms >= 0);
  assert.ok(['idle', 'normal', 'busy', 'hot'].includes(s.level));
  assert.equal(typeof s.autoTune, 'boolean');
  assert.equal(typeof s.uptimeSec, 'number');
  // 队列与 GPU 由路由层补：快照本身不该夹带
  assert.equal('queues' in s, false);
  assert.equal('gpu' in s, false);
});
