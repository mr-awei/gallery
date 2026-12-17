import test from 'node:test';
import assert from 'node:assert/strict';
import { scorePleasantExpression } from '../server/lib/face-expression.js';

test('表情分：开心/中性高于悲伤/愤怒，且与身份向量无关', () => {
  const happy = scorePleasantExpression({ happy: 0.95, neutral: 0.05 });
  const neutral = scorePleasantExpression({ neutral: 0.95, happy: 0.05 });
  const sad = scorePleasantExpression({ sad: 0.9, neutral: 0.1 });
  const angry = scorePleasantExpression({ angry: 0.95 });
  assert.ok(happy > neutral, '开心应高于中性');
  assert.ok(neutral > sad, '中性应高于悲伤');
  assert.ok(sad > angry, '悲伤略高于愤怒');
  assert.ok(happy > 85 && angry < 35, '分数落在 0~100 的合理区间');
});

test('表情分：没有概率返回 -1；低置信度向中性收缩', () => {
  assert.equal(scorePleasantExpression({}), -1);
  const sure = scorePleasantExpression({ happy: 0.9, neutral: 0.1 });
  const unsure = scorePleasantExpression({ happy: 0.4, neutral: 0.3, surprise: 0.2, sad: 0.1 });
  assert.ok(sure > unsure, '模型犹豫时不应给满格高分');
  assert.ok(unsure > 55 && unsure < 90, '不确定时保持温和分');
});