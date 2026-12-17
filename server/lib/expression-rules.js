// @ts-check
/**
 * 表情规则库（自然 / 好看度规则引擎）—— 版本 2026.12。
 *
 * 说明：国际上没有一份叫「最完整表情规则库」的现成标准包；FER 社区通用的是
 * 1) 情绪分类体系：Ekman 6 类 + FER+ / AffectNet 8 类（多 contempt）；
 * 2) 情绪环：Russell valence-arousal（愉悦度/唤醒度）；
 * 3) 复合表情：RAF-DB 的 7 类基本 + 12 类复合（happy-surprise、sad-fear 等）；
 * 4) 摄影选片经验规则：闭眼/侧脸/过曝/人脸过小会降低表情判断可信度；
 * 5) 自然表情启发式：开心+中性混合更自然，极端单一情绪、轻蔑/苦中带笑偏不讨喜。
 * 这里把以上公开体系固化成可离线执行的透明规则表，所有概率输入来自 EmotiEffLib / POSTER-Var
 * 输出的 AffectNet-8（或 7 类）softmax 概率，不涉及身份特征、不联网。
 */

export const RULES_VERSION = '2026.12';
export const RULES_VERSION_ZH = '表情规则库 v2026.12（8 类情绪先验 + 复合表情 + 置信度收缩 + 画质上下文）';

/** AffectNet / FER+ 8 类：名称、中文、愉悦度先验（0~100）、效价、唤醒度 */
export const EMOTION_PRIORS = {
  happiness: { zh: '开心', en: 'Happiness', pleasant: 100, valence: 0.9, arousal: 0.7 },
  neutral: { zh: '平静', en: 'Neutral', pleasant: 78, valence: 0.0, arousal: 0.2 },
  surprise: { zh: '惊讶', en: 'Surprise', pleasant: 62, valence: 0.15, arousal: 0.8 },
  contempt: { zh: '轻蔑', en: 'Contempt', pleasant: 40, valence: -0.55, arousal: 0.4 },
  sadness: { zh: '悲伤', en: 'Sadness', pleasant: 35, valence: -0.7, arousal: 0.35 },
  fear: { zh: '恐惧', en: 'Fear', pleasant: 28, valence: -0.65, arousal: 0.8 },
  anger: { zh: '愤怒', en: 'Anger', pleasant: 20, valence: -0.75, arousal: 0.85 },
  disgust: { zh: '厌恶', en: 'Disgust', pleasant: 15, valence: -0.8, arousal: 0.65 },
};

export const EMOTION_KEYS = Object.keys(EMOTION_PRIORS);

const NEUTRAL_SCORE = 62;

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** 把模型输出（英文或大小写/别名）规整成 8 类概率；纯函数 */
export function normalizeProbs(input = {}) {
  const alias = {
    happy: 'happiness',
    sadness: 'sadness',
    sad: 'sadness',
    angry: 'anger',
    anger: 'anger',
    contempt: 'contempt',
    disgust: 'disgust',
    fear: 'fear',
    neutral: 'neutral',
    surprise: 'surprise',
    happiness: 'happiness',
  };
  /** @type {Record<string, number>} */
  const out = {};
  let total = 0;
  for (const [rawKey, rawVal] of Object.entries(input || {})) {
    const key = alias[String(rawKey).toLowerCase()];
    const v = Math.max(0, Number(rawVal) || 0);
    if (!key) continue;
    out[key] = (out[key] || 0) + v;
    total += v;
  }
  if (!(total > 1e-9)) return null;
  for (const k of EMOTION_KEYS) out[k] = (out[k] || 0) / total;
  return out;
}

/**
 * 复合表情与修饰规则（RAF-DB 12 类复合 + 摄影选片经验）。
 * when 接收 8 类归一化概率 p；触发后加减分、加标签与人类可读理由。
 * delta 为 0 的规则只打标签/解释，不改分。
 */
