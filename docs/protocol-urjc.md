# Protocolo URJC «Poner la mesa» (Actividad 01)

Demostración técnica de un recorrido guiado. No es validación clínica ni produce puntuación global.

## Arquitectura
- Node es la única autoridad del recorrido (`server/protocol/`). El LLM nunca devuelve navegación.
- El paciente puede pedir repetición; no puede avanzar, retroceder ni terminar.
- Python (`services/conversation`) solo locuta (`/speak`) y propone una clasificación (`/classify`); Node valida el código contra el enum del nodo.
- Visión: manual desde el panel del terapeuta. **MQTT es solo transporte**: `server/protocol/mqtt.ts` (dependencia `mqtt`) se conecta si `MQTT_ENABLED=true` (`MQTT_URL`, `MQTT_TOPICS` explícitos), con reconexión acotada y una única instancia cerrada al apagar; solo cuenta mensajes y marca la hora de recepción, sin conservar ni interpretar el payload. `MQTT_PROCESS_EVENTS` se rechaza al arrancar con `true`. El estado saneado (`disabled|connecting|connected|error`) aparece en `/api/config`; un broker caído no bloquea nada. Los botones de simulación se mantienen.
- Clasificación: primero determinista (`classifier.ts`: números, días, negaciones, autocorrecciones, resultados verbales de pasos motores); el LLM solo es respaldo y su resultado se descarta si el paso, la visita, la época o la pausa cambiaron.
- Marcas condicionales (`guards.ts`): solo se marcan `observed` si la condición aplica; si no aplica → `not_observed`; si no es evaluable → `unknown`.
- Identidad STT: Python no conoce el paso; Node ata cada transcripción al paso vigente cuando empezó el habla (`patient.speech_started`). Limitación: un habla nueva en otro paso puede sobrescribir el sello de una transcripción tardía.
- Mientras se clasifica la respuesta, la ventana de silencio queda retenida; una locución interrumpida se retira de pendientes. Una clasificación fallida o ininteligible no reabre repeticiones automáticas: actúa la terapeuta.
- Tras cerrar la evaluación, el panel muestra el recorrido guardado en solo lectura (si la definición no coincide, solo una nota).

## Documento de la UAH (ADL_v2, definición 1.1.0)
- Fuente: `ADL_v2.xlsx` de la UAH. `scripts/extract-uah-adl.py` (solo biblioteca estándar) lo convierte en el anexo `config/protocols/sources/uah-adl-v2.json`, y `scripts/apply-uah-adl.mjs` lo incorpora a la definición; es idempotente y `--check` falla si la definición no está al día. Si se regenera con `build-urjc-definition.mjs`, hay que volver a aplicar el anexo.
- Aporta: el criterio de puntuación de cada marca (`criterion`, el texto rojo «marcar (-1)/(-0,5)»; cada marca resta su peso), el código UAH de cada paso (`code`), los pasos P1–P7 (`step`, `steps`), los nombres de fase, las reglas R1–R5, la población excluida y las dependencias entre pasos (`dependsOn`).
- Textos adoptados de la UAH: F0.2 (pregunta si ve el imán y anuncia la pregunta final), 3.2 («un plato hondo para cada persona»), 5.2 («desdoble… coloque una en cada sitio») y 7.1 (sin la vuelta de revisión). Así 3.2 y 5.2 ya no presuponen el resultado de 3.1 y 3.2.
- F0.2: las marcas dependen de la mirada. `b01` (no mira el imán) marca 3; `b07` (mira pero pregunta dónde está o no lo ve) marca 5 y 6 como «sin determinar» hasta que la visión o la terapeuta lo confirmen. Se mantiene `noAutoRepeat`, aunque el documento de la UAH repite la pregunta.
- Caminos que dependen de pasos anteriores: F2.2 no se pregunta si 1.3 nunca se presentó (por ejemplo, tras fallar 1.2 se salta a F2.1) y el informe lo indica; «Deja cubiertos sin guardar» en 1.3 termina el paso en el siguiente silencio y continúa en 2.1, sin repeticiones; «No encuentra los cubiertos» en 4.1 solo puntúa Memoria si 1.3 se completó.
- R3 (disartria siempre que la persona hable) no se marca automáticamente: el informe la pide revisar.

## Pendiente / simplificaciones
- Migración SQLite específica: hoy `protocolExecution` viaja en el JSON de la evaluación.
- No validado con voz, modelos ni clínicamente; el camino real de `UserStartedSpeakingFrame` no está probado en un pipeline real.
- Diferencias Word/PDF por revisar: 2.2 q3/q4 (marca con «no»), redacción F2.5, 5.2 desplegar/plegar.
- El camino `TTSSpeakFrame` del pipeline real no está probado.

## Ritmo, confirmaciones y problemas de comunicación

La **entrega y los tiempos son una adaptación técnica** y no figuran en el Word; el texto de las preguntas y sus
ramas no cambia. No hay validación clínica de estos tiempos.

- **Confirmación verbal.** En las 13 tareas físicas, una frase estricta («listo», «ya está», «he terminado»,
  «ya he puesto las sillas») resuelve la acción actual con origen `patient_reported` (no añade marcas ni
  equivale a visión). Dudas, preguntas o negaciones («no», «todavía», «casi», «¿ya está?») no la confirman; una
  petición de avanzar no concede autoridad. Una declaración del LLM se trata como poco clara. Se deduplica por
  `inputTurnId`.
