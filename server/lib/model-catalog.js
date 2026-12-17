// @ts-check
/**
 * 下载中心的静态清单 + 纯函数汇总。
 *
 * 为什么单独一个文件：清单要能被单测直接 import 而不触发数据库迁移
 * （registry 会 import face.js → db.js，测试里跑一次就会动真实库）。
 * 这里只放常量与不依赖 IO 的纯函数，状态探测与安装分发在 model-registry.js。
 *
 * `sizeHint` 是官方文件树的字节数，只在「未安装」时用来显示预计体积；
 * 已安装的体积一律以磁盘 stat 为准（清单只做参考，绝不拿来当校验依据）。
 */

/** 分组：设置页下载中心按这个顺序分块渲染 */
export const MODEL_GROUPS = [
  {
    id: 'upscale',
    label: '画质增强 / 超分',
    hint: 'Real-ESRGAN、Real-CUGAN 走 ncnn + Vulkan（吃显卡）；Swin2SR 走 ONNX（纯 CPU）。社区 .param 与内置模型同属 ESRGAN 架构，可直接互换。默认只列推荐档，被替代的老模型与同族二选一收在「高级模型」里',
  },
  { id: 'matting', label: '去背景 / 抠图', hint: '轻量档秒出，精细档专治发丝与半透明边缘' },
  { id: 'face', label: '人脸与选片', hint: 'SCRFD 检测 + ArcFace 512 维特征负责人物聚类与专业选片真实眼点；「表情」默认用 EmotiEffLib enet_b2_8（30.8MB），可选 POSTER-Var 增强；规则库按 8 类情绪 + 复合表情 + 画质上下文算自然好看分（不看身份）。装好后运行人脸模型即可' },
  { id: 'semantic', label: '语义检索', hint: 'CLIP 图文向量（一句话搜图）、DINOv2（实例检索）、SigLIP（本地多标签打标）' },
];

/**
 * 清单条目：
 * - `id` 稳定不随显示名变化（落盘路径与 pin 都用它）
 * - `required: true` 表示这是该功能的核心权重，删掉功能就不可用
 * - `pinned: true` 表示与 KNOWN_SHA256 清单比对（可信校验）；false 只能与本机 sidecar 自洽
 * - `note` 用于写「为什么要这个体积 / 能换什么」这类决策说明
 */
