// @ts-check
/**
 * 画面内容类型体系 + 判定规则（纯函数，不碰 DB / 模型 / 文件）。
 *
 * 为什么单独一层：画质增强要按类型选模型、本地打标要按类型收口标签、
 * 以图搜图要按类型重排。三处各写一份「什么是人物/风景/产品」迟早对不上，
 * 所以类别定义与判定规则只在这里定义一次，IO 部分在 content-detect.js。
 *
 * 判定不是「取最高分就完事」：零样本余弦的绝对值没有可比性（不同短语的
 * 能量不一样），必须做 softmax 归一化；脸部检出是比余弦强得多的证据，
 * 因此作为先验参与融合 —— 这正是「人物被打成产品」这类错误的主要来源。
 */

/**
 * 类别定义：prompt 是给 CLIP 文本塔的英文短语（英文语料命中率明显高于中文），
 * label 是给界面看的中文名。一个类别给多条短语做提示词集成（prompt ensemble）。
 *
 * 每个类别的短语数量**必须相同**（这里统一 5 条）：下面按「类内前 2 条取均值」聚合，
 * 类内条数不一致会让条数多的类别天然占便宜（更多机会撞到一条高分短语），
 * 那属于算法偏差而不是画面证据。改短语时请整组增减，别只加一类。
 */
export const CONTENT_KINDS = [
  {
    id: 'person',
    label: '人物',
    prompts: [
      'a photo of a person',
      'a portrait photo of a man or woman looking at the camera',
      'a photo of people posing for a photograph',
      'a close-up photo of a human face',
      'a photo of a person in an event or on a stage',
    ],
  },
  {
    id: 'landscape',
    label: '风景',
    prompts: [
      'a landscape photo of mountains and sky',
      'a wide scenery photo of nature',
      'a photo of the sea, beach and horizon',
      'a photo of a forest, field or lake in the open air',
      'an outdoor nature photograph of scenery without people',
    ],
  },
  {
    id: 'product',
    label: '产品',
    prompts: [
      'a product photo of an object on a plain background',
      'a commercial product shot of a single item',
      'an e-commerce photo of a bottle, package or gadget',
      'a still life photo of an object in a studio',
      'a studio photo of a single product for sale',
    ],
  },
  {
    id: 'food',
    label: '美食',
    prompts: [
      'a close-up photo of food on a plate',
      'a photo of a dessert, drink or coffee',
      'a restaurant dish photographed from above',
      'a photo of a meal on a dining table',
      'a close-up photo of an appetizing dish',
    ],
  },
  {
    id: 'animal',
    label: '动物',
    prompts: [
      'a photo of an animal',
      'a close-up photo of a pet like a cat or dog',
      'a wildlife photo of a bird or mammal',
      'a photo of a wild or domestic animal',
      'a close-up photo of an animal face',
    ],
  },
  {
    id: 'architecture',
    label: '建筑',
    prompts: [
      'a photo of a building facade or city architecture',
      'an interior photo of a decorated room',
      'a photo of a street with buildings',
      'a photo of a house or building exterior',
      'an architectural photograph of a structure',
    ],
  },
  {
    id: 'anime',
    label: '二次元',
    prompts: [
      'an anime illustration of a character',
      'a digital drawing or cartoon artwork',
      'a manga style illustration',
      'a 2d anime drawing of a girl or boy',
      'a colorful cartoon style picture',
    ],
  },
  {
    id: 'document',
    label: '文档截图',
    prompts: [
      'a screenshot of a computer or phone interface',
      'a scanned document page with a lot of text',
      'a poster or slide with typography and logos',
      'a chart or table of data on a white background',
      'a user interface screenshot with text and buttons',
    ],
  },
];

/** 兜底类别：不参与打分，只作为「都不像」时的落点 */
export const OTHER_KIND = { id: 'other', label: '其他', prompts: [] };

const KIND_IDS = CONTENT_KINDS.map((k) => k.id);

export function kindLabel(id) {
  if (id === OTHER_KIND.id) return OTHER_KIND.label;
  return CONTENT_KINDS.find((k) => k.id === id)?.label || OTHER_KIND.label;
}

export function isKnownKind(id) {
  return KIND_IDS.includes(String(id || ''));
}