- **Ritmo.** Repetición automática activa por defecto, como en el Word: si no hay respuesta tras el tiempo de
  la ficha (`window.responseMs`, 10 s) se repite la pregunta (1.ª y 2.ª repetición) y, tras la segunda, se
  aplica la rama «sigue sin responder» de la ficha. Las acciones físicas no tienen temporizador. Hay una pausa
  de 1,2 s entre preguntas, cancelable si la persona empieza a hablar. Con
  `PROTOCOL_AUTO_REPROMPT_ENABLED=false` no se repite nada: solo aviso a la terapeuta a los 30 s
  («Esperando respuesta») y atención a los 60 s («Espera prolongada»). Variables en `.env.example`.
- **Problemas de comunicación.** Casilla del terapeuta (`PATCH /api/evaluations/:id/interaction-settings`),
  desactivada por defecto. Al activarla se omiten las preguntas verbales no esenciales (quedan registradas como
  omitidas, nunca como respondidas), las instrucciones físicas no piden «dígame listo» y el audio pendiente se
  invalida. Desactivarla no restaura lo omitido. Con la sesión en pausa se aplica al reanudar.
- **Escucha adaptada al habla (sin validar con pacientes).** Para personas con disartria o afasia que sí responden,
  pero con habla lenta, muy rápida, mal articulada, con repeticiones de sonidos o sílabas, o con parafasias. Se activa
  con la dificultad «comunicación» de la ficha, sola cuando la voz lo indica (EMS, velocidad de articulación y
  repeticiones oídas o escritas, ver [speech-indicators.md](speech-indicators.md)) o con la
  casilla del terapeuta (`speechToleranceEnabled` en el mismo `PATCH`). Mientras está activa: toda pregunta usa la
  espera larga de fin de turno; las respuestas a preguntas abiertas se aceptan sin pasar por el juicio de coherencia
  del modelo; en las cerradas, una palabra que suena como una sola opción se toma por ella («tre» → 3, «lune» →
  lunes); y una respuesta que no se entiende se repite **una vez** con el acuse «No se preocupe, tómese su tiempo.
  Con una palabra basta.» seguido de la pregunta (variante de acuse, no de pregunta). La segunda vez no se repite:
  `patient.not_understood` deja la tarea en `needs_therapist` con la atención `speech_not_understood`. No cambia
  el texto de las preguntas, las ramas ni la puntuación. Queda en `interaction.speechTolerance` con su origen
  (`profile`, `detected`, `therapist`) y su historial, y el informe lo cita en sus limitaciones.
- **Turno lógico.** En modo protocolo, Python agrega los segmentos de VAD de un turno (espera de gracia
  `PROTOCOL_USER_TURN_GRACE_MS`, 2,5 s) y envía **una** transcripción a Node; el LLM libre no responde. Un
  turno que termina sin texto emite `patient.turn_empty` y se reanuda la espera sin inventar respuesta.
- **Identidad del turno y salida única.** Python genera un `inputTurnId` por turno lógico (los reinicios de VAD
  lo conservan) y lo envía en inicio de voz, transcripción y turno vacío; Node correlaciona por identidad, no por
  orden. Instrucciones, aclaraciones, acuses, narrador y acompañamiento salen por una sola cadena; una ayuda o
  clasificación antigua se descarta si cambia el turno, la tarea, la adaptación, la conexión o el estado.
  Clasificación y ayuda tienen presupuesto (`PROTOCOL_CLASSIFY_BUDGET_MS` 3000, `PROTOCOL_ASSIST_BUDGET_MS` 2000)
  con fallback local, y ese tiempo no cuenta como silencio. «Un momento» concede `PROTOCOL_TIME_GRANT_MS` (30 s)
  desde la entrega del acuse, sin repetición ni marca. La recuperación automática tras una interrupción se limita
  a 3 intentos por pregunta; después queda «recovery_exhausted» y se avisa a la terapeuta.
- **Validación de configuración (Python).** `VAD_STOP_SECS` (0,1–5 s) y `PROTOCOL_USER_TURN_GRACE_MS` (0–30000 ms,
  mismo rango que Node) deben ser numéricos y finitos; el servicio no arranca con un mensaje que nombra la variable.
- **Fin de turno según la pregunta (sin validar con pacientes).** Node marca cada pregunta con `quickTurn` cuando es
  cerrada y no exige recordar ni nombrar (dolor 0–5, sí/no). En ellas el silencio que cierra el habla baja a
  `VAD_STOP_SECS_SHORT` (0,9 s) y el margen a `PROTOCOL_USER_TURN_GRACE_SHORT_MS` (500 ms): unos 1,4 s en lugar de
  2,4 s antes de procesar la respuesta. Las preguntas abiertas, de memoria, de orientación por recuerdo y de nombrar
  conservan la espera larga, porque la pausa para buscar la palabra forma parte de lo que observan. El cambio de
  silencio solo se aplica con el VAD en reposo, nunca a mitad de una frase. Para desactivarlo, iguala los valores
  cortos a los generales.
