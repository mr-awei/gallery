﻿﻿﻿﻿<div align="center">

# 🖼️ 图库 TuKu

![版本](https://img.shields.io/badge/version-1.2.49-2563eb?style=for-the-badge)
![平台](https://img.shields.io/badge/Windows-10%2F11%20x64-0078d4?style=for-the-badge&logo=windows)
![Electron](https://img.shields.io/badge/Electron-44.4.5-47848f?style=for-the-badge)
![Node](https://img.shields.io/badge/Node-%E2%89%A522.5-339933?style=for-the-badge&logo=node.js)
![单测](https://img.shields.io/badge/unit%20tests-801%20pass-16a34a?style=for-the-badge)
![许可](https://img.shields.io/badge/license-All%20Rights%20Reserved-c81e1e?style=for-the-badge)

**本地优先的素材管理 / 图片库工具** —— 原图永远留在你自己的硬盘上。

</div>

---

> 🟢 **一句话**：它像一个「只活在本机」的 Eagle + Lightroom 轻量版 —— 多源采集、pHash/CLIP 去重、AI 超分（最高 8K+）、格式转换、水印、人脸、时间线、无限画布、壁纸与局域网分享，全部离线可用。
>
> 🧩 **仓库镜像**：[GitHub](https://github.com/mr-awei/gallery) ｜ [Gitee](https://gitee.com/mr-awei/gallery)
> 安装包与整包更新走 **GitHub Releases**；`server/` 与 `web/` 的小修走**后台热更**（Gitee 镜像优先）。

---

## 📚 文档导航

| 文档 | 内容 | 标签 |
| --- | --- | --- |
| [TuKu 完整文档](docs/TuKu-文档.html) | 单页可视化文档：功能地图、画质增强、架构与数据流、更新机制、发版流程、验证统计与 FAQ（浏览器直接打开） | `全部` `视觉化` |
| [专业摄影工作流规划](docs/ROADMAP-专业摄影工作流.md) | 外部软件联动、RAW+JPEG 配对、离线 AI 打分、专业选片台、足迹/3D 地图等 12 项需求的拆解与排期 | `规划` |

---

## ✨ 核心功能

> 标签含义：🟩 开箱即用 ｜ 🟦 需要本地模型 ｜ 🟧 需要联网 ｜ 🟪 高级玩法

| 功能 | 说明 | 标签 |
| --- | --- | --- |
| 🖼️ 图库与瀑布流 | 本地文件夹增量扫描、缩略图分桶缓存、虚拟滚动、按尺寸/颜色/来源/评分/推荐标筛选；灯箱 1920 预览档 + **按住看原图**；多资源库切换带全局进度遮罩，schema 快速通道 + 旧库后台合并加速 | 🟩 |
| 🕳 多源采集 | 必应 / 百度 / 搜狗 / 360 / 堆糖 / Wallhaven / Wikimedia / 豆瓣 / 贴吧，边搜边下、死链记忆、主备地址自动切换 | 🟧 |
| 🔍 以图搜图与语义检索 | pHash + DINOv2 实例（small 默认 / base 标准可选）+ CLIP 语义三通道；查询图按「整图 + 翻转 + 中心裁切」多视图融合；颜色搜图支持**从图片取色**；自然语言搜图 | 🟦 |
| 🪄 画质增强 | 目标画质 **2K → 8K+**；先识别内容（人物/风景/产品/文档…）再自动选模型；**逐图自适应参数**：每张图增强前实测噪声/模糊/块效应/对比度，在预览上搜索最优锐化/去噪/局部对比组合（模型风格与实测先验融合、粗选后细搜，AI/Swin2SR/远端成片上再调一次）；Swin2SR **分块推理**不再缩图；模型分「推荐 / 高级」两层，默认只列推荐档；另有**细节修复（锐化 / 去模糊）**入口：自动挑 AI 模型 + 翻转 TTA、本地逐图搜索模糊核/迭代/回注/TV/精修，不改分辨率只救糊图；**所有入口与模型支持真正取消**（协作式迭代与请求中止，按钮即时反馈「正在取消…」）；批量任务显示当前张进度、逐图参数与自动档决策 | 🟦 |
| 🎯 专业选片与选片台 | 参考图并排同步缩放、真实眼点对焦、过曝标出；连拍离线多维打分与推荐绿标；选片台星级/色标/胶片条拖选、一键写 XMP；去留滑卡右留左去；RAW+JPEG 自动配对、相似文件夹合并建议、批量改 EXIF 时区、外接盘只读模式 | 🟦 |
| 🧠 离线表情模型 | EmotiEffLib `enet_b2_8` 默认、POSTER-Var 增强，配套表情规则库 v2026.12；判断表情自然/好看程度，不再只做「是否见过」判断 | 🟦 |
| 🌍 3D 回忆地球与行程 | 全球卫星底图 + 中国中心每日首次 1 分钟/圈自转；离开地球尺寸停止转动并显示比例尺与当前国家/省/市/街道；搜索定位高亮；街景瓦片、足迹回放、行程档案与照片书 | 🟦 |
| 🎛 格式转换 | 26 种常见位图格式互转（PNG / TIFF / WebP / AVIF / JXL / JP2 / PSD / EXR / BMP / TGA / PNM / QOI…），默认生成副本入库（保存位置可与原图同目录，也可自选目录），也可覆盖并自动留备份；按位深 / alpha / 动画 / ICC 逐项做无损校验，做不到真无损的格式会提前标注边界 | 🟩 |
| 🖌 水印与相框 | 23 种水印样式 / 20 种相框，EXIF 字段、本机字体、时间地点三级选择 | 🟩 |
| 👤 人物 | SCRFD + ArcFace 本地检测/聚类，人物封面、改名、合并 | 🟦 |
| 📅 时间线 | 按拍摄时间聚合、月份导航、缺失时间重建 | 🟩 |
| 🧩 无限画布 |  moodboard、便签、形状、模板、导出 PNG/PDF | 🟪 |
| 🏷 标签 / 智能文件夹 / 清单 | 本地打标（SigLIP 概率，未装退回 CLIP）+ 按内容类型收口（人物照不打「白底图」）；规则化自动归类、批量打标、清单与快捷筛选 | 🟦 |
| 🖥 壁纸与动态壁纸 | 多屏适配、竖图合成、定时轮播、屏保 | 🟩 |
| 📱 局域网投送 | 手机扫码上传 / 只读分享链接（可设密码、时限、范围） | 🟧 |
| 🔌 插件与开放 API | 插件白名单脚本、MCP stdio 服务、`/api/v1` Bearer Token 三级权限 | 🟪 |

---

## 🚀 快速开始

### 安装版用户（推荐）

1. 打开 [Releases](https://github.com/mr-awei/gallery/releases/latest)，下载 `TuKu-Setup-<版本>.exe`。
2. 双击安装（默认安装到当前用户，无需管理员权限）。
3. 首次启动选择「图片保存文件夹」—— 图库只读这个目录，**不会移动、改名或上传你的原图**。
4. 索引与缩略图在后台生成，大图库首启会慢一些，之后只做增量检查。

### 从源码运行

```bash
# 要求 Node >= 22.5
npm install
npm run dev          # server(3001) + vite(5173) + electron
# 只看网页界面
npm run dev:web
```

---

## 🏗 架构一览

```mermaid
flowchart LR
  subgraph Desktop["Electron 主进程"]
    W[BrowserWindow] -->|IPC 白名单| M[Main]
    M -->|utilityProcess| S[server 独立进程]
    M --> T[托盘 / 壁纸 / 更新]
  end
  subgraph Server["server 独立进程"]
    S --> API[Express :3001]
    API --> DB[(SQLite)]
    API --> WK[worker 线程<br/>缩略图 / CLIP / 人脸]
    API --> FS[(本地图片目录)]
  end
  W -->|/api + /files| API
  API -->|SSE job 事件| W
```

- **主进程**只管窗口、托盘、壁纸、更新与 IPC 闸门。
- **服务端独立进程**跑 SQLite / sharp / 采集 / AI，崩了不会拖死窗口。
- **前端** React + TypeScript，静态资源可由热更叠加层覆盖。
- 详见 [架构与数据流](docs/TuKu-文档.html#arch)。

---

## 🔄 更新方式

| 类型 | 触发 | 是否需要安装器 | 是否需要手动确认 | 生效方式 |
| --- | --- | --- | --- | --- |
| 🟩 **热更**（web/server 小修） | 后台自动检查 | ❌ | ❌ | **后台替换文件 → 自动生效 → 完成后弹提示** |
| 🟦 整包更新（Electron/原生模块） | 设置里检查更新 | ✅ | ✅ | 下载安装包，用户自行安装 |

热更包带签名清单与逐文件 sha256，坏包自动隔离并退回内置版本。详见 [更新机制](docs/TuKu-文档.html#update)。

---

## 🧪 验证与质量

```bash
npm run verify         # lint + 四路 tsc + 单测 + 冒烟 + 基准 + 文档统计
npm run unit           # 801 条单元测试
npm run lint           # ESLint + 自定义静态闸
npm run typecheck      # web / node / lib / server 四套类型配置
npm run visual         # 视觉回归截图比对（首次运行自动生成基线）
npm run visual:update  # 确认样式改动符合预期后重写基线
```

> 验证全绿 ≠ 没有缺陷。功能边界与已知限制见各专题文档。

---

## 📦 发版

版本号遵循 `v主.次.补丁`，tag 与安装包同名；使用 `@electron-builder` 生成 NSIS 安装包并发布到 GitHub Releases。
完整流程（打 tag → 构建 → 上传 → 校验）见 [发版与安装包](docs/TuKu-文档.html#release)。

---

<details>
<summary><b>❓ 常见问题（点击展开）</b></summary>

- **原图会被改动吗？** 采集和扫描不会；「画质增强 / 裁切 / 调色 / 格式转换（覆盖模式）」默认覆盖写回，可开启非破坏性编辑，且每次覆盖前自动留备份供 Ctrl+Z。
- **必须联网吗？** 不需要。只有多源采集、在线增强服务和整包下载需要网络。
- **AI 功能为什么灰着？** 本地模型需首次下载（走国内镜像）；硬件门槛不满足时设置页会给出对照表。
- **热更会弹安装器吗？** 不会。它只替换 `web/` 与 `server/` 的裸文件，完成后才弹一条提示。

更多见 [常见问题](docs/TuKu-文档.html#faq)。

</details>

---

<div align="center">

🖼️ **图库 TuKu** · 本地优先 · 离线可用 · 数据在你手里

[⬆ 回到顶部](#-图库-tuku)

</div>
