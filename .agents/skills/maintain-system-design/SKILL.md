---
name: maintain-system-design
description: Use when working on LOOPROOM changes that affect architecture, HTTP contracts, persistence, Agent generation, playback, security, operational limits, or acceptance evidence.
---

# Maintain LOOPROOM system design

The project’s current design lives at `docs/SYSTEM_DESIGN.md`. Read it before making changes it covers. Create it in `docs/` if it is missing, using the PRD, working source and verified behavior to populate architecture, core APIs, data model, Agent workflow, artifact protocol, security and known issues.

- Update the affected sections with the implementation or verification in the same change. Link to the relevant code and record meaningful decisions and constraints. Keep planned, implemented and verified behavior clearly labeled, especially offline demos, provider test doubles, live model calls, runtime acceptance and browser telemetry.
- Diagnose Create and Play by following task ID to version ID, manifest and entry. Keep author-only generation details and public playback evidence distinct. Document the fields and events the current application exposes.
- Run `npm run docs:generate` after changing route declarations or SQLite table definitions. The generated block in the system design tracks source declarations. Update interface semantics, permissions and field changes in the authored sections. Run `npm run docs:check` before handing off changes to the document, routes or schema.
- Refer to `docs/PRD.md` for product expectations and `docs/superpowers/` for historical design and plan records. Point readers to the current document for present behavior.