- **Saltos del Word con apoyo.** La adaptación omite o reformula preguntas pero no altera los saltos explícitos
  (p. ej. 1.2 → F2.1); las tareas saltadas quedan registradas como `branch_jump`.
- **Narrador.** Antes de una pregunta tras una respuesta del paciente, un modelo puede aportar una frase
  de enlace (≤18 palabras, sin preguntas, sin URL ni JSON; endpoint privado `/bridge`). Solo recibe el texto
  literal de la siguiente pregunta, nunca contenido del paciente. Presupuesto `PROTOCOL_BRIDGE_TIMEOUT_MS`
  (1500 ms): si no llega a tiempo o no es válida se usa «Entiendo.»; las preguntas sensibles (bloque F2)
  usan «Gracias por contármelo.» sin modelo; no se añade si la respuesta del Word ya enlaza. No se aplica con
  «Problemas de comunicación» activo. El enlace es solo audio: no se persiste como transcripción.
- **Sin validar con voz real:** el flujo real de VAD/`UserStartedSpeakingFrame`, STT/TTS y el modelo del narrador.

## Ejecución en Mac (pipecat + visión manual)
```
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
export PROTOCOL_VISION_MODE=manual MQTT_ENABLED=false MQTT_PROCESS_EVENTS=false
npm run dev
```
Crear la evaluación con la escala «urjc-actividad01» y adaptador de voz `pipecat`.

## Cierre, resultado y acompañamiento

- **Cierre:** `complete`/`cancel` esperan (máx. 5 s) a una pausa automática en curso y son idempotentes: repetirlos devuelve la misma
  evaluación finalizada sin duplicar resultado ni auditoría. Un recorrido terminado queda «Pendiente de cierre» hasta «Finalizar y guardar evaluación».
- **Resultado:** `ProtocolResult` (`server/protocol/result.ts`) se genera sin modelo al cerrar y se congela. Contiene estados por tarea, omisiones por
  adaptación («No evaluable», nunca 0), dolor, evidencias y tareas no alcanzadas. No hay regla de puntuación: `scoring.status = not_configured`.
  Nunca copia frases libres del paciente. Las evaluaciones antiguas sin resultado muestran «Dato no disponible» (la reconstrucción queda pendiente).
- **Transcripción:** por defecto activada en instalaciones nuevas; migración única (`transcriptPolicy`) del valor inicial heredado, respetando cambios
  explícitos previos. Cada evaluación puede desmarcarla.
- **Turnos tardíos:** cada inicio de habla guarda su propio sello (cola FIFO); una transcripción tardía se juzga contra su paso, no contra el último.
- **Acompañamiento (`encouragement`):** frases breves de catálogo tras `PROTOCOL_ENCOURAGEMENT_DELAY_MS` de espera continua (máx.
  `PROTOCOL_ENCOURAGEMENT_MAX_PER_PROMPT` por pregunta, separadas `PROTOCOL_ENCOURAGEMENT_COOLDOWN_MS`). No se emiten con habla, locución, pausa, error
  o control en curso; no abren ventana de respuesta, no cuentan como repetición y ceden ante preguntas. Son ajustes técnicos, no límites clínicos.
- **Narrador:** el validador rechaza identidad, números, pistas, peticiones y valoraciones; el chat guarda el enlace realmente emitido.

## Resultados por visita
- Cada tarea tiene una fila principal y, si hubo varias visitas, un detalle «Visitas (n)» con todas ellas (estado, variante, motivo de omisión, origen de la evidencia y respuestas estructuradas).
- La fila principal usa «la más conclusiva, la más reciente en empate» (`selection.policy`); es un criterio de presentación, no clínico.
- Las respuestas se guardan en `ProtocolExecution.answers` (límite 2000), independientes del registro de eventos (límite 400).
- No se inventan puntuaciones: sin reglas configuradas, `score` es nulo.
- Las evaluaciones cerradas sin resumen se reconstruyen en lectura (sin persistir) solo si el hash de la definición coincide, y se marcan como reconstruidas.

## Cierre de implementación (sin validar)

- **Turnos**: un turno sustituido no recupera la palabra; los avisos de acompañamiento son por locución y solo se ejecutan sin turno abierto.
- **Proactividad**: frases del catálogo versionado `urjc-support-1` (`server/protocol/support-catalog.ts`), auditadas solo si se emitieron; nunca afirman que una ejecución física sea correcta.
- **Cierre**: estados pendiente / fallido / confirmado; el candidato se conserva al reintentar y una acción de cierre distinta durante uno pendiente responde 409.
- **Resultados**: se derivan de respuestas estructuradas por visita; sin tope de respuestas.
- **Mensajes**: tabla `messages` (migración transaccional con `PRAGMA user_version`=2); la ventana en memoria es de ~300 y el resto se pagina con `GET /api/evaluations/:id/messages?before=<id>`.
- **Siguiente con resultado**: `next` acepta `code`; el servidor registra el resultado y avanza en una sola operación idempotente, validada antes de aplicar.
- Todo lo anterior está pendiente de validación; no se han ejecutado pruebas.

## Identidad de instancia, STT, planificador y entrega (sin validar)

