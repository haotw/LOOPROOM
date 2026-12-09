# 回路街机 · LOOPROOM

回路街机是一个本机运行的互动游戏平台。访客可以打开平台发布的游戏。创作者用邮箱登录，提交创意和参考素材，试玩通过自动校验的产物，确认送审，通过后发布。

## Docker Compose 一键启动

启动 Docker Desktop。提交验收使用下文的真实模型配置，在项目根目录运行以下命令。

```powershell
docker compose up --build --wait
```

Compose 构建 Vite 前端，由 Fastify 提供页面和 API，并启动生成 Worker。SQLite 由应用自动初始化至 `app-data` 卷。MinIO 使用独立的 `minio-data` 卷，初始化服务创建私有存储桶后再启动应用。浏览器默认访问 [本机回路街机](http://127.0.0.1:4173/)。端口占用时，可在 `.env` 设置 `LOOPROOM_PORT`。用 `docker compose ps` 查看状态，用 `docker compose logs -f app` 看 Agent 日志，用 `docker compose down` 停止服务并保留数据卷。

未提供 `.env` 时，Compose 启动离线演示。空数据卷首次启动会展示五款可玩的 3D 游戏，包括三款内置示例（Relay Arena、Amber Relay、Prism Maze），以及两款由 Create 生成并已发布的作品（《云脊慢滑》《三人牌桌：单机斗地主》）。两款已发布作品的游戏文件和素材随仓库分发，首次启动时自动导入。Node.js 24 下可用 `npm run dev -- --offline` 单独开发，页面在 [Vite 开发地址](http://127.0.0.1:5173/)。



查看日志：
docker compose logs -f app

本机运行时，视频参考抽帧需要在 PATH 中提供 `ffmpeg` 和 `ffprobe`，其中 FFmpeg 须支持 WebP 编码。Compose 镜像已包含这两个工具。

## 对象存储

SQLite 保存作品、版本、权限、对象键和摘要。游戏代码、清单、封面和纹理由存储接口按 `games/{gameId}/versions/{versionId}/...` 对象键写进 MinIO。浏览器从 `/api/objects/:versionId/*` 用 HTTP 取回对象。应用检查作者或公开版本权限，播放器校验产物摘要。

使用真实阿里云 OSS 时，创建私有且未开启版本控制的桶，将 `OBJECT_STORAGE_DRIVER=oss`、`OBJECT_STORAGE_ENDPOINT`、`OBJECT_STORAGE_REGION`、`OBJECT_STORAGE_BUCKET`、`OBJECT_STORAGE_ACCESS_KEY` 和 `OBJECT_STORAGE_SECRET_KEY` 配好。现有数据迁移需要一并迁移 SQLite 元数据和原对象键对应的文件。产品使用相同的对象键和 HTTP 路由。S3 兼容服务使用 `s3` 驱动，依其要求设置 `OBJECT_STORAGE_FORCE_PATH_STYLE`。

## 观察 Agent

1. 登录后打开 Create，填写一条创意并点击「生成游戏」。真实模式的「Agent 进度」显示玩法、手感、局内界面、游戏美术、编程和试玩验收。美术进度会给出角色与场景的视觉方向。草稿就绪后可在 Preview 查看游戏里的实际画面。
2. 同时观察启动终端。`generation_step` 给出 `jobId`、角色、步骤、状态及已记录的耗时。`generation_finished` 给出任务终态，成功时还包含 `versionId`。同一任务的日志可按 `jobId` 对照。
3. 展开 Create 中的「产物信息」，核对任务 ID、版本 ID、Manifest 和摘要，再点「试玩草稿」。已有游戏可直接在 Play 打开，它会加载已发布版本。要看到一轮新的 Agent 日志，提交新的 Create 任务。

## 现场验收

1. 作为访客打开 **Relay Arena**。点击画面捕获鼠标，WASD 移动，单击或按空格标记六台巡逻机器人，Esc 释放鼠标。也可游玩 **Amber Relay**，在遗迹里收集能量核心并撤离，或 **Prism Maze**，拾取通行棱镜后逃出水晶迷宫。
2. 注册新邮箱并登录。进入 Create，输入「做一个原创固定地图的第一人称 3D 训练场。玩家用 WASD 移动、鼠标瞄准，限时标记会巡逻的机器人」。可选上传 PNG、JPEG 或 WebP 图片作为场景纹理，每个任务最多四张，每张原始文件上限为 4 MiB。
3. 查看策划、编程、校验和存储的步骤。任务成功后打开预览并使用键盘试玩。勾选公开确认并送审。自动审核通过或审核员批准后可公开此版本、封面和随版本打包的图片。
4. 退出账号或打开访客窗口。回首页打开刚发布的游戏，在浏览器 Network 中核对 `/api/games/{gameId}` 和 `/api/objects/{versionId}/` 下的 manifest、入口与素材请求。
5. 可用 `npm test` 复验状态和隔离。测试覆盖草稿权限、会话撤销、发布切换、产物完整性、QuickJS 超时、3D 鼠标输入和创建链路。

SQLite 数据库在 `.data/app.sqlite`，对象文件在 `.data/objects`，可通过 `DATA_DIR` 指定其他目录。数据库中的 `generation_jobs`、`agent_steps`、`game_versions` 和 `games` 记录可用任务 ID、游戏 ID 和版本 ID 关联。产物地址来自版本记录，Play 根据 manifest 中的摘要校验入口和图片。

## 配置内容审核

1. 在 `.env` 设置 `AI_MODERATION_MODEL=omni-moderation-latest`，或填写现有服务支持的兼容审核模型。需要其 `/moderations` 接口支持图片及文字。模型使用 `AI_BASE_URL` 与项目已配置的 API Key。启用后，送审版本的公开文案、代码及打包图片会发给该服务。
2. 审核员注册并登录后，从 `/api/session` 复制 `user.id`。在 `.env` 设置 `MODERATION_REVIEWER_IDS`，多个账号 ID 用半角逗号分隔。重启应用使配置生效。
3. 审核员登录后，从导航栏打开「内容审核」，查看其他作者提交的候选版本，再填写理由批准或拒绝。自动审核未配置或无法完成时，由审核员处理。候选等待复核期间，访客依然可以游玩上一公开版。

## 真实模型

首次配置时，将项目根目录的 `.env.example` 复制成 `.env`。OpenAI 示例使用 `gpt-4.1-mini`，Key 读取 `AI_API_KEY`。使用 Yahaha 时，将 `AI_MODEL` 设为 `gpt-6.2-sol`，`AI_BASE_URL` 填供应商的 `/v1` 根地址，设 `AI_WIRE_API=responses` 及 `AI_API_KEY_ENV=YAHAAHA_API_KEY`。Compose 可读取同名 Shell 环境变量或本机 `.env` 中的 Key。服务根据 `AI_WIRE_API` 追加 `/responses` 或 `/chat/completions`。模型端点需要支持图像输入及 JSON 输出。推理强度由供应商默认值决定。Git 跟踪无密钥的 `.env.example`，实际凭据保存在本机环境中。

更新配置后运行 `docker compose up --build --wait`。在 `docker compose logs app` 确认 `worker_started` 显示 `mode: "live"`，然后在 Create 提交新玩法，观察生成、校验和试玩验收，最后试玩草稿。真实模式会向模型端点发送创意和该任务引用的图片缩略图、文本参考及视频关键帧。任务按提交时的模式执行。

真实模型的玩法设计默认等待 45 秒，初次编程和自动修复各有 120 秒。可在 `.env` 分别设置 `AI_PLANNING_TIMEOUT_MS` 和 `AI_CODING_TIMEOUT_MS`，再运行同一条 Compose 命令。超时会在 Create 的任务进度里显示。供应商或代理也可能在应用的时限之前结束请求。

代理按运行环境配置。本机 Node 可通过 `NODE_USE_ENV_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` 接入已有代理。Compose 读取 `COMPOSE_HTTP_PROXY`、`COMPOSE_HTTPS_PROXY` 和 `COMPOSE_NO_PROXY`，容器访问宿主代理使用可联通的地址，如 `host.docker.internal`。若模型端点返回 HTTP 401，请核对 Key 由该供应商签发且变量名与配置相同。

现场请使用真实模型生成临时提出的机制，再在预览中验证。`npm run demo` 固定使用离线模式。离线 3D 任务可以输入 Relay Arena、Amber Relay、Prism Maze 的名称或对应的玩法关键词，选中后按模板预设规则运行。输入超出模板范围时，任务会在玩法设计阶段报告原因。匹配的任务走实际的持久化、校验、预览和发布链路。

当前架构、接口、生成与播放链路、权限和已知问题见[系统设计](docs/SYSTEM_DESIGN.md)。Google 和 GitHub OAuth 的回调与绑定策略保存在[早期设计记录](docs/superpowers/specs/2026-12-07-interactive-games-design.md)。完整验收标准和工程分工见 [PRD](docs/PRD.md) 及[实施计划](docs/superpowers/plans/2026-12-07-interactive-games.md)。
