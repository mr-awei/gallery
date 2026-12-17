# TuKu 专业摄影工作流 · 实施与完成度核对

> 来源：用户提出的 12+1 项新增功能。✅ 表示主流程已落地；⚠️ 表示可用但有明确边界，不能当作完全等同专业工具。2026-12-17 已按代码路径复核并整理入口。

## 总览

| # | 功能 | 依赖基础（仓库已有） | 难度 | 阶段 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | 一键在 PS / Lightroom / Finder 打开 | Electron `shell`、白名单 IPC | 低 | P0 | ✅ 本轮 |
| 2 | RAW+JPEG 自动配对 | `stacks.js` 堆叠、`media-kind.js` RAW 清单 | 低 | P0 | ✅ 本轮 |
| 3 | 相似清理跨格式保护 | pHash 相似分组、RAW/JPEG 配对 | 低 | P0 | ✅ 本轮 |
| 4 | 相似文件夹智能合并（手动确认） | 文件夹树、图片 pHash、`folders.js` | 中 | P1 | ✅ 本轮 |
| 5 | 连拍离线 AI 多维打分（绿标推荐） | `quality.js`、`face-quality.js` 人脸质量 | 中 | P1 | ⚠️ 表情为质量代理 |
| 6 | 专业选片（参考图并排/眼神对焦/过爆标出） | `CompareView`、人脸库 `faces`、SCRFD 5 点、canvas 像素 | 中 | P1 | ✅ 真实眼点（旧数据可补算） |
| 7 | 选片台（星级色标 + AI 评估 + 一键写 XMP） | `xmp.js`（已支持 sidecar 读写）、`image_scores` | 中 | P1 | ✅ 本轮 |
| 8 | 去留（探探式滑卡：右留左去） | 回收站 `trash.js`、精选收藏 | 中 | P1 | ✅ 本轮近全屏跟手滑卡 |
| 9 | 足迹地图拖放 + 徒步回放（倍速） | Esri 全球卫星/路网瓦片、GPS 解析、rAF 插值 | 中 | P2 | ✅ 本轮 |
| 10 | 行程档案（每日路线/游记/无GPS补点） | GPS 解析、AI 接口 + 本地模板、`trips` 表 | 高 | P2 | ⚠️ 无真实 POI/本地大模型保证 |
| 11 | 3D 回忆地图（地球 ↔ 街道级） | Three.js Blue Marble 卫星地球、Esri 全球卫星/路网瓦片（WGS84） | 很高 | P3 | ✅ 本轮 |
| 12 | 批量改 EXIF 时区 + 同步文件时间 | `exif.js` 解析、原字节改写（不重编码） | 中 | P2 | ⚠️ JPEG/已有偏移字段 |
| 13 | 外接硬盘/SD 只读挂载，XMP 可被 LR/C1 识别 | 库根目录白名单、`xmp.js` | 中 | P1 | ⚠️ 严格只读与直读需用户选模式 |

## 各项要点

### 1. 一键外部打开（✅ 已完成）
- 主进程 `external-apps.js`：按安装目录探测 Photoshop / Lightroom（Windows 版本目录倒序、macOS `.app`），`open -a` / detached spawn 启动。
- 新 IPC `open-with`（复用白名单 + 存在性校验）；找不到目标软件时**明确报错**，不静默降级。
- 入口：灯箱「更多」菜单 → 默认应用打开 / 在 Photoshop 中打开 / 在 Lightroom 中打开（仅桌面端显示）。
- 网页端无启动本机程序能力，入口隐藏；Finder/资源管理器定位沿用已有「在文件夹中显示」。

### 2. RAW+JPEG 自动配对（✅ 已完成）
- `lib/raw-pairs.js`：同目录同基名配对；双方有 pHash 时距离 >16 判为撞名不配。
- 选片台「RAW+JPEG 配对」按钮：先预演报数量，确认后合成堆叠，JPEG 为组主，已堆叠的不动。
- 接口：`GET /api/pairs/raw`（预演）、`POST /api/pairs/raw/auto`（apply=true 写库）。

