# TuKu 专业摄影工作流 · 需求规划

> 来源：用户一次性提出的 12 项新增功能。本文档是拆分与排期的唯一依据，实现完一项就把状态改为 ✅ 并注明版本。

## 总览

| # | 功能 | 依赖基础（仓库已有） | 难度 | 阶段 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | 一键在 PS / Lightroom / Finder 打开 | Electron `shell`、白名单 IPC | 低 | P0 | ✅ 本轮 |
| 2 | RAW+JPEG 自动配对 | `stacks.js` 堆叠、`media-kind.js` RAW 清单 | 低 | P0 | ✅ 本轮 |
| 3 | 相似清理跨格式保护 | pHash 相似分组、RAW/JPEG 配对 | 低 | P0 | ✅ 本轮 |
| 4 | 相似文件夹智能合并（手动确认） | 文件夹树、图片 pHash、`folders.js` | 中 | P1 | ✅ 本轮 |
| 5 | 连拍离线 AI 多维打分（绿标推荐） | `quality.js`、`face-quality.js` 人脸质量 | 中 | P1 | ✅ 本轮 |
| 6 | 专业选片（参考图并排/眼神对焦/过爆标出） | `CompareView`、人脸库 `faces`、canvas 像素 | 中 | P1 | ✅ 本轮 |
| 7 | 选片台（星级色标 + AI 评估 + 一键写 XMP） | `xmp.js`（已支持 sidecar 读写）、`image_scores` | 中 | P1 | ✅ 本轮 |
| 8 | 去留（探探式滑卡：右留左去） | 回收站 `trash.js`、精选收藏 | 中 | P1 | ✅ 本轮 |
| 9 | 足迹地图拖放 + 徒步回放（倍速） | `Places.tsx` 离线世界图、GPS 解析、rAF 插值 | 中 | P2 | ✅ 本轮 |
| 10 | 行程档案（每日路线/游记/无GPS补点） | GPS 解析、本地 AI（`ai.js`）、`trips` 表 | 高 | P2 | ✅ 本轮 |
| 11 | 3D 回忆地图（地球 ↔ 街道级） | 离线陆地轮廓、高德白底瓦片（GCJ-02）、Canvas 2D 正交球面投影 | 很高 | P3 | ✅ 本轮 |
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

### 4. 相似文件夹智能合并（✅ 已完成）
- `lib/folder-similar.js:findSimilarFolders`：纯本地、只出建议不写库。主信号是「少夹图片逐张去另一夹找 pHash 近似图（汉明距离 ≤10）」的命中率；副信号是同名文件夹（归一化去空格/括号序号/副本）且至少有 1/3 内容重合，或两边都没 pHash 但同名（标注「同名」）。加锁的隐私夹不参与；父子夹不互为候选。
- 建议卡片（整理页底部 `components/FolderSimilarPanel.tsx`）：两边封面 + 夹名 + 张数 + 相似度/命中说明，标出「建议保留」（张数多的一方）；每条给「并入 A / 并入 B / 忽略」三个按钮，点合并必须二次确认。**永不自动合并**。
- 合并执行 `folders.js:mergeFolders`（`POST /api/folders/merge`）：源夹及其子夹的图片关联 `INSERT OR IGNORE` 并入目标夹，再删除源夹子树；图片本身一张不删、磁盘文件不动；拒绝把父夹并进自己的子夹。
- 接口：`GET /api/folders/similar?threshold=&limit=`、`POST /api/folders/merge { targetId, sourceIds }`；测试 `test/folder-similar.test.mjs` 5 项。

### 5. 连拍离线 AI 多维打分（✅ 已完成）
- `lib/photo-score.js`：sharp 缩到 384 灰度后纯像素统计打分，0~100 相对分，**不联网、零额外权重**（维度取舍参考 Aftershoot/Oculi 的清晰度+闭眼表情、PhotoPrism/Immich 的拉普拉斯清晰度、NIMA/BRISQUE 的无参考质量思路）。
  - 清晰度：拉普拉斯方差对数映射；曝光：亮度均值偏离 128 程度 + 死白(≥250)/死黑(≤5) 像素占比惩罚。
  - 构图：梯度能量加权质心贴近三分点/中心 + 四象限能量均衡。
  - 表情：画面有人脸时取库里已有本地人脸质量（`faces.quality`）折算；无人脸记 -1，综合分在其余三维重新归一化。
  - 综合分 = 0.35 清晰 + 0.25 曝光 + 0.25 构图 + 0.15 表情；**推荐（绿标）= 综合 ≥ 70 且清晰 ≥ 45 且曝光 ≥ 40**，宁少标不误标。
- 新表 `image_scores`（原图被编辑/增强后随 `invalidateQuality` 一起作废，下次重算）。
- 接口：`GET /api/scores/stats`、`POST /api/scores/run`（`{ids?, limit?}`，不带 ids 即给全库未打分的图分批打分）；列表/文件夹/时间线接口经 `attachPickInfo` 挂 `pick` 字段。
- 入口：整理页维护卡片「离线 AI 选片打分」一条龙跑完并显示已打/推荐/未打数量；卡片角标绿标「推荐」，悬停显示四维分。