**Instancia de Python.** Cada proceso Python genera un `instanceId` al arrancar (`services/conversation/instance.py`), lo devuelve al crear la sesión y en `media.ready`, y lo envía en la cabecera `x-service-instance` de cada respuesta. Node fija la instancia que creó la sesión y la comprueba en cada llamada y conexión de medios. Si cambia:
- se invalida la continuidad (`continuityLost`); no se recrea la evaluación ni se aceptan respuestas como si fueran de la sesión original;
- es un estado distinto de un fallo recuperable de red y de un cierre confirmado; reanudar y reconectar devuelven 409;
- una instancia nueva **no confirma** retrospectivamente un cierre del proceso anterior: un cierre pendiente termina como *interrumpida sin confirmar* (`closure.cause = 'service_restarted'`), sin resultado confirmado y sin «Reintentar cierre».

El diseño exige **un único proceso Python** (el estado de sesión está en memoria) y actualizar **Node y Python de forma coordinada**: `instanceId` es obligatorio en la creación de sesión y en `media.ready`.

**Timeout técnico de la transcripción.** Python emite `patient.speech_stopped` (fin de actividad de voz) con la identidad del turno. Node espera `PROTOCOL_USER_TURN_GRACE_MS + PROTOCOL_STT_RESULT_TIMEOUT_MS` desde ese instante; no cronometra desde el inicio del habla y se recalcula si la persona retoma la palabra. Se cancela con resultado, turno vacío, cancelación, cambio de conexión, pausa o cierre. Al agotarse sólo se libera ese turno y se dice una recuperación neutra («Perdone, no le he oído bien.»), sin marcas ni repetición solicitada. Una transcripción tardía conserva la identidad del turno original.

**Planificador único de seguimiento** (`server/protocol/follow-up.ts`, ejecutado por `Sessions`). Reparto de responsabilidades:
- **Motor (reducer)**: conserva reglas, contadores y marcas del perfil Word. Ya no programa relojes: sus efectos `arm` expresan *necesidades* (repetición reglada `silence`, avisos `reminder`/`attention` al clínico) y `cancelTimers` las retira. `ProtocolController` sólo reenvía esos efectos.
- **Planificador** (función pura): con las necesidades del motor y los hechos de la sesión elige el seguimiento vigente (recuperación 4 > repetición reglada 3 > aviso 2 > acompañamiento 1), su identidad y su vencimiento. Gana el más próximo; a igualdad, la mayor prioridad. Una repetición reglada suprime el acompañamiento.
- **`Sessions`**: mantiene **una sola programación** (`encourage.timer`) y la replanifica en cada publicación (habla, audio, tarea, adaptación, pausa, estado técnico, cierre). Al vencer revalida: si el plan vigente ya no es el mismo id (turno, visita, tarea, adaptación, entrega pendiente, pausa, cierre) no hace nada; una programación sustituida no puede actuar tarde. Las necesidades del motor se consumen una vez y se entregan como `timer.elapsed`, que el motor vuelve a validar.
- **Tiempo concedido**: es un vencimiento explícito (`grant.until`), contado desde la entrega del acuse, para ese nodo/visita. Hasta entonces el planificador no emite nada (repetición, recuperación ni acompañamiento) y las necesidades del motor no pueden vencer antes. Hablar la persona o presentar una nueva pregunta lo termina.
- No hay seguimiento sobre habla, pausa de continuación, interpretación, audio pendiente o en reproducción.
- **Independientes (no son seguimientos al paciente)**: timeout de STT, de entrega de audio, presupuestos de clasificación/ayuda y red. Su resultado actualiza el estado y provoca replanificación vía la publicación.

`PROFILE_VERSION` no cambia en este paso (`urjc-interaction-adapted-5`): tiempos, contadores y marcas son los mismos; sólo cambia quién programa.

**Entrega de locuciones.** Cada locución tiene un único desenlace en un registro: `queued → accepted (Python) → playing → sent → delivered`, o `interrupted` / `failed` (causas `tts`, `connection`, `timeout`, `rejected`, `not_confirmed`). Sin inicio de reproducción o sin confirmación dentro de `PROTOCOL_DELIVERY_TIMEOUT_MS` (más la duración estimada) falla y se corta la salida. Una pregunta no entregada no abre ventana de respuesta; se reintenta hasta 2 veces y después queda «ayuda requerida» con Repetir/Siguiente utilizables. El texto del chat se conserva marcado como «Audio no entregado». Las confirmaciones tardías de locuciones resueltas o sustituidas se descartan.

**Límites conocidos:** la detección de inicio de reproducción depende de `playback.begin/end` de Python (sin validar con voz real).

## Dos intentos en preguntas numéricas (sin validar)

Política `urjc-dialogue-policy-1`, perfil `urjc-interaction-adapted-6`; `PROTOCOL_MAX_INVALID_ANSWERS` (1–5, por defecto 2). No forma parte del Word.