/** 全部待编码短语（顺序与 scoreByKinds 的入参一一对应） */
export function kindPrompts() {
  const out = [];
  for (const k of CONTENT_KINDS) {
    for (const p of k.prompts) out.push({ kind: k.id, prompt: p });
  }
  return out;
}

/** 数值稳定 softmax（在分数里先减去最大值，避免 exp 溢出） */
export function softmax(values, temperature = 1) {
  const t = Math.max(1e-6, Number(temperature) || 1);
  const arr = Array.from(values, (v) => Number(v) || 0);
  if (!arr.length) return [];
  const max = Math.max(...arr);
  const exps = arr.map((v) => Math.exp((v - max) / t));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((v) => v / sum);
}

/**
 * 把「每条短语的余弦」聚合成每个类别的原始分。
 *
 * 取「类内前 2 条短语的均值」，既不是全均值也不是最大值：
 * - 全均值会被拖低 —— 实战里一张标准人像，5 条人物短语最高 0.25、均值只有 0.23，
 *   而「动物」这类单写法类别均值反而更整齐，于是人像被判成动物；
 * - 纯最大值又完全交给运气 —— 任何一类只要有一条短语碰巧撞高分就能翻盘。
 * 前 2 条均值保留「这一类确实很像」的证据，同时吸收单条短语的偶然性。
 * 前提是各类短语条数相同（CONTENT_KINDS 已统一为 5 条），否则条数多的类别占便宜。
 *
 * @param {number[]} cosines 与 kindPrompts() 同序
 * @returns {Record<string, number>}
 */
export function scoreByKinds(cosines, topK = 2) {
  const groups = Object.create(null);
  const prompts = kindPrompts();
  for (let i = 0; i < prompts.length; i++) {
    const c = Number(cosines[i]);
    if (!Number.isFinite(c)) continue;
    const k = prompts[i].kind;
    (groups[k] ||= []).push(c);
  }
  const out = Object.create(null);
  const k = Math.max(1, Math.min(5, Number(topK) || 2));
  for (const id of KIND_IDS) {
    const list = groups[id];
    if (!list || !list.length) {
      out[id] = 0;
      continue;
    }
    list.sort((a, b) => b - a);
    const top = list.slice(0, Math.min(k, list.length));
    out[id] = top.reduce((a, b) => a + b, 0) / top.length;
  }
  return out;
}

/** 脸部证据的强度：人脸占画面比例越大，越确定是人物 */
export function facePersonBoost(faceCount, faceAreaRatio) {
  const n = Math.max(0, Number(faceCount) || 0);
  if (!n) return 0;
  const area = Math.max(0, Number(faceAreaRatio) || 0);
  // 一张占 2% 画面的脸就足以说明「这是人像」，2% 以上按对数增长封顶
  const base = 0.06 + Math.min(0.12, Math.log10(1 + n) * 0.06);
  const areaBoost = Math.min(0.22, Math.sqrt(area) * 1.4);
  return base + areaBoost;
}

/**
 * 类别判定。
 *
 * @param {{scores?: Record<string, number>, faceCount?: number, faceAreaRatio?: number, animeHint?: number}} [input] 输入（scores 为 scoreByKinds 输出；faceCount/faceAreaRatio 来自本地人脸库）
 * @returns {{kind:string, label:string, confidence:number, margin:number, scores:Record<string,number>}}
 */
export function decideContentKind({ scores = {}, faceCount = 0, faceAreaRatio = 0, animeHint = 0 } = {}) {
  const raw = Object.create(null);
  for (const k of KIND_IDS) raw[k] = Number(scores[k]) || 0;
  const boost = facePersonBoost(faceCount, faceAreaRatio);
  if (boost) raw.person += boost;
  if (animeHint > 0) raw.anime += Math.min(0.2, Number(animeHint) || 0);

  // 温度 0.012 ≈ logit scale 83，和 CLIP 官方零样本分类用的 100×余弦 同一量级。
  // 用更大的温度（比如 0.06）时，实测人像的 0.23 vs 产品 0.21 只能换到 1.4 倍几率，
  // 8 类归一后最高项不到 0.25 —— 所有图都会落进 other，等于什么都没判。
  const probs = softmax(KIND_IDS.map((k) => raw[k]), 0.012);
  const ranked = KIND_IDS.map((k, i) => ({ kind: k, p: probs[i] })).sort((a, b) => b.p - a.p);
  const top = ranked[0];
  const margin = top.p - (ranked[1]?.p || 0);
  // 双门槛：概率够高、且明显甩开第二名。只有一样达标时不判 ——
  // 「人物 0.4、产品 0.38」这种局面就是误判高发区，归 other 更诚实
  const kind = top.p >= 0.35 && margin >= 0.12 ? top.kind : OTHER_KIND.id;
  return {
    kind,
    label: kindLabel(kind),
    confidence: kind === OTHER_KIND.id ? 0 : top.p,
    margin,
    scores: Object.fromEntries(ranked.map((r) => [r.kind, Number(r.p.toFixed(4))])),
  };
}

