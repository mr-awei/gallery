import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  buildUpscaleArgs,
  progressPercent,
  resolveCuganDenoise,
  spawnUpscaleProcess,
} from '../server/lib/ai-invoke.js';

/**
 * AI 调用的契约测试：只验「我们交给 exe 什么」和「exe 回来什么算成功/失败」。
 * 不启动真实进程（运行库 43MB，CI 上也没有 GPU），用假 spawn 覆盖全部分支。
 */

/** 最小的假子进程：stdout/stderr 都是 EventEmitter，kill 时回一个非 0 退出码 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit('close', 1);
  };
  return child;
}

function spawnOf(child, calls = []) {
  return (exe, args, opts) => {
    calls.push({ exe, args, opts });
    return child;
  };
}

test('realesrgan 参数：-n 是模型名，-s 是倍率，tile 只在非 0 时追加', () => {
  assert.deepEqual(
    buildUpscaleArgs({
      engine: 'realesrgan',
      inputPath: 'in.png',
      outputPath: 'out.png',
      modelName: 'realesrgan-x4plus',
      scale: 4,
    }),
    ['-i', 'in.png', '-o', 'out.png', '-n', 'realesrgan-x4plus', '-s', '4']
  );
  assert.deepEqual(
    buildUpscaleArgs({
      engine: 'realesrgan',
      inputPath: 'in.png',
      outputPath: 'out.png',
      modelName: '4xLSDIR',
      scale: 2,
      tile: 256,
    }).slice(-2),
    ['-t', '256']
  );
  // 不分块时绝不能出现 -t 0：ncnn 会按 0×0 分块直接崩
  assert.equal(
    buildUpscaleArgs({ engine: 'realesrgan', inputPath: 'i', outputPath: 'o', modelName: 'm', tile: 0 }).includes('-t'),
    false
  );
});

test('realcugan 参数：-m 是模型目录，-n 是降噪等级，-c 是 syncgap', () => {
  assert.deepEqual(
    buildUpscaleArgs({
      engine: 'realcugan',
      inputPath: 'in.png',
      outputPath: 'out.png',
      modelName: 'models-se',
      scale: 2,
      denoise: 3,
      conservative: true,
      cuganDenoise: 3,
    }),
    ['-i', 'in.png', '-o', 'out.png', '-m', 'models-se', '-s', '2', '-n', '3', '-c', '3']
  );
  // 不保守时 syncgap 用 2（换一点速度）
  assert.equal(
    buildUpscaleArgs({
      engine: 'realcugan',
      inputPath: 'i',
      outputPath: 'o',
      modelName: 'models-se',
      scale: 2,
      cuganDenoise: -1,
    }).at(-1),
    '2'
  );
});

test('降噪档位：越界收敛到 1~3，权重缺失回落到 -1（否则 CUGAN 会崩）', () => {
  assert.equal(resolveCuganDenoise(0, () => true), -1);
  assert.equal(resolveCuganDenoise(9, () => true), 3);
  assert.equal(resolveCuganDenoise(2.4, () => true), 2);
  assert.equal(resolveCuganDenoise(2, () => false), -1);
  assert.equal(resolveCuganDenoise(2, (lv) => lv === 2), 2);
});

test('进度解析：\\r 原地刷新时取最后一段，越界夹到 0~1，无百分比返回 null', () => {
  assert.equal(progressPercent('10%\r55.5%\r80%'), 0.8);
  assert.equal(progressPercent('resize 100.0% done'), 1);
  assert.equal(progressPercent('140%'), 1);
  assert.equal(progressPercent('no progress here'), null);
  assert.equal(progressPercent(''), null);
});

test('退出码 0 且有产物：resolve，进度按 stderr 顺序回调', async () => {
  const child = fakeChild();
  const calls = [];
  const progress = [];
  const p = spawnUpscaleProcess({
    exe: 'exe',
    args: ['-i', 'in', '-o', 'out'],
    spawnFn: spawnOf(child, calls),
    outputExists: () => true,
    onProgress: (v) => progress.push(v),
  });
  child.stderr.emit('data', Buffer.from('0.0%\r'));
  child.stderr.emit('data', Buffer.from('37.5%\r'));
  child.stdout.emit('data', Buffer.from('100%'));
  child.emit('close', 0);
  const r = await p;
  assert.deepEqual(progress, [0, 0.375, 1]);
  assert.match(r.output, /100%/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.windowsHide, true);
});

test('退出码 0 但没有产物：按失败处理，不能当成增强成功', async () => {
  const child = fakeChild();
  const p = spawnUpscaleProcess({
    exe: 'exe',
    args: [],
    spawnFn: spawnOf(child),
    outputExists: () => false,
  });
  child.emit('close', 0);
  await assert.rejects(p, /未生成输出文件/);
});

test('非 0 退出码：错误里带退出码与尾部输出', async () => {
  const child = fakeChild();
  const p = spawnUpscaleProcess({ exe: 'exe', args: [], spawnFn: spawnOf(child) });
  child.stderr.emit('data', Buffer.from('Vulkan device not found'));
  child.emit('close', 1);
  await assert.rejects(p, (err) => /退出码 1/.test(err.message) && /Vulkan device not found/.test(err.message));
});

test('启动失败（ENOENT）：映射成可读错误', async () => {
  const child = fakeChild();
  const p = spawnUpscaleProcess({ exe: 'exe', args: [], spawnFn: spawnOf(child) });
  child.emit('error', new Error('spawn exe ENOENT'));
  await assert.rejects(p, /无法启动 AI 程序：spawn exe ENOENT/);
});

test('已中止的信号：不创建子进程，直接 AbortError', async () => {
  const c = new AbortController();
  c.abort();
  const calls = [];
  await assert.rejects(
    spawnUpscaleProcess({
      exe: 'exe',
      args: [],
      spawnFn: (exe, args) => {
        calls.push(args);
        return fakeChild();
      },
      signal: c.signal,
    }),
    (err) => err.name === 'AbortError'
  );
  assert.equal(calls.length, 0);
});

test('运行中取消：kill 子进程，并按 AbortError 返回（不记成超分失败）', async () => {
  const child = fakeChild();
  const c = new AbortController();
  const p = spawnUpscaleProcess({ exe: 'exe', args: [], spawnFn: spawnOf(child), signal: c.signal });
  c.abort();
  await assert.rejects(p, (err) => err.name === 'AbortError');
  assert.equal(child.killed, true);
});
