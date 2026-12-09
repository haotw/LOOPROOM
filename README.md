# 回路街机 · LOOPROOM

回路街机是一个本机运行的互动游戏平台。访客可以打开平台发布的游戏。创作者用邮箱登录，提交创意和参考素材，试玩通过自动校验的产物，确认送审，通过后发布。

## Docker Compose 一键启动

启动 Docker Desktop。在项目根目录运行以下命令。

```powershell
docker compose up --build --wait
```

Compose 构建 Vite 前端，由 Fastify 提供页面和 API，并启动生成 Worker。SQLite 由应用自动初始化至 `app-data` 卷。MinIO 使用独立的 `minio-data` 卷，初始化服务创建私有存储桶后再启动应用。端口占用时，可在 `.env` 设置 `LOOPROOM_PORT`。

查看状态：    docker compose ps

看 Agent 日志：   docker compose logs -f app

停止服务并保留数据卷：docker compose down

未提供 `.env` 时，Compose 启动离线演示。空数据卷首次启动会展示五款可玩的游戏。两款游戏由 Create 生成并已发布的作品（《云脊慢滑》《三人牌桌：单机斗地主》），它们的游戏文件和素材随仓库分发，首次启动时自动导入。Node.js 24 下可用 `npm run dev -- --offline` 单独开发。

本机运行时，视频参考抽帧需要在 PATH 中提供 `ffmpeg` 和 `ffprobe`，其中 FFmpeg 须支持 WebP 编码。Compose 镜像已包含这两个工具。

## 对象存储

SQLite 保存作品、版本、权限、对象键和摘要。游戏代码、清单、封面和纹理由存储接口按 `games/{gameId}/versions/{versionId}/...` 对象键写进 MinIO。浏览器从 `/api/objects/:versionId/*` 用 HTTP 取回对象。应用检查作者或公开版本权限，播放器校验产物摘要。

使用真实阿里云 OSS 时，创建私有且未开启版本控制的桶，将 `OBJECT_STORAGE_DRIVER=oss`、`OBJECT_STORAGE_ENDPOINT`、`OBJECT_STORAGE_REGION`、`OBJECT_STORAGE_BUCKET`、`OBJECT_STORAGE_ACCESS_KEY` 和 `OBJECT_STORAGE_SECRET_KEY` 配好。现有数据迁移需要一并迁移 SQLite 元数据和原对象键对应的文件。产品使用相同的对象键和 HTTP 路由。S3 兼容服务使用 `s3` 驱动，依其要求设置 `OBJECT_STORAGE_FORCE_PATH_STYLE`。

普通玩家/创作者视角：
![image-20261209230410669](docs/images/readme/home.png)

如何create自己的游戏：

![image-20261209230525533](docs/images/readme/create-idea.png)

![image-20261209230509322](docs/images/readme/create-preview.png)

内容审核：审核者账号有审核权限

![image-20261209230146814](docs/images/readme/content-review.png)

## 配置内容审核

1. 在 `.env` 设置 `AI_MODERATION_MODEL=omni-moderation-latest`，填写现有服务支持的兼容审核模型。需要其 `/moderations` 接口支持图片及文字。模型使用 `AI_BASE_URL` 与项目已配置的 API Key。启用后，送审版本的公开文案、代码及打包图片会发给该服务。
2. 审核员注册并登录后，从 `/api/session` 复制 `user.id`。在 `.env` 设置 `MODERATION_REVIEWER_IDS`，多个账号 ID 用半角逗号分隔。重启应用使配置生效。
3. 审核员登录后，从导航栏打开「内容审核」，查看其他作者提交的候选版本，再填写理由批准或拒绝。自动审核未配置或无法完成时，由审核员处理。候选等待复核期间，访客依然可以游玩上一公开版。

## 项目架构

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

## 核心接口