const CATALOG = [
  // ── 画质增强 ─────────────────────────────────────────────
  {
    id: 'upscale:realesrgan',
    group: 'upscale',
    name: 'Real-ESRGAN 运行库',
    desc: '内含 x4plus（通用照片）、x4plus-anime（二次元插画）、animevideov3（动漫/写实，最快）',
    sizeHint: 45_474_481,
    source: 'xinntao/Real-ESRGAN v0.2.5.0（zip 45.5MB，解压约 100MB）',
    license: 'BSD-3-Clause',
    required: true,
    pinned: false,
    note: '社区模型也放在这个目录里；删掉运行库会连带它们的 .param/.bin',
  },
  {
    id: 'upscale:realcugan',
    group: 'upscale',
    name: 'Real-CUGAN 运行库',
    desc: '二级增强的降噪前置引擎，含 models-se / models-pro / models-nose 三套',
    sizeHint: 45_977_449,
    source: 'nihui/realcugan-ncnn-vulkan 20220728（zip 46MB）',
    license: 'MIT',
    required: false,
    pinned: false,
  },
  {
    id: 'esrgan:4x_NMKD-Siax_200k',
    group: 'upscale',
    name: 'NMKD-Siax 200k',
    desc: '二次元/插画向，边缘干净；真人照片不如 4xLSDIR 自然',
    sizeHint: 32_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
    note: '已降级：2020 年的二次元向权重，真人照片会出现磨皮感，通用场景请换 4xLSDIR / 4xNomos8kSC；保留只为兼容已下载的旧配置',
  },
  {
    id: 'esrgan:RealESRGAN_General_WDN_x4_v3',
    group: 'upscale',
    name: 'General WDN v3',
    desc: '自带去噪的通用 4x，压缩噪点重的图更干净',
    sizeHint: 33_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
    note: '已降级：它的「去噪 + 超分」一体做法已被「Real-CUGAN 前置降噪 → 4xNomos8kSC」两级流程取代（噪点不再被当成细节放大）；保留只为兼容旧配置',
  },
  {
    id: 'esrgan:4x_NMKD-Superscale-SP_178000_G',
    group: 'upscale',
    name: 'NMKD Superscale SP',
    desc: '2020 年的通用档，过渡自然但细节偏软',
    sizeHint: 33_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
    note: '已降级：通用放大已被 4xNomos8kSC（更锐）与 4xLSDIR（更稳）全面超越，不再默认推荐',
  },
  {
    id: 'esrgan:4xLSDIRplusC',
    group: 'upscale',
    name: 'LSDIRplusC',
    desc: '细节重建强，压缩图不会过度平滑',
    sizeHint: 33_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
    note: '高级档：与 4xLSDIR 同源，边缘更硬但更容易在高对比处出白边，产品/logo 图想要更利落时可换它；日常用 4xLSDIR 就够',
  },
  {
    id: 'esrgan:4xNomos8kSC',
    group: 'upscale',
    name: 'Nomos8kSC',
    desc: '锐度高，适合再锐化',
    sizeHint: 34_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
  },
  {
    id: 'esrgan:4xHFA2k',
    group: 'upscale',
    name: 'HFA2k',
    desc: '平滑自然，抑制伪影；二次元/插画向',
    sizeHint: 31_000_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
    note: '高级档：和 Siax 用途重叠（二次元平滑），真人照片请用 4xLSDIR',
  },
  {
    id: 'esrgan:4xLSDIR',
    group: 'upscale',
    name: 'LSDIR',
    desc: '通用 4x，细节保留优于 x4plus，泛化稳定',
    sizeHint: 33_500_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
  },
  {
    id: 'esrgan:4xLSDIRCompactC3',
    group: 'upscale',
    name: 'LSDIR Compact C3',
    desc: '1.2MB 轻量网络，速度快、边缘锐利，适合产品与文字',
    sizeHint: 1_250_000,
    source: 'upscayl/custom-models',
    license: 'CC-BY-NC-SA（非商用）',
    required: false,
    pinned: true,
  },
  {
    id: 'esrgan:RealESRGAN_General_x4_v3',
    group: 'upscale',
    name: 'Real-ESRGAN General v3',
    desc: '官方 SRVGGNetCompact，约 2.4MB，速度快、对压缩噪点更稳',
    sizeHint: 2_440_000,
    source: 'upscayl/custom-models',
    license: 'BSD-3-Clause',
    required: false,
    pinned: true,
    note: '高级档：极速兜底用，画质低于 4xLSDIR；要快又想要更好的画质选 4xLSDIRCompactC3',
  },
  {
    id: 'onnx:swin2SR-lightweight-x2-64',
    group: 'upscale',
    name: 'Swin2SR 轻量 ×2',
    desc: '体积最小、速度最快的一档，纯 CPU',
    sizeHint: 47_000_000,
    source: 'Xenova/swin2SR-lightweight-x2-64',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: '已降级：与「Swin2SR 经典 ×2」用途重叠且质量更低，换成经典 ×2 即可；只在追求极限速度时保留',
  },
  {
    id: 'onnx:swin2SR-compressed-sr-x4-48',
    group: 'upscale',
    name: 'Swin2SR 压缩修复 ×4',
    desc: '专治 JPEG 压缩噪点/模糊，网络图首选',
    sizeHint: 48_000_000,
    source: 'Xenova/swin2SR-compressed-sr-x4-48',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
  },
  {
    id: 'onnx:swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    group: 'upscale',
    name: 'Swin2SR 真实世界 ×4',
    desc: '真实照片通用，细节重建强，塑料感比 Real-ESRGAN 少',
    sizeHint: 54_000_000,
    source: 'Xenova/swin2SR-realworld-sr-x4-64-bsrgan-psnr',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
  },
  {
    id: 'onnx:swin2SR-classical-sr-x2-64',
    group: 'upscale',
    name: 'Swin2SR 经典 ×2',
    desc: '干净素材（无损图）2 倍放大，质量最稳',
    sizeHint: 47_000_000,
    source: 'Xenova/swin2SR-classical-sr-x2-64',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
  },
  {
    id: 'onnx:swin2SR-classical-sr-x4-64',
    group: 'upscale',
    name: 'Swin2SR 经典 ×4',
    desc: '干净素材（无损图/截图）4 倍放大，纹理自然，分块推理无接缝',
    sizeHint: 48_000_000,
    source: 'Xenova/swin2SR-classical-sr-x4-64',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: '高级档：与经典 ×2 二选一（同一模型族，×2 更省内存、接缝更少），只有确实要一次放大 4 倍时才用它',
  },
  {
    id: 'deblur:restormer',
    group: 'upscale',
    name: 'Restormer 去模糊',
    desc: '细节修复档的失焦/景深恢复引擎，SOTA Transformer，512 定长分块推理',
    sizeHint: 54_927_306,
    source: 'levxme/deblur-models（restormer-defocus-w16.onnx，52.4MB；原模型 swz30/Restormer）',
    license: 'MIT',
    required: false,
    pinned: false,
    note: '不改变分辨率，只恢复被模糊抹掉的边缘。失焦、浅景深方向强于 NAFNet，速度也更稳定；下载后在「锐化 / 去模糊」里可选',
  },
  {
    id: 'deblur:nafnet',
    group: 'upscale',
    name: 'NAFNet 去模糊',
    desc: '细节修复档的 AI 引擎：运动模糊 / 失焦恢复，不改变分辨率',
    sizeHint: 91_736_251,
    source: 'opencv/deblurring_nafnet（deblurring_nafnet_2025may.onnx，91.7MB）',
    license: 'MIT',
    required: false,
    pinned: false,
    note: '不改变分辨率，只把被模糊抹掉的边缘找回来（超分是另一件事：把像素变多）。下载后「画质增强 → 模型」里出现 NAFNet 选项，未下载时仍有本地反卷积算法可用',
  },

  // ── 去背景 ───────────────────────────────────────────────
  {
    id: 'matting:u2net',
    group: 'matting',
    name: 'U-2-Net（轻量）',
    desc: '320px 推理，秒级出图；人像头像够用，发丝边缘偏硬',
    sizeHint: 4_574_652,
    source: 'sunseeker001/U-2-Net-Human-Seg（ONNX）',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: '装了精细档之后，这档只作为「显卡/内存吃紧」时的退路',
  },
  {
    id: 'matting:birefnet-lite',
    group: 'matting',
    name: 'BiRefNet lite（精细）',
    desc: '1024px、Swin-T 主干；发丝、绒毛、玻璃与半透明边缘明显更干净',
    sizeHint: 224_005_088,
    source: 'onnx-community/BiRefNet_lite-ONNX（fp32 224MB）',
    license: 'MIT',
    required: false,
    pinned: false,
    note: 'BiRefNet 全量版 972MB 换来的提升已不明显，故选 lite；装了旗舰档之后这档是「想快一点」的退路',
  },
  {
    id: 'matting:ben2',
    group: 'matting',
    name: 'BEN2（旗舰）',
    desc: '1024px、官方 ONNX 导出；发丝、绒毛、半透明边缘最干净，CPU 单张约 6 秒',
    sizeHint: 222_932_053,
    source: 'PramaLLC/BEN2（BEN2_Base.onnx，222.9MB）',
    license: 'MIT',
    required: false,
    pinned: true,
    note: '输出已是 0~1 的遮罩（不是 logits），且只做 /255、不做 ImageNet 归一化，输入固定 1024×1024；装上后自动优先于 BiRefNet lite',
  },

  // ── 人物聚类 ─────────────────────────────────────────────
  {
    id: 'face:buffalo-l',
    group: 'face',
    name: 'SCRFD 人脸检测 + ArcFace 特征',
    desc: 'det_10g（16.9MB）出人脸框与五点 → 专业选片真实眼点；w600k_r50（174MB）出 512 维身份向量 → 人物聚类。表情分用下方 EmotiEffLib / POSTER-Var 表情模型（规则库 v2026.12）',
    sizeHint: 191_307_687,
    source: 'insightface buffalo_l',
    license: 'insightface 模型库声明：权重仅限非商用研究（代码为 MIT）',
    required: true,
    pinned: true,
    note: '换更强的 antelopev2（ResNet100@Glint360K，407MB）要重扫全库重新聚类，且同受非商用限制，收益不值这个代价；AdaFace 许可更严、没有现成 ONNX，不采用',
  },
  {
    id: 'face:expression-emotieff',
    group: 'face',
    name: 'EmotiEffLib enet_b2_8 · 默认表情模型',
    desc: 'AffectNet-8 真实场景 8 类表情（开心/平静/惊讶/轻蔑/悲伤/恐惧/愤怒/厌恶）→ 规则库算 0~100 自然好看分；只看表情不看身份；约 30.8MB ONNX，桌面 CPU 更快，断网可用',
    sizeHint: 30_779_724,
    source: 'sb-ai-lab/EmotiEffLib · enet_b2_8.onnx（EfficientNet-B2，AffectNet-8，30.8MB）',
    license: '代码 Apache-2.0；AffectNet 训练集条款需自行确认',
    required: false,
    pinned: false,
    note: '默认模型：比旧 ViT 小 3 倍、真实场景更稳；需先装 SCRFD 人脸检测模型出脸框。装好后在选片台或专业选片点「运行人脸模型」/重新打分即可出表情分',
  },
  {
    id: 'face:expression-poster-var',
    group: 'face',
    name: 'POSTER-Var · 增强表情模型（手动导入）',
    desc: 'AffectNet-8 64.27% / 7 类 67.91% / RAF-DB 92.76%，比默认模型高约 1.1~1.4 个点；增强模型槽位，装上并切换到「增强」后启用',
    sizeHint: 238_000_000,
    source: 'lg2578/poster-var（官方权重仅发布在作者百度网盘，无公开直链；POSTER++ 43.7M 参数/8.4G FLOPs，需 68 点关键点双流）',
    license: '代码仓库未声明权重许可；AffectNet/RAF-DB 多限研究，商用需自行确认',
    required: false,
    pinned: false,
    manualOnly: true,
    note: '官方权重无法自动下载：已支持本地 ONNX 自动识别（放入 data/models/face-expression/poster-var/poster-var.onnx 后可到设置里切为增强模型）；多输入（图片+关键点）版本会明确提示未适配，不会瞎跑',
  },

  // ── 语义检索 ─────────────────────────────────────────────
  {
    id: 'semantic:clip-vit-b32',
    group: 'semantic',
    name: 'CLIP ViT-B/32',
    desc: '图文双塔，512 维；文本塔 + 视觉塔两个 ONNX',
    sizeHint: 90_000_000,
    source: 'Xenova/clip-vit-base-patch32',
    license: 'MIT',
    required: true,
    pinned: false,
    note: '英文语料训练，中文查询靠弱对齐；下一轮换 Chinese-CLIP ViT-B/16（同样 512 维、有现成 ONNX）只需重建索引，是目前性价比最高的替换',
  },
  {
    id: 'semantic:dinov2-small',
    group: 'semantic',
    name: 'DINOv2-small（实例检索）',
    desc: '自监督视觉特征，384 维；以图搜图里「是不是同一个东西」的通道，与 CLIP 互补',
    sizeHint: 23_000_000,
    source: 'onnx-community/dinov2-small（int8 ONNX）',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: 'CLIP 擅长「同一类」，对「同一件东西换了角度」区分弱；DINOv2 正好补这一半。这是默认规格：快、省内存，日常照片够用。装上后以图搜图引擎会标成 dinov2+clip',
  },
  {
    id: 'semantic:dinov2-base',
    group: 'semantic',
    name: 'DINOv2-base（标准实例检索）',
    desc: 'DINOv2 标准规格（ViT-B/14，768 维）；细粒度实例区分更准，代价是约 3 倍算力与 2 倍索引体积',
    sizeHint: 91_000_000,
    source: 'onnx-community/dinov2-base（int8 ONNX）',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: '标准模型：同一件东西换角度/换光时更容易排到最前。属进阶档——small 已能满足日常检索，base 多吃约 3 倍算力；装上后自动优先使用 base 并重建索引（small 的旧向量会清理），删掉即退回 small',
  },
  {
    id: 'semantic:siglip-base-patch16-224',
    group: 'semantic',
    name: 'SigLIP base（本地打标）',
    desc: '图文双塔，sigmoid 输出每个标签的独立匹配概率；多标签打标准确率显著高于 CLIP ViT-B/32',
    sizeHint: 206_000_000,
    source: 'Xenova/siglip-base-patch16-224（int8 ONNX）',
    license: 'Apache-2.0',
    required: false,
    pinned: false,
    note: 'SigLIP 用 sigmoid 损失训练，天然适合「一张图多个标签」；CLIP 的余弦只能靠 softmax 硬凑阈值。装上后本地打标自动切换，未装则退回 CLIP，不影响既有功能',
  },
];

