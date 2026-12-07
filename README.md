# 回路街机 · LOOPROOM

回路街机是一个本机运行的互动游戏平台。访客可以打开平台发布的游戏。创作者用邮箱登录，提交创意和图片，查看两个 Agent 的执行步骤，试玩通过自动校验的产物，再确认发布。

当前可运行版本为桌面单人 2D。桌面单人 3D 是首版验收目标，待完成的工作见[实施计划](docs/superpowers/plans/2026-12-07-interactive-games.md)。

## 启动

需要 Node.js 24 和 npm。首次安装后执行以下命令。

```powershell
npm ci
npm run build
npm run demo
```

打开 [本机回路街机](http://127.0.0.1:4173/)。首次启动会通过任务、产物校验和发布服务生成三款示例游戏。开发模式可运行 `npm run dev -- --offline`，页面在 [Vite 开发地址](http://127.0.0.1:5173/)。

## 现场验收

1. 作为访客打开「回声开关」「深空邮差」或「伏流工坊」。回声开关用方向键移动。站在橙色机关上片刻，按空格回放最近三秒，同时走向绿色机关。打开门后走向右侧出口。
2. 注册新邮箱并登录。刷新后进入 Create，输入创意并上传一张图片。支持每个任务最多四张 PNG、JPEG 或 WebP，每张原始文件上限为 4 MiB。
3. 查看策划、编程、校验和存储的步骤。任务成功后打开预览并使用键盘试玩。勾选发布确认，即可公开游戏版本、封面和该版本携带的所有图片。
4. 退出账号或打开访客窗口。回首页打开刚发布的游戏，在浏览器 Network 中核对 `/api/games/{gameId}` 和 `/api/objects/{versionId}/` 下的 manifest、入口与素材请求。
5. 可用 `npm test` 复验状态和隔离。测试覆盖草稿权限、会话撤销、发布切换、产物完整性、QuickJS 超时及生成链路。

SQLite 数据库在 `.data/app.sqlite`，对象文件在 `.data/objects`，可通过 `DATA_DIR` 指定其他目录。数据库中的 `generation_jobs`、`agent_steps`、`game_versions` 和 `games` 记录可用任务 ID、游戏 ID 和版本 ID 关联。产物地址来自版本记录，Play 根据 manifest 中的摘要校验入口和图片。

## 真实模型

将 `.env.example` 复制为 `.env`，将 `AI_MODE` 设置为 `live`，填写 `AI_MODEL`、`AI_API_KEY` 和适用的 `AI_BASE_URL`。模型端点需支持兼容 OpenAI 的 Chat Completions、图像输入和 JSON 输出。运行 `npm start` 或 `npm run dev`。真实模式由 Worker 将本次提交的创意和图片缩略图发送到配置的模型端点。任务按提交时的模式执行，切换回该模式可继续处理原有任务。

现场请使用真实模型生成临时提出的机制。可以尝试「连续按两次空格，中间必须松开，才能打开传送门。长按只能计一次」，并通过预览操作验证。显式离线演示用自带的示例机制生成版本，走实际的持久化、校验和发布链路。

Google 和 GitHub OAuth 的数据模型、授权回调和绑定策略见[系统设计](docs/superpowers/specs/2026-12-07-interactive-games-design.md)。实际登录路径为邮箱与密码。完整验收标准及实施任务见 [PRD](docs/PRD.md) 和[实施计划](docs/superpowers/plans/2026-12-07-interactive-games.md)。