| 接口                                                         | 权限与契约                                                   |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| `POST /api/register`、`POST /api/login`、`POST /api/logout`  | 邮箱注册、登录、撤销会话，认证通过 Cookie。                  |
| `GET /api/session`                                           | 返回当前用户、生成模式和 `canReviewContent`。审核权限按服务端配置的账号 ID 判定。 |
| `GET /api/quotas`                                            | 当前登录账号专用。返回每日次数 `daily`（含 `resetsAt`）及存储 `storage` 的上限、已用和剩余。配额拒绝返回 429 及 `DAILY_TASK_QUOTA` 或 `STORAGE_QUOTA`。 |
| `POST /api/assets`、`GET /api/assets/:assetId`               | 作者上传和读取自己的图片。上传接受 `name`、`mime` 与 Base64 `data`，成功返回素材 ID。 |
| `POST /api/videos`                                           | 真实模型模式下，登录上传一段 MP4、WebM 或 MOV。接受 `name`、`mime` 和 Base64 `data`。抽帧后返回 `id`、`name`、`mime`、`durationMs` 和 `frameCount`。 |
| `GET /api/videos/:id`、`GET /api/videos/:id/poster`          | 仅视频作者可读元数据和首张 WebP 预览。响应为 `private, no-store`。 |
| `POST /api/files`、`GET /api/files/:id`                      | 登录后可在真实模型模式上传单个 UTF-8 参考文件。提交 `name` 和 Base64 编码的 `data`。上传和所有者查询返回编号、文件名、格式和原始字节数。 |
| `POST /api/jobs`                                             | 登录提交 `prompt`、`assetIds`、可选 `videoId`、`fileId`、`gameId`、幂等键 `requestId` 和 `protocolVersion`。每任务可选一段自有视频，使用独立于图片的名额。每个任务可另外引用一份自有参考文件。幂等核对包含视频和文件 ID。Create 的 2D 选项提交 v1，3D 选项提交 v2。新作品默认选择 3D，省略协议的旧 API 调用使用 v1。 |
| `GET /api/jobs/:id`                                          | 仅任务所有者可读。返回任务状态、步骤、模式、协议、`videoId`、可选 `fileId`、日志、版本、错误、可否续跑的 `canRetry`，以及本任务的用量摘要 `usage`。旧任务的 `videoId` 为 `null`。 |
| `POST /api/jobs/:id/retry`                                   | 仅任务所有者可操作。当前模式下可恢复的失效任务允许续跑一次。沿用原任务 ID、创意、素材和方案。首次排队返回 202，重复请求返回同一任务的当前状态。 |
| `GET /api/mine`                                              | 返回作者游戏、最近一次任务和输入，包含其 `protocolVersion`、`videoId`、可选 `fileId` 以及最近通过校验的 `latestVersionId`，供 Create 恢复参考和试玩入口。顶层 `usage` 汇总该作者的模型调用。 |
| `GET /api/mine/:gameId/jobs`                                 | 仅作品作者可读。列出普通生成及试玩改版任务，可按 `pending`、`running`、`succeeded`、`failed` 筛选。返回任务时间、步骤、版本关联、错误和续跑资格。 |
| `GET /api/mine/:gameId/versions`                             | 仅作品作者可读。列出全部已校验版本、来源任务、协议及当前公开状态。 |
| `GET /api/games`、`GET /api/games/:gameId`                   | 访客可读已发布游戏。详情给出当前公开 `versionId`、`protocolVersion`、`manifestUrl`、`manifestSha256`、`remixAllowed` 和可选的 `remixSource`。 |
| `GET /api/versions/:versionId`                               | 作者读取指定版本、当前公开版本及审核状态。审核员可读取待人工复核的候选版本，并收到 `reviewOnly` 标记。 |
| `GET /api/versions/:versionId/revisions`                     | 作者读取同一作品最近 50 轮试玩反馈、生成状态和草稿链接，按时间顺序返回。 |
| `POST /api/versions/:versionId/revisions`                    | 作者提交 `feedback` 和可选的幂等键 `requestId`。真实模型模式创建以该版本为基准的改版任务，并返回任务 ID。 |
| `POST /api/versions/:versionId/publish`                      | 作者确认公开后提交候选版本，并可选择 `allowRemix`。返回游戏 ID、版本 ID、审核状态和原因。通过后切换公开版本，等待复核返回 202。作者可在版本详情读取该版本的审核状态。 |
| `GET /api/moderation`                                        | 审核员读取待复核版本、作者、原因、版本清单和文件的 SHA-256。审核员可打开队列中其他作者的私有候选版本。 |
| `POST /api/moderation/:versionId/decision`                   | 审核员提交 `approve` 或 `reject`、原因和候选版本的 `manifestSha256`。批准时服务重新核对产物摘要，决定和公开版本在同一事务提交。 |
| `GET /api/objects/:versionId/*`                              | 访客读取当前公开版本。作者读取自己的私有版本，审核员读取待复核候选的已登记文件。对受审核的公开版本核对文件 SHA-256。 |
| `POST /api/play-events`                                      | 接收 `versionId`、`event` 和可选的 `attemptId`、`surface`、`durationMs`、`result`、`reason`。公开版本允许访客上报，私有版本仅作者可上报。服务端验证字段并从版本记录关联游戏 ID，成功返回 204。 |
| `GET /api/games?q=…&favorites=1`                             | `q` 可按关键词找游戏，`favorites=1` 仅登录用户可用，二者可同时使用。列表包含 `playCount` 和 `likeCount`。 |
| `POST /api/games/:gameId/like`、`POST /api/games/:gameId/favorite` | 登录后提交 `{ "enabled": true }` 或 `{ "enabled": false }`，返回 `likeCount`、`liked`、`favorited`。详情同时包含当前用户的互动状态。 |
| `POST /api/games/:gameId/remix`                              | 登录后提交 `{ "sourceVersionId": "…", "requestId": "…" }`。仅接受当前公开且已开启 Remix 的版本。返回新建私有草稿的 `gameId` 与 `versionId`，重复提交同一请求返回相同结果。 |