- Dolor (F0.1, 2.2.q7, F2.4): sólo enteros 0–5. El reductor lo exige aunque lo proponga el modelo o un llamador; nunca se trunca 6 a 5 ni se convierte lo desconocido en 0.
- Primer intento inválido: se queda en el mismo nodo y visita, sin ramas ni marcas, con una aclaración amable; la ventana se abre tras entregarla. Segundo: se resuelve sin valor (`valid=false`, `exhausted`) por la salida de silencio final, sin marcas, respetando `WAIT_PARENT` en 2.2.q7.
- Los intentos se guardan en `invalidAttempts` (por visita y nodo, con el turno original; un mismo turno no consume dos). Una medida válida posterior (6→4) deja el 6 como inválido aclarado. Repeticiones y peticiones de tiempo no consumen intento. La vista de resultados muestra «Sin respuesta válida · intentos agotados».
- Clasificador: «puede/puedes/podría repetir», infinitivo «repetir» y «¿era del cero al cinco?» son aclaraciones; los números dentro de una pregunta no cuentan como respuesta («¿Era del 0 al 5? Entonces, cuatro» → 4; «tres o cuatro» → ambiguo).
- Prompt del asistente: réplica breve, sin confirmar pistas ni corrección, sin preguntas sociales nuevas.
- **No implementado**: continuación preparada (responder una pregunta lateral y reanudar tras la entrega confirmada), acuse local «he anotado lunes», interpretación acto/candidato del modelo y contrato Python/Node ampliado. Validación pendiente.

## Saludos, turnos mixtos y relleno (sin validar)

Reglas `urjc-dialogue-rules-1` (`server/protocol/dialogue.ts`); no cambian el perfil Word ni `urjc-interaction-adapted-6`.

- **Acto social antes de las ramas genéricas.** «Hola Marta, ¿cómo estás?» (con o sin signos) se detecta por su significado, no por la puntuación. Sin respuesta en el turno, `patient.lateral` contesta con una cortesía local y repite sólo la pregunta pendiente (la reformulación propia del nodo, p. ej. «Dígame, por favor, ¿cómo se encuentra hoy?»). No ejecuta `other`/`any`, no guarda estado de ánimo, no consume intento, no abre ventana hasta entregar la réplica.
- **Respuesta + cortesía** («Estoy bien, ¿y tú?»): la respuesta se conserva como candidato; se entrega la réplica y, tras la entrega (o si no puede reproducirse, sin perder el candidato), se aplica una sola vez, revalidando turno, visita, tarea, adaptación y pausa. La continuación vive en memoria (`runtime.continuation`) con identidades, nunca con texto del paciente; tras un reinicio rige el mecanismo de interrupción existente.
- **Acuse local protegido**: «Hoy es lunes, creo, ¿no?» → «Gracias, he anotado lunes.» (hecho normalizado por Node, sin LLM, sin confirmar el día) y sustituye al «Vale.» de la rama.
- **Petición de pista** («¿es correcto?», «dime la respuesta»): réplica neutra, sin confirmar ni revelar.
- **Sin relleno.** El narrador devuelve `null` ante plazo, error o salida vacía; ya no existen «Entiendo.» ni «Gracias por contármelo.» fijos. Un enlace formado sólo por muletillas («Entiendo», «Vale», «De acuerdo»…) se omite aunque lo produzca el modelo. Si la propia respuesta de la rama ya enlaza, el reductor no pide narrador (`linked`, decidido al preparar la salida). Se auditan sólo códigos: `protocol.bridge.{used,useless,empty,timeout,error}`.
- **Dos intentos.** Un turno final interpretable que no es un número admisible en dolor emite `patient.invalid_answer` (`invalid_format` o `ambiguous`); fallos técnicos, repeticiones, tiempo y saludos no. El agotamiento se registra como `invalid_answers_exhausted` (no como silencio) y la fila de la tarea y el detalle de visita muestran «Sin respuesta válida · intentos agotados». «¿Un tres?» conserva el candidato: sólo se descarta la mención de la escala («del cero al cinco»).
- **Privacidad.** Nada nuevo guarda texto libre: continuación, intentos y auditoría usan códigos y valores normalizados.
- **No implementado**: contrato `wire.ts`/`schemas.py` con candidato + acto interpretado por el modelo; llamada al asistente para una respuesta válida con pregunta lateral genérica (sólo se cubren saludo/cortesía, pista y día tentativo); política de intentos en nodos no numéricos distintos del dolor; que un `storeTranscript` desactivado excluya del chat la cortesía local (se rige por el recorte existente).

## Cierre del diálogo: entrega, contrato y continuación (sin validar)

Sucesores para evaluaciones nuevas: política `urjc-dialogue-policy-2`, perfil `urjc-interaction-adapted-7`, reglas `urjc-dialogue-rules-2`. Los checkpoints y resultados antiguos conservan su versión; el perfil Word no hereda nada de esto. Sustituye a los «No implementado» de las dos secciones anteriores salvo lo indicado al final.