### 3. 相似清理跨格式保护（✅ 已完成）
- `splitRawProtection`：待删清单里凡「JPEG 配对仍在库中」的 RAW 一律跳过。
- 已挂到 pHash 相似清理（`/api/similar/resolve`）与 MD5 完全重复清理（`/api/dupes/md5/resolve`），返回 `protected` 明细，前端 toast 显示保护张数。

### 4. 相似文件夹智能合并（✅ 已完成）
- `lib/folder-similar.js:findSimilarFolders`：纯本地、只出建议不写库。主信号是「少夹图片逐张去另一夹找 pHash 近似图（汉明距离 ≤10）」的命中率；副信号是同名文件夹（归一化去空格/括号序号/副本）且至少有 1/3 内容重合，或两边都没 pHash 但同名（标注「同名」）。加锁的隐私夹不参与；父子夹不互为候选。
- 建议卡片（整理页底部 `components/FolderSimilarPanel.tsx`）：两边封面 + 夹名 + 张数 + 相似度/命中说明，标出「建议保留」（张数多的一方）；每条给「并入 A / 并入 B / 忽略」三个按钮，点合并必须二次确认。**永不自动合并**。
- 合并执行 `folders.js:mergeFolders`（`POST /api/folders/merge`）：源夹及其子夹的图片关联 `INSERT OR IGNORE` 并入目标夹，再删除源夹子树；图片本身一张不删、磁盘文件不动；拒绝把父夹并进自己的子夹。
- 接口：`GET /api/folders/similar?threshold=&limit=`、`POST /api/folders/merge { targetId, sourceIds }`；测试 `test/folder-similar.test.mjs` 5 项。

### 5. 连拍离线 AI 多维打分（⚠️ 已实现，表情为质量代理）
- `lib/photo-score.js`：sharp 缩到 384 灰度后纯像素统计打分，0~100 相对分，**不联网、零额外权重**（维度取舍参考 Aftershoot/Oculi 的清晰度+闭眼表情、PhotoPrism/Immich 的拉普拉斯清晰度、NIMA/BRISQUE 的无参考质量思路）。
  - 清晰度：拉普拉斯方差对数映射；曝光：亮度均值偏离 128 程度 + 死白(≥250)/死黑(≤5) 像素占比惩罚。
  - 构图：梯度能量加权质心贴近三分点/中心 + 四象限能量均衡。
  - 表情：画面有人脸时取库里已有本地人脸质量（`faces.quality`）折算；无人脸记 -1，综合分在其余三维重新归一化。
  - 综合分 = 0.35 清晰 + 0.25 曝光 + 0.25 构图 + 0.15 表情；**推荐（绿标）= 综合 ≥ 70 且清晰 ≥ 45 且曝光 ≥ 40**，宁少标不误标。
- 新表 `image_scores`（原图被编辑/增强后随 `invalidateQuality` 一起作废，下次重算）。
- 接口：`GET /api/scores/stats`、`POST /api/scores/run`（`{ids?, limit?}`，不带 ids 即给全库未打分的图分批打分）；列表/文件夹/时间线接口经 `attachPickInfo` 挂 `pick` 字段。
- 入口：左侧「选片台」→「准备与交付」→「离线 AI 选片打分」；支持图库选区、当前已加载列表或全库补算。大选区按 500 张分批，超过 500 不再被截断。

