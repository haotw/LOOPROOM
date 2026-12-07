# 回路街机项目指引

涉及系统行为或验收状态的工作，在同一次交付更新 [系统设计文档](docs/SYSTEM_DESIGN.md)。记录已实现的规则、影响范围和实际验证结果。执行此类工作时应用 [maintain-system-design 项目 skill](.agents/skills/maintain-system-design/SKILL.md)。

接口路由或 SQLite 表声明变化后运行 `npm run docs:generate`。交付前用 `npm run docs:check` 核对源码清单，并检查文档中相关契约、权限和已知问题。