- **Resultado real de cada locución de apoyo.** `delivered | failed | interrupted | dropped` (con causa técnica y si otro tenía la palabra). Se notifica una sola vez; un callback tardío no se repite. Sólo `delivered` aplica la continuación, consume el catálogo contextual o concede el tiempo adicional. `failed`/`interrupted` conservan el candidato y recurren a la recuperación acotada existente (`recoverIfOrphaned`, con `attention: recovery_exhausted` al agotarse); `dropped` invalida o replanifica según el contexto. No hay segunda cola de audio: `clearDeliveries` avisa de `dropped` a lo que esperaba.
- **Continuación en el checkpoint.** `ProtocolExecution.continuation` (versión 1): ids de turno, ejecución/visita/nodo, épocas, candidato normalizado (código/número/hechos), acción y estado (`pending|delivered|applied|failed|interrupted|dropped|superseded`). Nunca contiene texto ni funciones. `patient.answer` con `continuationId` sólo se acepta si está `delivered` en la misma visita y nodo, y la marca `applied` una vez; una respuesta explícita nueva sustituye a la retenida. Tras un reinicio rige la interrupción existente: el candidato queda distinguible, no se confirma su rama ni se inventa entrega.
- **Contrato Node/Python ampliado** (`wire.ts`, `adapter.ts`, `pipecat.ts`, `schemas.py`, `protocol_classifier.py`, `protocol_assist.py`): `status` (`ok | unresolved | technical_error`), `candidate` (`none | valid | invalid_format`) y `act`. El modelo sólo propone; Node valida alternativas y no recibe navegación ni puntuaciones. JSON malformado, esquema o proveedor fallidos = `technical_error`: recuperación técnica, **sin intento consumido**. `unresolved` no se atribuye a ninguna rama por defecto: aclaración acotada.
- **Intento inválido sólo si está determinado**: varios números o uno retractado (local), o `candidate: invalid_format` del modelo. Ya no basta con «unclear y texto largo». Sólo se aplica en dolor, que es donde hay restricción real de formato; ninguna respuesta incorrecta de orientación o memoria pasa a inválida.
- **Pregunta lateral genérica.** Sola: respuesta breve y se reanuda sin consumir intento. Con respuesta válida: el candidato se retiene, se responde sólo al aparte (`aside`, sin preguntas ni confirmaciones) y se aplica una vez tras la entrega. Si el modelo no responde en el presupuesto, réplica corta veraz sin datos inventados. Con apoyo de comunicación no se habla.
- **Reglas locales.** «Lunes, ¿es correcto?» → se anota lunes («Gracias, he anotado lunes.») sin revelar el día; igual con «Tres, ¿es correcto?» en dolor. Identidad: «¿cómo te llamas?», «¿quién eres?», «¿eres Marta?» se responden con el nombre configurado (`assistantName`), sin LLM. «Hola Marta, ¿cómo estás? Gracias» deja `rest` vacío (los agradecimientos residuales se descartan), no activa `other`/`any` ni avanza.
- **Narrador.** Con una respuesta o acuse ya entregado (continuación) el reductor marca `linked` y no pide narrador ni «Vale». `narrate` liquida una sola vez: un resultado tardío tras el timeout se ignora y no se audita como `used`.
- **Privacidad.** Ninguna ruta nueva persiste texto libre: la continuación, los intentos y la auditoría usan códigos y valores normalizados; `Store.saveEvaluation` sigue excluyendo mensajes si `storeTranscript` es falso.
- **No implementado**: política de intentos en nodos no numéricos (no hay restricción de formato real que la justifique); reconciliación automática de un candidato `pending` tras reinicio (se muestra como interrumpido y decide la terapeuta). Los tests existentes de `tests/urjc.test.ts` y `services/conversation/tests/test_protocol.py` pueden requerir ajuste por el contrato nuevo. **Validación pendiente:** compilación, tests, voz real, navegador, migración sobre copia de base real y MQTT.

## Cinco correcciones tras `02d0bac` (sin validar)

- **Camino rápido seguro.** «Lunes» o «tres» siguen resolviéndose en local sin modelo. Si el turno parece contener otro acto (palabras interrogativas o signos; no cuentan la pregunta sobre la escala ni «¿no?»), el candidato local se **retiene con sus hechos normalizados** y se interpreta el acto: pregunta lateral → `answerWithAside` y continuación tras la entrega; sin respuesta principal → se contesta y se retoma la pregunta pendiente. Si la interpretación falla o es incierta, el candidato válido no se descarta: réplica breve y veraz sin modelo. `other`/`any` ya no prueban una respuesta cuando el turno pregunta algo.
- **Validación previa del dolor.** `candidateFormat` (entero 0–5) se comprueba en Node antes de elegir un acuse o preparar una continuación, también con la salida del modelo y en `answerWithAside`. «Seis, ¿es correcto?» entra en la política de intento inválido sin «he anotado 6»; el reductor sigue siendo la defensa final. La corrección clínica no se evalúa: «lunes» es evaluable aunque el día real sea otro.
- **Prompt del clasificador.** Un turno con dos actos claros es respuesta válida + acto (`needsReview: false`); `unclear` queda para incertidumbre real. Ejemplos incluidos: respuesta sola, pregunta sola, respuesta + pregunta, ambigua, formato inválido, petición de tiempo. `technical_error` no cambia.
- **Reintento de la réplica con candidato.** `runtime.heldReply` mantiene la réplica y el candidato mientras haya continuación abierta: no se arrancan silencio ni repetición de la respuesta original (el planificador la cuenta como interpretación en curso) y `resumeWaiting`/`recoverIfOrphaned` resuelven la réplica en vez de re-preguntar. Un fallo reintenta con la misma identidad (máx. 3 intentos, espaciados por `assistBudgetMs`); si la persona habla se le cede la palabra sin perder el candidato (el cambio de turno de la persona no invalida; sí lo hacen pausa, visita, tarea, adaptación o control del clínico). Agotado: `continuation.settled` con `final` → `recovery_exhausted`/`needs_therapist`, candidato conservado, nada avanza. Una entrega válida aplica la respuesta una sola vez con `continuationId`.
- **Cifras en una pregunta.** Varias cifras sólo son «ambiguo» (intento) si nada sugiere una pregunta; «¿entre tres y cuatro?» se interpreta como aclaración sin consumir intento. Sin interpretación posible, recuperación acotada y no un error atribuido a la persona.
- **No implementado**: detección de otros actos por palabras es una heurística léxica (puede pedir una interpretación de más, nunca aplica de menos); tras reiniciar Node no se reconcilia el candidato. Validación pendiente: compilación, tests, voz real, navegador, migración sobre copia de base real y MQTT.

