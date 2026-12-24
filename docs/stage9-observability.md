# Observabilidad de Nexo

Las herramientas son las ya incluidas en los planes gratuitos. Este cambio no crea servicios, suscripciones ni facturación. La migración aditiva `20261123003535_stage9_observability.sql` (archivo generado con el CLI) se aplica recién en T-035, con autorización, junto con las demás migraciones pendientes. No usar `supabase db push`.

## Logs seguros

En Render, abrir **nexo-bot-api → Logs**. Se mantienen códigos internos, tareas (`calendar`, `notes`, `gmail.personal`, `gmail.university`), estados, fechas y contadores. La lista blanca de `src/logging.ts` elimina campos desconocidos, valores libres, mensajes, teléfonos, correos, tokens, cuerpos HTTP y objetos anidados. Los errores se reducen a un catálogo de códigos conocidos o `unknown`. Las trazas de ingreso conservan una referencia HMAC del evento y un ID interno de job para correlacionar sin exponer el mensaje ni el identificador de Meta.

`ConversationEngine` es silencioso salvo que se le inyecte un logger; la fábrica de producción inyecta el logger seguro. Así, los tests no imprimen `draft_fields_rejected`. Fastify no registra solicitudes automáticamente ni serializa URLs, headers, cuerpos o errores completos. El filtro de Pino también elimina argumentos de texto, interpolaciones y campos ligados a loggers hijos; solo conserva el registro estructurado permitido. No agregar un logger con campos libres para depurar producción.

- `automation_task`: resultado de una revisión, sin dueño ni contenido.
- `automation_failed`: una tarea llegó a 3 fallos seguidos (umbral configurable). Se emite una vez al cruzar el umbral; los fallos siguientes no repiten la señal. Un éxito reinicia el contador.
- `automation_owner_failed` / `automation_pass_failed`: no se pudo terminar la pasada o el dueño; revisar el código seguro y el diagnóstico.
- `automation_lease_lost`: otro ejecutor tomó el lease vencido; el resultado anterior no se guardó. No debe ser habitual.
- `gmail_review`: cantidades revisadas, avisadas y descartadas por motivo; nunca remitente ni asunto.
- `oauth_diagnostic`: conexión/renovación/fallo y duración informada por Google; nunca credenciales ni dirección de cuenta.
- `automation_owner_queue_failed sqlstate=...`: aviso de PostgreSQL para un dueño que falló en el cron. No contiene el texto de la excepción; los otros dueños siguen.

## Señal de fallos y aviso opcional

Por defecto `AUTOMATION_FAILURE_THRESHOLD=3` y `AUTOMATION_FAILURE_ALERTS_ENABLED=false`. La señal en logs funciona sin WhatsApp. Para habilitar el aviso real hacen falta el OK del usuario y un paso de configuración remoto separado: `AUTOMATION_FAILURE_ALERTS_ENABLED=true` y `AUTOMATION_FAILURE_ADMIN_ID` con el ID del administrador designado en la política de Meta. No se habilitó este envío durante T-031.

El aviso contiene únicamente la categoría de la tarea y la cantidad de fallos. Se encola solo al cruzar el umbral, para un administrador activo cuya identidad WhatsApp elegida tenga una ventana de 24 h abierta. El UUID configurado se comprueba contra `meta_budget_status.is_admin`; no basta con conocer un UUID. Si la ventana está cerrada o falta el administrador, se registra `automation_alert_skipped` y se conserva la señal en logs. No se acumula un aviso para enviarlo cuando el usuario vuelva a hablar. El aviso vence al terminar esa ventana; el transporte vuelve a comprobarla antes de enviar. El presupuesto y las demás restricciones de envío se aplican como a cualquier aviso.

El contador y el lease viven en PostgreSQL: reiniciar Render no repite la señal. Dos ejecutores no pueden confirmar el mismo resultado. La clave de outbox incluye el lease que cruzó el umbral y evita duplicados de ese episodio. Un éxito permite una señal nueva si vuelve a ocurrir otra secuencia de fallos. Los logs son operativos: un cierre abrupto justo después de confirmar el resultado puede perder una línea o el aviso opcional; el estado durable de la tarea sigue visible en el diagnóstico.