/**
 * 分级：只影响「默认露不露面」，不改变能不能用。
 *
 * 判据是「这一档还有没有别的模型替代不了的用途」：
 * - 被更强模型完全覆盖的老模型（Siax / Superscale / WDN / General v3）降为 extra，
 *   保留只是为了兼容已经下载过它们的旧配置，不再占默认界面；
 * - 同一用途的二选一（classical x2 与 x4、lightweight 与 classical）只留一档；
 * - 进阶/吃算力但收益有限的（dinov2-base、LSDIRplusC、HFA2k）也放 extra。
 *
 * 每个 extra 的后代关系写在条目 note 里，用户展开时能直接看到「该换成谁」。
 */
const ADVANCED_IDS = new Set([
  'esrgan:4x_NMKD-Siax_200k',
  'esrgan:RealESRGAN_General_WDN_x4_v3',
  'esrgan:4x_NMKD-Superscale-SP_178000_G',
  'esrgan:RealESRGAN_General_x4_v3',
  'esrgan:4xLSDIRplusC',
  'esrgan:4xHFA2k',
  'onnx:swin2SR-lightweight-x2-64',
  'onnx:swin2SR-classical-sr-x4-64',
  'semantic:dinov2-base',
]);

/** 对外清单：tier='core' 默认展示，'extra' 折叠在「高级模型」里 */
export const MODEL_CATALOG = CATALOG.map((m) => ({
  ...m,
  tier: ADVANCED_IDS.has(m.id) ? 'extra' : 'core',
}));