/**
 * SigLIP 版类别判定：输入是「每个类别的平均匹配概率」（sigmoid 输出，0~1）。
 *
 * 关键点：SigLIP 的 sigmoid 概率**没有跨类的统一量级**。
 * 实测一张明确人像：person 0.00097、landscape 0.0000005、product 0.000014 —— 
 * 正确类别只领先 2000 倍，但绝对值连 0.001 都不到。旧规则用「top ≥ 0.06」
 * 做绝对门槛，于是 SigLIP 永远判 other，装了也白装（人物照全落到「其他」）。
 * 这里先按各类概率之和归一化成「份额」，再用与 CLIP 相同的
 * 「top ≥ 0.35 且领先第二名 ≥ 0.12」门槛；人脸证据在份额空间里加成。
 *
 * @param {{scores?: Record<string, number>, faceCount?: number, faceAreaRatio?: number, animeHint?: number}} [input]
 */
export function decideSiglipContentKind({ scores = {}, faceCount = 0, faceAreaRatio = 0, animeHint = 0 } = {}) {
  const raw = Object.create(null);
  let total = 0;
  for (const k of KIND_IDS) {
    raw[k] = Math.max(0, Number(scores[k]) || 0);
    total += raw[k];
  }
  const share = Object.create(null);
  for (const k of KIND_IDS) share[k] = total > 0 ? raw[k] / total : 0;
  if (animeHint > 0) share.anime = Math.min(1, share.anime + Math.min(0.2, Number(animeHint) || 0));
  if (Number(faceCount) > 0) {
    // 有脸就是硬证据：直接把人物份额抬到及格线以上，再按人脸占比加分
    share.person = Math.min(
      1,
      share.person + 0.25 + Math.min(0.35, Math.sqrt(Math.max(0, Number(faceAreaRatio) || 0)) * 1.0)
    );
  }
  const ranked = KIND_IDS.map((k) => ({ kind: k, p: share[k] })).sort((a, b) => b.p - a.p);
  const top = ranked[0];
  const second = ranked[1]?.p || 0;
  const margin = top.p - second;
  /**
   * 文档优先：截图/扫描件里经常嵌着人脸缩略图（截图一张聊天记录也会判成 person 0.7），
   * 但整张图的主体是文字与界面，应该走文档模型（Swin2SR）而不是人像模型。
   * 实测人像照 document 份额 < 0.005，截图则 ≥ 0.1，用 0.12 做分界不会误伤。
   */
  if (share.document >= 0.12) {
    return {
      kind: 'document',
      label: kindLabel('document'),
      confidence: Number(share.document.toFixed(4)),
      margin: 0,
      scores: Object.fromEntries(ranked.map((r) => [r.kind, Number(r.p.toFixed(4))])),
    };
  }
  const kind = top.p >= 0.35 && margin >= 0.12 ? top.kind : OTHER_KIND.id;
  return {
    kind,
    label: kindLabel(kind),
    confidence: kind === OTHER_KIND.id ? 0 : Number(top.p.toFixed(4)),
    margin: Number(margin.toFixed(4)),
    scores: Object.fromEntries(ranked.map((r) => [r.kind, Number(r.p.toFixed(4))])),
  };
}