### 6. 专业选片（✅ 已实现，SCRFD 真实眼点）
- 新组件 `components/ProPickView.tsx`（全屏浮层，复用 CompareView 的样式骨架）：左参考图、右候选，共用同一份 `{s,x,y}` 缩放/平移——滚轮以光标为锚点缩放（1×–16×），拖动平移，双击放大/还原。
- **眼神对焦（真实眼点，不是对焦传感器）**：`detect.js` 返回 SCRFD 自带 5 点关键点（含左右眼）与图像尺寸，`scan.js` 归一化后写入 `faces.landmarks`；`facesOfImage` 返回两眼坐标 `eyes`。`ProPickView` 按双眼中点居中、按瞳距自动算放大倍率，有真实眼点才画准星。旧数据没有眼点时提供「补算眼位」（`POST /api/face/landmarks/refresh`，只补眼点、不重聚类）；仍不是眼球追踪或相机对焦读数，且无眼部局部清晰度打分。
- **过曝死白标出**：纯前端 canvas 扫像素（R/G/B 均 ≥250 涂半透明红），缩到 ≤900px 宽再放大贴回；本地计算不传服务器，可开关。
- **多图渐次逐张过**：候选队列 = 打开的选区（≥2 张）或当前一屏；`→/K/Enter` 保留（收藏）、`←/X/Delete/Backspace` 淘汰（进回收站，可恢复）、`↑↓/I/J` 切上一张/下一张、`R` 把当前候选设为参考图、`0` 重置视角；决策即时落库，顶部显示已留/已去计数，候选上角标「已保留/已淘汰」。
- 入口：左侧「选片台」→「专业选片」；图库选区至少 2 张，未选择时使用当前已加载列表。

### 7. 选片台（✅ 已完成）
- 新组件 `components/CullTable.tsx`（全屏浮层）：左侧大图预览，右侧 AI 评估面板，底部胶片条。
- **星级色标随手打**：1–5 键打星、0 清星；7 色色标（6–9 对应红/黄/绿/蓝，Backspace 清除）；F 切换精选；也可点面板按钮。改动即时经 `bulkMetadata` 落库。
- **胶片条拖选**：按住缩略图左右拖，掠过即选（range 选区，Shift+←/→ 也可扩选）；多选时星级/色标/精选批量作用于整个选区；缩略图上带色标底条、星级、绿标推荐小点。
- **AI 评估逐项列出**：清晰度 / 曝光 / 构图 / 表情（无人脸显示 —）+ 综合分与推荐绿标，数据来自 #5 的 `image_scores`（`/api/images/by-ids` 现挂 `pick`）；未打分可一键就地打分。
- **一键写 XMP**：顶部「写入 XMP」把整批的星级/色标/标签/备注写进 XMP sidecar（`POST /api/selection/xmp`），Lightroom / Capture One 直接读。
- 入口：左侧「选片台」→「打开选片台」；当前照片也可直接交给 Photoshop / Lightroom 或在 Finder/资源管理器定位。

### 8. 去留（探探式近全屏滑卡）（✅ 已完成）
- 入口：左侧「选片台」→「去留」。
- **近全屏卡片堆叠**：在 1600×1000 窗口实测弹层约 1440×913、卡片约 1120×748；当前图与下一张叠放，竖图 `object-fit:contain` 完整显示不裁切。
- **跟手滑卡与动效**：按住拖动实时位移+旋转，右侧/左侧浮现绿色「留」/红色「去」印章；同时支持速度判定（停顿约 90ms 后速度失效）、快捷键和底部按钮。超过阈值飞出并落库，未超过松手弹性回弹；请求失败自动回滚并提示。右滑/→ 留进精选（favorite），左滑/← 进回收站（可恢复），↓ 跳过；决策即时落库，中途关闭不丢进度。
- 结束后「选片结果写入 XMP」：调 `POST /api/selection/xmp`，把评分/色标/标签/备注写进 sidecar（色标写 Lightroom 认的 `xmp:Label`，首字母大写）。