## Diagnóstico de solo lectura

Demostración local, con una base PGlite sintética en memoria y sin leer `.env`:

```powershell
npm run diag:stage9 -- --local-demo
```

Para una base local ya sembrada, proporcionar `DATABASE_URL` en el entorno del proceso y ejecutar `npm run diag:stage9`. No imprimir la URL. Para producción se requiere autorización de lectura explícita del usuario y el argumento `--remote-read-approved`; configurar la conexión privada fuera del historial del shell. El comando no carga `.env` automáticamente, para evitar elegir una base remota por accidente.

Todo el informe se consulta dentro de una transacción `READ ONLY` con tiempo máximo por consulta. Usar una conexión de diagnóstico autorizada con permisos de lectura suficientes: RLS y permisos siguen vigentes, y un rol runtime sin contexto de dueño verá pocas filas o puede recibir un rechazo. Una sección vacía no demuestra que no haya actividad global. El programa imprime un error fijo si faltan permisos o la migración, sin mostrar la excepción del proveedor.

Secciones del informe:

| Sección | Contenido y límites |
| --- | --- |
| `cron` | Últimas 12 ejecuciones de `nexo-automation-tick`: inicio, fin y estado. No devuelve comandos SQL ni `return_message`. Si pg_cron no existe, `available=false`. |
| `wakes` | Últimas 12 respuestas visibles de pg_net: fecha, código HTTP y timeout. No devuelve contenido, URL, headers ni errores libres. pg_net comparte esta tabla y no guarda la URL en la respuesta: son observaciones de transporte, no prueba de un wake concreto. Correlacionar por hora con el cron y Render. |
| `notifications` | Conteos de outbox de notificaciones por estado, sin destinatarios ni textos. |
| `monthly` | Mensajes gratuitos usados y USD confirmados/reservados del mes según la zona de facturación de Meta. La suma es la estimación conservadora interna, no una factura. |
| `gemini` | Reservas de `llm_tokens` y llamadas de transcripción del mes, por resultado. Son cupos reservados; el proveedor no devuelve aquí consumo exacto de tokens ni costo facturado. |
| `hourly` | Categoría, estado, último éxito, último fallo/código seguro, fallos seguidos, próxima ejecución y si tiene lease. No devuelve identificadores de usuarios. Las fechas históricas anteriores a esta migración solo se reconstruyen si eran el último resultado conocido; las demás quedan nulas. |

## Qué es normal y dónde investigar

`cron.job_run_details`, unido a `cron.job` por `jobid`, debe mostrar `nexo-automation-tick` cada 5 minutos. `succeeded` significa que PostgreSQL terminó la pasada; no prueba que Meta entregó un mensaje. No copiar `command`, `return_message` ni credenciales de Vault a logs, chats o memoria.

`net._http_response` conserva respuestas 6 horas por defecto y puede estar vacía; la tabla no conserva la URL del pedido. Ver la [documentación de pg_net](https://supabase.com/docs/guides/database/extensions/pg_net). Un `202` es aceptación del wake por Nexo; `401` indica autenticación rechazada, `5xx` falla del servicio y `timed_out=true` requiere mirar si Render estaba iniciando. Render free puede tardar en despertar; el timeout del wake es de 60 s. Sin trabajo pendiente, el cron no debe despertar a Render. La correlación de 24 h se valida en T-032.

En Render, comparar esas horas con el ingreso del wake y `automation_task`. Revisiones sanas pasan a `ok`, con `last_success` reciente y próxima ejecución aproximadamente una hora después. Los fallos esperan 5, 10, 20, 40 y luego 60 minutos como máximo. Un lease activo puede durar hasta 10 minutos; un lease repetidamente vencido requiere revisar reinicios o llamadas lentas. Los avisos `blocked` por ventana cerrada o presupuesto agotado son esperables; `unknown` requiere conciliación y nunca debe reenviarse a ciegas.

Las alertas no sustituyen una revisión manual periódica: mientras estén desactivadas, mirar el diagnóstico y los logs de fallos. No se generaron mensajes reales ni cambios en producción para verificar esta tarea.