/**
 * 标签与内容类型的相容关系。
 * TRUE = 该标签只在对应类型下才有意义（类型不符就不打）。
 * 为空的标签是「跨类型」的（婚礼、运动、夜景……），任何类型都允许。
 */export const TAG_KINDS = {
  人像: ['person'],
  多人合影: ['person'],
  自拍: ['person'],
  婚礼: ['person'],
  服装: ['person', 'product'],
  首饰: ['product', 'person'],
  化妆品: ['product'],
  电子产品: ['product'],
  手机: ['product'],
  电脑: ['product'],
  白底图: ['product'],
  产品图: ['product'],
  标志: ['product', 'document'],
  家具: ['product', 'architecture'],
  鞋子: ['product', 'person'],
  包: ['product'],
  '3D渲染': ['product'],
  截图: ['document'],
  文字: ['document'],
  图表: ['document'],
  文档: ['document'],
  海报: ['document'],
  风景: ['landscape'],
  海景: ['landscape'],
  山景: ['landscape'],
  天空: ['landscape'],
  雪景: ['landscape'],
  森林: ['landscape'],
  夜景: ['landscape', 'architecture'],
  日落: ['landscape'],
  建筑: ['architecture'],
  室内: ['architecture'],
  室内设计: ['architecture'],
  街道: ['architecture'],
  食物: ['food'],
  咖啡: ['food'],
  饮品: ['food'],
  猫: ['animal'],
  狗: ['animal'],
  鸟: ['animal'],
  野生动物: ['animal'],
  花: ['landscape', 'product'],
  植物: ['landscape', 'animal'],
  插画: ['anime'],
  动漫: ['anime'],
  游戏: ['anime', 'document'],
  交通工具: ['architecture', 'landscape'],
  飞机: ['architecture', 'landscape'],
  火车: ['architecture', 'landscape'],
  船: ['landscape', 'architecture'],
  书: ['product', 'document'],
  玩具: ['product'],
  运动: ['person'],
  音乐: ['person', 'product'],
  纹理: ['product', 'anime', 'landscape'],
  抽象: ['anime', 'product'],
};

/**
 * 硬排除表：类型为 key 时，values 里的标签一律不打。
 *
 * 这张表存在的唯一原因就是用户反馈的那类错误：「人物照片被打成产品」。
 * TAG_KINDS 已经能挡掉大部分，但「首饰/服装/包」这类在人物照里也真的会出现，
 * 只靠相容性挡不住——这里按类型显式排除，属于兜底而不是主逻辑。
 */
export const TAG_EXCLUDE = {
  person: ['产品图', '白底图', '标志', '3D渲染', '截图', '文档', '图表', '海报', '游戏', '电子产品', '电脑', '手机'],
  landscape: ['产品图', '白底图', '标志', '截图', '文档', '图表', '海报', '化妆品', '首饰', '电子产品', '手机', '电脑'],
  product: ['风景', '海景', '山景', '夜景', '日落', '雪景', '森林', '多人合影', '自拍', '婚礼', '运动'],
  food: ['风景', '产品图', '白底图', '标志', '截图', '文档', '图表', '海报', '人像', '多人合影', '自拍'],
  document: ['风景', '海景', '山景', '夜景', '日落', '雪景', '森林', '美食', '食物', '咖啡', '饮品', '猫', '狗', '鸟'],
  anime: ['截图', '文档', '图表', '白底图', '风景', '海景', '山景', '日落'],
  architecture: ['人像', '多人合影', '自拍', '美食', '食物', '咖啡', '饮品'],
  other: [],
};

/**
 * 标签在给定内容类型下是否允许。
 * @param {string} tag
 * @param {string} kind
 */
export function tagAllowedForKind(tag, kind) {
  const k = String(kind || '');
  if (!k || k === OTHER_KIND.id) return true; // 没判定出类型时不收口，避免误杀
  if ((TAG_EXCLUDE[k] || []).includes(tag)) return false;
  const kinds = TAG_KINDS[tag];
  if (!kinds || !kinds.length) return true;
  return kinds.includes(k);
}

/**
 * 类型先验权重：类型相符的标签保持原分，跨类型的轻微衰减，不符的已在上一步被排除。
 * 衰减不是惩罚，而是「同分时优先选与画面类型一致的标签」。
 */
export function tagKindWeight(tag, kind) {
  const k = String(kind || '');
  if (!k || k === OTHER_KIND.id) return 1;
  const kinds = TAG_KINDS[tag];
  if (!kinds || !kinds.length) return 0.97;
  return kinds.includes(k) ? 1 : 0.9;
}
