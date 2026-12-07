# 回路街机系统设计

回路街机在本机运行。创作者通过 Create 提交游戏创意与图片，生成草稿，经作者试玩确认后发布。访客通过 Play 加载数据库指向的公开版本。桌面单人 3D 是当前交付目标，播放器仍支持 v1 的 2D 游戏。[产品需求](PRD.md) · [运行与验收](../README.md)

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
  Objects[("对象目录")]
  Worker["Node.js · 生成 Worker"]
  Agents["玩法设计 / 游戏编程"]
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

- Node.js 24 启动 Fastify 和独立生成 Worker。React 与 Vite 提供页面。演示模式下 API 在回环地址同源提供生产前端和对象下载，开发模式下 Vite 代理 API。[服务入口](../server/main.ts) · [开发配置](../vite.config.ts)
- SQLite 保存会话、任务、Agent 步骤、版本和发布指针。默认数据库为 `.data/app.sqlite`，对象为 `.data/objects`，两者受 `DATA_DIR` 控制。对象目录通过 Fastify 鉴权读取。[数据库](../server/database.ts) · [对象存储](../server/storage.ts)

## 核心接口

| 接口 | 权限与契约 |
| --- | --- |
| `POST /api/register`、`POST /api/login`、`POST /api/logout` | 邮箱注册、登录、撤销会话，认证通过 Cookie。 |
| `GET /api/session` | 返回当前用户与当前生成模式 `live` 或 `offline`。 |
| `POST /api/assets`、`GET /api/assets/:assetId` | 作者上传和读取自己的图片。上传接受 `name`、`mime` 与 Base64 `data`，成功返回素材 ID。 |
| `POST /api/jobs` | 登录提交 `prompt`、`assetIds`、可选 `gameId`、幂等键 `requestId` 和 `protocolVersion`。返回任务 ID、游戏 ID 和当前状态。Create 默认显式提交 v2，省略协议的旧调用使用 v1。 |
| `GET /api/jobs/:id` | 仅任务所有者可读。返回任务状态 `status`、步骤 `step`、`mode`、`protocolVersion`、`logs`、`versionId` 和错误。日志元素包含 `role`、`step`、`status`、`summary`、`at`。 |
| `GET /api/mine` | 返回作者游戏、最近一次任务和输入，可用于继续修改。 |
| `GET /api/games`、`GET /api/games/:gameId` | 访客可读已发布游戏。详情给出当前公开 `versionId`、`protocolVersion`、`manifestUrl`、`manifestSha256`。 |
| `GET /api/versions/:versionId` | 仅该作品作者可读指定草稿版本的游戏信息和产物位置。 |
| `POST /api/versions/:versionId/publish` | 作者提交 `{ "confirmed": true }`。服务在事务中切换作品的公开版本。页面要求播放器就绪并勾选确认。 |
| `GET /api/objects/:versionId/*` | 对当前公开版本开放，对私有版本检查作者身份。返回 manifest、入口、封面或纹理。 |

接口实现及实际响应以源代码为准。[Fastify 路由](../server/app.ts)

## 数据模型

| 表 | 关系及用途 |
| --- | --- |
| `users` | 按唯一邮箱建账号，保存密码哈希与显示名。 |
| `sessions` | 归属于用户，保存令牌摘要、有效期及撤销时间。 |
| `oauth_accounts` | 预留第三方身份映射，组合键为提供方及稳定账号 ID。 |
| `games` | 作品归属作者。`published_version_id` 指向同一作品的当前公开版本。 |
| `game_versions` | 保存来源任务、对象前缀、manifest 摘要、协议、名称、玩法提示与校验时间。 |
| `generation_jobs` | 关联作者与作品，记录创意、模式、协议、状态、步骤、租约、尝试编号和产出版本。按作者及 `request_id` 去重。 |
| `assets`、`job_assets` | 上传图片归属作者，保存对象位置、尺寸和摘要。关联表保留每个任务引用的素材顺序。 |
| `agent_steps` | 按任务、尝试和步骤序号保存角色、状态、摘要、耗时和时间。 |

审计时可用 `generation_jobs.version_id` 对应 `game_versions.id`，再用 `games.published_version_id` 确认该版本是否当前公开。[SQL 定义及迁移](../server/database.ts)

## Agent 工作流

