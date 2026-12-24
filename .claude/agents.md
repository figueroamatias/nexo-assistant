# Claude Code harness — Nexo Bot

Antes de cualquier tarea, ejecutar `./.claude/init.sh` y leer `memoria/ESTADO.md`.

La configuración específica de Claude vive en `.claude/`; el estado compartido del proyecto vive exclusivamente en `memoria/`. No crear `.claude/progress/` ni otros roadmaps o historiales independientes.

Después de una tarea importante, actualizar de forma concisa `memoria/ESTADO.md`, `memoria/ROADMAP.md` cuando corresponda, la tarea aplicable, decisiones persistentes y una entrada breve en `memoria/bitacora/`.

No guardar secretos, conversaciones completas, tokens, datos privados ni logs extensos.

## Arnés de 3 agentes

Instrucciones comunes con Codex en `arnes/PROTOCOLO.md` y `arnes/roles/`. Comandos: `/ciclo <objetivo>`, `/arquitecto <objetivo>`, `/implementador [T-XXX]`, `/revisor [T-XXX]`; subagentes en `.claude/agents/`. Los roles no sustituyen las instrucciones de seguridad, calidad y alcance del repositorio.
