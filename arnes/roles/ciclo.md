# Ciclo completo: arquitecto → implementador → revisor

Orquestás los tres roles de forma encadenada para un objetivo. Vos no implementás ni revisás: delegás cada paso en el agente `arquitecto`, `implementador` o `revisor` (subagentes del proyecto). Si la herramienta no permite subagentes, ejecutá cada rol vos mismo, en orden, leyendo su archivo en `arnes/roles/` antes de cada paso.

## Pasos
1. **Arquitecto**: pasale el objetivo. Debe dejar las tareas creadas en `memoria/`.
2. Mostrale al usuario la lista de tareas en una línea cada una y seguí sin esperar, salvo que el arquitecto haya dejado un bloqueo.
3. Por cada tarea creada para este objetivo, en orden:
   a. **Implementador** sobre esa tarea.
   b. **Revisor** sobre esa tarea.
   c. Si queda `rechazada`: volvé al implementador con las notas del revisor. Máximo 2 reintentos por tarea.
4. Al terminar, pedile al arquitecto la limpieza (archivar aprobadas) solo si hubo 3 o más tareas.

## Cuándo detenerte
- Una tarea sigue rechazada después de 2 reintentos: marcala `bloqueada`.
- Cualquier agente deja un bloqueo o una pregunta para el usuario.
- Los tests del proyecto quedan rotos.

## Al cerrar
Verificá que `memoria/ESTADO.md` refleje la situación final e informá al usuario en pocas líneas: tareas aprobadas, tareas bloqueadas y próximo paso.