/** 按 id 取条目 */
export function catalogItem(id) {
  return MODEL_CATALOG.find((m) => m.id === id) || null;
}

/**
 * 把「清单」与「实时探测结果」合并成界面要的条目。
 * probe 结构宽松：{ installed, size, progress, state, message, error, verified, removable, updateAvailable }
 * 清单里没有的实时条目（比如老版本留下的未知社区模型）会被忽略，避免界面出现无法操作的行。
 */
export function mergeCatalog(probes = {}) {
  return MODEL_CATALOG.map((item) => {
    const p = probes[item.id] || {};
    const installed = !!p.installed;
    const size = Number(p.size) > 0 ? Number(p.size) : installed ? item.sizeHint : 0;
    return {
      ...item,
      installed,
      size,
      sizeHint: item.sizeHint,
      removable: installed && p.removable !== false,
      verified: !!p.verified,
      state: p.state || (installed ? 'installed' : 'idle'),
      progress: Math.max(0, Math.min(100, Number(p.progress) || 0)),
      message: p.message || '',
      error: p.error || '',
      updateAvailable: !!p.updateAvailable,
      path: p.path || '',
    };
  });
}

/**
 * 汇总：已装项数、占用体积、可清理体积、按分组的统计。
 * 体积用 Number 累加，超大库（十几 GB）也不会溢出到字符串拼接。
 */
export function summarizeCatalog(items = []) {
  const groups = MODEL_GROUPS.map((g) => {
    const list = items.filter((m) => m.group === g.id);
    return {
      ...g,
      total: list.length,
      installed: list.filter((m) => m.installed).length,
      bytes: list.reduce((n, m) => n + (m.installed ? m.size : 0), 0),
      updates: list.filter((m) => m.updateAvailable).length,
    };
  });
  const active = items.filter((m) => m.state === 'downloading' || m.state === 'installing');
  return {
    total: items.length,
    installed: items.filter((m) => m.installed).length,
    bytes: items.reduce((n, m) => n + (m.installed ? m.size : 0), 0),
    removableBytes: items.reduce((n, m) => n + (m.installed && m.removable ? m.size : 0), 0),
    updates: items.filter((m) => m.updateAvailable).length,
    active: active.length,
    activeId: active[0]?.id || '',
    groups,
  };
}