## 数据模型

| 表                     | 关系及用途                                                   |
| ---------------------- | ------------------------------------------------------------ |
| `users`                | 按唯一邮箱建账号，保存密码哈希与显示名。                     |
| `sessions`             | 归属于用户，保存令牌摘要、有效期及撤销时间。                 |
| `oauth_accounts`       | 预留第三方身份映射，组合键为提供方及稳定账号 ID。            |
| `games`                | 作品归属作者。`published_version_id` 指向同一作品的当前公开版本。 |
| `game_versions`        | 保存来源任务、对象前缀、manifest 摘要、协议、名称、玩法提示、校验时间、版本文件字节数与 Remix 授权。 |
| `publication_reviews`  | 按候选版本保存审核状态、理由、清单和文件摘要、授权、复核账号和时间。 |
| `game_remixes`         | 保存派生作品、初始派生版本、来源作品和版本，以及来源标题与作者名。 |
| `generation_jobs`      | 关联作者与作品，记录创意、模式、协议、可选 `video_id` 与 `file_id`、状态、租约、尝试、产出版本、已校验的玩法方案和编程重试次数。`specialists_json` 保存手感、界面和美术方案。改版任务另存 `base_version_id` 和 `feedback`。手动续跑的受理时间用于按日计量。按作者及 `request_id` 去重。 |
| `assets`、`job_assets` | 上传图片归属作者，保存对象位置、尺寸和摘要。关联表保留每个任务引用的素材顺序。 |
| `reference_files`      | 保存所有者、文件名、格式、原始字节数与校验过的 UTF-8 文本。任务和改版沿用同一份参考。 |
| `videos`               | 保存作者、文件名、原始 MIME、时长和抽帧总大小。`frames_json` 按时间戳保存每帧的私有位置、大小和 SHA-256。 |
| `agent_steps`          | 按任务、尝试和步骤序号保存角色、状态、摘要、耗时和时间。     |
| `model_attempts`       | 按实际模型 HTTP 请求记录任务、Worker 尝试、角色、阶段、模型与已报告的 token，以及当时的美元估算值。用量和成本缺失时留空。 |

### 发现游戏和收藏

- 首页按关键词查询已发布游戏。搜索对文字做 NFKC 归一化和大小写折叠，匹配标题、简介、作者及标签。关键词最多 120 个字符。首页内的标签选择继续按标签筛选。点击游戏卡片、精选标题或「立即游玩」直接进入 `/play/:gameId`。Play 页面提供该游戏的详情入口。
- 每款已发布游戏有独立 `/games/:gameId` 页面，展示封面、介绍、作者、发布信息、玩法、点赞数与游玩次数，并可进入 `/play/:gameId`。登录用户可以点赞或收藏，通过首页的「我的收藏」查看收藏游戏。
- `game_likes` 和 `game_favorites` 各以游戏与账号唯一关联。两个更新接口独立设置目标状态，重复请求幂等。发布版本更新时，已有的互动记录按作品保留。未公开的作品无法通过这些入口访问。
- `game_play_attempts` 按 `attemptId` 去重。仅公开 Play 页加载并完成初始化的 `load_ready` 事件记一次，试玩预览和重复上报不计数。旧版本下架后收到的延迟事件不计入，历史日志未回填。