### 9. 足迹地图拖放 + 徒步回放（✅ 已完成）
- **地图随便拖放**（`pages/Places.tsx` 嵌入 `MemoryGlobe embedded`）：直接显示 Esri 全球卫星/路网真实瓦片，无 GPS 时不再是白板；滚轮以光标为锚点缩放（2.6–19 级）、按住拖动平移、双击放大，支持「卫星 / 路网 / 中国」复位和地点/经纬度搜索。
- **照片拖到地图落点**：右侧「待定位照片」（库里没有 GPS 的图，`GET /api/images/no-geo`）可直接拖到地图上，松手按指针位置换算经纬度，`POST /api/images/geo { ids, lat, lon }` 写库内 `gps_lat/gps_lon`（`gps_checked=1`），地图/回放/行程立刻生效；只改库内坐标，不改写原图 EXIF 字节（避免破坏只读卡/RAW）。嵌入地图读取 `GET /api/geo/memory?year=all` 全量点位。
- **徒步回放**（`components/TrackPlayer.tsx`）：`GET /api/geo/track/days` 列出有 GPS 的日期，`GET /api/geo/track?day=` 返回当天按拍摄时间升序的轨迹点；SVG 自适应边界画真实路线（绿点起点/红点终点 + 航点），小人 🚶 沿路线在相邻点之间按**真实时间戳线性插值**行走；播放/暂停/重播/进度条拖动，倍速按钮 0.5× / 1× / 2× / 4× / 8× / 16×（1× = 60 倍实时；照片缺拍摄时间时退化为每点 1 秒）；同时显示当前经过照片的缩略图、标题、时刻、经纬度与里程/时长。

### 12. EXIF 时区批量修改（⚠️ JPEG / 已有偏移字段）
- `lib/exif-tz.js`：原地改 JPEG 的 APP1/Exif 段里 `DateTime`(0x0132) / `DateTimeOriginal`(0x9003) / `DateTimeDigitized`(0x9004) 共 19 字节 ASCII，像素数据不动、不重编码；有 `OffsetTime*` 标签时也可改写。
- 左侧「选片台」→「修正拍摄时间（时区）」（仅处理图库选区）：支持平移小时数、填写 `+08:00` 形式偏移、同步文件 mtime/atime。偏移只改 JPEG **已有的** `OffsetTime*`，不会新增字段。
- 同时更新库内 `taken_at`；`fs_mtime` 始终从磁盘实际状态回读，未同步或同步失败时不写虚假的计划时间。只读挂载会被拒绝；非 JPEG / 无目标字段计入 skipped。
- 接口：`POST /api/images/exif-time-shift`。

### 13. 外接盘只读（⚠️ 两种互斥目标由用户显式选择）
- 设置 → 数据与维护 → 只读挂载（外接硬盘 / SD 卡）：选目录加入 `settings.readonlyDirs` 并扫描入库。
- 原图不删、不搬、不覆盖；「从库中移除」/去留/相似清理只删库记录。默认 `readonlyXmpSidecar=false`，连 XMP 也不写，满足移动设备零写入；评分、色标只保存在 TuKu。
- 用户显式开启「允许在外接盘写 XMP sidecar」后，才在原图旁新增/更新 `.xmp`，供 Lightroom / Capture One 直接读取。**此模式会修改外接盘目录，不能同时宣称全程零写入**；严格只读与 LR/C1 同目录直读不存在第三种无损同时满足的实现。
- 接口：`PUT /api/settings` 的 `readonlyDirs: string[]`、`readonlyXmpSidecar: boolean`；核心在 `lib/readonly.js` + `lib/trash.js` + `library.writeFileAtomic`。

