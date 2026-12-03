import test from 'node:test';
import assert from 'node:assert/strict';
import { runUpscale } from '../server/ai-upscale.js';
import { tiledUpscale } from '../server/lib/ai-tiled.js';

/**
 * 取消要能打断「正在跑的那一张」，而不是等它跑完。
 * 这里只验最容易退化的两处守卫：已中止的信号绝不能再启动子进程 / 再切一块。
 */
test('runUpscale：已取消的信号直接拒绝，不启动 AI 子进程', async () => {
  const c = new AbortController();
  c.abort();
  await assert.rejects(
    runUpscale({ inputPath: 'in.png', outputPath: 'out.png', modelName: 'x4plus', signal: c.signal }),
    (err) => err.name === 'AbortError'
  );
});

test('tiledUpscale：已取消的信号在切第一块前就中止', async () => {
  const c = new AbortController();
  c.abort();
  await assert.rejects(
    tiledUpscale({
      inputPath: 'in.png',
      tmpBasePath: 'in.png.tmp',
      spec: { engine: 'realesrgan', name: 'x4plus' },
      width: 100,
      height: 100,
      targetW: 200,
      targetH: 200,
      signal: c.signal,
    }),
    (err) => err.name === 'AbortError'
  );
});
