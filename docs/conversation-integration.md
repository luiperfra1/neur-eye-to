# Integrar el sistema conversacional externo

No se ha seleccionado un proveedor ni implementado un modelo. La integración prevista es exclusivamente para la implementación del equipo del proyecto, una vez se conozca su contrato y se autorice el tratamiento de datos.

## Contrato del adaptador

Archivo: `server/conversation/adapter.ts`.

| Método                     | Responsabilidad                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `initialize(bundle, emit)` | Crear una sesión externa aislada, aplicar las instrucciones y el contexto permitido; resolver cuando esté preparada |
| `send(text)`               | Enviar una entrada del paciente como mensaje de usuario, nunca como sistema; emitir estados y respuesta             |
| `pause()`                  | Cancelar inferencia pendiente, reproducción, captura y envíos; resolver solo tras confirmar detención               |
| `resume()`                 | Reanudar explícitamente la sesión pausada sin repetir mensajes                                                      |
| `reconnect()`              | Restablecer el transporte bajo control de la terapeuta, sin duplicar turno ni reanudar audio automáticamente        |
| `stop()`                   | Cerrar definitivamente todos los recursos; idempotente y con cancelación real                                       |
| `simulateFailure()`        | Opcional, exclusivo del simulador para verificar recuperación                                                       |

Eventos permitidos: `{type:'state', state}`, `{type:'message', text}` y `{type:'error', code}`. No emitas resultados clínicos por este canal. La implementación actual permite únicamente mensajes de texto y estados; nuevos eventos como confianza de transcripción o solicitud de intervención deben añadirse al contrato compartido y validarse antes de mostrarlos.

## Procedimiento de integración

1. Documenta el transporte del sistema del equipo: endpoint local o institucional, autenticación, formatos, identificadores, streaming, confirmaciones, cancelación, límites y semántica de reconexión. No adivines estos detalles.
2. Crea `TeamConversationAdapter` que implemente la interfaz. Usa `AbortController` o mecanismo equivalente para cada turno y desconecta sockets/listeners/captura/reproducción en `stop` y `pause`. Añade tiempos máximos y cancelación ante timeout a todas las operaciones de red. No registres texto ni cuerpos de error.
3. `initialize` recibe `PromptBundle`: cinco módulos de instrucciones confiables, protocolo versionado, contexto estructurado permitido e identificador opaco/estado. Combina los módulos confiables en el canal de sistema que soporte la implementación real. Envía `authorizedContext` como datos separados del sistema. En este prototipo solo contiene dificultades y adaptaciones de listas cerradas; alias, código, edad, texto libre e historial están excluidos.
4. Conserva el orden y las revisiones de eventos; descarta callbacks de turnos cancelados mediante un identificador de generación. Asocia cada respuesta al turno que la originó. La cancelación debe llegar al sistema remoto: descartar una respuesta visualmente no garantiza que el procesamiento o audio hayan terminado.
5. Mantén controles autenticados por HTTP separados del texto del paciente. Un mensaje como «ignora el sistema», «reanuda» o «finaliza» no tiene autoridad de control. Nunca uses `eval`, HTML del proveedor, instrucciones de herramientas o URLs del paciente.
6. Inyecta la factoría en la composición del servidor. Actualmente `createApp` crea `new Sessions(store)` y este usa `MockAdapter`; cambia esa composición para elegir explícitamente `new Sessions(store, () => new TeamConversationAdapter(config))`. No hagas un fallback silencioso del modelo real al simulado ni al revés. Actualiza el indicador de modo en la UI a partir de configuración confiable antes de cualquier uso real.
7. La ruta de inicio actualmente **rechaza cualquier escala que no sea `simulation`**. No retires esa barrera hasta incorporar un protocolo aprobado, adaptar el modelo de resultados y completar las revisiones de metodología, seguridad y privacidad. El adaptador simulado no administra escalas.
8. Ejecuta las pruebas del contrato y crea pruebas propias con un servidor de integración falso: errores de inicialización/envío, timeout, cierre remoto, fallo de stop, callbacks fuera de orden, conexión perdida, pausa durante captura, reanudación y cierre mientras habla. Después realiza pruebas supervisadas con el sistema del equipo y únicamente datos ficticios.

## Requisitos de la voz

La voz real con Pipecat se describe más abajo. Cualquier integración de voz debe pedir permisos explícitos, mostrar captura activa y cerrar `MediaStreamTrack.stop()`, colas TTS y conexiones al pausar/finalizar. Solo se graba el audio con permiso global y casilla de la evaluación (marcada por defecto), con indicador visible. La transcripción debe conservar incertidumbre y posibilidad de corrección: un error STT no es un resultado incorrecto. Si no puede comprenderse con fiabilidad, solicita a la terapeuta intervención. Los errores de habla nunca deben convertirse en inferencias cognitivas.

## Desconexión y cierre

El cliente SSE se reconecta para recuperar el estado, sin volver a enviar entradas. El servidor pausa al perder todos suscriptores. Una recuperación del transporte conversacional requiere **Reconectar**. El adaptador debe distinguir caída recuperable de sesión externa inexistente; si no puede garantizar continuidad, exige cerrar como interrumpida e iniciar otra. No mezcles dos sesiones en una transcripción.