### 10. 行程档案（⚠️ 已实现，AI/POI 有边界）
- **按天归档**（`server/lib/trips.js` + `trips` 表：`day` 主键、标题、游记、高光 id 列表、里程、张数）：每天一行，路线与统计从 `images` 的 `taken_at/gps_lat/gps_lon` 现算——照片数、有 GPS 数、按拍摄顺序连线的球面里程、起止时刻与起终点。
- **照片书**：当天全部照片按时间排成缩略图墙，点击切换高光（★）；未手动选过时按 星级 → 离线 AI 推荐 → 综合分 → 收藏 自动挑前 6 张；「保存」一次写回标题 / 正文 / 高光选择。
- **AI 写游记**：已配置 AI 时走 OpenAI 兼容 `ai.chat`；未配置或失败自动降级为确定性本地模板 `localStory()`。因此不保证由本地大模型生成，离线保证的是模板出稿。
- **无 GPS 照片补点推荐（有限实现）**：按前后 GPS 照片的时间插值，并以附近已有 GPS 照片聚合为「常拍点」。仓库没有真实 POI/景点数据库，不包含景点名称检索，不能把它当成「结合景点信息」已完整实现。
- **界面**：`components/TripDiary.tsx` 挂在地图页足迹回放下方：日期、标题、统计、照片书、游记、「AI 写游记」（本地模板兜底）、保存与 GPS 补齐建议。
- 接口：`GET /api/trips`、`GET /api/trips/:day`、`PUT /api/trips/:day`、`POST /api/trips/:day/story`、`POST /api/trips/:day/geo/apply`；单测 `test/trips.test.mjs` 6 项。

### 11. 3D 回忆地图（✅ 已完成，卫星地球 + 真实瓦片）
- **入口**：地图页（`pages/Places.tsx`）标题栏「3D 回忆地图」按钮 → 全屏浮层 `components/MemoryGlobe.tsx`；主地点页也以嵌入模式直接显示地图底图，不再是无 GPS 白板。
- **地球视图**：`components/SatelliteGlobe.ts` 动态加载 Three.js，用本地打包的 Blue Marble 卫星纹理（`web/public/textures/earth-blue-marble.jpg`）渲染 WebGL 球体，海洋蓝绿、陆地真实着色；每天首次打开以中国为中心（经度 105°、纬度 25°），同一天再次打开恢复上次位置，并沿地球自转方向每 1 分钟自动转一圈（详见下文晚间改动）。纹理未就绪或无 WebGL 时回退 `MemoryGlobe` 的 2D 蓝绿球，不白屏。
- **主地图底图与配准**：Esri 全球瓦片（`World_Imagery` 卫星 / `World_Street_Map` 路网，WGS84），默认中国中心（经度 105°、纬度 34°、z=4.2、卫星模式），提供「卫星 / 路网 / 中国」按钮；照片 EXIF 的 WGS84 直接与瓦片对齐，全球任意地区都有底图。**离线 / 瓦片失败**退化为经纬网格 + 照片点位并提示，不白屏。
- **地点与经纬度搜索**：本地 `parseLatLon` 支持「纬度,经度」（中英文逗号/空格、范围校验）；地名通过 `GET /api/geo/search` 服务端代理，优先 Photon（中文结果好、当前网络可通），失败回退 Nominatim，带缓存和 6.5 秒超时；前端不再直连外网，避免跨域和单点超时。搜索命中后地图跳转到目标；断网时仍可直接输入经纬度。
- **放大到街道级**：地球视图沿用到平面瓦片地图的连续衔接（`globeToMapZ`），双击任意地点直接落到街道级；地图 2.6–19 级连续缩放，`z=19` 为街道/门牌级，缩到世界级自动回到地球。点簇放大、点单张出卡片（缩略图 / 时间 / 经纬度；「放大」定位到 z=15.5；「在图库看这一带」按 ±0.004° 框选跳图库）。
- **年度筛选**：`GET /api/geo/memory?year=` 返回有 GPS 照片的年份列表（含无拍摄时间的 `undated` 档）与当年最多 5000 个点位（WGS84）；`year=all` 供主地点页取全量。
- **纯数学与测试**：`lib/globe-map.ts`（正交投影/反投影、可见半球裁剪、Web Mercator、WGS84↔GCJ-02 备用、屏幕空间聚类、球面→平面级别衔接、`rotateLonByTime`、`parseLatLon`）；`test/globe-map.test.mjs`、`test/face-landmarks.test.mjs` 与 `test/site-parsers.test.mjs` 共 16 项通过。生产 CSP 的 `img-src` 放行 `https:`。

