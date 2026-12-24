# Protocolo del arnés — Nexo Bot (común a Claude Code y Codex)

La memoria del proyecto es `memoria/` en la raíz del checkout principal. La comparten Claude Code y Codex (y se puede abrir como bóveda de Obsidian). Lo que no quede escrito ahí se pierde.

## Al empezar
1. Leé `memoria/ESTADO.md`. Es lo único obligatorio para todos.
2. Leé solo lo que indique tu rol en `arnes/roles/<rol>.md`.
3. No leas `memoria/bitacora/` ni `memoria/archivo/` salvo que el usuario lo pida.
4. El código de cada etapa vive en su worktree (`.worktrees/<etapa>`, rama `codex/nexo-...`). Trabajá el código ahí, pero escribí la memoria siempre en `memoria/` del checkout principal, no en la copia del worktree.

## Estados de una tarea
`pendiente` → `en curso` → `en revisión` → `aprobada` | `rechazada` | `bloqueada`

El estado se cambia en dos lugares: la línea de la tarea en `memoria/ROADMAP.md` y el campo Estado de `memoria/tareas/T-XXX.md`.

## Al terminar (siempre, aunque el trabajo quede a medias)
1. Actualizá `memoria/ESTADO.md` de forma concisa: situación actual, próximo paso y bloqueos. No acumules historia; lo antiguo va a la bitácora.
2. Actualizá el estado de la tarea.
3. Agregá o completá `memoria/bitacora/AAAA-MM-DD-<tema>.md` con 2 a 4 líneas: herramienta, rol, T-XXX, qué se hizo, archivos tocados y resultado de los tests.

## Formatos
- `ROADMAP.md`: una línea por tarea activa, `- T-XXX · título · estado`, además de las secciones de etapas existentes.
- `DECISIONES.md`: una línea por decisión (`AAAA-MM-DD · decisión · motivo`).
- Tareas en `memoria/tareas/T-XXX.md` a partir de `arnes/plantillas/tarea.md`; las aprobadas se archivan en `memoria/archivo/`.

## Reglas de Nexo Bot (no negociables)
- Nunca escribir secretos, tokens, URI con contraseña, correos o conversaciones reales en `memoria/`, Git o Obsidian.
- Requieren autorización explícita y concreta del usuario: migraciones en Supabase remoto, cambios en Render, Meta, Google Cloud o GitHub remoto (push), despliegues, envío de mensajes o correos reales y cualquier gasto. Si la tarea lo necesita, marcala `bloqueada`, anotá el pedido en ESTADO.md y detenete.
- No descartar ni sobrescribir cambios sin commit de otros worktrees o del checkout principal.
- El alcance y los criterios de cada etapa están en `memoria/PLAN-MAESTRO.md`; no adelantar funciones de etapas futuras.

## Reglas generales
- Respondé al usuario en pocas líneas: qué hiciste y cuál es el próximo paso.
- Si falta una decisión que solo el usuario puede tomar, anotala en ESTADO.md como bloqueo y preguntá. No adivines.
- No edites nada dentro de `arnes/` salvo que el usuario lo pida.