1. Create 提交任务至 `pending`，页面每秒读取活跃任务状态。Worker 按配置的模式领取任务，进入 `running` 并刷新租约。租约失效可重新领取，旧尝试无权提交产物。
2. **玩法设计 Agent** 根据创意、图片和协议输出结构化方案。方案包含核心机制、操作、胜负条件、素材用途及试玩检查点。
3. **游戏编程 Agent** 接收方案、协议、素材引用及创意，生成游戏元数据和 `game.js`。在 `live` 模式下两个阶段分别请求配置的模型端点。在 `offline` 模式下根据创意选用内置演示产物，两种模式均继续执行后续校验、存储和发布流程。
4. 平台在 QuickJS 子进程运行初始化和有限的键鼠输入探测。输出或校验出现可修复问题时，允许编程阶段修复一次。严重错误进入 `failed` 并记录诊断。
5. Worker 写入一组带独立版本 ID 的对象，回读并校验摘要，再通过事务写版本记录和 `succeeded` 状态。作者打开私有 Preview 验收玩法，勾选公开确认后显式发布。

自研的持久任务编排记录每步的失败位置与状态。模型调用发生在生成期间，Play 每帧执行已生成的游戏代码。[角色调用](../server/generation/model.ts) · [任务编排](../server/generation/worker.ts) · [子进程验证](../server/validate-game.ts)

## 远端产物与运行协议

```text
games/{gameId}/versions/{versionId}/
  manifest.json
  game.js
  cover.webp
  assets/{assetId}.webp
```

- `manifest.json` 包含游戏与版本 ID、`protocolVersion`、画布尺寸、操作提示，以及入口、封面和素材的相对路径与 SHA-256。v2 另含 `scene.maxObjects`。数据库保存 manifest 本身的 SHA-256。
- `game.js` 实现同步的 `init({ seed, width, height })` 和 `tick(input)`。时间步长为 `1/60` 秒。v1 接收 `dt` 和 `keys`，返回最多 256 条 Canvas 绘图指令。v2 增加鼠标字段 `pointer`，包含 `dx`、`dy` 和 `primary`，返回相机、场景对象、天空颜色和可选 HUD。两种协议都返回 JSON 字符串和 `playing`、`won` 或 `lost` 状态。
- v2 使用三维坐标和以弧度表示的偏航、俯仰，以角度表示视野。WebGL 渲染器支持盒体、球体、圆柱体和经过验证的 WebP 纹理。每帧最多 128 个对象，ID 唯一且纹理必须在 manifest 中声明。
- Preview 与 Play 共用播放器。页面获取版本元数据后校验 manifest、入口和素材的路径、大小与摘要，下载的源码交给 Web Worker 内的 QuickJS。宿主校验帧数据后才渲染。加载或执行失败有可见错误态及重试，离开页面或重开会释放旧运行时和输入。

[协议定义](../shared/protocol.ts) · [下载与校验](../web/player/load-game.ts) · [播放器](../web/player/Player.tsx)

## 安全方案与故障恢复

- 密码经加盐 scrypt 处理。会话 Cookie 使用 HttpOnly 和 SameSite，并可在登出时撤销。写接口检查请求来源和归属，生成与素材上传有资源限额。发布后公开当前版本随包携带的素材，草稿对象响应使用 `private, no-store`。
- 用户提示和图片属于不可信数据。Agent 用结构化输出交接，经 schema 校验后由确定性程序执行校验、写入和发布。图片经格式、体积和像素检查后转码为 WebP。
- QuickJS 仅接收受限输入和返回 JSON。平台为它提供独立运行时、堆和栈预算及调用时限。Web Worker 有外层超时保护，服务端校验子进程使用精简环境和硬超时。DOM、浏览器网络及模型密钥位于宿主侧。
- Windows 对象路径校验过滤非法段与设备名。版本对象按写入一次保存并校验摘要。产物写全才提交版本记录，发布失败保留上次成功发布的指针。外部模型暂时不可用时有有限重试，任务失败后可重新发起。

[会话保护](../server/auth.ts) · [图片处理](../server/images.ts) · [QuickJS 隔离](../shared/runtime.ts) · [版本事务](../server/generation/worker.ts)

## 怎么查看可运行链路

