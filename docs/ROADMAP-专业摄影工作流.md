# TuKu 专业摄影工作流 · 需求规划

> 来源：用户一次性提出的 12 项新增功能。本文档是拆分与排期的唯一依据，实现完一项就把状态改为 ✅ 并注明版本。

## 总览

| # | 功能 | 依赖基础（仓库已有） | 难度 | 阶段 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | 一键在 PS / Lightroom / Finder 打开 | Electron `shell`、白名单 IPC | 低 | P0 | ✅ 本轮 |
| 2 | RAW+JPEG 自动配对 | `stacks.js` 堆叠、`media-kind.js` RAW 清单 | 低 | P0 | ✅ 本轮 |
| 3 | 相似清理跨格式保护 | pHash 相似分组、RAW/JPEG 配对 | 低 | P0 | ✅ 本轮 |
| 4 | 相似文件夹智能合并（手动确认） | `FolderGroupView`、pHash 封面指纹 | 中 | P1 | ⬜ |
| 5 | 连拍离线 AI 多维打分（绿标推荐） | `quality.js`、`face-quality.js` 人脸质量 | 中 | P1 | ✅ 本轮 |
| 6 | 专业选片（参考图并排/眼神对焦/过爆标出） | `CompareView`、`DuelView`、直方图 | 高 | P1 | ⬜ |
| 7 | 选片台（星级色标 + AI 评估 + 一键写 XMP） | `xmp.js`（已支持 sidecar 读写）、评分字段 | 中 | P1 | ⬜ |
| 8 | 去留（探探式滑卡：右留左去） | 回收站 `trash.js`、精选收藏 | 中 | P1 | ✅ 本轮 |
| 9 | 足迹地图拖放 + 徒步回放（倍速） | `Places.tsx` 离线世界图、EXIF GPS 解析 | 高 | P2 | ⬜ |
| 10 | 行程档案（每日路线/游记/无GPS补点） | GPS 解析、本地 AI（`ai.js`）、地点三级数据 | 高 | P2 | ⬜ |
| 11 | 3D 回忆地图（地球 ↔ 街道级） | 离线瓦片或矢量球体渲染 | 很高 | P3 | ⬜ |
| 12 | 批量改 EXIF 时区 + 同步文件时间 | `exif.js` 解析、原字节改写（不重编码） | 中 | P2 | ✅ 本轮 |
| 13 | 外接硬盘/SD 只读挂载，XMP 可被 LR/C1 识别 | 库根目录白名单、`xmp.js` | 中 | P1 | ✅ 本轮 |

## 各项要点

### 1. 一键外部打开（✅ 已完成）
- 主进程 `external-apps.js`：按安装目录探测 Photoshop / Lightroom（Windows 版本目录倒序、macOS `.app`），`open -a` / detached spawn 启动。
- 新 IPC `open-with`（复用白名单 + 存在性校验）；找不到目标软件时**明确报错**，不静默降级。
- 入口：灯箱「更多」菜单 → 默认应用打开 / 在 Photoshop 中打开 / 在 Lightroom 中打开（仅桌面端显示）。
- 网页端无启动本机程序能力，入口隐藏；Finder/资源管理器定位沿用已有「在文件夹中显示」。

### 2. RAW+JPEG 自动配对（✅ 已完成）
- `lib/raw-pairs.js`：同目录同基名配对；双方有 pHash 时距离 >16 判为撞名不配。
- 整理页「RAW+JPEG 配对」按钮：先预演报数量，确认后合成堆叠，JPEG 为组主，已堆叠的不动。
- 接口：`GET /api/pairs/raw`（预演）、`POST /api/pairs/raw/auto`（apply=true 写库）。

### 3. 相似清理跨格式保护（✅ 已完成）
- `splitRawProtection`：待删清单里凡「JPEG 配对仍在库中」的 RAW 一律跳过。
- 已挂到 pHash 相似清理（`/api/similar/resolve`）与 MD5 完全重复清理（`/api/dupes/md5/resolve`），返回 `protected` 明细，前端 toast 显示保护张数。

### 4. 相似文件夹智能合并
- 用文件夹封面 + 全量 pHash 均值做相似候选，只出**建议卡片**（相似度、各含多少张、合并后去向），用户逐项点「合并」才执行；永不自动合并。

### 5. 连拍离线 AI 多维打分（✅ 已完成）
- `lib/photo-score.js`：sharp 缩到 384 灰度后纯像素统计打分，0~100 相对分，**不联网、零额外权重**（维度取舍参考 Aftershoot/Oculi 的清晰度+闭眼表情、PhotoPrism/Immich 的拉普拉斯清晰度、NIMA/BRISQUE 的无参考质量思路）。
  - 清晰度：拉普拉斯方差对数映射；曝光：亮度均值偏离 128 程度 + 死白(≥250)/死黑(≤5) 像素占比惩罚。
  - 构图：梯度能量加权质心贴近三分点/中心 + 四象限能量均衡。
  - 表情：画面有人脸时取库里已有本地人脸质量（`faces.quality`）折算；无人脸记 -1，综合分在其余三维重新归一化。
  - 综合分 = 0.35 清晰 + 0.25 曝光 + 0.25 构图 + 0.15 表情；**推荐（绿标）= 综合 ≥ 70 且清晰 ≥ 45 且曝光 ≥ 40**，宁少标不误标。