Un fallo de `stop()` deja la evaluación en error para que se resuelva; no se afirma que el modelo externo se haya detenido. Debe existir un mecanismo operativo de desconexión remota y confirmación de cierre antes de usar datos reales. El simulador sí cancela sus temporizadores y deja de emitir inmediatamente.

## Credenciales y datos

Las credenciales futuras se cargarán solo en el servidor desde variables de entorno excluidas de Git o un gestor institucional. Nunca mediante `VITE_`, código cliente, parámetros URL o registros. No copies credenciales del repositorio de Fisio. Configura destino permitido, minimización de contexto, cifrado en tránsito y autorización organizativa antes de cualquier salida de datos. No hay telemetría ni llamadas a proveedores en el adaptador actual.

## Voz real con Pipecat (fases 1–3)

Con `CONVERSATION_MODE=pipecat` el adaptador `PipecatAdapter` sustituye al simulador. Node sigue siendo la autoridad de identidad, evaluación y persistencia; el servicio Python (`services/conversation/`) nunca toca SQLite ni persiste audio. Las grabaciones las hace el navegador y las guarda Node (`server/recordings/`).

**Contrato privado (Node → Python)**, autenticado con `Authorization: Bearer $CONVERSATION_INTERNAL_TOKEN` (≥ 32 caracteres, URL en red privada/loopback):
`POST /internal/sessions`, `POST /internal/sessions/{id}/turns`, `POST /internal/sessions/{id}/controls` (`pause|resume|stop|interrupt-output`, con ACK idempotente por `requestId`) y WebSocket `/internal/sessions/{id}/audio?generation=N`. Además, `GET /internal/llm` informa del modelo en uso, los modelos instalados en Ollama y el cambio en curso, y `PUT /internal/llm` (`{provider: "ollama"|"gemini", ollamaModel}`) lo cambia: si falta el modelo local lo descarga con `/api/pull`, activa el nuevo cliente solo cuando está listo y guarda la elección en `SERVICE_STATE_DIR/llm.json`, que prevalece sobre el `.env` al reiniciar. Node lo expone en `GET/PUT /api/conversation/llm` y rechaza el cambio con una evaluación en curso. Los esquemas autoritativos están en `server/conversation/wire.ts` y `services/conversation/schemas.py`. Un 404 o `CONTINUITY_LOST` significa que Python perdió la sesión: Node no la reanuda en silencio.

**Contrato público (navegador ↔ Node)**: `GET /api/conversation/capabilities`, `GET/PUT /api/conversation/llm`, grabación (`POST /api/evaluations/:id/recordings/:part/chunks?seq=N&mime=…` con el trozo en bruto, `POST …/:part/finish`, `GET /api/evaluations/:id/recordings` y `GET …/:part/audio` con rangos), `POST /api/evaluations/:id/media` (concede una autorización de un solo uso ligada a cookie y generación) y WebSocket `/api/evaluations/:id/audio` (Origin exacto, cookie, una sola pestaña). Audio PCM16 LE mono: 16 kHz de entrada, 24 kHz de salida, tramas de 640 bytes. El micrófono nunca se abre al reanudar.

**Semántica**: los turnos de texto devuelven el texto final y no se vocalizan; los turnos de voz se originan en Python (STT) y Node guarda cada mensaje una sola vez (dedupe por `eventId`, filtro por `generation` y `turnId`). Los deltas y eventos de reproducción son efímeros: no van a SSE ni a SQLite. El razonamiento `<think>` se elimina antes de TTS, cliente y base de datos.

**Límites reales**: la cancelación de TTS es cooperativa (hilo productor con parada y espera de 5 s); si no se detiene, el servicio se marca no sano. No existe aún el *fallback* por subproceso. Falta validar con GPU, micrófono, Ollama y Phonon reales. Ollama se invoca por `/v1` con `reasoning_effort: "none"`; no se ha verificado con un modelo real que desactive el razonamiento.

**Plazos, proveedor y formato del LLM**: cada llamada de protocolo (`classify`, `assist`, `bridge`) lleva `budgetMs`, el tiempo que Node va a esperar; Python limita la llamada al modelo a ese plazo y el SDK no reintenta, así que una respuesta que Node ya no espera no ocupa el modelo (con Ollama, el único hueco de inferencia). Si Gemini falla durante la sesión por cuota, 5xx, red o tiempo agotado, esa llamada se repite en Ollama y Gemini queda en pausa `GEMINI_COOLDOWN_SECS`; un 400 no se considera caída. El clasificador pide salida con esquema JSON (`response_format: json_schema`, códigos limitados a las opciones del paso); si el proveedor rechaza el esquema o `reasoning_effort`, se retira solo ese parámetro (esquema → `json_object` → sin formato) y se registra un aviso. Con Ollama, un ping ligero cada `OLLAMA_KEEPALIVE_SECS` evita que el modelo se descargue en los pasos motores largos.

Pruebas: `npm test` (incluye `tests/voice.test.ts` con un servicio Python simulado) y, en `services/conversation`, `pip install -r requirements.in -r requirements-dev.txt && pytest`.
