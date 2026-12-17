import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateExpression,
  normalizeProbs,
  expressionRulesInfo,
  RULES_VERSION,
  EMOTION_KEYS,
  COMPOUND_RULES,
  CONTEXT_RULES,
} from '../server/lib/expression-rules.js';

test('规则库元信息：版本、8 类先验、复合/上下文规则齐全', () => {
  const info = expressionRulesInfo();
  assert.equal(info.version, RULES_VERSION);
  assert.equal(EMOTION_KEYS.length, 8);
  assert.ok(COMPOUND_RULES.length >= 12, '至少 12 条复合/自然度规则');
  assert.ok(CONTEXT_RULES.length >= 6, '至少 6 条画质/眼位上下文规则');
  assert.ok(info.sources.length >= 4);
});

test('规则库：概率归一化 + 别名兼容', () => {
  const p = normalizeProbs({ happy: 2, neutral: 2, angry: 1 });
  assert.equal(p.happiness, 0.4);
  assert.equal(p.neutral, 0.4);
  assert.equal(p.anger, 0.2);
  assert.equal(normalizeProbs({}), null);
});

test('规则库：8 类先验排序 开心>平静>惊讶>轻蔑>悲伤>恐惧>愤怒>厌恶', () => {
  const scores = EMOTION_KEYS.map((k) => evaluateExpression({ [k]: 0.95, ...Object.fromEntries(EMOTION_KEYS.filter((x) => x !== k).map((x) => [x, 0.05 / 7])) }).score);
  const ordered = [...scores].sort((a, b) => b - a);
  assert.equal(ordered.length, 8);
  assert.ok(evaluateExpression({ happiness: 0.95 }).score > evaluateExpression({ neutral: 0.95 }).score);
  assert.ok(evaluateExpression({ neutral: 0.95 }).score > evaluateExpression({ surprise: 0.95 }).score);
  assert.ok(evaluateExpression({ surprise: 0.95 }).score > evaluateExpression({ contempt: 0.95 }).score);
  assert.ok(evaluateExpression({ contempt: 0.95 }).score > evaluateExpression({ sadness: 0.95 }).score);
  assert.ok(evaluateExpression({ sadness: 0.95 }).score > evaluateExpression({ fear: 0.95 }).score);
  assert.ok(evaluateExpression({ fear: 0.95 }).score > evaluateExpression({ anger: 0.95 }).score);
  assert.ok(evaluateExpression({ anger: 0.95 }).score > evaluateExpression({ disgust: 0.95 }).score);
});

test('规则库：复合表情与自然度规则生效', () => {
  const smile = evaluateExpression({ happiness: 0.4, neutral: 0.35, surprise: 0.05, sadness: 0.05, anger: 0.05, fear: 0.03, disgust: 0.02, contempt: 0.05 });
  assert.ok(smile.tags.includes('自然微笑'), JSON.stringify(smile));
  assert.ok(smile.naturalness >= 60);

  const delight = evaluateExpression({ happiness: 0.5, surprise: 0.35, neutral: 0.1, sadness: 0.01, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 });
  assert.ok(delight.tags.includes('惊喜'));

  const contemptSmile = evaluateExpression({ contempt: 0.45, happiness: 0.35, neutral: 0.1, sadness: 0.03, anger: 0.03, fear: 0.02, disgust: 0.01, surprise: 0.01 });
  assert.ok(contemptSmile.tags.includes('揶揄/得意'));

  const bitter = evaluateExpression({ sadness: 0.45, happiness: 0.3, neutral: 0.1, anger: 0.05, fear: 0.04, surprise: 0.03, disgust: 0.02, contempt: 0.01 });
  assert.ok(bitter.tags.includes('苦中带笑/复杂'));
});

test('规则库：低置信度向中性 62 收缩并标注不确定', () => {
  const sure = evaluateExpression({ happiness: 0.92, neutral: 0.03, surprise: 0.02, sadness: 0.01, anger: 0.01, fear: 0.005, disgust: 0.003, contempt: 0.002 });
  const unsure = evaluateExpression({ happiness: 0.34, neutral: 0.30, surprise: 0.14, sadness: 0.08, anger: 0.06, fear: 0.04, disgust: 0.02, contempt: 0.02 });
  assert.ok(sure.score > unsure.score);
  assert.ok(unsure.tags.includes('表情不明确'), JSON.stringify(unsure));
  assert.ok(unsure.confidence < 0.38);
  assert.ok(Math.abs(unsure.score - 62) < Math.abs(sure.score - 62), '不确定时更靠近中性分');
});

test('规则库：画质上下文只按已知项收缩/扣自然度，不误伤清晰大脸', () => {
  const base = evaluateExpression({ happiness: 0.6, neutral: 0.3, surprise: 0.04, sadness: 0.02, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 });
  const small = evaluateExpression(
    { happiness: 0.6, neutral: 0.3, surprise: 0.04, sadness: 0.02, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    { facePx: 20, lap: 20, frontal: 0.2, clipHi: 0.6 }
  );
  assert.ok(small.score < base.score, '小脸/模糊/侧脸/过曝应把分数向中性收缩');
  assert.ok(small.naturalness < base.naturalness);
  assert.ok(small.reasons.some((r) => r.includes('人脸像素太小')));
  assert.ok(small.reasons.some((r) => r.includes('过曝')));

  const good = evaluateExpression(
    { happiness: 0.6, neutral: 0.3, surprise: 0.04, sadness: 0.02, anger: 0.01, fear: 0.01, disgust: 0.01, contempt: 0.01 },
    { facePx: 300, lap: 220, frontal: 0.95, clipHi: 0.05 }
  );
  assert.equal(good.score, base.score, '清晰正脸不应被额外扣分');
});

test('规则库：可选闭眼/未看镜头规则', () => {
  const neutral = evaluateExpression({ neutral: 0.9, happiness: 0.05, surprise: 0.03, sadness: 0.02 });
  const closed = evaluateExpression({ neutral: 0.9, happiness: 0.05, surprise: 0.03, sadness: 0.02 }, { eyesClosed: true });
  assert.ok(closed.tags.includes('闭眼'));
  assert.ok(closed.score < neutral.score);
  const laughClosed = evaluateExpression({ happiness: 0.8, neutral: 0.2 }, { eyesClosed: true });
  assert.ok(!laughClosed.tags.includes('闭眼'), '大笑眯眼不应按闭眼废片扣分');
});