### 6. 专业选片（✅ 已完成）
- 新组件 `components/ProPickView.tsx`（全屏浮层，复用 CompareView 的样式骨架）：左参考图、右候选，共用同一份 `{s,x,y}` 缩放/平移——滚轮以光标为锚点缩放（1×–16×），拖动平移，双击放大/还原。
- **眼神对焦**：人脸框来自库内已有的人脸检测（`/api/images/:id/faces`，归一化坐标），框内 38% 高度处画「眼位」十字；点人脸框自动算出缩放/平移把该脸放到窗格中央（脸宽约占窗格 42%，至少 1.5×），一眼看清瞳孔是否实焦；左右两侧都能点。没跑过人脸检测也能手动滚轮放大。
- **过曝死白标出**：纯前端 canvas 扫像素（R/G/B 均 ≥250 涂半透明红），缩到 ≤900px 宽再放大贴回；本地计算不传服务器，可开关。
- **多图渐次逐张过**：候选队列 = 打开的选区（≥2 张）或当前一屏；`→/K/Enter` 保留（收藏）、`←/X/Delete/Backspace` 淘汰（进回收站，可恢复）、`↑↓/I/J` 切上一张/下一张、`R` 把当前候选设为参考图、`0` 重置视角；决策即时落库，顶部显示已留/已去计数，候选上角标「已保留/已淘汰」。
- 入口：图库选区工具栏「专业选片」（有选区过选区，没选区过当前一屏）。

### 7. 选片台（✅ 已完成）
- 新组件 `components/CullTable.tsx`（全屏浮层）：左侧大图预览，右侧 AI 评估面板，底部胶片条。
- **星级色标随手打**：1–5 键打星、0 清星；7 色色标（6–9 对应红/黄/绿/蓝，Backspace 清除）；F 切换精选；也可点面板按钮。改动即时经 `bulkMetadata` 落库。
- **胶片条拖选**：按住缩略图左右拖，掠过即选（range 选区，Shift+←/→ 也可扩选）；多选时星级/色标/精选批量作用于整个选区；缩略图上带色标底条、星级、绿标推荐小点。
- **AI 评估逐项列出**：清晰度 / 曝光 / 构图 / 表情（无人脸显示 —）+ 综合分与推荐绿标，数据来自 #5 的 `image_scores`（`/api/images/by-ids` 现挂 `pick`）；未打分可一键就地打分。
- **一键写 XMP**：顶部「写入 XMP」把整批的星级/色标/标签/备注写进 XMP sidecar（`POST /api/selection/xmp`），Lightroom / Capture One 直接读。
- 入口：图库选区工具栏「选片台」（有选区过选区，没选区过当前一屏）。

### 8. 去留（滑卡）（✅ 已完成）
- 图库选区工具栏「去留」：有选区过选区，没选区过当前一屏。
- 卡片堆叠：右滑/→ 留进精选（favorite），左滑/← 进回收站（可恢复），↓ 跳过；决策即时落库，中途关闭不丢进度。
- 结束后「选片结果写入 XMP」：调 `POST /api/selection/xmp`，把评分/色标/标签/备注写进 sidecar（色标写 Lightroom 认的 `xmp:Label`，首字母大写）。
- 星级/色标随手打沿用已有灯箱与批量元数据弹窗；胶片条拖选与 AI 评估面板归入 #5/#7 后续。

### 9. 足迹地图拖放 + 徒步回放（✅ 已完成）
- **地图随便拖放**（`pages/Places.tsx`）：滚轮以光标为锚点缩放 1×–24×、按住拖动平移、双击重置；点的圆点随缩放按 1/√k 缩小免得糊成一片。
- **照片拖到地图落点**：右侧「待定位照片」（库里没有 GPS 的图，`GET /api/images/no-geo`）可直接拖到地图上，松手按指针位置换算经纬度，`POST /api/images/geo { ids, lat, lon }` 写库内 `gps_lat/gps_lon`（`gps_checked=1`），地图/回放/行程立刻生效；只改库内坐标，不改写原图 EXIF 字节（避免破坏只读卡/RAW）。
- **徒步回放**（`components/TrackPlayer.tsx`）：`GET /api/geo/track/days` 列出有 GPS 的日期，`GET /api/geo/track?day=` 返回当天按拍摄时间升序的轨迹点；SVG 自适应边界画真实路线（绿点起点/红点终点 + 航点），小人 🚶 沿路线在相邻点之间按**真实时间戳线性插值**行走；播放/暂停/重播/进度条拖动，倍速按钮 0.5× / 1× / 2× / 4× / 8× / 16×（1× = 60 倍实时；照片缺拍摄时间时退化为每点 1 秒）；同时显示当前经过照片的缩略图、标题、时刻、经纬度与里程/时长。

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