export const COMPOUND_RULES = [
  {
    id: 'natural-smile',
    tag: '自然微笑',
    reason: '开心与平静混合，表情放松自然',
    delta: 4,
    when: (p) => p.happiness >= 0.15 && p.neutral >= 0.12,
  },
  {
    id: 'extreme-happy',
    tag: '情绪偏夸张',
    reason: '几乎只有单一开心峰值，可能偏夸张',
    delta: -3,
    when: (p) => p.happiness >= 0.9 && p.neutral < 0.03,
  },
  {
    id: 'delight',
    tag: '惊喜',
    reason: '开心 + 惊讶的复合表情，生动讨喜',
    delta: 3,
    when: (p) => p.happiness >= 0.25 && p.surprise >= 0.2,
  },
  {
    id: 'soft-surprise',
    tag: '柔和惊讶',
    reason: '平静为主带一点惊讶，神态自然',
    delta: 1,
    when: (p) => p.neutral >= 0.4 && p.surprise >= 0.2,
  },
  {
    id: 'anxious',
    tag: '忧虑',
    reason: '悲伤 + 恐惧的复合表情，情绪偏低落',
    delta: -2,
    when: (p) => p.fear >= 0.2 && p.sadness >= 0.2,
  },
  {
    id: 'sullen',
    tag: '愠怒',
    reason: '愤怒 + 厌恶的复合表情，攻击性偏强',
    delta: -2,
    when: (p) => p.anger >= 0.2 && p.disgust >= 0.15,
  },
  {
    id: 'contempt-smile',
    tag: '揶揄/得意',
    reason: '轻蔑 + 开心，笑意带距离感',
    delta: -4,
    when: (p) => p.contempt >= 0.2 && p.happiness >= 0.15,
  },
  {
    id: 'bittersweet',
    tag: '苦中带笑/复杂',
    reason: '悲伤与开心并存，情绪复杂',
    delta: -3,
    when: (p) => p.sadness >= 0.25 && p.happiness >= 0.15,
  },
  {
    id: 'fearful-surprise',
    tag: '惊恐',
    reason: '恐惧 + 惊讶的复合表情，紧张感强',
    delta: -2,
    when: (p) => p.fear >= 0.25 && p.surprise >= 0.2,
  },
  {
    id: 'quiet-sadness',
    tag: '平静偏忧',
    reason: '平静中带悲伤，更适合纪实而不是主推精选',
    delta: -1,
    when: (p) => p.neutral >= 0.3 && p.sadness >= 0.2,
  },
  {
    id: 'restrained-anger',
    tag: '严肃/克制',
    reason: '平静压住愤怒，神态偏严肃',
    delta: -1,
    when: (p) => p.neutral >= 0.3 && p.anger >= 0.15,
  },
  {
    id: 'disgust-contempt',
    tag: '厌恶轻蔑',
    reason: '厌恶 + 轻蔑，表情最不讨喜',
    delta: -2,
    when: (p) => p.disgust >= 0.2 && p.contempt >= 0.15,
  },
];

/**
 * 上下文规则：只在有对应上下文时生效，不会把未知项当成扣分。
 * kind=blend 表示把分数向 62 收缩（模型/画质不可靠时别给极端分）；kind=naturalness 表示只扣自然度。
 */
export const CONTEXT_RULES = [
  { id: 'small-face', kind: 'blend', factor: 0.5, naturalness: -25, when: (c) => Number(c.facePx) > 0 && Number(c.facePx) < 32, reason: '人脸像素太小，表情判断可信度低' },
  { id: 'blurry-face', kind: 'blend', factor: 0.7, naturalness: -15, when: (c) => Number(c.lap) >= 0 && Number(c.lap) < 40, reason: '人脸偏模糊，表情判断可信度下降' },
  { id: 'side-face', kind: 'blend', factor: 0.6, naturalness: -10, when: (c) => Number(c.frontal) > 0 && Number(c.frontal) < 0.35, reason: '侧脸角度较大，表情只呈现一部分' },
  { id: 'clipped-face', kind: 'blend', factor: 0.7, naturalness: -10, when: (c) => Number(c.clipHi) >= 0 && Number(c.clipHi) > 0.45, reason: '脸部过曝，细节丢失' },
  {
    id: 'eyes-closed',
    kind: 'score',
    delta: -8,
    naturalness: -20,
    when: (c) => c.eyesClosed === true && !(Number(c.happiness) >= 0.5 || Number(c.surprise) >= 0.5),
    tag: '闭眼',
    reason: '闭眼且不是大笑/惊讶，表情不完整',
  },
  {
    id: 'gaze-off',
    kind: 'naturalness',
    naturalness: -8,
    when: (c) => c.gazeOff === true,
    tag: '未看镜头',
    reason: '视线离开镜头，更适合抓拍而不是正脸精选',
  },
];

/**
 * 评估表情：输入 8 类概率 + 可选画质上下文，输出 0~100 自然好看分、标签与规则命中理由。
 * @param {Record<string, number>|null} rawProbs
 * @param {{facePx?:number,lap?:number,frontal?:number,clipHi?:number,eyesClosed?:boolean,gazeOff?:boolean,model?:string}} [context]
 */