## Dos bloqueos tras `3673ed2` (sin validar)

- **Liquidación de entregas cortadas.** `cutPlayback` ya no deja entregas de apoyo en `interrupted` sin avisar: cada espera recibe su desenlace único (`interrupted`) en un microtask, cuando quien cortó ya invalidó su contexto y fuera del recorrido del registro. `held.go()` comprueba el contexto antes del retorno por locución en curso (un cambio real de nodo, visita, tarea, adaptación o pausa liquida la réplica como `dropped` aunque su callback no llegue) y el callback tardío también lo revalida. `heldOpen` y la interpretación en curso exigen contexto válido, de modo que una réplica del nodo anterior no cuenta como interpretación del nuevo. `dispose` suelta la réplica antes de notificar y `end()` no replanifica si ya fue liberada: no se rearman reintentos. El reintento espera además a transcripciones o interpretaciones en curso (`sttWait`, `classifying`, que no incluyen a la propia réplica). Tres intentos y espera entre ellos, sin cambios.
- **Acto local reconocido + otra pregunta.** `residualAct` quita los tramos que una regla local ya resuelve (saludo, «¿es correcto?») y comprueba si queda una pregunta. Con residuo se conserva el candidato con sus `facts` y se usa `answerWithAside` con sólo el residuo (en memoria, sin persistirlo), una única salida y una sola aplicación tras la entrega. «Lunes, creo, ¿no?» sigue siendo local. Si el modelo no ve acto pero hay residuo, se atiende igualmente con la respuesta veraz de reserva.
- **No implementado**: el residuo es heurístico (una pregunta sin palabras interrogativas tras «¿es correcto?» puede perderse); el saludo local no se antepone a la réplica del inciso. Validación pendiente: compilación, tests, voz, navegador, migración sobre copia de base real y MQTT.

- **Ajuste tras `19346ff`.** El día tentativo ya no excluye el turno del análisis de residuo: «Lunes, creo. ¿Quién verá mis resultados?» conserva lunes y atiende el inciso. Las coletillas de confirmación («¿no?», «¿puede ser?», «¿le parece?») no cuentan como pregunta por sí solas, de modo que «Lunes, creo, ¿no?» y «Lunes, ¿puede ser?» siguen en local. Validación pendiente como arriba.

## Turnos mixtos con «¿y tú?» (sin validar)

- **Causa (lectura del código; sin reproducción con voz).** `WELLBEING` incluía «y tú / y usted», así que `socialAct` trataba cualquier «¿y tú?» como cortesía de bienestar sin mirar la pregunta vigente: «No, ¿y tú?» ante el imán recibía «Gracias por preguntar…». La recuperación «no le he oído bien» sólo aparece por timeout de STT o por fallo de asistencia con apoyo de comunicación; en el segundo caso era engañosa. El motivo exacto de la ausencia de réplica en «Bien, ¿y tú?» no se puede afirmar sin trazas con voz real (hipótesis: corte de audio y continuación).
- **Cambio.** «¿Y tú?» es elíptico: sólo es cortesía de bienestar si la pregunta vigente pregunta cómo se encuentra la persona (`asksWellbeing`); en ese caso sigue resolviéndose en local. En otros nodos se separa la respuesta principal («No», «Sí») como candidato con `lateral: 'elliptical'` y el inciso se atiende con `answerWithAside`, que recibe la pregunta vigente y el turno (en memoria) y un prompt que prohíbe afirmar que se ve o se comprueba algo. Tras la entrega se aplica la rama una vez con `continuationId`; `quiet` sólo suprime acuses de tres palabras o menos, de modo que la réplica obligatoria de F0.2.b02 se conserva. Repetición, tiempo, retirada y control mantienen su prioridad.
- **Recuperación honesta.** Un fallo de interpretación con apoyo de comunicación usa la frase neutra `technical_neutral` («Disculpe, un momento, por favor.»); «no le he oído bien» queda para una transcripción realmente ausente.
- **No implementado / sin validar.** No se ha revisado de nuevo el cierre de la ventana por interrupción antes del STT ni se añadió instrumentación nueva más allá de la existente; el fallback sin modelo del inciso sigue siendo genérico. Pendiente: compilación, tests, voz real, navegador, migración sobre copia de base real y MQTT.

