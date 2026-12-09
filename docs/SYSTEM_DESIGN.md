# 回路街机系统设计

回路街机在本机运行。创作者通过 Create 提交游戏创意与图片，生成草稿，经作者试玩确认并通过内容审核后发布。访客通过 Play 加载数据库指向的公开版本。桌面单人 3D 是当前交付目标，播放器仍支持 v1 的 2D 游戏。[产品需求](PRD.md) · [运行与验收](../README.md)

## 架构

```mermaid
flowchart LR
  subgraph Browser["浏览器"]
    Create["React · Create"]
    Play["React · Preview / Play"]
    Guest["Web Worker · QuickJS"]
    Render["Canvas 2D / WebGL"]
    Play -->|"键鼠输入"| Guest
    Guest -->|"有界 JSON 帧"| Render
  end
  API["Fastify · 本机同源 HTTP"]
  DB[("SQLite · WAL")]
  Objects[("私有对象桶 · MinIO / OSS")]
  Worker["Node.js · 生成 Worker"]
  Agents["玩法 / 手感 / 界面 / 美术 / 编程 / 试玩验收"]
  Check["QuickJS · 校验子进程"]
  Create -->|"提交任务与轮询状态"| API
  Play -->|"读取版本元数据和产物"| API
  API --> DB
  API --> Objects
  Worker -->|"领取任务与提交版本"| DB
  Worker --> Agents
  Worker --> Check
  Worker -->|"写入不可变版本文件"| Objects
```

- 提交验收由 `docker compose up --build --wait` 启动。镜像构建 Vite 前端，`app` 同源提供页面和 Fastify API，并派生生成 Worker。宿主端口默认绑定 `127.0.0.1:4173`，可由 `LOOPROOM_PORT` 调整。[Dockerfile](../Dockerfile) · [Compose](../compose.yaml)
- 生产镜像包含视觉评审所复用的播放器投影和 WebP 尺寸解析模块。打包后在镜像内导入生成 Worker，以便在构建期发现遗漏的运行依赖。本机重建后应用与 MinIO 通过健康检查，Worker 已启动，会话和公开游戏列表接口均可访问。[Dockerfile](../Dockerfile)
- SQLite 在应用进程中初始化，数据库保存在 `app-data` 卷。MinIO 在私有网络运行，使用独立 `minio-data` 卷。存储桶初始化成功后才启动应用。单独运行 Node 时，本地驱动可把文件写到 `DATA_DIR/objects` 并通过同一 HTTP 接口提供。[数据库](../server/database.ts) · [对象存储](../server/storage.ts)

## 核心接口

| 接口 | 权限与契约 |
| --- | --- |
| `POST /api/register`、`POST /api/login`、`POST /api/logout` | 邮箱注册、登录、撤销会话，认证通过 Cookie。 |
| `GET /api/session` | 返回当前用户、生成模式和 `canReviewContent`。审核权限按服务端配置的账号 ID 判定。 |
| `GET /api/quotas` | 当前登录账号专用。返回每日次数 `daily`（含 `resetsAt`）及存储 `storage` 的上限、已用和剩余。配额拒绝返回 429 及 `DAILY_TASK_QUOTA` 或 `STORAGE_QUOTA`。 |
| `POST /api/assets`、`GET /api/assets/:assetId` | 作者上传和读取自己的图片。上传接受 `name`、`mime` 与 Base64 `data`，成功返回素材 ID。 |
| `POST /api/videos` | 真实模型模式下，登录上传一段 MP4、WebM 或 MOV。接受 `name`、`mime` 和 Base64 `data`。抽帧后返回 `id`、`name`、`mime`、`durationMs` 和 `frameCount`。 |
| `GET /api/videos/:id`、`GET /api/videos/:id/poster` | 仅视频作者可读元数据和首张 WebP 预览。响应为 `private, no-store`。 |
| `POST /api/files`、`GET /api/files/:id` | 登录后可在真实模型模式上传单个 UTF-8 参考文件。提交 `name` 和 Base64 编码的 `data`。上传和所有者查询返回编号、文件名、格式和原始字节数。 |
| `POST /api/jobs` | 登录提交 `prompt`、`assetIds`、可选 `videoId`、`fileId`、`gameId`、幂等键 `requestId` 和 `protocolVersion`。每任务可选一段自有视频，使用独立于图片的名额。每个任务可另外引用一份自有参考文件。幂等核对包含视频和文件 ID。Create 的 2D 选项提交 v1，3D 选项提交 v2。新作品默认选择 3D，省略协议的旧 API 调用使用 v1。 |
| `GET /api/jobs/:id` | 仅任务所有者可读。返回任务状态、步骤、模式、协议、`videoId`、可选 `fileId`、日志、版本、错误、可否续跑的 `canRetry`，以及本任务的用量摘要 `usage`。旧任务的 `videoId` 为 `null`。 |
| `POST /api/jobs/:id/retry` | 仅任务所有者可操作。当前模式下可恢复的失效任务允许续跑一次。沿用原任务 ID、创意、素材和方案。首次排队返回 202，重复请求返回同一任务的当前状态。 |
| `GET /api/mine` | 返回作者游戏、最近一次任务和输入，包含其 `protocolVersion`、`videoId`、可选 `fileId` 以及最近通过校验的 `latestVersionId`，供 Create 恢复参考和试玩入口。顶层 `usage` 汇总该作者的模型调用。 |
| `GET /api/mine/:gameId/jobs` | 仅作品作者可读。列出普通生成及试玩改版任务，可按 `pending`、`running`、`succeeded`、`failed` 筛选。返回任务时间、步骤、版本关联、错误和续跑资格。 |
| `GET /api/mine/:gameId/versions` | 仅作品作者可读。列出全部已校验版本、来源任务、协议及当前公开状态。 |
| `GET /api/games`、`GET /api/games/:gameId` | 访客可读已发布游戏。详情给出当前公开 `versionId`、`protocolVersion`、`manifestUrl`、`manifestSha256`、`remixAllowed` 和可选的 `remixSource`。 |
| `GET /api/versions/:versionId` | 作者读取指定版本、当前公开版本及审核状态。审核员可读取待人工复核的候选版本，并收到 `reviewOnly` 标记。 |
| `GET /api/versions/:versionId/revisions` | 作者读取同一作品最近 50 轮试玩反馈、生成状态和草稿链接，按时间顺序返回。 |
| `POST /api/versions/:versionId/revisions` | 作者提交 `feedback` 和可选的幂等键 `requestId`。真实模型模式创建以该版本为基准的改版任务，并返回任务 ID。 |
| `POST /api/versions/:versionId/publish` | 作者确认公开后提交候选版本，并可选择 `allowRemix`。返回游戏 ID、版本 ID、审核状态和原因。通过后切换公开版本，等待复核返回 202。作者可在版本详情读取该版本的审核状态。 |
| `GET /api/moderation` | 审核员读取待复核版本、作者、原因、版本清单和文件的 SHA-256。审核员可打开队列中其他作者的私有候选版本。 |
| `POST /api/moderation/:versionId/decision` | 审核员提交 `approve` 或 `reject`、原因和候选版本的 `manifestSha256`。批准时服务重新核对产物摘要，决定和公开版本在同一事务提交。 |
| `GET /api/objects/:versionId/*` | 访客读取当前公开版本。作者读取自己的私有版本，审核员读取待复核候选的已登记文件。对受审核的公开版本核对文件 SHA-256。 |
| `POST /api/play-events` | 接收 `versionId`、`event` 和可选的 `attemptId`、`surface`、`durationMs`、`result`、`reason`。公开版本允许访客上报，私有版本仅作者可上报。服务端验证字段并从版本记录关联游戏 ID，成功返回 204。 |
| `GET /api/games?q=…&favorites=1` | `q` 可按关键词找游戏，`favorites=1` 仅登录用户可用，二者可同时使用。列表包含 `playCount` 和 `likeCount`。 |
| `POST /api/games/:gameId/like`、`POST /api/games/:gameId/favorite` | 登录后提交 `{ "enabled": true }` 或 `{ "enabled": false }`，返回 `likeCount`、`liked`、`favorited`。详情同时包含当前用户的互动状态。 |
| `POST /api/games/:gameId/remix` | 登录后提交 `{ "sourceVersionId": "…", "requestId": "…" }`。仅接受当前公开且已开启 Remix 的版本。返回新建私有草稿的 `gameId` 与 `versionId`，重复提交同一请求返回相同结果。 |

