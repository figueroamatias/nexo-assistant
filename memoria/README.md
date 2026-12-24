# memoria/

Shared memory of the agents (architect, implementer, reviewer) for Claude Code and Codex. In the real project this folder is private: it holds operational notes about the live deployment. Here it is only the structure.

`./init.sh` (Codex) or `./.claude/init.sh` (Claude Code) creates the empty files:

| File / folder | Purpose |
|---|---|
| `ESTADO.md` | Current state. The only file every agent must read first. |
| `ROADMAP.md` | Stages and tasks. |
| `DECISIONES.md` | Persistent decisions, dated, with the reason. |
| `CONTEXTO.md` | Stable project context. |
| `tareas/T-XXX.md` | One task per file, from [`arnes/plantillas/tarea.md`](../arnes/plantillas/tarea.md): goal, acceptance criteria, evidence, review. |
| `bitacora/` | Short dated log entries. |
| `archivo/` | Closed tasks. |

Rules: [`arnes/PROTOCOLO.md`](../arnes/PROTOCOLO.md). No secrets, tokens, real mails or full conversations are ever written here.
