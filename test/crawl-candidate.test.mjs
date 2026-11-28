import test from 'node:test';
import assert from 'node:assert/strict';
import { planCandidate } from '../server/lib/crawl-candidate.js';

const dead = new Set();
const known = new Set();
const deps = {
  isKnownUrl: (u) => known.has(u),
  isDead: (u) => dead.has(u),
};

test('普通候选正常入队', () => {
  dead.clear();
  known.clear();
  const plan = planCandidate({ url: 'https://a.com/1.jpg' }, deps);
  assert.deepEqual(plan, { action: 'keep', switched: false });
});

test('主地址或任一备用副本采过就跳过（增量采集）', () => {
  dead.clear();
  known.clear();
  known.add('https://a.com/1.jpg');
  assert.equal(planCandidate({ url: 'https://a.com/1.jpg' }, deps).action, 'skip');

  known.clear();
  known.add('https://cdn.sogou.com/t/1.jpg');
  assert.equal(
    planCandidate({ url: 'https://a.com/2.jpg', alts: ['https://cdn.sogou.com/t/1.jpg'] }, deps).action,
    'skip',
    '靠备用副本入库过的图不该再下载一遍'
  );
});

test('主地址判死、备用还活着：改用备用（不是整条丢弃）', () => {
  dead.clear();
  known.clear();
  dead.add('https://a.com/1.jpg');
  const plan = planCandidate(
    { url: 'https://a.com/1.jpg', alts: ['https://mm.bing.net/t/1.jpg'] },
    deps
  );
  assert.deepEqual(plan, { action: 'keep', switched: true });
});

test('主地址和全部备用都判死：才算死链', () => {
  dead.clear();
  known.clear();
  dead.add('https://a.com/1.jpg');
  dead.add('https://mm.bing.net/t/1.jpg');
  assert.equal(
    planCandidate({ url: 'https://a.com/1.jpg', alts: ['https://mm.bing.net/t/1.jpg'] }, deps).action,
    'dead'
  );
});

test('备用里有活着的就继续，不因另一条备用判死而放弃', () => {
  dead.clear();
  known.clear();
  dead.add('https://a.com/1.jpg');
  dead.add('https://cdn.old.com/t/1.jpg');
  const plan = planCandidate(
    { url: 'https://a.com/1.jpg', alts: ['https://cdn.old.com/t/1.jpg', 'https://cdn.new.com/t/1.jpg'] },
    deps
  );
  assert.deepEqual(plan, { action: 'keep', switched: true });
});

test('脏数据（空地址 / 非字符串备用）不炸', () => {
  dead.clear();
  known.clear();
  assert.equal(planCandidate({ url: '' }, deps).action, 'skip');
  assert.deepEqual(
    planCandidate({ url: 'https://a.com/1.jpg', alts: /** @type {any} */ ([null, 1, '']) }, deps),
    { action: 'keep', switched: false }
  );
});
