# Arquitectura y modelo de datos

## Límites

Cliente web → HTTP autenticado del mismo origen → casos de uso → SQLite. El coordinador de sesiones controla un adaptador en memoria; los cambios se notifican al cliente por SSE con números de revisión. Una desconexión no desencadena reenvío de mensajes. No hay acceso de red externo desde el simulador ni almacenamiento de información sanitaria en el navegador.

```mermaid
flowchart LR
  UI[React: terapeuta y paciente] --> API[Express: autenticación y validación]
  API --> Patients[Gestión de pacientes]
  API --> Sessions[Coordinador de sesiones]
  Patients --> DB[(SQLite)]
  Sessions --> DB
  Sessions --> Prompts[Prompts y catálogo de escalas]
  Sessions --> Adapter[ConversationAdapter]
  Adapter --> Mock[MockAdapter local]
  Sessions -->|SSE: instantáneas versionadas| UI
```

## Persistencia v1

`PRAGMA user_version=1`. Las tablas se crean de forma idempotente. Las escrituras relacionadas usan transacciones `BEGIN IMMEDIATE`, claves foráneas, modo WAL y consultas parametrizadas. Para cambios futuros introduce migraciones de versión explícitas y copia de seguridad antes de alterar el esquema. La implementación actual no es un sistema de migraciones general.

| Entidad / tabla | Contenido                                              | Relaciones y reglas                                                                                                                                                     |
| --------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `patients`      | UUID, código único y documento tipado                  | Alias, franja de edad, contexto y notas opcionales, dificultades/adaptaciones autorizadas, estado de archivo, fechas. Sin DNI, dirección, contacto ni nacimiento exacto |
| `evaluations`   | UUID, paciente, estado y documento tipado              | Paciente mediante FK; instantánea de alias/código, terapeuta, escala/versión, prompts, duración, cierre, notas y política de transcripción                              |
| `settings`      | Documento de configuración                             | Una fila; transcripciones activadas y conservación indefinida inicialmente                                                                                              |
| `users`         | UUID, usuario, nombre, hash con sal                    | Una cuenta de terapeuta creada solo al inicializar; no registro público                                                                                                 |
| `auth_sessions` | Hash SHA-256 de token aleatorio, usuario y vencimiento | Token de 32 bytes, caducidad absoluta 12 horas; cookie HttpOnly; borrado al salir                                                                                       |
| `recordings`    | UUID, evaluación, número de parte, formato y archivo   | Evaluación mediante FK con borrado en cascada; trozos recibidos, bytes, duración y si se cerró. El audio está en `RECORDINGS_DIR`, no en SQLite                         |
| `audit`         | UUID, fecha, actor, acción e ID de entidad             | No almacena mensajes, nombres, notas ni errores del proveedor                                                                                                           |

Los documentos JSON se mantienen dentro de tablas relacionales con columnas e índices para las invariantes críticas. Esto reduce duplicación en la primera versión y permite evolucionar con escalas distintas. Las fronteras de entrada HTTP usan validación estricta; la base de datos se considera almacenamiento de confianza del servidor. Una base dañada requiere recuperación administrativa, no reparación automática.

`Evaluation.result` es siempre `null`: no hay mecanismo para publicar puntuaciones en esta versión. Las escalas se cargan de JSON independiente y cada evaluación conserva ID, título y versión. No se recalculan pruebas antiguas al cambiar el catálogo. Las notas históricas se modifican por una ruta autenticada y auditada; el resto del detalle es de consulta.

## Invariantes de sesión

- Un índice SQLite único parcial sobre estados `active`, `paused`, `error` impide abrir dos evaluaciones en la instalación, incluso ante peticiones simultáneas.
- `active → paused → active`; `active/paused/error → completed/cancelled/interrupted`. Un error ocupa el puesto hasta reconectar o cerrar.
- Un estado terminal es definitivo; un intento de reanudación o envío devuelve conflicto.
- Los estados del asistente son `inactive`, `listening`, `processing`, `speaking`, `paused`, `ended`, `error`, `disconnected`. «Escuchando» y «Hablando» son simulaciones por texto, claramente identificadas.
- El adaptador cancela temporizadores en pausa/cierre. Un contador de generación descarta respuestas de turnos invalidados. El coordinador también filtra eventos en estados detenidos/terminales.
- Los controles se serializan con un bloqueo por sesión; los mensajes solo se aceptan en `listening`.
- Un fallo al detener el adaptador se muestra como `error`, nunca como cierre correcto.
- Al perder todos los suscriptores SSE, un margen de 1,5 segundos permite recargar; después se pausa. Volver a conectar no reanuda automáticamente.
- Al cerrar sesión se interrumpen las evaluaciones abiertas. Un cierre ordenado del proceso también las interrumpe. Tras una caída, el siguiente arranque marca como interrumpidos los registros no terminales.

La duración cuenta solo tiempo activo. Se captura al recibir eventos y al controlar/cerrar una sesión; una caída brusca conserva la última duración persistida, no reconstruye con exactitud los segundos posteriores. Las fechas están en ISO UTC y la interfaz las presenta con zona Europe/Madrid.

## Transcripciones y memoria

Sin autorización específica, las conversaciones viven solo en el coordinador durante la sesión. Las escrituras SQLite fuerzan `messages: []`; el cierre también vacía el búfer. Con conservación autorizada, mensajes y fechas se guardan en la evaluación. La auditoría nunca contiene palabras del paciente. El audio solo se guarda si la evaluación autoriza la grabación (ver `docs/privacy-security.md`): el navegador lo graba en estéreo y Node escribe los archivos en `RECORDINGS_DIR`, una carpeta por evaluación que se borra con ella.

**Voz del paciente y otras voces.** El servicio de voz calcula, por cada segmento de habla que ya analiza, una huella con un modelo local (`services/conversation/speaker_voice.py`), aprende la del paciente en sus primeras respuestas y etiqueta cada segmento (`patient`, `other`, `uncertain`). La huella vive solo en su memoria. A Node llegan el estado del aprendizaje (`voice.profile`, que la consola muestra), la etiqueta de cada segmento con su posición en el audio de la conexión (`patient.voice_segment`) y quién habló en cada turno (`speaker` en la transcripción). Los turnos de otra voz se marcan en la transcripción y no entran en las medidas del habla ni en las marcas en directo; el protocolo los trata como siempre. Para situar los segmentos en la grabación, el navegador envía con la primera trama PCM `recording.align` (el instante de la grabación en que empieza el audio enviado); Node guarda ese desfase y los segmentos en `recording_links` y `voice_segments` (solo si la evaluación graba audio) y de ahí salen las tres pistas: asistente (canal derecho), paciente y resto (canal izquierdo dentro o fuera de los tramos del paciente).

## Decisiones de primera versión

Un proceso y una cuenta local, sin colas, microservicios, redes de modelos ni proveedores elegidos. SQLite síncrono es adecuado para esta demostración de un solo puesto; no se ha validado para concurrencia clínica. Una migración multiusuario exige ACL/propiedad por entidad, identidad institucional, pruebas de aislamiento, una política organizativa y probablemente PostgreSQL.

Las vistas React están divididas por dominio. El cliente obtiene listados independientes en paralelo, mantiene el estado SSE solo mientras está en la pantalla de sesión y cancela las suscripciones al desmontar. Los diálogos nativos contienen el foco; la versión móvil tiene menú desplegable y la interfaz respeta `prefers-reduced-motion`.