## Remix 授权与来源署名

- 作者在发布确认中可勾选「允许 Remix」，每个待发布版本的复选框默认未勾选。旧作品默认为关闭。同一当前版本的重复发布保持原授权状态。
- 登录用户通过游戏详情对当前已发布且允许 Remix 的准确版本发起派生。服务器核对 `sourceVersionId`，对同一用户的 `requestId` 去重，并在提交私有草稿前再次核对公开版本与授权。每个账号最多保存 20 份派生作品，包含草稿和已发布作品。重复请求在达到额度后仍返回原草稿。页面在同一标签页刷新或返回时保留未完成的请求编号。
- 派生为独立作品，拥有自己的版本编号和对象路径。服务校验并复制公开 manifest 声明的入口、封面和贴图，重写派生版本的清单身份并计算摘要。原作的私有创意、视频、参考文件和执行日志不进入派生。 复制失败时清理本次可能写入的文件，已确认存在的目标对象受独占写入保护。
- 署名按派生作品保存原作品编号、版本编号、标题与作者名，可在详情及 Play、Preview 中看到。原作品仍公开时提供链接。原作品下架后保留文字署名，已完成的派生仍可试玩。派生作者可沿用 Preview 改版与发布流程，后续版本保留出处，公开派生版的 Remix 许可仍由这次发布的作者选择。

## Agent 工作流

Create 的真实模型模式由生成 Worker 编排六个 Agent。首次生成与试玩反馈改版共用这套流程。离线演示使用内置模板。

1. Create 提交任务至 `pending`，页面每秒读取活跃任务状态。Worker 按配置的模式领取任务，进入 `running` 并刷新租约。租约失效可重新领取，旧尝试无权提交产物。
2. **玩法设计 Agent**（`game-design-theory`）根据创意、素材和协议输出玩法、操作、胜负条件及试玩要点。适合短流程的方案可带固定种子、输入步骤和预期结局的 `playtest`。有可观察反馈的关键操作可另带 `interactionTests`，每项指定独立种子、键鼠输入和要核对的帧状态。Worker 保存已校验的方案。
3. **手感设计 Agent**（`game-feel`）、**局内界面 Agent**（`game-ui-design`）和**游戏美术 Agent**（`game-art`）读取同一玩法方案并行工作。手感负责输入时序与反馈，局内界面负责 HUD、状态和操作提示，美术负责角色轮廓、场景构图、调色和纹理用途。各自成功的结果独立保存，可在续跑时复用。
4. **游戏编程 Agent**（`game-engine`）使用玩法和三份专项方案生成 `game.js` 和元数据。美术方案通过 Canvas 图元或现有 WebGL 几何体与纹理进入游戏画面。QuickJS 子进程执行初始化和键鼠探测。有 `playtest` 时，会独立执行最多 8 步、每步最多 30 帧的输入并核对结局。`interactionTests` 在独立运行时重放最多 3 个操作场景，每场景最多 120 帧、6 条断言，允许在游戏继续进行时完成检查。断言失败进入现有编程修复流程，并复跑相同操作。
5. **试玩验收 Agent**（`develop-web-design`）读取实际运行和试玩结果、可用的首尾画面与首个关键操作的前后画面，用证据检查动作、反馈和美术方案。每项问题都要引用已提供的证据。阻碍试玩的问题回交编程，修复额度与代码和运行错误共享一次。2D 画面保留绘图顺序和引用素材，3D 画面为同一相机下的近似投影，由同一朝向换算摆放物体，显示表面文字的位置。精确字体、纹理、遮挡和光照由浏览器呈现。
6. 验收通过后，Worker 并行写入并回读入口、封面和素材，逐对象核对摘要。随后写入并验证 manifest，通过事务保存版本和任务状态，再交给作者私有试玩与显式发布。

### 游戏美术方案

