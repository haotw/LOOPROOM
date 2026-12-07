# 回路街机 · LOOPROOM

回路街机是一个本机运行的互动游戏平台。访客可以打开平台发布的游戏。创作者用邮箱登录，提交创意和图片，查看两个 Agent 的执行步骤，试玩通过自动校验的产物，再确认发布。

当前版本支持桌面单人 3D，已发布的 2D 游戏也可打开。3D 代码由隔离的 QuickJS 运行，浏览器通过 WebGL 渲染经过校验的场景和纹理。

## 启动

需要 Node.js 24 和 npm。首次安装后执行以下命令。

```powershell
npm ci
npm run build
npm run demo
```

打开 [本机回路街机](http://127.0.0.1:4173/)。演示初始化通过任务 API 提交三款 3D 示例，经过两个 Agent 阶段、自动校验、预览执行检查和发布服务。开发模式可运行 `npm run dev -- --offline`，页面在 [Vite 开发地址](http://127.0.0.1:5173/)。

## 现场验收

1. 作为访客打开 **Relay Arena**。点击画面捕获鼠标，WASD 移动，单击或按空格标记六台巡逻机器人，Esc 释放鼠标。也可游玩 **Amber Relay**，在遗迹里收集能量核心并撤离，或 **Prism Maze**，拾取通行棱镜后逃出水晶迷宫。
2. 注册新邮箱并登录。进入 Create，输入「做一个原创固定地图的第一人称 3D 训练场。玩家用 WASD 移动、鼠标瞄准，限时标记会巡逻的机器人」。可选上传 PNG、JPEG 或 WebP 图片作为场景纹理，每个任务最多四张，每张原始文件上限为 4 MiB。
3. 查看策划、编程、校验和存储的步骤。任务成功后打开预览并使用键盘试玩。勾选发布确认，即可公开游戏版本、封面和该版本携带的所有图片。
4. 退出账号或打开访客窗口。回首页打开刚发布的游戏，在浏览器 Network 中核对 `/api/games/{gameId}` 和 `/api/objects/{versionId}/` 下的 manifest、入口与素材请求。
5. 可用 `npm test` 复验状态和隔离。测试覆盖草稿权限、会话撤销、发布切换、产物完整性、QuickJS 超时、3D 鼠标输入和创建链路。

SQLite 数据库在 `.data/app.sqlite`，对象文件在 `.data/objects`，可通过 `DATA_DIR` 指定其他目录。数据库中的 `generation_jobs`、`agent_steps`、`game_versions` 和 `games` 记录可用任务 ID、游戏 ID 和版本 ID 关联。产物地址来自版本记录，Play 根据 manifest 中的摘要校验入口和图片。

## 真实模型

将 `.env.example` 复制为 `.env`，将 `AI_MODE` 设置为 `live`，填写 `AI_MODEL`、`AI_API_KEY` 和适用的 `AI_BASE_URL`。模型端点需支持兼容 OpenAI 的 Chat Completions、图像输入和 JSON 输出。运行 `npm start` 或 `npm run dev`。真实模式由 Worker 将本次提交的创意和图片缩略图发送到配置的模型端点。任务按提交时的模式执行，切换回该模式可继续处理原有任务。

现场请使用真实模型生成临时提出的机制，再在预览中验证。显式离线演示按创意选用内置的规则产物，仍走实际的持久化、校验、预览和发布链路。

当前架构、接口、生成与播放链路、权限和已知问题见[系统设计](docs/SYSTEM_DESIGN.md)。Google 和 GitHub OAuth 的回调与绑定策略保存在[早期设计记录](docs/superpowers/specs/2026-12-07-interactive-games-design.md)。完整验收标准和工程分工见 [PRD](docs/PRD.md) 及[实施计划](docs/superpowers/plans/2026-12-07-interactive-games.md)。