接口实现及实际响应以源代码为准。[Fastify 路由](../server/app.ts)

## 数据模型

| 表 | 关系及用途 |
| --- | --- |
| `users` | 按唯一邮箱建账号，保存密码哈希与显示名。 |
| `sessions` | 归属于用户，保存令牌摘要、有效期及撤销时间。 |
| `oauth_accounts` | 预留第三方身份映射，组合键为提供方及稳定账号 ID。 |
| `games` | 作品归属作者。`published_version_id` 指向同一作品的当前公开版本。 |
| `game_versions` | 保存来源任务、对象前缀、manifest 摘要、协议、名称、玩法提示、校验时间、版本文件字节数与 Remix 授权。 |
| `publication_reviews` | 按候选版本保存审核状态、理由、清单和文件摘要、授权、复核账号和时间。 |
| `game_remixes` | 保存派生作品、初始派生版本、来源作品和版本，以及来源标题与作者名。 |
| `generation_jobs` | 关联作者与作品，记录创意、模式、协议、可选 `video_id` 与 `file_id`、状态、租约、尝试、产出版本、已校验的玩法方案和编程重试次数。`specialists_json` 保存手感、界面和美术方案。改版任务另存 `base_version_id` 和 `feedback`。手动续跑的受理时间用于按日计量。按作者及 `request_id` 去重。 |
| `assets`、`job_assets` | 上传图片归属作者，保存对象位置、尺寸和摘要。关联表保留每个任务引用的素材顺序。 |
| `reference_files` | 保存所有者、文件名、格式、原始字节数与校验过的 UTF-8 文本。任务和改版沿用同一份参考。 |
| `videos` | 保存作者、文件名、原始 MIME、时长和抽帧总大小。`frames_json` 按时间戳保存每帧的私有位置、大小和 SHA-256。 |
| `agent_steps` | 按任务、尝试和步骤序号保存角色、状态、摘要、耗时和时间。 |
| `model_attempts` | 按实际模型 HTTP 请求记录任务、Worker 尝试、角色、阶段、模型与已报告的 token，以及当时的美元估算值。用量和成本缺失时留空。 |

审计时可用 `generation_jobs.version_id` 对应 `game_versions.id`，再用 `games.published_version_id` 确认该版本是否当前公开。[SQL 定义及迁移](../server/database.ts)

### 发现游戏和收藏

- 首页按关键词查询已发布游戏。搜索对文字做 NFKC 归一化和大小写折叠，匹配标题、简介、作者及标签。关键词最多 120 个字符。首页内的标签选择继续按标签筛选。点击游戏卡片、精选标题或「立即游玩」直接进入 `/play/:gameId`。Play 页面提供该游戏的详情入口。
- 每款已发布游戏有独立 `/games/:gameId` 页面，展示封面、介绍、作者、发布信息、玩法、点赞数与游玩次数，并可进入 `/play/:gameId`。登录用户可以点赞或收藏，通过首页的「我的收藏」查看收藏游戏。
- `game_likes` 和 `game_favorites` 各以游戏与账号唯一关联。两个更新接口独立设置目标状态，重复请求幂等。发布版本更新时，已有的互动记录按作品保留。未公开的作品无法通过这些入口访问。
- `game_play_attempts` 按 `attemptId` 去重。仅公开 Play 页加载并完成初始化的 `load_ready` 事件记一次，试玩预览和重复上报不计数。旧版本下架后收到的延迟事件不计入，历史日志未回填。

验收通过 77 项测试和生产构建。Edge 验证了关键词搜索、详情封面、登录后返回详情、点赞、收藏和收藏列表。在 1440 与 390 像素宽度下未出现横向溢出。实际运行 2D 游戏后，详情显示的游玩次数由 0 增到 1。Relay Arena 在测试机的软件 WebGL 下加载超时，游玩次数保持原值。

### 发布与内容审核