- 美术 Agent 可读取作者创意、玩法方案、图片缩略图、参考视频的带时间点关键帧及文本参考。改版时把反馈作为本轮视觉修改目标。输出包括配色、角色外观、场景构图、已有纹理 ID 的用途和可在画面上核对的检查点。
- 结构校验约束字段长度、颜色格式和条目数量，纹理 ID 必须来自本轮任务可用的图片。美术方案作为 `specialists_json.art` 保存，旧任务只有手感和界面检查点时可补跑美术。Create 和试玩反馈分别显示美术阶段。
- 首版美术交付可执行的画面设计。编程 Agent 用现有协议把设计转为游戏画面，可复用作者提供的纹理。独立角色原画、骨骼动画和 3D 网格属于额外素材生产能力。

### 模型用量与费用

- Responses 的 JSON 或 SSE 终止事件以及 Chat Completions 的 JSON 可提供用量。Worker 在发起每次 HTTP 请求前登记一次调用，收到用量后补全同一条记录。进程中断、传输故障或供应商未提供用量时，只计调用次数。重试、修复和输出校验失败均计入，缓存输入包含在输入总量中。
- `AI_MODEL_PRICING_JSON` 按模型名配置每百万 token 的美元单价。未缓存输入、缓存输入及输出分别计费。缺少缓存费率时沿用普通输入费率。已记录的估算值按调用发生时的费率保存。未取得用量或匹配费率时，该次调用的成本为空。
- 任务和作者累计统计均按模型和角色提供明细。费用字段是已计价调用的估算小计，配套返回总调用数、已报告用量数和已计价数。离线和历史任务显示无记录。模型用量只在作者接口展示，公开游戏和对象文件与原权限一致。

### 视频参考

- Create 支持一段 24 MiB、30 秒以内的参考视频，与文字创意一同提交。上传结果显示第一张关键帧、时长和帧数。FFmpeg 与 FFprobe 验证视频流并提取最多六张、长边最多 640 像素的 WebP 帧。原始视频用于临时解码，结束时清理。该流程分析画面，音频尚无转写功能。
- 关键帧写入 `videos/{ownerId}/{videoId}/{index}.webp`。Worker 按作者和 ID 读取并核验帧的大小和 SHA-256，按时间顺序与文字创意一起提供给玩法设计和美术 Agent。编程和修复阶段使用设计方案。公开游戏包仅包含该版本的入口、封面及可发布图片。
- 每个作者可保存 20 段参考视频和最多 32 MiB 的关键帧。每个应用进程同时处理最多两段视频，限制探测及总处理时间和子进程输出。原生运行依赖 PATH 中的 FFmpeg 与 FFprobe，Compose 镜像内置这两个工具。

### 文本文件参考

- Create 可附一份 16 KiB 以内的 UTF-8 文件，每位创作者最多保存 20 份。支持 TXT、Markdown、JSON 和 CSV。服务器校验编码、文件名、字节数和 JSON 语法，拒绝空白内容及二进制控制字符。附件详情只在所有者工作台显示文件元数据。
- Worker 校验引用归属，并把内容作为单独的参考数据交给玩法设计和美术 Agent。编程及修复使用结构化方案。改版沿用来源任务的文件引用，公开 manifest 仅列可发布素材。离线模式会提示创作者移除参考文件或切换到真实模型模式。

### 试玩反馈和改版

- 作者在 Preview 的「试玩反馈」中提交问题，任务绑定当前试玩版本并保存意见。生成期间可继续试玩原版本。新草稿可从对话打开并提交下一轮反馈；可恢复的失败沿用「继续生成」。
- 设计 Agent 使用作者反馈和基准版本的玩法说明。编程 Agent 还接收经摘要核验的基准 `game.js`，以及沿用的封面和游戏素材信息。Worker 对修改稿执行同一套隔离校验，再创建独立的私有版本。
- 对话中的「上传」「发布」和「上传并发布」聚焦当前版本的发布确认。作者勾选公开确认并送审，候选通过内容审核后切换公开版本。访客可访问公开游戏页面，试玩反馈仅在作者的 Preview 中可见。

### 作者任务与版本目录

- Create 的「我的游戏」为每款作品提供「历史」入口。生成任务按提交时间倒序展示，可筛选状态、查看阶段日志与失败原因。任务详情沿用 Create 的轮询，符合现有恢复规则时可在原任务上续跑。
- 游戏版本按校验时间倒序展示，包括当前公开版本和其他已校验版本。作者可打开来源任务或私有试玩。浏览历史时从 Preview 返回同一作品的版本目录。发布继续经过现有的作者确认与权限检查。
- 两个目录每页返回最多 20 条，以相应时间与记录 ID 作为分页位置。游标绑定作品、目录类型和筛选条件。游客收到 401，其他作者查询相同作品收到 404。列表复用现有任务和版本记录，无需新增数据表。