- 新表 `image_scores`（原图被编辑/增强后随 `invalidateQuality` 一起作废，下次重算）。
- 接口：`GET /api/scores/stats`、`POST /api/scores/run`（`{ids?, limit?}`，不带 ids 即给全库未打分的图分批打分）；列表/文件夹/时间线接口经 `attachPickInfo` 挂 `pick` 字段。
- 入口：整理页维护卡片「离线 AI 选片打分」一条龙跑完并显示已打/推荐/未打数量；卡片角标绿标「推荐」，悬停显示四维分。

### 6. 专业选片
- 参考图 + 候选并排同步缩放平移（眼神对焦 100% 对比）。
- 人眼对焦落点叠加标记（人脸检测 + 清晰度热区）；过曝死白区域用斑马纹/红色叠加标出。
- 多图渐次逐张过（候选队列 + 快捷键淘汰）。

### 7. 选片台
- 星级（已有 rating 0–5）+ 色标（已有 colorLabel）随手打；胶片条拖选。
- AI 评估面板逐项列出清晰度/曝光/构图分。
- 「写入 XMP」按钮：`xmp.js` 的 `writeSidecar` 已支持 rating/label/tags，Lightroom 直接读取。

### 8. 去留（滑卡）（✅ 已完成）
- 图库选区工具栏「去留」：有选区过选区，没选区过当前一屏。
- 卡片堆叠：右滑/→ 留进精选（favorite），左滑/← 进回收站（可恢复），↓ 跳过；决策即时落库，中途关闭不丢进度。
- 结束后「选片结果写入 XMP」：调 `POST /api/selection/xmp`，把评分/色标/标签/备注写进 sidecar（色标写 Lightroom 认的 `xmp:Label`，首字母大写）。
- 星级/色标随手打沿用已有灯箱与批量元数据弹窗；胶片条拖选与 AI 评估面板归入 #5/#7 后续。

### 9–11. 地图与行程（P2/P3）
- 足迹地图：离线瓦片包或简化矢量图，支持拖拽照片落点（写回 EXIF GPS）。
- 徒步回放：按 GPS 时间序列插值出小人轨迹，倍速 0.5×–16×。
- 行程档案：按天聚合路线 + 照片书 + 本地 AI 生成游记；无 GPS 照片按前后拍摄时间插值 + 景点库推荐点位，用户确认后保存。
- 3D 回忆地图：WebGL 球体（地球级）→ 街道级瓦片渐进加载，年度回顾模式。

### 12. EXIF 时区批量修改（✅ 已完成）
- `lib/exif-tz.js`：原地改 JPEG 的 APP1/Exif 段里 `DateTime`(0x0132) / `DateTimeOriginal`(0x9003) / `DateTimeDigitized`(0x9004) 共 19 字节 ASCII，像素数据不动、不重编码；有 `OffsetTime*` 标签时也可改写。
- 图库多选 →「修正拍摄时间（时区）」：填平移小时数（±0.5h，常用预设），可选同步把文件 mtime/atime 改成新拍摄时间（Finder/资源管理器一致）。
- 同时更新库内 `taken_at` 与 `fs_mtime`，时间线立刻到位；只读挂载目录会被 `assertWritable` 拦下；非 JPEG / 无 EXIF 时间计入 skipped。
- 接口：`POST /api/images/exif-time-shift`。

### 13. 外接盘只读（✅ 已完成）
- 设置 → 只读挂载（外接硬盘 / SD 卡）：选目录即加入 `settings.readonlyDirs`，并触发一次扫描入库。
- 只读目录里的原图：不删、不搬、不覆盖（`writeFileAtomic` 统一拦截编辑/增强/回写；转换覆盖与写入只读目录的副本也被拒绝）；「从库中移除」/去留/相似清理只删库记录，文件原样留在卡上。
- 唯一允许的写操作：同目录 XMP sidecar（`xmp:Rating` / `xmp:Label` / 标签 / 备注），Lightroom、Capture One 直接读取。
- 接口：`PUT /api/settings` 的 `readonlyDirs: string[]`；核心在 `lib/readonly.js` + `lib/trash.js` + `library.writeFileAtomic`。

## 排期建议

- **P0（立即可做）**：#1 已完成；#2、#3 同属「配对与保护」，一个版本内做完。
- **P1（专业选片子系统）**：#5 #6 #7 #8 #13 共享「选片台」界面与打分管线，建议作为一个大版本主题。
- **P2（地图与元数据）**：#9 #10 #12。
- **P3（展示型）**：#11，单独排期。