## Cierre de los casos «¿y tú?»: cortes y candidato (sin validar)

- **Cortes en bloque.** `cutPlayback` cerraba en el registro las locuciones de protocolo sin avisar al motor, y un `onInterrupted` tardío ya era duplicado. Ahora, tras el corte y fuera del recorrido, cada locución de protocolo aún pendiente en el motor recibe una sola `presentation.interrupted` (si el llamador ya la limpió, el motor la ignora como desconocida). La cola de salida no arranca una locución cuya entrega ya no está en `queued`. Auditoría: `protocol.delivery_cut_reconciled`.
- **Candidato protegido durante las esperas.** Las esperas de clasificación y de asistencia con candidato usan la guarda no estricta: que la persona vuelva a hablar no lo descarta; sí lo hacen visita, tarea, adaptación, pausa o control. Un turno nuevo con candidato pendiente lo resuelve explícitamente: respuesta nueva → sustituye (`protocol.held.replaced`); repetición, tiempo, retirada o control → se cierra (`new_intervention`); un inciso sin respuesta → se conserva el candidato de la continuación y se atiende primero el inciso (`carried`), con una única continuación vigente.
- **Elipsis local.** Si la pregunta vigente trata de ver o fijarse en algo y no hay visión confiable, la réplica es local y veraz («Yo no puedo comprobarlo desde aquí.») sin depender del modelo; la rama F0.2.b02 se aplica una vez tras la entrega. Una clasificación auxiliar de cortesía ya no vuelve a la fórmula de saludo cuando el candidato es elíptico (`protocol.elliptical.local_reply`).
- **Límites.** `asksWellbeing` y el detector de percepción son léxicos y consultan el texto base del nodo, no variantes adaptadas ni metadatos de intención (no existen en el modelo). Causas de la conversación real sin demostrar. No se han preparado casos de prueba. Pendiente: compilación, tests, voz real, navegador, migración sobre copia de base real y MQTT.

## Modo conversacional vs. modo estricto (`strictMode`)

- **Configuración en el JSON del protocolo.** `config/protocols/urjc-actividad01.v1.json` incorpora el campo booleano `strictMode` en la raíz (por defecto `true` si se omite en definiciones antiguas; configurado a `false` en `urjc-actividad01.v1.json`) y admite sobrescritura opcional `strictMode` en cada nodo de `nodes[]`.
- **`strictMode: true` (modo estricto).** El asistente se ciñe pregunta tras pregunta al guion del protocolo: no genera respuestas conversacionales abiertas por LLM (`assistProtocolTurn`) ni frases de enlace (`bridgeProtocolTransition`), y ante intervenciones que no son respuesta repite la pregunta literal.
- **`strictMode: false` (modo conversacional).** Node sigue siendo la única autoridad del recorrido, marcas y validaciones, pero el asistente puede seguir de forma natural la conversación antes de retomar la pregunta pendiente:
  - Ante preguntas, dudas o comentarios del usuario (p. ej., «¿para qué quieres saber esto?» o «es que ayer me dolía la espalda», nuevo acto `comment` del clasificador), responde con naturalidad y cercanía usando el contexto de la actividad y los últimos turnos recientes (`history` en memoria), y vuelve a plantear la pregunta pendiente sin marcar error, sin consumir intento inválido ni registrar repetición R5. Si el modelo olvida formular la pregunta pendiente, Node añade la repregunta corta del nodo.
  - Ante una respuesta válida acompañada de una pregunta o comentario personal, atiende primero el inciso con naturalidad y aplica la respuesta una sola vez tras entregar la réplica.
  - En las transiciones entre preguntas sin réplica fija del Word, el narrador (`/bridge`) puede generar una frase breve contextual y empática manteniendo neutralidad clínica (sin validar respuestas de memoria).
  - Salvaguardas preservadas: nunca diagnostica, puntúa, confirma aciertos ni revela respuestas de memoria (incluido el propio nombre en el nodo `6.3`), respeta «Problemas de comunicación» y mantiene prioridad de retirada y control del terapeuta.


## Versiones seleccionables

El selector de pruebas ofrece las dos versiones del protocolo y preselecciona la más reciente:

| Escala | Definición | Origen |
| --- | --- | --- |
| `urjc-actividad01` | `config/protocols/urjc-actividad01.v1.json` (1.1.0) | Word v15 + ADL_v2 de la UAH |
| `urjc-actividad01-v1` | `config/protocols/versions/urjc-actividad01.1.0.0.json` (1.0.0) | Word v15 de la URJC |

Una versión archivada se referencia como `protocolo@x.y.z` y su fichero no se edita: es copia exacta de lo publicado, para que las sesiones registradas con ella sigan verificándose. Al consultar una sesión, la aplicación carga la definición de la versión con la que se hizo (`loadDefinitionFor`), así que las evaluaciones interrumpidas en 1.0.0 vuelven a mostrarse. Para archivar una versión nueva antes de cambiar la definición: copia la definición y la capa de interacción a `config/protocols/versions/<id>.<versión>.json` y `<id>.<versión>.interaction.json`, y añade una escala en `config/scales/` con `"protocol": "<id>@<versión>"`.