export function evaluateExpression(rawProbs, context = {}) {
  const probs = normalizeProbs(rawProbs || {});
  if (!probs) return null;
  const entries = EMOTION_KEYS.map((k) => ({ key: k, p: probs[k] })).sort((a, b) => b.p - a.p);
  const top = entries[0];
  const second = entries[1];
  const confidence = top.p;

  // 1) 概率加权基础分 + valence / arousal
  let weighted = 0;
  let valence = 0;
  let arousal = 0;
  for (const k of EMOTION_KEYS) {
    const m = EMOTION_PRIORS[k];
    weighted += probs[k] * m.pleasant;
    valence += probs[k] * m.valence;
    arousal += probs[k] * m.arousal;
  }

  const reasons = [];
  const tags = [];
  const hits = [];
  let score = weighted;

  // 2) 复合表情 / 自然度规则
  for (const rule of COMPOUND_RULES) {
    if (!rule.when(probs)) continue;
    score += rule.delta;
    tags.push(rule.tag);
    reasons.push(rule.reason);
    hits.push({ id: rule.id, delta: rule.delta });
  }

  // 3) 置信度 / 边界模糊：向中性 62 收缩，避免模型犹豫时给极端分
  const margin = top.p - second.p;
  let confidenceFactor = 1;
  if (confidence < 0.38 || margin < 0.08) {
    confidenceFactor = 0.55;
    tags.push('表情不明确');
    reasons.push('模型置信度低或前两类接近，分数向中性收缩');
    hits.push({ id: 'low-confidence', factor: 0.55 });
  } else if (confidence < 0.25) {
    confidenceFactor = 0.35;
  }
  score = NEUTRAL_SCORE + (score - NEUTRAL_SCORE) * confidenceFactor;

  // 4) 画质上下文规则
  let naturalness = clamp(55 + 35 * confidence, 0, 90);
  const ctx = { ...context, happiness: probs.happiness, surprise: probs.surprise };
  for (const rule of CONTEXT_RULES) {
    if (!rule.when(ctx)) continue;
    if (rule.kind === 'blend') {
      score = NEUTRAL_SCORE + (score - NEUTRAL_SCORE) * Number(rule.factor || 1);
    } else if (rule.kind === 'score') {
      score += Number(rule.delta || 0);
    }
    if (rule.tag) tags.push(rule.tag);
    if (rule.reason) reasons.push(rule.reason);
    if (rule.naturalness) naturalness += rule.naturalness;
    hits.push({ id: rule.id, delta: rule.delta || 0, factor: rule.factor || 1 });
  }
  if (probs.happiness >= 0.15 && probs.neutral >= 0.12) naturalness += 5;
  if (probs.happiness >= 0.9 && probs.neutral < 0.03) naturalness -= 5;
  naturalness = clamp(naturalness, 0, 100);
  score = clamp(score, 0, 100);

  const labelZh = EMOTION_PRIORS[top.key].zh;
  const certainty = margin >= 0.2 ? '高' : margin >= 0.08 ? '中' : '低';
  return {
    score: Math.round(score * 10) / 10,
    naturalness: Math.round(naturalness),
    label: top.key,
    labelZh,
    confidence: Math.round(confidence * 1000) / 1000,
    margin: Math.round(margin * 1000) / 1000,
    certainty,
    valence: Math.round(valence * 100) / 100,
    arousal: Math.round(arousal * 100) / 100,
    tags: [...new Set(tags)],
    reasons: [...new Set(reasons)],
    hits,
    probs: Object.fromEntries(EMOTION_KEYS.map((k) => [k, Math.round(probs[k] * 1000) / 1000])),
    rulesVersion: RULES_VERSION,
    model: context.model || '',
  };
}

/** 给界面/文档用的规则库元信息 */
export function expressionRulesInfo() {
  return {
    version: RULES_VERSION,
    description: RULES_VERSION_ZH,
    emotions: EMOTION_PRIORS,
    compoundRules: COMPOUND_RULES.map((r) => ({ id: r.id, tag: r.tag, reason: r.reason, delta: r.delta })),
    contextRules: CONTEXT_RULES.map((r) => ({ id: r.id, reason: r.reason })),
    sources: [
      'Ekman 6 基本情绪 / AffectNet-8 与 FER+ 8 类标签体系',
      'Russell valence-arousal 情绪环（愉悦度—唤醒度）',
      'RAF-DB 7 类基本 + 12 类复合表情组合',
      '摄影选片公开经验：闭眼、侧脸、人脸过小、模糊、过曝会降低表情判断可信度',
    ],
  };
}