## 怎么查看可运行链路

在项目目录运行 `npm run demo` 后，等终端同时出现 HTTP 监听地址和 `worker_started`。打开 Create 提交一个新任务，可以在页面轮询结果和终端日志之间按 `jobId` 对照。打开既有 Play 页面会加载发布版本，新的 Agent 执行由 Create 任务触发。`npm run demo` 固定使用 `offline`。真实调用需要配置 `.env`，再通过 `npm start` 或 `npm run dev` 启动并确认 `worker_started` 显示 `live`。

提交验收使用 Docker Compose。仓库中的 `.env.example` 提供真实模式配置示例。实际 Key 通过运行环境或不入库的本机 `.env` 提供。`AI_WIRE_API=responses` 使用 `/responses` 和流式事件，`chat_completions` 使用 `/chat/completions`。

生成请求由独立 Node Worker 发出。玩法设计默认 45 秒，编程与自动修复各自默认 120 秒。一次调用的时限覆盖连接、响应流和有限的重试，可通过 `AI_PLANNING_TIMEOUT_MS`、`AI_CODING_TIMEOUT_MS` 调整，单位为毫秒。日志区分等待响应头、读取响应体和退避期间的超时。连接失败、HTTP 408、429、5xx 和 Responses 的 `upstream_error` 可在剩余时间内重试一次。支持配置的模型可用 `AI_CODING_REASONING_EFFORT` 设置编程与修复的推理级别，玩法设计沿用模型默认值。供应商和代理可能有各自的时限。Worker 继承应用的代理环境，Compose 将内部 MinIO 地址加入 `NO_PROXY`。

`AI_PLANNING_TIMEOUT_MS=0` 或 `AI_CODING_TIMEOUT_MS=0` 可分别关闭对应阶段的应用层时限。编程与自动修复共用编程配置。模型供应商及中间代理仍可执行自己的时限。

本机 Compose 当前将这两个值都设为 `0`。在生成队列为空时更新应用镜像，已验证运行中的 Worker 读取两个值且健康检查通过。

| 从哪里看                      | 能看到什么                                                   |
| ----------------------------- | ------------------------------------------------------------ |
| **Create → Agent 进度**       | 六个角色的阶段、状态和摘要，以及运行校验、修复和存储。任务完成后可查看任务 ID、版本 ID、Manifest URL 及 SHA-256，再进入「试玩草稿」。 |
| **Preview / Play → 游戏版本** | 作品 ID、运行版本 ID 与 Manifest。发布前后用版本 ID 核对读取的产物。 |
| **浏览器 DevTools → Network** | Meta 请求在 Play 下为 `GET /api/games/:gameId`，在 Preview 下为 `GET /api/versions/:versionId`。接下来能看到 `/api/objects/:versionId/manifest.json`、`game.js` 和有纹理时的 `assets/*.webp`。 |
| **浏览器 DevTools → Console** | 过滤 `[game]` 查看 `load_started`、`load_ready`、`load_failed`、`load_cancelled` 和 `play_ended`。使用同一尝试 ID 对照服务端日志。 |
| **后端终端 / SQLite**         | `generation_step`、`generation_finished` 关联任务、尝试及版本。通过 `agent_steps.duration_ms` 可以查步骤耗时，通过 Fastify 访问日志检查对象请求结果。过滤 `Play event` 可查看游戏、版本、尝试 ID、公开游玩或草稿试玩、耗时及结果。 |

已发布的游戏只需打开 Play 就能追踪运行。生成过程由作品作者从 Create 或任务详情接口查看。现有界面开放的是阶段摘要和运行产物，模型内部推理及完整原始请求响应未展示。Play 与 Preview 同时把事件写入浏览器 Console 并上报服务端。一次加载、重试或重玩各有独立的尝试 ID。就绪和加载失败记录从开始加载到结果的耗时，结束记录就绪后的时长，包含胜负、运行中断、离开或重新开始。事件写入结构化日志，交付采用尽力上报，网络中断、私有试玩退出登录后的会话失效、浏览器逐出往返缓存都可能使结束事件缺失。