| 从哪里看 | 能看到什么 |
| --- | --- |
| **Create → Agent 进度** | 两个角色的阶段、状态与摘要，以及校验、修复和存储。完成后展开「产物信息」，可读任务 ID、版本 ID、Manifest URL 及 SHA-256，再进入「试玩草稿」。 |
| **Preview / Play → 游戏版本** | 作品 ID、运行版本 ID 与 Manifest。发布前后用版本 ID 核对读取的产物。 |
| **浏览器 DevTools → Network** | Meta 请求在 Play 下为 `GET /api/games/:gameId`，在 Preview 下为 `GET /api/versions/:versionId`。接下来能看到 `/api/objects/:versionId/manifest.json`、`game.js` 和有纹理时的 `assets/*.webp`。 |
| **浏览器 DevTools → Console** | 过滤 `[game]` 查看 `load_started`、`load_ready`、`load_failed` 和 `play_ended`。日志可包含版本、耗时、失败原因或胜负结果。 |
| **后端终端 / SQLite** | `generation_step`、`generation_finished` 关联任务、尝试及版本。通过 `agent_steps.duration_ms` 可以查步骤耗时，通过 Fastify 访问日志检查对象请求结果。 |

已发布的游戏只需打开 Play 就能追踪运行。生成过程由作品作者从 Create 或任务详情接口查看。现有界面开放的是阶段摘要和运行产物，模型内部推理及完整原始请求响应未展示。Play 运行事件目前记录在浏览器 Console。服务端有 `POST /api/play-events`，当前播放器尚未调用它。[Create 时间线](../web/create.tsx) · [Play 版本信息](../web/main.tsx) · [浏览器事件](../web/player/Player.tsx)

## 已知问题与验收状态

- **已验证**。三款示例的 WebGL 渲染、公开产物加载，以及 Relay Arena 的键鼠操作均已在独立 Edge 会话通过。使用隔离数据库验证了创建、传图、私有试玩、发布及游客读取同版本。[实施计划](superpowers/plans/2026-12-07-interactive-games.md)
- **真实模型**。适配器和两次角色调用已通过接口替身验证。现场生成并试玩一条临时提出的规则，仍需用已配置凭据的模型端点验收。
- **观测性**。阶段摘要、任务数据库和浏览器事件可追踪。集中式 Play 事件上报及独立 Agent 追踪页尚待实现。
- **生产和身份范围**。当前面向本机演示，公开部署要补充生产级隔离与运维。OAuth 表结构已预留，Google 和 GitHub 登录回调尚待接入。[早期方案记录](superpowers/specs/2026-12-07-interactive-games-design.md)

## 自动生成的接口与表清单

运行 `npm run docs:generate` 从源码刷新下列清单。运行 `npm run docs:check` 核对清单与源码一致。架构、关键决策、验收证据和已知问题由维护 skill 随交付更新。

<!-- system-design:inventory:start -->

### HTTP API

- `GET /api/session` · [server/app.ts](../server/app.ts#L215)
- `POST /api/register` · [server/app.ts](../server/app.ts#L217)
- `POST /api/login` · [server/app.ts](../server/app.ts#L243)
- `POST /api/logout` · [server/app.ts](../server/app.ts#L257)
- `POST /api/assets` · [server/app.ts](../server/app.ts#L272)
- `GET /api/assets/:assetId` · [server/app.ts](../server/app.ts#L310)
- `POST /api/jobs` · [server/app.ts](../server/app.ts#L325)
- `GET /api/jobs/:id` · [server/app.ts](../server/app.ts#L383)
- `GET /api/mine` · [server/app.ts](../server/app.ts#L397)
- `GET /api/games` · [server/app.ts](../server/app.ts#L417)
- `GET /api/games/:gameId` · [server/app.ts](../server/app.ts#L423)
- `GET /api/versions/:versionId` · [server/app.ts](../server/app.ts#L434)
- `POST /api/versions/:versionId/publish` · [server/app.ts](../server/app.ts#L441)
- `GET /api/objects/:versionId/*` · [server/app.ts](../server/app.ts#L464)
- `POST /api/play-events` · [server/app.ts](../server/app.ts#L488)

### SQLite 表

- `users` · [server/database.ts](../server/database.ts#L6)
- `sessions` · [server/database.ts](../server/database.ts#L14)
- `oauth_accounts` · [server/database.ts](../server/database.ts#L22)
- `games` · [server/database.ts](../server/database.ts#L30)
- `game_versions` · [server/database.ts](../server/database.ts#L44)
- `assets` · [server/database.ts](../server/database.ts#L63)
- `generation_jobs` · [server/database.ts](../server/database.ts#L77)
- `job_assets` · [server/database.ts](../server/database.ts#L102)
- `agent_steps` · [server/database.ts](../server/database.ts#L110)

<!-- system-design:inventory:end -->