- 作者在 Preview 试玩并确认公开当前版本后提交审核。自动审核可直接通过、拦截明确违规，或把疑难项交给审核员。生成服务的试玩验收与发布内容审核是两个步骤。
- 服务读取候选版本的描述、玩法说明、标签和清单，逐项核对入口、封面与打包图片的 SHA-256。`publication_reviews` 保存版本 ID、清单摘要、各文件摘要、发布授权与审核决定。复核批准前重新核对文件。公开产物按已批准的文件清单和摘要校验。
- 等待审核或审核拒绝期间，游戏详情、Play 和公开素材继续指向上一公开版。首个版本通过审核前保持私有。通过时在一个 SQLite 事务内写入决定并切换公开版本。作者在送审时已授权发布，人工批准后直接切换。已有公开版本可以继续游玩，其后继版本送审时适用新流程。作者可以明确选择重新发布旧版，接口要求 republish 为 true。服务复用审核决定并重新核验文件。随仓库提供的三个内置示例由初始化流程核对运行与文件之后批准。
- 维护者通过 `MODERATION_REVIEWER_IDS` 指定审核账号。审核页供审核员查看候选、试玩并填写批准或拒绝原因。审核员只能处理其他作者的候选。审核访问使用私有缓存策略。
- 配置 `AI_MODERATION_MODEL` 后，服务调用现有模型供应商的 `/moderations` 接口，审核公开文字、清单、入口、封面与打包图片。模型对指定违规类别同时标记违规且得分至少 0.90 时自动拒绝。存在其他标记、分数达到 0.40、服务异常、输入超限或未配置时进入人工复核。模型检查以候选文件为范围，游戏内运行画面可在复核时试玩核对。自动审核请求时限为 15 秒，中断的自动审核提交超过 30 秒后进入复核队列。[自动审核](../server/moderation.ts) · [发布接口](../server/app.ts) · [配置](../README.md#配置内容审核)

## Remix 授权与来源署名

- 作者在发布确认中可勾选「允许 Remix」，每个待发布版本的复选框默认未勾选。旧作品默认为关闭。同一当前版本的重复发布保持原授权状态。
- 登录用户通过游戏详情对当前已发布且允许 Remix 的准确版本发起派生。服务器核对 `sourceVersionId`，对同一用户的 `requestId` 去重，并在提交私有草稿前再次核对公开版本与授权。每个账号最多保存 20 份派生作品，包含草稿和已发布作品。重复请求在达到额度后仍返回原草稿。页面在同一标签页刷新或返回时保留未完成的请求编号。
- 派生为独立作品，拥有自己的版本编号和对象路径。服务校验并复制公开 manifest 声明的入口、封面和贴图，重写派生版本的清单身份并计算摘要。原作的私有创意、视频、参考文件和执行日志不进入派生。 复制失败时清理本次可能写入的文件，已确认存在的目标对象受独占写入保护。
- 署名按派生作品保存原作品编号、版本编号、标题与作者名，可在详情及 Play、Preview 中看到。原作品仍公开时提供链接。原作品下架后保留文字署名，已完成的派生仍可试玩。派生作者可沿用 Preview 改版与发布流程，后续版本保留出处，公开派生版的 Remix 许可仍由这次发布的作者选择。

验收通过 86 项串行测试、生产构建和文档清单检查。API 与对象存储测试验证默认关闭、仅作者发布授权、私有派生、重复请求去重、署名跨改版保留和原作换版后的清理。Edge 使用本机接口替身确认默认未勾选、显式开启后发送授权、登录后成功派生和各页面署名。审查修复后的回归验证写入后报错的对象回滚、并发到达额度时的去重与回收。Edge 验证响应中断并刷新后沿用原请求编号。合入包含游戏美术 Agent 的主线后，102 项串行测试、生产构建和文档清单检查通过。

## Agent 工作流

1. Create 提交任务至 `pending`，页面每秒读取活跃任务状态。Worker 按配置的模式领取任务，进入 `running` 并刷新租约。租约失效可重新领取，旧尝试无权提交产物。
2. **玩法设计 Agent**（`game-design-theory`）根据创意、素材和协议输出玩法、操作、胜负条件及试玩要点。适合短流程的方案可带固定种子、输入步骤和预期结局的 `playtest`。有可观察反馈的关键操作可另带 `interactionTests`，每项指定独立种子、键鼠输入和要核对的帧状态。Worker 保存已校验的方案。
3. **手感设计 Agent**（`game-feel`）、**局内界面 Agent**（`game-ui-design`）和**游戏美术 Agent**（`game-art`）读取同一玩法方案并行工作。手感负责输入时序与反馈，局内界面负责 HUD、状态和操作提示，美术负责角色轮廓、场景构图、调色和纹理用途。各自成功的结果独立保存，可在续跑时复用。
4. **游戏编程 Agent**（`game-engine`）使用玩法和三份专项方案生成 `game.js` 和元数据。美术方案通过 Canvas 图元或现有 WebGL 几何体与纹理进入游戏画面。QuickJS 子进程执行初始化和键鼠探测。有 `playtest` 时，会独立执行最多 8 步、每步最多 30 帧的输入并核对结局。`interactionTests` 在独立运行时重放最多 3 个操作场景，每场景最多 120 帧、6 条断言，允许在游戏继续进行时完成检查。断言失败进入现有编程修复流程，并复跑相同操作。
5. **试玩验收 Agent**（`develop-web-design`）读取实际运行和试玩结果、可用的首尾画面与首个关键操作的前后画面，用证据检查动作、反馈和美术方案。每项问题都要引用已提供的证据。阻碍试玩的问题回交编程。代码格式、运行校验、关键操作与试玩验收共享编程额度，可从同一任务的最近候选和具体错误继续修复。2D 画面保留绘图顺序和引用素材，3D 画面为同一相机下的近似投影，由同一朝向换算摆放物体，显示表面文字的位置。精确字体、纹理、遮挡和光照由浏览器呈现。
6. 验收通过后，Worker 并行写入并回读入口、封面和素材，逐对象核对摘要。随后写入并验证 manifest，通过事务保存版本和任务状态，再交给作者私有试玩与显式发布。

真实模式的首版和按版本改版均使用六个独立模型角色，角色指引按项目的 QuickJS 协议编写。离线模式组装内置模板并执行 QuickJS 校验。离线 v2 支持 Relay Arena、Amber Relay 和 Prism Maze。

自研的持久任务编排记录每步的失败位置与状态。模型调用发生在生成期间，Play 每帧执行已生成的游戏代码。[角色调用](../server/generation/model.ts) · [任务编排](../server/generation/worker.ts) · [子进程验证](../server/validate-game.ts)

编程或修复遇到可恢复的模型错误时，同一轮任务可自动追加一次模型调用。每轮任务最多三次编程调用，适用于一次初稿和最多两次修复。Worker 级的暂时错误重试占用相同额度，跨 Worker 接管累计。同一次 Worker 执行中，额度用完时保留最后一次候选失败原因。接管前的诊断可在步骤日志中查看。专项设计、编程、修复和试玩验收发生可恢复模型错误时，作者可点击「继续生成」。续跑复用已保存的玩法和专项方案，并重新生成候选。旧草稿和步骤记录仍可查阅。[任务恢复回归](../tests/create-recovery.test.ts)

### 游戏美术方案

- 美术 Agent 可读取作者创意、玩法方案、图片缩略图、参考视频的带时间点关键帧及文本参考。改版时把反馈作为本轮视觉修改目标。输出包括配色、角色外观、场景构图、已有纹理 ID 的用途和可在画面上核对的检查点。
- 结构校验约束字段长度、颜色格式和条目数量，纹理 ID 必须来自本轮任务可用的图片。美术方案作为 `specialists_json.art` 保存，旧任务只有手感和界面检查点时可补跑美术。Create 和试玩反馈分别显示美术阶段。
- 首版美术交付可执行的画面设计。编程 Agent 用现有协议把设计转为游戏画面，可复用作者提供的纹理。独立角色原画、骨骼动画和 3D 网格属于额外素材生产能力。[方案约束](../server/generation/specialists.ts) · [图像与文本参考](../server/generation/model.ts)

### 模型用量与费用

- Responses 的 JSON 或 SSE 终止事件以及 Chat Completions 的 JSON 可提供用量。Worker 在发起每次 HTTP 请求前登记一次调用，收到用量后补全同一条记录。进程中断、传输故障或供应商未提供用量时，只计调用次数。重试、修复和输出校验失败均计入，缓存输入包含在输入总量中。
- `AI_MODEL_PRICING_JSON` 按模型名配置每百万 token 的美元单价。未缓存输入、缓存输入及输出分别计费。缺少缓存费率时沿用普通输入费率。已记录的估算值按调用发生时的费率保存。未取得用量或匹配费率时，该次调用的成本为空。
- 任务和作者累计统计均按模型和角色提供明细。费用字段是已计价调用的估算小计，配套返回总调用数、已报告用量数和已计价数。离线和历史任务显示无记录。模型用量只在作者接口展示，公开游戏和对象文件与原权限一致。[定价配置](../server/generation/model-pricing.ts) · [用量解析](../server/generation/model-metering.ts)

### 视频参考

- Create 支持一段 24 MiB、30 秒以内的参考视频，与文字创意一同提交。上传结果显示第一张关键帧、时长和帧数。FFmpeg 与 FFprobe 验证视频流并提取最多六张、长边最多 640 像素的 WebP 帧。原始视频用于临时解码，结束时清理。该流程分析画面，音频尚无转写功能。
- 关键帧写入 `videos/{ownerId}/{videoId}/{index}.webp`。Worker 按作者和 ID 读取并核验帧的大小和 SHA-256，按时间顺序与文字创意一起提供给玩法设计和美术 Agent。编程和修复阶段使用设计方案。公开游戏包仅包含该版本的入口、封面及可发布图片。
- 每个作者可保存 20 段参考视频和最多 32 MiB 的关键帧。每个应用进程同时处理最多两段视频，限制探测及总处理时间和子进程输出。原生运行依赖 PATH 中的 FFmpeg 与 FFprobe，Compose 镜像内置这两个工具。[抽帧实现](../server/videos.ts) · [上传接口](../server/app.ts)

### 文本文件参考

- Create 可附一份 16 KiB 以内的 UTF-8 文件，每位创作者最多保存 20 份。支持 TXT、Markdown、JSON 和 CSV。服务器校验编码、文件名、字节数和 JSON 语法，拒绝空白内容及二进制控制字符。附件详情只在所有者工作台显示文件元数据。
- Worker 校验引用归属，并把内容作为单独的参考数据交给玩法设计和美术 Agent。编程及修复使用结构化方案。改版沿用来源任务的文件引用，公开 manifest 仅列可发布素材。离线模式会提示创作者移除参考文件或切换到真实模型模式。[文件校验](../server/reference-files.ts) · [生成交接](../server/generation/worker.ts)

### 试玩反馈和改版

- 作者在 Preview 的「试玩反馈」中提交问题，任务绑定当前试玩版本并保存意见。生成期间可继续试玩原版本。新草稿可从对话打开并提交下一轮反馈；可恢复的失败沿用「继续生成」。
- 设计 Agent 使用作者反馈和基准版本的玩法说明。编程 Agent 还接收经摘要核验的基准 `game.js`，以及沿用的封面和游戏素材信息。Worker 对修改稿执行同一套隔离校验，再创建独立的私有版本。
- 对话中的「上传」「发布」和「上传并发布」聚焦当前版本的发布确认。作者勾选公开确认并送审，候选通过内容审核后切换公开版本。访客可访问公开游戏页面，试玩反馈仅在作者的 Preview 中可见。[试玩对话](../web/preview-revisions.tsx) · [改版接口](../server/app.ts) · [基准产物验证](../server/generation/worker.ts)

### 作者任务与版本目录

- Create 的「我的游戏」为每款作品提供「历史」入口。生成任务按提交时间倒序展示，可筛选状态、查看阶段日志与失败原因。任务详情沿用 Create 的轮询，符合现有恢复规则时可在原任务上续跑。[作品历史页面](../web/game-history.tsx)
- 游戏版本按校验时间倒序展示，包括当前公开版本和其他已校验版本。作者可打开来源任务或私有试玩。浏览历史时从 Preview 返回同一作品的版本目录。发布继续经过现有的作者确认与权限检查。
- 两个目录每页返回最多 20 条，以相应时间与记录 ID 作为分页位置。游标绑定作品、目录类型和筛选条件。游客收到 401，其他作者查询相同作品收到 404。列表复用现有任务和版本记录，无需新增数据表。

历史功能分支使用独立数据目录、真实 Fastify 和 SQLite，以及实际生成的参考版本完成验收。Edge 验证登录回跳、任务筛选、公开与私有标记、来源任务、3D 试玩和返回作品历史。接口测试覆盖所有者隔离、同时间戳分页、游标范围与续跑资格。隔离的浏览器替身验证任务续跑再次失败时回到失败列表且无需刷新。在该功能分支上，95 项串行回归、生产构建和文档清单检查通过。合入包含 Remix 与模型用量的主线后，120 项串行回归、生产构建和文档清单检查通过。在合并后的生产构建上，用隔离的 Fastify、SQLite 和离线 Worker 复测了 Edge 登录回跳、任务状态筛选、阶段日志、版本标记、来源任务跳转、私有 2D 版加载和返回目录，以及创作台的两处模型用量面板。[历史接口测试](../tests/history-api.test.ts)

## 远端产物与运行协议

```text
games/{gameId}/versions/{versionId}/
  manifest.json
  game.js
  cover.webp
  assets/{assetId}.webp
```

- `manifest.json` 包含游戏与版本 ID、`protocolVersion`、画布尺寸、操作提示，以及入口、封面和素材的相对路径与 SHA-256。v2 另含 `scene.maxObjects`。数据库保存 manifest 本身的 SHA-256。
- `game.js` 实现同步的 `init({ seed, width, height })` 和 `tick(input)`。时间步长为 `1/60` 秒。v1 返回最多 256 条 Canvas 绘图指令，接收 `dt` 和 `keys`。新生成的真实模式 v1 作品在 manifest 声明 `pointer: "absolute"`，额外接收画布坐标 `pointer: { x, y, primary }`，每次左键点击产生一次 `primary` 脉冲。旧 v1 作品沿用原输入。v2 的 `pointer` 包含相对位移 `dx`、`dy` 和 `primary`，返回相机、场景对象、天空颜色和可选 HUD。两种协议都返回 JSON 字符串和 `playing`、`won` 或 `lost` 状态。
- v2 使用三维坐标和以弧度表示的偏航、俯仰，以角度表示视野。WebGL 渲染器支持盒体、球体、圆柱体和经过验证的 WebP 纹理。每帧最多 128 个对象，ID 唯一且纹理必须在 manifest 中声明。物体可沿用 `yaw` 或提交非零水平向量 `forward: { x, z }`，播放器按局部 `-Z` 为正前方计算朝向。盒体可带 `label: { text, face, color? }`，使用浏览器字体绘制局部 `+Z` 面或顶面上的单行文字。标签随物体朝向和遮挡变化，可与既有纹理同时使用。
- Preview 与 Play 共用播放器。页面获取版本元数据后校验 manifest、入口和素材的路径、大小与摘要，下载的源码交给 Web Worker 内的 QuickJS。宿主校验帧数据后才渲染。manifest 校验通过后，入口和素材并行下载。进度按完成校验及解码的文件数显示。下载失败时取消其他请求并释放已解码的图片。加载或执行失败有可见错误态及重试，离开页面或重开会释放旧运行时和输入。
- 上传、初始化、生成和 HTTP 下载共用 `ObjectStorage` 接口。SQLite 中的对象键可以在 `local`、`s3` 和 `oss` 驱动之间复用。Compose 默认通过 S3 接口访问 MinIO。阿里云适配器使用原生 OSS 签名，迁移到私有 OSS 桶时需复制同键的文件并同步数据库。浏览器仍从应用的 HTTP 版本路由获取产物。

[协议定义](../shared/protocol.ts) · [下载与校验](../web/player/load-game.ts) · [播放器](../web/player/Player.tsx)

关键操作断言覆盖世界坐标位移、屏幕左右位移、物体朝向、两个物体的距离变化、表面文字、HUD 文字与数字变化，以及 2D 画布文字。朝向与文字可要求条件在操作前为假、操作后成立。固定镜头下的左右操作可使用 `object-screen-moves`。该断言按浏览器的相机矩阵投影前后帧的物体中心，要求两帧中心处于视野内并按指定方向移动至少一个画布像素。玩法方案向下游 Agent 传递镜头、按键坐标系和左右布局。编程提示提供相机投影的换算规则，按作品方案选择坐标系，并注明 `hud.flash` 使用布尔值。检查在实际输出帧上执行，由玩法方案选择与本轮交互有关的条件。与所选协议不兼容的用例在保存方案前标记为待人工试玩，适用的用例照常执行。出错时任务日志和修复请求记录场景、输入与出错帧。[关键操作规则](../server/generation/playtest.ts) · [运行校验](../server/validator-child.ts) · [画面证据](../server/generation/review-visuals.ts)

## 安全方案与故障恢复

- 密码经加盐 scrypt 处理。会话 Cookie 使用 HttpOnly 和 SameSite，并可在登出时撤销。写接口检查请求来源和归属，生成与素材上传有资源限额。发布后公开当前版本随包携带的素材，草稿对象响应使用 `private, no-store`。
- 用户提示和图片属于不可信数据。Agent 用结构化输出交接，经 schema 校验后由确定性程序执行校验、写入和发布。图片经格式、体积和像素检查后转码为 WebP。
- QuickJS 仅接收受限输入和返回 JSON。平台为它提供独立运行时、堆和栈预算及调用时限。Web Worker 有外层超时保护，服务端校验子进程使用精简环境和硬超时。DOM、浏览器网络及模型密钥位于宿主侧。
- Windows 对象路径校验过滤非法段与设备名。版本对象按写入一次保存并校验摘要。产物写全才提交版本记录，发布失败保留上次成功发布的指针。外部模型暂时不可用时有有限重试，任务失败后可重新发起。

[会话保护](../server/auth.ts) · [图片处理](../server/images.ts) · [QuickJS 隔离](../shared/runtime.ts) · [版本事务](../server/generation/worker.ts)

### 账号配额

- Create 显示当前登录账号的每日生成次数和存储剩余。`GET /api/quotas` 提供两种额度的已用、总额和余额，以及每日额度的下一次重置时间。页面以本地时间显示重置。
- 每个账号默认每天可提交 20 次，按 UTC 00:00 分段。新建、反馈改版、手动续跑各在成功入队时消耗一次。失败任务仍计入已受理次数。迁移前没有受理时间的历史手动续跑缺少可按日归集的数据。幂等重放沿用原额度记录。Worker 的自动重试和租约接管沿用原任务，Remix 复制单独消耗存储额度。可用 `ACCOUNT_DAILY_TASK_LIMIT` 调整上限。
- 默认存储额度为 256 MiB，可用 `ACCOUNT_STORAGE_LIMIT_BYTES` 调整。SQLite 合计保留的图片、视频关键帧、文本参考和版本文件，版本包括私有、已发布和历史版本，也包括 Remix 复制的文件。既有版本的文件大小按保存的清单补记。未找到清单时保留待核对状态，后续读取可再次尝试。原有单文件和素材库限制继续适用。
- 提交、反馈改版和手动续跑在入队事务中检查两种额度。上传、Remix 和生成版本保存前按实际新增字节复核存储。额度不足的 API 请求返回 HTTP 429。平台内置示例由内部初始化流程创建，普通登录账号统一执行配额。

- **账号配额分支验收**。128 项串行回归通过，覆盖 UTC 跨日重置、提交和续跑的幂等性、账号隔离、并发上传和生成版本的写入清理，以及存储满额时的并发 Remix 重放。隔离 Edge 使用真实 Fastify、SQLite 和本地对象存储验证创作台余额，离线草稿生成后实际扣减版本字节，额度用完再提交返回 429。生产构建、Compose 配置和文档清单检查通过。

## 怎么查看可运行链路

在项目目录运行 `npm run demo` 后，等终端同时出现 HTTP 监听地址和 `worker_started`。打开 Create 提交一个新任务，可以在页面轮询结果和终端日志之间按 `jobId` 对照。打开既有 Play 页面会加载发布版本，新的 Agent 执行由 Create 任务触发。`npm run demo` 固定使用 `offline`。真实调用需要配置 `.env`，再通过 `npm start` 或 `npm run dev` 启动并确认 `worker_started` 显示 `live`。[启动与观察步骤](../README.md#观察-agent)

提交验收使用 Docker Compose。仓库中的 `.env.example` 提供真实模式配置示例。实际 Key 通过运行环境或不入库的本机 `.env` 提供。`AI_WIRE_API=responses` 使用 `/responses` 和流式事件，`chat_completions` 使用 `/chat/completions`。Yahaha 使用前者，`AI_API_KEY_ENV` 选定 `YAHAAHA_API_KEY`。[真实模型配置](../README.md#真实模型)

生成请求由独立 Node Worker 发出。玩法设计默认 45 秒，编程与自动修复各自默认 120 秒。一次调用的时限覆盖连接、响应流和有限的重试，可通过 `AI_PLANNING_TIMEOUT_MS`、`AI_CODING_TIMEOUT_MS` 调整，单位为毫秒。日志区分等待响应头、读取响应体和退避期间的超时。连接失败、HTTP 408、429、5xx 和 Responses 的 `upstream_error` 可在剩余时间内重试一次。支持配置的模型可用 `AI_CODING_REASONING_EFFORT` 设置编程与修复的推理级别，玩法设计沿用模型默认值。供应商和代理可能有各自的时限。Worker 继承应用的代理环境，Compose 将内部 MinIO 地址加入 `NO_PROXY`。[请求与重试](../server/generation/model.ts) · [配置](../server/config.ts) · [Worker 启动](../server/main.ts)

`AI_PLANNING_TIMEOUT_MS=0` 或 `AI_CODING_TIMEOUT_MS=0` 可分别关闭对应阶段的应用层时限。编程与自动修复共用编程配置。模型供应商及中间代理仍可执行自己的时限。[无时限回归](../tests/model.test.ts)

本机 Compose 当前将这两个值都设为 `0`。在生成队列为空时更新应用镜像，已验证运行中的 Worker 读取两个值且健康检查通过。

| 从哪里看 | 能看到什么 |
| --- | --- |
| **Create → Agent 进度** | 六个角色的阶段、状态和摘要，以及运行校验、修复和存储。任务完成后可查看任务 ID、版本 ID、Manifest URL 及 SHA-256，再进入「试玩草稿」。 |
| **Preview / Play → 游戏版本** | 作品 ID、运行版本 ID 与 Manifest。发布前后用版本 ID 核对读取的产物。 |
| **浏览器 DevTools → Network** | Meta 请求在 Play 下为 `GET /api/games/:gameId`，在 Preview 下为 `GET /api/versions/:versionId`。接下来能看到 `/api/objects/:versionId/manifest.json`、`game.js` 和有纹理时的 `assets/*.webp`。 |
| **浏览器 DevTools → Console** | 过滤 `[game]` 查看 `load_started`、`load_ready`、`load_failed`、`load_cancelled` 和 `play_ended`。使用同一尝试 ID 对照服务端日志。 |
| **后端终端 / SQLite** | `generation_step`、`generation_finished` 关联任务、尝试及版本。通过 `agent_steps.duration_ms` 可以查步骤耗时，通过 Fastify 访问日志检查对象请求结果。过滤 `Play event` 可查看游戏、版本、尝试 ID、公开游玩或草稿试玩、耗时及结果。 |

已发布的游戏只需打开 Play 就能追踪运行。生成过程由作品作者从 Create 或任务详情接口查看。现有界面开放的是阶段摘要和运行产物，模型内部推理及完整原始请求响应未展示。Play 与 Preview 同时把事件写入浏览器 Console 并上报服务端。一次加载、重试或重玩各有独立的尝试 ID。就绪和加载失败记录从开始加载到结果的耗时，结束记录就绪后的时长，包含胜负、运行中断、离开或重新开始。事件写入结构化日志，交付采用尽力上报，网络中断、私有试玩退出登录后的会话失效、浏览器逐出往返缓存都可能使结束事件缺失。[Create 时间线](../web/create.tsx) · [Play 版本信息](../web/main.tsx) · [浏览器事件](../web/player/Player.tsx)

## 已知问题与验收状态

- **三次编程与屏幕方向验收**。模型替身依次生成协议字段不合规、试玩画面不通过、通过两项检查的候选，验证第三次调用后保存草稿。第三个候选仍未通过时，记录最新诊断并停止。Worker 超时重试计入相同额度。QuickJS 重放验证相机朝 +Z 时，世界 X 减小会被屏幕左移断言拒绝，实际画面向左移动时通过。154 项串行测试、生产构建和文档清单检查通过。明确方向约定由玩法方案交接后，模型提示、第三稿修复和屏幕位移断言等 37 项定向测试及文档清单检查通过。 发布提交 f0bb68e 重新通过 154 项串行测试和 Docker 生产构建。本机 4174 容器健康检查通过，Create 返回 200，Worker 以 live 模式启动。容器源码包含三稿修复与屏幕位移断言，SQLite 仍能读取原任务记录，游戏大厅返回 5 款公开游戏。本次部署验收未提交真实模型生成任务。[修复额度测试](../tests/generation-candidate-budget.test.ts) · [方向断言测试](../tests/interaction-replay.test.ts)
- **通用动作与画面验收**。用模拟模型生成 3D 信号装置谜题，实际重放发现装置朝向错误，编程修复后同一输入通过，操作前后画面进入试玩验收。QuickJS 回归覆盖 2D 点击后的悬停、前后状态变化和 3D 朝向、间距及表面文字。隔离的 Edge WebGL 像素检查验证正面与顶面字形方向、旋转、透明区域保留底图、遮挡以及纹理缓存释放。132 项串行回归、生产构建和文档清单检查通过。[生成与修复](../tests/create-interaction-review.test.ts) · [重放断言](../tests/interaction-replay.test.ts) · [场景协议](../tests/scene-presentation.test.ts)

- **模型用量验收**。用模拟供应商验证了 Responses 流式终止事件、Chat Completions、失败响应和重试的计量。Worker 回归覆盖六个角色，包括游戏美术 Agent，以及定向修复、续跑和已失效 Worker 的迟到回报。计量回归验证请求发出前登记，以及错误响应体读取与重试等待并行。任务详情与作者累计接口验证了计数及访问权限。Edge 模拟接口通过缺少费率、部分用量和失败后刷新检查。与 Remix 合并后，117 项串行回归、生产构建和文档清单检查通过。[端到端用量测试](../tests/model-job-usage.test.ts) · [计量测试](../tests/model-metering.test.ts)

- **五 Agent 本机部署**。Compose 应用在 `127.0.0.1:4174` 运行真实模型模式。容器内的生成源码和网页产物与 `codex/create-five-agents` 工作区的 SHA-256 一致。Worker 在运行，SQLite 已有 `specialists_json` 列。Create 返回 200，已有私有草稿的 manifest 在对象存储中通过摘要校验，访客读取返回 404。玩法设计和编程的应用层时限均为 `0`。

- **五 Agent 首轮验收**。模型替身验证了五种独立请求、专项设计并行、编程接收两份结构化方案、试玩验收阻塞后定向修复和复验。真实 QuickJS 夹具生成了两种协议的运行证据与首尾画面。2026-12-08 在本机 `4174` 只读核对 SQLite，确认已有真实模型任务完成五个角色并保存一个通过校验的私有 3D 版本。首个可玩版本耗时和通过率待同题比较。[首轮回归](../tests/five-agents.test.ts) · [画面回归](../tests/review-visuals.test.ts)

- **游戏美术 Agent 验收**。两种模型接口的替身测试覆盖创意、图片、带时间标签的视频帧和私有文本交接、非法纹理引用、旧检查点续跑和改版素材权限。集成回归验证六角色编排，以及美术方案交给编程、定向修复和试玩验收。测试编程产物在 QuickJS 中呈现方案指定的配色，并在玩家操作后变更目标配色。95 项串行回归、生产构建和文档清单检查通过。真实模型的美术落地效果待试玩验收。[角色与产物回归](../tests/five-agents.test.ts) · [模型接口回归](../tests/model-specialists.test.ts)

- **参考文件与游戏发现合并验收**。在同一 `main` 工作树运行 81 项串行测试，覆盖文件输入与发布边界、搜索、点赞、收藏和游玩计数。生产构建和接口与表清单检查均通过。
- **试玩反馈验收**。模型替身集成测试覆盖从指定旧版读取源码、保留素材、修复校验失败和创建新草稿。Edge 中用模拟接口和真实播放器验证反馈提交、两轮改版、续跑以及确认发布。Compose 更新后现有斗地主草稿入口返回 200，目录中的私有版本仍可定位，未登录的反馈查询返回 401。全量串行回归 74 项通过。[改版生成测试](../tests/generation-revision.test.ts) · [改版接口测试](../tests/revisions-api.test.ts)

- **参考文件验收**。本地测试覆盖上传格式和上限、所有者校验、生成幂等、改版继承、离线拒绝，以及 Chat Completions 和 Responses 的文本交接。模型替身收到 UTF-8 CSV 规则后，游戏通过空格获胜的运行用例，随后发布并由访客读取清单。公开游戏清单外的附件仍受所有者访问控制。[文件参考测试](../tests/generation-file.test.ts)
- **参考视频验收**。用合成 MP4、MOV、WebM（含无容器时长的流式 WebM）验证了真实 FFmpeg 抽帧和时长边界。新 Docker 镜像构建成功，并在禁用网络的容器中用 Debian FFmpeg 验证 MP4 和流式 WebM。接口验证覆盖私有预览、视频归属、生成任务幂等和存储写入失败清理。Responses 和 Chat Completions 使用模型替身核对视频帧顺序、输入文字、Worker 交接及私有参考与游戏包隔离。Edge 使用模拟接口验证上传进度、更换和从已有作品恢复参考。[抽帧测试](../tests/videos.test.ts) · [生成输入测试](../tests/generation-video.test.ts)

- **已验证**。三款示例的 WebGL 渲染、公开产物加载，以及 Relay Arena 的键鼠操作均已在独立 Edge 会话通过。使用隔离数据库验证了创建、传图、私有试玩、发布及游客读取同版本。[实施计划](superpowers/plans/2026-12-07-interactive-games.md)
- **容器与存储**。已实际运行 Compose 并验证应用健康、SQLite 中的作品版本、MinIO 中的游戏入口、公开 HTTP 返回内容及 Manifest 摘要。原生阿里云 OSS 适配器通过签名协议测试，真实 OSS 桶验收待配置。
- **真实模型**。2026-12-08 已在 Compose 中使用 Yahaha 的 `gpt-6.2-sol` 完成两个真实 Agent 阶段，并从 MinIO 读取生成的 3D 私有草稿。入口文件摘要与清单一致，QuickJS 执行生成代码后，按 E 点灯玩法进入胜利状态。Responses 适配器将输出字段契约作为输入文本发送，并校验供应商流中的最终 JSON。
- **编程失败样本**。历史斗地主任务在设计用时 22.181 秒后，两次编程分别在 98.536 秒和 97.530 秒报告相同的结构错误，均未进入运行校验。历史日志没有足够细节判定供应商响应的类型。适配器现在要求 Responses 流的终止事件，区分缺少终止事件、超时、供应商拒绝、截断及输出字段错误。回归覆盖错误分类、一次定向修复和运行结局检查。[模型测试](../tests/model.test.ts) · [生成集成测试](../tests/generation.test.ts)
- **恢复前的 3D 斗地主编程超时**。2026-12-08 在运行中的 Compose 容器核对 SQLite 和 Worker 日志。该作品共提交 5 次真实模型任务，均未保存版本。最近 3 次设计均在约 22–26 秒内成功，编程分别在 119.998、119.997、119.997 秒触发 120 秒时限。该历史记录仅包含阶段总耗时。当前恢复流程由模型替身验证，包括超时自动重试、作者续跑、跨租约接管复用方案，以及旧 Worker 隔离和最多一个私有版本。[任务恢复回归](../tests/create-recovery.test.ts)
- **通用生成实测**。2026-12-08 在重建后的 Compose 中经 `POST /api/jobs` 生成原创 2D 《Beacon Orchard》，从提交到读取私有产物并验证玩法约 32.7 秒。设计耗时 14.6 秒，编程耗时 16.6 秒，核心玩法测试通过。作者从 HTTP 获取 MinIO 中的入口和 manifest 并核验摘要，访客获取私有 manifest 返回 404。实际依次点击三个目标后获胜，重复点击同一目标不计数。另一个真实 3D 模型样本从设计到 QuickJS 胜利约 29.7 秒。2D 试跑中曾出现一次 45 秒设计超时。这些样本尚未形成同题前后基准或总体提速比例。[自动试玩测试](../tests/playtest.test.ts) · [生成集成测试](../tests/generation.test.ts)
- **真实模型四图复测**。2026-12-08 用标准单机斗地主需求和四张 PNG 经通用 2D Create 提交。设计耗时 20.379 秒，编程耗时 116.238 秒，运行校验耗时 283 毫秒，写入和回读耗时 37 毫秒。一次生成约 138 秒取得私有版本及四张素材，逐项校验摘要并确认四张图都出现在首帧。该任务使用基础运行探测。随后在固定种子的 QuickJS 实例中验证了抢地主和不抢、选牌和取消、拒绝无效牌型、单张出牌、电脑跟牌、过牌和对局结算。该样本的主要等待发生在模型编程阶段。[生成 Worker](../server/generation/worker.ts) · [素材归一化](../server/images.ts)
- **离线 3D 模板回归**。已验证斗地主这类未匹配的输入在玩法设计阶段失败，且任务没有产出版本。训练场模板以及初始化的三款示例仍通过生成与试玩测试。[集成测试](../tests/desktop-3d.test.ts)
- **观测性**。阶段摘要、任务数据库和浏览器事件可追踪。Play 事件已进入服务端结构化日志。独立 Agent 追踪页尚待实现。
- **本机 MVP 发布验收（2026-12-08）**。在 `4174` 的 Compose 实例核对匿名首页 API 与 SQLite。当前有 4 款公开游戏，其中 3 款来自离线示例，《三人牌桌：单机斗地主》来自两 Agent 的真实模型改版。访客可读取牌桌的 3D manifest、入口、封面和 4 张素材，摘要与版本记录一致。服务端有该版本的公开 Play 就绪和离开事件。五 Agent 流程已有私有版本，尚待记录现场创意、作者试玩确认发布、访客打开同一版本并触发核心机制的全过程。当前 SQLite 尚无绑定参考视频的真实模型任务。此前五 Agent 工作区串行回归 85 项通过。
- **统一版本（2026-12-08）**。同一代码树包含游戏详情、关键词搜索、点赞、收藏、游玩次数、私有文本参考和五 Agent 编排。参考文件原文直接交给玩法设计 Agent，后续角色使用生成的玩法方案。集成回归覆盖参考文件跨续跑与改版、五 Agent 路由及公开产物的摘要校验。92 项串行测试、生产构建及文档清单检查通过。此前 `4174` 的五 Agent 部署验收记录对应合并前的镜像。[集成测试](../tests/generation-file.test.ts)
- **内容审核分支验收**。与作者任务及版本目录集成后，129 项串行测试通过，覆盖模型判定、待审保留公开版本、作者与审核员权限、文件摘要不一致拦截及并发发布。生产构建和文档清单检查通过。隔离 SQLite 和本地对象存储上使用 Edge 试玩候选，验证从版本目录返回试玩、作者送审、访客继续读取旧版和审核员批准后公开新版本。自动审核使用测试替身，实际供应商待验证。[分类测试](../tests/moderation-core.test.ts) · [发布及复核测试](../tests/moderation-api.test.ts)
- **审核、配额与首页直达 Play 的集成验收**。149 项串行测试和生产构建通过，包含极低配额下的内置示例生成与审核发布、审核状态切换、并发配额检查以及关键操作回放。隔离的生产构建使用 Edge、Fastify、SQLite 和本地对象存储验证访客点击普通游戏卡片即进入 Play 并加载成功，精选标题与游玩按钮可直达同一 Play 路由，Play 可进入对应详情。文档清单检查通过。[配额测试](../tests/account-quota-api.test.ts) · [审核测试](../tests/moderation-api.test.ts) · [首页入口](../web/discover.tsx)
- **可选能力**。Create 已有失败续跑、试玩反馈改版与改版记录，也支持任务与版本目录、Remix 派生和模型用量与费用统计，并提供发布内容审核和账号配额。[MVP 范围](PRD.md)
- **生产和身份范围**。当前面向本机演示，公开部署要补充生产级隔离与运维。OAuth 表结构已预留，Google 和 GitHub 登录回调尚待接入。[早期方案记录](superpowers/specs/2026-12-07-interactive-games-design.md)

### Play 验收复测（2026-12-08）

以 `feature/desktop-3d` 的 `ff4091c` 创建 `codex/play-acceptance`。使用独立的 SQLite 和本地对象存储，通过 HTTP 以访客身份复测带上传纹理的 Relay Arena。在本地未提交的开发快照中复跑同一用例，Play 结果一致。

| 验收项 | 实测结果 |
| --- | --- |
| 动态加载与运行 | 访客从 `GET /api/games/:gameId` 取得与 SQLite 公开版本一致的元数据，再读取 `/api/objects/:versionId/manifest.json`、`game.js` 和本版本的 `assets/*.webp`。入口字节与对象存储文件相同，摘要通过校验。运行时使用下载到的纹理引用，键盘输入改变相机位置。临时移走测试版本的入口后，HTTP 返回 404，播放器下载逻辑报告失败。 |
| 前后端埋点 | 使用播放器的事件发送逻辑，通过真实 HTTP 发送 `load_started`、`load_ready` 和 `play_ended`，均返回 204。服务端日志包含同一尝试 ID 和游戏版本。回归覆盖私有版本访问限制和无效字段校验。 |
| 加载体验与性能 | 页面区分文件读取和游戏初始化，保留超时和失败重试。缓存校验命中实测返回 304。用同一本机 HTTP 测试服务模拟每个请求 75 ms 等待，在加载 1 个入口和 3 张图的场景下各跑 5 次，文件读取与解码中位数从 431 ms 降至 186 ms。回归覆盖下载失败和主动取消时的并行请求清理。 |

测试分支的 21 项测试、生产构建和文档清单检查通过。此前的 Edge 试玩记录覆盖三款 WebGL 示例。本轮通过真实 HTTP、播放器下载函数和游戏运行时复测，图片解码由测试环境提供。测速覆盖下载和图片解码。浏览器从点击到可见首帧的耗时，以及文件恢复后在浏览器点击重试的结果，仍待实测记录。

## 加分项设计讨论稿

### Auth

- 建议先接 GitHub OAuth。服务端处理授权码回调，使用 PKCE 和一次性 `state` 核对发起授权的浏览器。用 GitHub 稳定用户 ID 查 `oauth_accounts`，复用现有用户与会话。如果首次登录的已验证邮箱尚未注册，可创建站内账号。如果邮箱已有账号，先登录原账号，再从账号页显式绑定。按 Compose 的宿主访问地址配置回调。Google 后续共用账号映射和会话层，通过 OIDC 验证身份。[原有身份设计](superpowers/specs/2026-12-07-interactive-games-design.md#数据模型与身份)

### Home

- 详情页复用公开游戏元信息接口，展示作品信息和玩法，保留首页直接游玩入口。首版可在已加载的公开目录中按标题、简介、作者和标签检索，与标签筛选组合。搜索词和标签写入 URL，便于返回时恢复。
- 点赞和收藏按账号、作品 ID 存储，用可重复提交的接口设置或取消。公开点赞总数，收藏列表仅本人可读。游玩次数按一次有效的公开 Play 尝试计算。播放器就绪后，用户输入得到有效运行帧时上报，服务端校验公开版本、按尝试 ID 去重并累加到作品。预览、单纯加载与重复上报不计入。有效重玩可计为新的一次，统计口径是次数。

### Create

- 任务与版本目录已实现。[作者任务与版本目录](#作者任务与版本目录)
- **Remix**。发布时由作者选择是否开放当前版本，默认关闭。独立派生草稿保留来源署名，可按现有试玩反馈流程改版。新派生始终以当前公开版本的授权为准。

接下来可交付 GitHub OAuth。

## 自动生成的接口与表清单

运行 `npm run docs:generate` 从源码刷新下列清单。运行 `npm run docs:check` 核对清单与源码一致。架构、关键决策、验收证据和已知问题由维护 skill 随交付更新。

<!-- system-design:inventory:start -->

### HTTP API

- `GET /api/session` · [server/app.ts](../server/app.ts#L404)
- `GET /api/quotas` · [server/app.ts](../server/app.ts#L425)
- `POST /api/register` · [server/app.ts](../server/app.ts#L436)
- `POST /api/login` · [server/app.ts](../server/app.ts#L462)
- `POST /api/logout` · [server/app.ts](../server/app.ts#L476)
- `POST /api/assets` · [server/app.ts](../server/app.ts#L491)
- `GET /api/assets/:assetId` · [server/app.ts](../server/app.ts#L533)
- `POST /api/videos` · [server/app.ts](../server/app.ts#L556)
- `GET /api/videos/:id` · [server/app.ts](../server/app.ts#L620)
- `GET /api/videos/:id/poster` · [server/app.ts](../server/app.ts#L627)
- `POST /api/files` · [server/app.ts](../server/app.ts#L638)
- `GET /api/files/:id` · [server/app.ts](../server/app.ts#L664)
- `POST /api/jobs` · [server/app.ts](../server/app.ts#L699)
- `GET /api/jobs/:id` · [server/app.ts](../server/app.ts#L770)
- `POST /api/jobs/:id/retry` · [server/app.ts](../server/app.ts#L786)
- `GET /api/mine` · [server/app.ts](../server/app.ts#L817)
- `GET /api/mine/:gameId/jobs` · [server/app.ts](../server/app.ts#L858)
- `GET /api/mine/:gameId/versions` · [server/app.ts](../server/app.ts#L884)
- `GET /api/games` · [server/app.ts](../server/app.ts#L913)
- `GET /api/games/:gameId` · [server/app.ts](../server/app.ts#L935)
- `POST /api/games/:gameId/remix` · [server/app.ts](../server/app.ts#L978)
- `POST /api/games/:gameId/like` · [server/app.ts](../server/app.ts#L1069)
- `POST /api/games/:gameId/favorite` · [server/app.ts](../server/app.ts#L1072)
- `GET /api/versions/:versionId` · [server/app.ts](../server/app.ts#L1111)
- `GET /api/versions/:versionId/revisions` · [server/app.ts](../server/app.ts#L1124)
- `POST /api/versions/:versionId/revisions` · [server/app.ts](../server/app.ts#L1138)
- `POST /api/versions/:versionId/publish` · [server/app.ts](../server/app.ts#L1273)
- `GET /api/moderation` · [server/app.ts](../server/app.ts#L1339)
- `POST /api/moderation/:versionId/decision` · [server/app.ts](../server/app.ts#L1354)
- `GET /api/objects/:versionId/*` · [server/app.ts](../server/app.ts#L1405)
- `POST /api/play-events` · [server/app.ts](../server/app.ts#L1438)

### SQLite 表

- `users` · [server/database.ts](../server/database.ts#L18)
- `sessions` · [server/database.ts](../server/database.ts#L26)
- `oauth_accounts` · [server/database.ts](../server/database.ts#L34)
- `games` · [server/database.ts](../server/database.ts#L42)
- `game_versions` · [server/database.ts](../server/database.ts#L56)
- `publication_reviews` · [server/database.ts](../server/database.ts#L77)
- `game_remixes` · [server/database.ts](../server/database.ts#L95)
- `game_likes` · [server/database.ts](../server/database.ts#L106)
- `game_favorites` · [server/database.ts](../server/database.ts#L112)
- `game_play_attempts` · [server/database.ts](../server/database.ts#L118)
- `assets` · [server/database.ts](../server/database.ts#L124)
- `videos` · [server/database.ts](../server/database.ts#L138)
- `reference_files` · [server/database.ts](../server/database.ts#L151)
- `generation_jobs` · [server/database.ts](../server/database.ts#L162)
- `job_assets` · [server/database.ts](../server/database.ts#L198)
- `agent_steps` · [server/database.ts](../server/database.ts#L206)
- `model_attempts` · [server/database.ts](../server/database.ts#L219)

<!-- system-design:inventory:end -->