### 10. 行程档案（✅ 已完成）
- **按天归档**（`server/lib/trips.js` + `trips` 表：`day` 主键、标题、游记、高光 id 列表、里程、张数）：每天一行，路线与统计从 `images` 的 `taken_at/gps_lat/gps_lon` 现算——照片数、有 GPS 数、按拍摄顺序连线的球面里程、起止时刻与起终点。
- **照片书**：当天全部照片按时间排成缩略图墙，点击切换高光（★）；未手动选过时按 星级 → 离线 AI 推荐 → 综合分 → 收藏 自动挑前 6 张；「保存」一次写回标题 / 正文 / 高光选择。
- **本地 AI 写游记**：`POST /api/trips/:day/story` 先看 `aiStatus().ready`，可用就走 `ai.chat`（只喂当天张数、里程、起止时间、高光时刻等事实，禁止编地名），未配置或失败自动降级为确定性本地模板 `localStory()`（离线照样出稿），写完即存库，返回 `source: 'ai' | 'local'` 并提示用户。
- **无 GPS 照片补点推荐**（`suggestTripGeo`）：对当天缺 GPS 的照片，找时间上最近的前、后两张带 GPS 照片（各 ≤12 小时内才给），按拍摄时间线性插值经纬度，标出依据（「介于 10:05 与 10:40 之间」/「沿用前一站」/「沿用后一站」）；同时给出**附近常拍点**（以时间锚点坐标聚到 0.05°≈5km 的已有 GPS 照片数）作为景点/热度参考。**只建议不落库**，点「采用 / 全部采用」才 `POST /api/trips/:day/geo/apply` 写库内坐标（`gps_checked=1`，不动原图 EXIF 字节），成功后同页地图 / 待定位列表 / 回放同步刷新。地图拖放手动落点沿用 #9。
- **界面**：`components/TripDiary.tsx` 挂在地图页（`pages/Places.tsx`）足迹回放下方：日期下拉、标题输入、统计条、照片书、游记 textarea + 「本地 AI 写游记」「保存」、GPS 补齐推荐列表。
- 接口：`GET /api/trips`、`GET /api/trips/:day`、`PUT /api/trips/:day`、`POST /api/trips/:day/story`、`POST /api/trips/:day/geo/apply`；单测 `test/trips.test.mjs` 6 项。

### 11. 3D 回忆地图（✅ 已完成）
- **入口**：地图页（`pages/Places.tsx`）标题栏「3D 回忆地图」按钮 → 全屏浮层 `components/MemoryGlobe.tsx`（类高德白底年底回忆的浅色视觉，不依赖 WebGL / 不新增任何依赖）。
- **地球视图**（整球完整显示）：Canvas 2D 正交球面投影——浅蓝海洋 + 白色陆地（`lib/landmass.ts` 离线陆地轮廓，含台湾/海南/日本/英国/新西兰等岛屿）+ 淡经纬网；拖动旋转、缓慢自转、滚轮拉近（1×–8×）；照片点位按屏幕网格聚类（橙点 / 白底橙圈数字）。
- **放大到街道级**：滚轮继续拉近超过 8× 时按当前球面放大倍数换算成视觉连续的 Mercator 级别（`globeToMapZ`）切到平面瓦片地图；地球视图双击任意地点直接落到 z=13.5；点簇放大、点单张出卡片（缩略图 / 时间 / 经纬度；「放大」定位到 z=15.5；「在图库看这一带」按 ±0.004° 框选跳图库）；地图模式连续缩放 2.6–19 级（`z=19` 为街道/门牌级），滚轮以光标为锚点、拖动平移、双击放大、缩到世界级自动回到地球。
- **底图与配准**：在线高德白底瓦片（`style=8`，GCJ-02）；照片 EXIF 的 WGS84 在绘制点位与换算地图中心时统一经 `wgs84ToGcj02` 转换，保证落点与高德路网对齐。**离线 / 瓦片失败**自动退化为经纬网格 + 照片点位并提示「离线或瓦片加载失败」，不白屏。
- **年度筛选**：`GET /api/geo/memory?year=` 返回有 GPS 照片的年份列表（含无拍摄时间的 `undated` 档）与当年最多 5000 个点位（WGS84）；首次打开把地球自动转到照片重心方向。
- **其他**：生产前端 CSP 的 `img-src` 放行 `https:`（高德瓦片）；纯数学在 `lib/globe-map.ts`（正交投影/反投影、可见半球多边形裁剪、Web Mercator、WGS84↔GCJ-02、屏幕空间聚类、球面→平面级别衔接），单测 `test/globe-map.test.mjs` 6 项。

## 排期建议

- **P0（立即可做）**：#1 已完成；#2、#3 同属「配对与保护」，一个版本内做完。
- **P1（专业选片子系统）**：#5 #6 #7 #8 #13 共享「选片台」界面与打分管线，建议作为一个大版本主题。
- **P2（地图与元数据）**：#9 #10 #12（均已完成）。
- **P3（展示型）**：#11 已完成，12 项需求全部交付。
