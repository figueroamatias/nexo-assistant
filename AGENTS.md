# Codex harness — Nexo Bot

## Memoria compartida

Antes de trabajar, leer `memoria/ESTADO.md`. Consultar `CONTEXTO.md`, `ROADMAP.md` y `DECISIONES.md` cuando la tarea lo requiera.

Después de una tarea importante, actualizar de forma concisa `memoria/ESTADO.md`, el roadmap o tarea correspondiente, las decisiones persistentes y `memoria/bitacora/`.

No guardar secretos, conversaciones completas, tokens, datos privados ni logs extensos en la memoria.

## Roles

Arnés de 3 agentes común con Claude Code: leer `arnes/PROTOCOLO.md` y el rol correspondiente en `arnes/roles/`. Skills: `$ciclo <objetivo>`, `$arquitecto <objetivo>`, `$implementador [T-XXX]`, `$revisor [T-XXX]` (`.agents/skills/`); agentes en `.codex/agents/`. Usarlos solo cuando el alcance y las herramientas disponibles permitan delegación; la memoria compartida es la fuente única de seguimiento entre roles y herramientas.

No crear roadmaps ni historiales paralelos fuera de `memoria/`.