## 2026-12-17 评分系统与眼位方案调研（GitHub 公开资料）

- **分层选片/相对排序**：参考 [LrGeniusAI](https://github.com/LrGenius/LrGeniusAI) 与其 [Image Culling 实现计划](https://raw.githubusercontent.com/wiki/LrGenius/LrGeniusAI/Dev-Image-Culling-Implementation-Plan.md)，更合理的是先在连拍/相似组内做相对比较，再用清晰度、曝光、闭眼等负向信号淘汰，而不是把所有维度压成一个绝对总分。TuKu 现有 #5 已按清晰度/曝光/构图/表情给相对分并在同组推荐绿标，但尚未加入组内强制排名。
- **眼球级局部判断**：参考 [MediaPipe Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) 的眼部关键点思路，对焦检查应在眼部局部放大而不是看整张人脸框。TuKu 直接复用已有 SCRFD 输出的 5 点关键点（含左右眼）并持久化，旧照片可补算；本版本**没有接入 MediaPipe 闭眼/微笑分类，也没有眼部局部清晰度打分**。
- **无参考美学模型**：参考 [Google MUSIQ](https://github.com/google-research/google-research/tree/master/musiq)，可学习模型更擅长低质量/美学排序，但体积与推理成本高。TuKu 继续使用轻量本地像素统计（零额外模型权重、离线可跑）；表情仍取人脸质量代理，不宣称 NIMA/MUSIQ 级美学评估。

## 2026-12-17 入口整理与复核

- 左侧主导航新增「选片台」，并把「地图」从顶部工具菜单提升为一级入口。图库不再塞入选片、去留、EXIF 四组入口，只负责浏览和建立选区。
- 选片台集中：大图选片、专业对比、去留、离线评分、RAW 配对、EXIF 时间修正；选片台内可直接交给 PS / Lightroom、定位 Finder/资源管理器、写 XMP。
- 整理页只保留查重、相似文件夹合并和维护任务；设置页把只读挂载放到「数据与维护」首位，性能移到「系统与运行」。
- 修复：去留/专业选片 Esc 退出会刷新图库；过曝画布切图先清除旧 mask；超过 500 张的选区分批加载和评分；XMP 失败会显示首个真实原因。
- 本轮已跑全仓 lint（317 文件 0 错误 0 告警）、四路 TypeScript、生产构建和专业工作流 42 项测试。桌面 GUI 工具本轮超时，未取得真实窗口截图，不能据此宣称视觉与鼠标路径已验收。

## 2026-12-17 选片与地图体验升级验收

- **去留滑卡**：Electron 实机 1600×1000 窗口，弹层约 1440×913、卡片 1120×748；竖图 natural 485×1024 在卡片内完整 `contain`，不再被网格行高裁切。真实鼠标拖动 90px 后卡片位移并旋转、留章显现；停顿后松手回弹归零；跳过进入第 2 张，已留/已去计数保持正确。
- **主地图与搜索**：地点页嵌入高德真实卫星瓦片（中国居中），输入「广州塔」经本地代理 `GET /api/geo/search` 返回「广州塔 广东省 广州市 赤岗街道 艺苑路」并定位；输入 `23.1291,113.2644` 定位并显示 `23.12910, 113.26440`。无 GPS 时不再白板。
- **3D 地球**：中国居中、蓝绿彩色 Blue Marble 卫星球体，球体半径 `GLOBE_BASE_R=0.34`，实机截图确认大小与色泽正常；无照片年份显示空点位提示而不白屏。
- **自动化**：`npm run typecheck`（契约一致 47/55 字段）、`npm run lint`（318 文件 0 错误 0 告警）、`npm run build` 通过；`test/globe-map.test.mjs` + `test/face-landmarks.test.mjs` 共 10 项通过。
- **边界**：地名搜索依赖联网代理（Photon 优先，失败回退 Nominatim；离线时仍可用经纬度）；SCRFD 眼点不是对焦传感器读数，旧照片需点「补算眼位」；闭眼/微笑分类、MUSIQ 美学模型与眼部局部清晰度评分尚未接入。

## 2026-12-17 晚：地球自转、全球底图与采集接口复核

### 3D 回忆地球与全球地图
- **自动旋转恢复**：地球视图沿地球自转方向持续旋转，速度固定为 1 分钟一圈（经度每秒 +6°，`rotateLonByTime`），拖动或打开照片卡片时暂停，松开继续。
- **每日首次打开**：每天首次打开地球以中国为中心（经度 105°、纬度 25°）开始；关闭时把当天视图写入 `localStorage`，同一天再次打开恢复上次位置，跨天自动重置为中国中心。
- **全球地图数据**：主地图与地球落到街道后的瓦片全部改用 Esri 全球卫星（World_Imagery）与路网（World_Street_Map）瓦片，WGS84 直接对齐，不再只覆盖中国境内；修复跨出高德覆盖区变空白的问题，也移除了不再需要的 GCJ-02 换算。实测默认中国视角、搜索巴黎后均正常显示法国卫星底图（30 张 Esri 瓦片 200）。
- **地名搜索修正**：中文查询先经有道词典联想转英文，再与 Photon 中文结果合并按地物类型/人口/精确名称排序；实测「巴黎」返回 `Paris Île-de-France`（法国），不再误命中高雄同名街道；「广州塔」仍命中本地地标；经纬度直输与离线仍可用。

### 采集接口复核（实测关键词「壁纸」，无微博 Cookie）
| 源 | 结果 | 路线 | 实测 |
|---|---|---|---|
| 必应 / 百度 / 搜狗 / 360 | 22 / 30 / 48 / 140 | 原接口 | 首图下载 200 图片 |
| 堆糖 | 24（第 2 页 24） | `napi/blog/list/by_search` 原接口稳定，`photo.path` 即原图 | 首图 5.6MB 下载 200 |
| 微博 | 92 | 新增访客身份：POST `genvisitor2` 换 `SUB/SUBP` 后调 `m.weibo.cn` 搜索；设置里的登录 Cookie 优先；访客仅第一页，后续页静默收尾 | 首图 3.0MB 下载 200 |
| 豆瓣 | 29（第 2 页 57） | 旧 `/search?cat=1025` 已 404，切换 `m.douban.com/rexxar/api/v2/search?type=photo`，解析 `target.photos` | 首图下载 200 |
| 贴吧 | 30 | 直连 403 时用百度图片索引 `tieba 关键词` 兜底 | 首图下载 200（via=fallback） |
| Wallhaven | 30 | 直连超时（当前网络阻断）时用公开图片索引兜底 | 首图下载 200（via=fallback） |
| Wikimedia Commons | 30 | 直连超时（当前网络阻断）时用公开图片索引兜底 | 首图下载 200（via=fallback） |

- 备注：Wallhaven / Commons / 贴吧兜底结果来自公开索引而非原站，界面提示已写明；若配置了可用网络代理，会优先走原站接口。新增 `parseDoubanApiSearch` 单测，`typecheck`、`lint`（318 文件 0 错 0 警）、`build` 通过；定向单测 16 项通过。

## 排期建议

- **P0（立即可做）**：#1 已完成；#2、#3 同属「配对与保护」，一个版本内做完。
- **P1（专业选片子系统）**：#5 #6 #7 #8 #13 共享「选片台」界面与打分管线，建议作为一个大版本主题。
- **P2（地图与元数据）**：#9 #10 #12（均已完成）。
- **P3（展示型）**：#11 已实现 Canvas 2D 正交球面地球与街道级瓦片衔接。各项目前均有主流程；⚠️ 项限制以本文件为准，不再笼统写成「全部无差别完整交付」。
