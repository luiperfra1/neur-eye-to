# NEUR-EYE TOS · Manual de Uso, Funcionalidades e Integración

**Documento técnico-funcional para los equipos de Visión (UAH) y Validación Clínica (URJC)**  
**Proyecto:** NeurEYE · Actividad 01 «Poner la mesa para cuatro personas» (Protocolo URJC v15)  
**Responsable de la aplicación:** Equipo de Ingeniería (ENG-US) · **Versión del documento:** 1.1

---

> ### Cómo leer este documento
> - **Equipo clínico (URJC):** secciones **1**, **2**, **3** (itinerarios de la prueba) y **5**.
> - **Equipo de visión (UAH):** secciones **1**, **3**, **4** (contrato y gestión operativa MQTT) y **5**.

---

## 1. Visión general y funcionalidades de la aplicación

**NEUR-EYE TOS** es una aplicación web de apoyo a la terapia ocupacional que dirige mediante un asistente conversacional por voz (**Marta**) la actividad de la vida diaria *«Poner la mesa para cuatro personas»* bajo supervisión continua de la terapeuta.

### Alcance y principios de seguridad

- **Prototipo de investigación** pendiente de validación clínica: debe utilizarse con datos seudonimizados/ficticios y **no emite puntuaciones ni diagnósticos clínicos automáticos**.
- **Supervisión humana obligatoria:** la terapeuta puede pausar, repetir, silenciar el micrófono, avanzar o registrar manualmente cualquier actividad física en cualquier momento.
- **Una sola evaluación activa por sala:** evita mezclar señales de audio o visión entre sesiones.
- **Privacidad del audio:** el micrófono solo se activa al pulsar *«Activar voz»*, el audio se procesa en tiempo real y solo se graba si la evaluación lo autoriza (casilla «Grabar el audio de esta evaluación», marcada por defecto; indicador rojo «Grabando audio» durante la sesión). La grabación se escucha en la pestaña «Conversación» de la evaluación y se borra con ella. El sistema aprende la voz del paciente en sus primeras respuestas (indicador «Voz del paciente: aprendiendo / aprendida» junto a los controles de voz, con el botón «Aprender de nuevo» por si aprendió otra voz); lo que diga otra persona en la sala se marca en la transcripción como «Otra voz», no cuenta en las medidas del habla y, en la grabación, se puede escuchar o descargar por separado la voz del paciente, la del asistente y el resto. La huella de voz solo existe en la memoria del servicio durante la sesión. Las transcripciones de texto solo se guardan si la terapeuta activa expresamente la conservación.

### Arquitectura del sistema

```mermaid
flowchart LR
    T["Terapeuta / Paciente (Navegador Web)"] <-->|"HTTPS · SSE · Audio PCM"| N["Servidor NEUR-EYE TOS (Node.js · Motor Protocolo)"]
    N <-->|"API privada + Audio"| V["Servicio de Voz (STT Whisper · LLM · TTS Phonon)"]
    N <-->|"MQTT TLS (HiveMQ Cloud)"| M["Broker MQTT"]
    M <-->|"neureye/assistant/* y neureye/vision/+"| U["Subsistema de Visión (ENG-UAH)"]
```

### Mapa rápido de funcionalidades

| Módulo | Qué ofrece |
| :--- | :--- |
| **Inicio** | Resumen de actividad real registrada (pacientes, evaluaciones, estado) y acceso directo a la sesión abierta si existe. |
| **Pacientes** | Alta, edición, búsqueda, filtros y archivo de fichas seudonimizadas (código, alias, dificultades y adaptaciones). |
| **Evaluación guiada (URJC v15)** | Ejecución paso a paso de todas las fases (`F0` a `F3`), con doble tarea, control de dolor, memoria prospectiva (imán de la nevera) y rescates automáticos ante silencio o inactividad. |
| **Voz en tiempo real** | Reconocimiento de voz (Whisper), diálogo natural o estricto (Gemini / Ollama) y síntesis en español (Phonon) con ritmo ajustable en directo. |
| **Modo «Hombre de paja»** | Selector manual compacto para que la terapeuta marque el resultado de cada tarea física cuando Visión no esté conectada o necesite supervisión, publicando el resultado por MQTT. |
| **Integración MQTT** | Sincronización bidireccional en tiempo real con el subsistema de visión (ENG-UAH) y publicación de estado/resultados para el resto de módulos del ecosistema. |
| **Historial y exportación** | Consulta completa de sesiones cerradas, registro de observaciones clínicas de la terapeuta y exportación en **JSON** y **CSV**. |
| **Configuración** | Política de conservación de transcripciones (1 a 365 días), estado en directo de voz y MQTT, protocolos cargados y registro de auditoría sin contenido conversacional. |

---

## 2. Manual de uso clínico (Equipo URJC)

Esta sección describe el flujo habitual de una sesión con paciente desde el navegador (ordenador o tablet).

### 2.1 Preparación e inicio de una evaluación

1. **Acceso:** abre la URL del entorno (`https://deepknowledge.lsi.us.es/ocupacional/`) e inicia sesión con tu cuenta de terapeuta.
2. **Revisar configuración (opcional, solo la primera vez):**
   - En **Configuración**, decide si activas **«Permitir conservar transcripciones»** y el plazo de conservación (1–365 días).
   - En el panel derecho comprueba que **Modo conversacional** indica `pipecat (voz y texto)` y, si la sala usa cámaras, que **Transporte MQTT** aparece como `Conectado`.
3. **Seleccionar o crear paciente:** entra en **Pacientes → Nuevo paciente** (o elige uno existente) con código seudónimo, alias y, opcionalmente, dificultades y adaptaciones.
4. **Iniciar la prueba:** en la ficha del paciente pulsa **«Iniciar prueba»**, elige **Actividad 01 · Poner la mesa (URJC)**, decide si conservar la transcripción de esa sesión y confirma.

### 2.2 Controles durante la sesión

#### A. Control de voz y audio

- **Activar voz / Detener voz:** el micrófono empieza apagado por seguridad. Pulsa **«Activar voz»** cuando la persona esté lista y acepta el permiso del navegador. «Detener voz» apaga el audio sin pausar la evaluación.
- **Silenciar micro / Activar micro:** apaga únicamente la entrada de micrófono manteniendo activa la voz del asistente (útil si hablas con el paciente o hay ruido puntual). Mientras está silenciado puedes enviar respuestas por texto.
- **Indicador de entrada:** muestra en directo `Sin señal`, `Ruido ambiente` o `Voz detectada`.
- **Ritmo de voz (`Normal` · `Pausada` · `Muy pausada`):** ajusta al instante la velocidad de locución de Marta sin reiniciar la sesión.
- **Supresión de ruido del navegador:** activada por defecto; **desactívala** en salas tranquilas si la persona tiene voz suave o disartria.
- **No interrupción de locuciones:** las instrucciones no se cortan a mitad de frase por ruidos de platos, sillas o comentarios de fondo. Si la persona responde mientras Marta habla, su respuesta se procesa al terminar la locución.
- **Entrada escrita de respaldo:** en la parte inferior del chat siempre puedes escribir una respuesta en nombre del paciente si hay incidencias con el audio.

#### B. Panel del protocolo guiado y modo «Hombre de paja»

Muestra la fase actual, el estado (*Presentando instrucción*, *Esperando respuesta*, *Acción y preguntas en curso*...) y el texto exacto de la instrucción.

- **Evaluación manual de actividad física (Hombre de paja):** en cada paso motor aparece un bloque compacto justo debajo de la instrucción con opciones clínicas específicas de esa tarea (p. ej. en platos hondos: *correcto*, *orden/posición incorrecta o incompletos*, *pone platos llanos en vez de hondos*, *no consigue colocarlos*).
  - **Registro y avance:** selecciona la opción correspondiente y pulsa **«Registrar y avanzar»**. El resultado se guarda en la evaluación y se publica automáticamente por MQTT.
  - **Observaciones sin avanzar:** en pasos con incidencias clínicas específicas (`1.3` cubiertos sin guardar, `5.2` se levanta con las servilletas), aparece el botón **«Solo registrar observación (sin avanzar)»** para anotar el evento sin interrumpir la tarea.
- **Navegación del protocolo:** **Tarea anterior** *(no deshace cambios físicos en la cocina)*, **Repetir instrucción** y **Siguiente tarea / Registrar y avanzar** *(en preguntas verbales, «Siguiente tarea» omite la pregunta sin inventar respuesta)*.
- **Problemas de comunicación:** casilla situada debajo de los botones de tarea. Al activarla, omite preguntas verbales no esenciales y da instrucciones físicas sin pedir confirmación oral (*«listo»* / *«ya está»*).
- **Escucha adaptada al habla:** casilla debajo de la anterior, para personas que hablan con dificultad (disartria, afasia). Acepta respuestas aproximadas o mal pronunciadas (*«tre»* por *tres*), espera más antes de dar la respuesta por terminada y, si no la entiende, la pide **una sola vez más**; la segunda vez avisa a la terapeuta, que decide entre **Repetir instrucción** y **Siguiente tarea**. No cambia la puntuación ni omite preguntas. Se activa **sola** si la ficha del paciente tiene la dificultad *comunicación*, o durante la sesión si la voz suena muy lenta, muy rápida, con el ritmo alterado o repitiendo sonidos, sílabas o palabras; el panel dice entonces por qué. La terapeuta puede desactivarla en cualquier momento. Detalles en `docs/speech-indicators.md`.
- **Indicador de visión:** muestra `Visión: subsistema MQTT activo` (con controles manuales siempre disponibles como supervisión) o `Visión: simulación manual`.

#### C. Pausa, reconexión y cierre

- **Pausar / Reanudar:** detiene audio, temporizadores y respuestas en curso. Al reanudar, **el micrófono nunca se enciende solo**; vuelve a pulsar «Activar voz» si lo necesitas.
- **Reconectar:** restablece el enlace tras un corte temporal de red sin duplicar mensajes.
- **Finalizar y guardar evaluación / Cancelar evaluación:** solicita confirmación, libera el audio y guarda el registro en el historial.

### 2.3 Revisión post-sesión y exportación

En **Evaluaciones**, abre cualquier sesión cerrada para revisar la cronología de pasos, respuestas, observaciones clínicas y duración activa; añadir **Observaciones de la terapeuta**; y descargar el informe completo en **«Exportar JSON»** o **«Exportar CSV»**.

---

## 3. Itinerarios de ejecución de la prueba (Asistente + Visión)

El motor del protocolo (`Node.js`) gobierna el recorrido como una máquina de estados determinista. Cada transición depende de tres fuentes de feedback posibles: **respuesta verbal del paciente** (clasificada por el asistente), **inferencia observable de Visión** (vía MQTT) o **intervención manual de la terapeuta** (modo Hombre de paja / navegación).

### 3.1 Mapa general de itinerarios y desvíos

```mermaid
flowchart TD
    F01["F0.1 Saludo y Dolor inicial"] -->|"Malestar / no seguir (verbal)"| STOP["FIN TEMPRANO (STOP)"]
    F01 --> F02["F0.2 Imán nevera + F0.3 Día y mañana"]
    F02 --> F04["F0.4 Gestos: sopa, pan y explicación"]
    F04 --> S11["1.1 Subir 2 sillas (F1.1.1)"]
    S11 -->|"OK (Visión / verbal / manual)"| S12["1.2 Bajar 2 sillas (F1.1.2)"]
    S11 -->|"No puede / rescate agotado"| S13["1.3 Guardar cubiertos cajón 3 (F1.1.3)"]
    S12 -->|"OK"| S13
    S12 -->|"No puede bajarlas / rescate"| F21["F2.1–F2.5 Bloque conversacional sentado"]
    S13 --> S21["2.1 Mantel + Doble tarea 2.2 (F1.2.1)"]
    S21 --> S31["3.1 Platos llanos + Doble tarea (F1.3.1)"]
    S31 -->|"OK (4 llanos)"| S32["3.2 Platos hondos (F1.4.1)"]
    S31 -->|"Pone hondos en vez de llanos (3.1.b03)"| S41["4.1 Cubiertos + Doble tarea 4.2 (F1.5.1-2)"]
    S32 --> S41
    S41 --> S51["5.1 Recoger servilletas y sentarse (F1.6.1)"]
    S51 -->|"OK"| S52["5.2 Doblar y colocar servilletas sentado (F1.6.2)"]
    S51 -->|"No las encuentra / rescate"| S61["6.1 Vasos + Doble tarea 6.2–6.4 (F1.7.1)"]
    S52 --> S61
    S61 --> S71["7.1 Revisión de mesa y sentarse (F2.8.1)"]
    S71 --> F21
    F21 -->|"No quiere hablar (F2.1.b02)"| F31["F3.1 Memoria prospectiva del imán y cierre (F2.9.1)"]
    F21 -->|"Conversación completa o saltos F2.3/F2.5"| F31
    F31 --> END["COMPLETADO (COMPLETED)"]
```

### 3.2 Catálogo de itinerarios alternativos y observaciones

| Punto de decisión | Rama / Código | Fuente que lo dispara | Efecto sobre el itinerario |
| :--- | :--- | :--- | :--- |
| **Saludo inicial (`F0.1.saludo`)** | `F0.1.saludo.b02` | **Verbal:** dice que se encuentra muy mal o no quiere seguir. | Cierra el protocolo inmediatamente (`STOP`). |
| **Imán de la nevera (`F0.2`)** | `F0.2.b01` | **Visión (al salir del paso):** cámara activa en sesión sin recibir nunca `GE(fridge)`. | **No altera el itinerario.** Anota observación clínica *«No dirige la mirada hacia la nevera»*. Nunca se repite por silencio. |
| **Subir 2 sillas (`1.1`)** | `1.1.b03` / `1.1.b07` / `1.1.fail` | **Verbal** (*no puede*), **rescate agotado** (30 s × 3) o **Hombre de paja**. | **Salta `1.2`** (no hay sillas que bajar) y pasa directo a `1.3` (*Guardar cubiertos*). |
| **Bajar 2 sillas (`1.2`)** | `1.2.b03` / `1.2.b07` | **Verbal** (*no puede* o *«listo»* sin bajarlas), **rescate agotado** (30 s × 3) o **Hombre de paja**. | **Salta toda la puesta de mesa (`1.3`..`7.1`)** porque la mesa queda ocupada; pasa directo a `F2.1` (*Bloque sentado*). |
| **Guardar cubiertos (`1.3`)** | `1.3.b03` | **Visión** (`observation: "unclassified_cutlery"`) o **Hombre de paja**. | **No altera el itinerario.** Registra observación clínica *«Deja cubiertos sin guardar»*. |
| **Platos llanos (`3.1`)** | `3.1.b03` | **Visión** (`OD` con `plate_deep >= 4` y `plate_flat == 0`) o **Hombre de paja**. | **Salta `3.2`** (ya puso los hondos) y pasa directo a `4.1` (*Cubiertos*). |
| **Recoger servilletas (`5.1`)** | `5.1.b03` / `5.1.b06` / `5.1.fail` | **Verbal** (*no las encuentra*), **rescate agotado** (90 s × 3) o **Hombre de paja**. | **Salta `5.2`** (doblar servilletas) y pasa directo a `6.1` (*Vasos*). |
| **Doblar servilletas (`5.2`)** | `5.2.b02` | **Visión** (`HAR: standing/walking` o `POSE: standing`) o **Hombre de paja**. | **No altera el itinerario.** Registra observación clínica *«Se levanta para colocarlas»* sin cortar la tarea. |
| **Bloque sentado (`F2.1`)** | `F2.1.b02` | **Verbal:** dice que no quiere charlar. | **Salta `F2.2`..`F2.5`** y pasa directo a `F3.1` (*Imán y despedida*). |
| **Compañía / Ganas (`F2.3.compania`, `F2.5.ganas`)** | `F2.3.compania.b03`, `F2.5.ganas.b03` | **Verbal:** prefiere no hablar de ese tema. | Salta la pregunta emparejada (`F2.3.salir` → va a `F2.4`; `F2.5.esfuerzo` → va a `F3.1`). |
| **Modo «Problemas de comunicación»** | Adaptación clínica | **Terapeuta** (casilla en el panel). | Omite preguntas verbales no esenciales y los 4 bloques de doble tarea; elimina peticiones orales (*«listo»*) en tareas motoras, dejando el avance en **Visión MQTT** o **Hombre de paja**. |
| **Modo «Escucha adaptada al habla»** | Adaptación técnica | **Ficha del paciente** (*comunicación*), **detección por la voz** o **Terapeuta** (casilla en el panel). | **No altera el itinerario.** Acepta respuestas aproximadas, espera más y pide una respuesta que no entiende una sola vez más; después avisa a la terapeuta. |

### 3.3 Doble tarea: sincronización entre carril motor y carril verbal

Cuatro pasos físicos ejecutan **en paralelo** una tarea motora (`mainTaskId`) y una secuencia de preguntas (`dialogueTaskId`). El diálogo no arranca al inicio del paso, sino al llegar el **hito de visión** correspondiente (o al simularlo manualmente):

| Paso motor | Fase MQTT | Hito que lanza el diálogo (`milestone`) | Preguntas de doble tarea |
| :--- | :---: | :--- | :--- |
| **`2.1` Mantel** | `F1.2.1` | `at_drawer_1` (`GE(drawer_1)`, `HOI.open(drawer_1)` o `HOI.carry(tablecloth)`) | `2.2.q1` .. `2.2.q7` (7 preguntas, incluye dolor 2.ª medida) |
| **`3.1` Platos llanos** | `F1.3.1` | `opening_cabinet_2` (`GE(cabinet_2)` o `HOI.open(cabinet_2)`) | `3.1.personas` (¿para cuántas personas?) |
| **`4.1` Cubiertos** | `F1.5.1` → `F1.5.2` | `at_cutlery_drawer` (`GE(drawer_3)` o `HOI.open(drawer_3)`) | `4.2.q1` .. `4.2.q4` (4 preguntas; al dispararse cambia `phase` a `F1.5.2`) |
| **`6.1` Vasos** | `F1.7.1` | `at_cabinet_2` (`GE(cabinet_2)`, `HOI.open(cabinet_2)` o 1.er `HOI.place(glass)`) | `6.2`, `6.3` (*nombre del asistente*), `6.4` |

**Regla de convergencia de ambos carriles:**
- **Si la acción motora termina antes que el diálogo** (`task_completed` recibido con `dialogueStatus = "active"`): el motor guarda `motorEndedBeforeDialogue = true`, **no corta la pregunta en curso** y avanza automáticamente al paso siguiente en cuanto el paciente responde o cierra la pregunta activa.
- **Si el diálogo termina antes que la acción motora:** el asistente pasa a `waiting_observation` y permanece esperando a que Visión (o la persona diciendo *«listo»*, o el Hombre de paja) cierre la parte física.

### 3.4 Rescates automáticos por silencio o inactividad motora

Toda la temporización de rescate la gestiona el asistente (**ENG-US**); Visión no necesita implementar contadores propios:

1. **En preguntas verbales:** tras `15 s` sin respuesta (configurable por `PROTOCOL_RESPONSE_WINDOW_MS`), el asistente emite la `repetition1`, tras otro ciclo emite `repetition2` y, al agotarse el tercer ciclo (`silence_final`), avanza sin inventar respuesta. En `F0.2` (imán) la repetición automática por silencio está desactivada por protocolo.
2. **En tareas físicas con Visión MQTT activa:** el reloj de rescate se arma cuando el paso está en `waiting_observation` y sin diálogo activo (`20 s` en gestos `F0.4.1`/`F0.4.2`; `30 s` en sillas `F1.1.1`/`F1.1.2`; `90 s` en tareas de mesa `F1.1.3`..`F2.8.1`).
   - **Reinicio automático por actividad:** cada mensaje MQTT válido que indique movimiento o interacción real (`activityDetected = true`) reinicia el temporizador.
   - **Mensajes pasivos que NO reinician el reloj:** si el paciente está quieto o sentado (`HAR: "idle" | "sitting" | "still"` sin `HOI`, `OD` ni `GE`), el reloj **sigue corriendo** hasta disparar el rescate.
   - **Escalado en 3 pasos:** 1.er vencimiento → `repetition1`; 2.º vencimiento → `repetition2`; 3.er vencimiento → `silence_final` (aplica la rama de salida del paso: avance o salto de itinerario).
   - **Rescate adelantado desde Visión:** si Visión concluye inactividad antes del timeout, puede enviar `{"phase": "...", "inactive": true}` para disparar inmediatamente el siguiente escalón de rescate.

### 3.5 Trayectos de movilidad (`T1`–`T5`) y latencia al primer movimiento

En los 5 trayectos definidos por URJC (`T1` en `1.1`, `T2` en `1.3`, `T3` en `2.1`, `T4` en `5.1`, `T5` en `6.1`), el asistente registra automáticamente en auditoría la latencia desde que se entrega la instrucción hasta el primer frame MQTT con `activityDetected = true` (`protocol.vision.first_activity.<nodeId>.<ms>`).

---

## 4. Especificación técnica y gestión operativa de MQTT (Equipo de Visión UAH)

### 4.1 Conexión al Broker MQTT (HiveMQ Cloud)

| Parámetro | WebSockets TLS *(usado por ENG-US)* | MQTT nativo TLS *(alternativa)* |
| :--- | :--- | :--- |
| **Host** | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` |
| **Protocolo / Puerto** | `wss://` · puerto `8884` · basepath `/mqtt` | `mqtts://` · puerto `8883` |
| **URL completa** | `wss://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8884/mqtt` | `mqtts://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8883` |
| **TLS** | Obligatorio con validación de certificado (`rejectUnauthorized: true`) | Obligatorio |
| **Autenticación** | Usuario `neureye` *(contraseña distribuida por canal privado)* | Igual |
| **Payload máximo** | `65 536` bytes (JSON UTF-8) | `65 536` bytes |

### 4.2 Topics y cuándo gestionar cada mensaje

| Dirección | Topic | QoS / Retain | Cuándo se publica |
| :--- | :--- | :---: | :--- |
| **Asistente → Visión** | `neureye/assistant/state` | QoS 0 · **`retain: true`** | Al iniciar sesión, cambiar de paso (`nodeId` o `visitId`), cambiar subfase (`F1.5.1` → `F1.5.2`), entrar/salir de doble tarea, pausar, reanudar, producir error o cerrar sesión. |
| **Visión → Asistente** | `neureye/vision/events` *(admite `neureye/vision/+`)* | QoS 0 o 1 · `retain: false` | Solo mientras `state.status === "active"`, usando el código `state.phase` vigente. |
| **Asistente → Ecosistema** | `neureye/assistant/outcomes` | QoS 0 · `retain: false` | Cada vez que la terapeuta registra manualmente un resultado o una observación en modo **Hombre de paja**. |
| **Visión → Archivo (`noTR`)** | `neureye/vision/summary` *(opcional)* | QoS 0 · `retain: false` | Al cerrar la sesión (`status: "completed"`), si se desean centralizar métricas de post-procesado fuera de tiempo real. |

#### Diagrama de secuencia operativo (ciclo completo)

```mermaid
sequenceDiagram
    participant UAH as Visión (ENG-UAH)
    participant MQTT as Broker HiveMQ
    participant US as Asistente (ENG-US)

    Note over UAH,MQTT: Al conectar, UAH se suscribe a neureye/assistant/state y recibe el último estado retenido
    US->>MQTT: PUBLISH state (retain=true) {status: "active", phase: "F1.2.1", visitId: "v-12", detectors: [...]}
    MQTT->>UAH: Activar detectores de F1.2.1 (HAR, POSE, GE drawer_1, HOI)

    UAH->>MQTT: PUBLISH vision/events {phase: "F1.2.1", evaluationId, GE: {target: "drawer_1"}}
    MQTT->>US: milestone_reached (at_drawer_1) -> inicia doble tarea 2.2.q1..q7
    US->>MQTT: PUBLISH state (retain=true) {status: "active", phase: "F1.2.1", dialogueNodeId: "2.2.q1"}

    UAH->>MQTT: PUBLISH vision/events {phase: "F1.2.1", evaluationId, HOI: {interaction: "spread", object: "tablecloth"}}
    MQTT->>US: task_completed (espera a terminar pregunta 2.2 activa antes de avanzar)
    US->>MQTT: PUBLISH state (retain=true) {status: "active", phase: "F1.3.1", visitId: "v-13", detectors: [...]}

    Note over US,MQTT: Si la terapeuta pausa la sesión:
    US->>MQTT: PUBLISH state (retain=true) {status: "paused", phase: "F1.3.1"}
    MQTT->>UAH: Pausar publicación hasta recibir status="active"

    Note over US,MQTT: Si la terapeuta marca manualmente (Hombre de paja):
    US->>MQTT: PUBLISH outcomes (retain=false) {nodeId: "3.1", outcomeCode: "3.1.b03", result: "wrong_object", nextNodeId: "4.1"}
    US->>MQTT: PUBLISH state (retain=true) {status: "active", phase: "F1.5.1", visitId: "v-14"}

    Note over US,MQTT: Al finalizar o cancelar la sesión:
    US->>MQTT: PUBLISH state (retain=true) {status: "completed", phase: null, nodeId: null}
    MQTT->>UAH: Detener detectores en tiempo real (y opcionalmente enviar resumen noTR)
```

#### Reglas concretas de gestión del cliente MQTT (ENG-UAH)

1. **Arranque y reconexión:** al suscribirse a `neureye/assistant/state`, gracias a `retain: true`, UAH obtiene inmediatamente el estado real de la sala aunque haya arrancado después de iniciarse la evaluación.
2. **Qué hacer según `state.status`:**
   - `"active"` → activar únicamente los detectores listados en `state.detectors` y etiquetar todos los envíos con `phase = state.phase` y `evaluationId = state.evaluationId`.
   - `"paused"` o `"error"` → **detener envíos a `neureye/vision/events`** (el asistente los descarta mientras no esté `active`).
   - `"completed"` o `"cancelled"` (`phase: null`) → **detener detectores** y limpiar buffers locales.
   - **Cambio de `visitId` (incluyendo «Tarea anterior»):** reiniciar contadores locales de objetos/acciones en Visión; el asistente también reinicia su `VisionSessionTracker` en cada nuevo `visitId`.
3. **Cuándo enviar cada tipo de detector y a qué frecuencia:**
   - **Continuos (`HAR`, `POSE`, `GE`):** enviar a **1–2 Hz** (o por cambio de estado). Nunca es necesario enviar a 30 fps. El asistente deduplica hitos, observaciones y cierres dentro de cada `visitId`.
   - **Conteos (`OD`) — opción preferente para varios objetos:** enviar el **conteo acumulado actual** (p. ej. `{"object": "plate_flat", "count": 4}`), preferiblemente al cambiar el valor o a 1 Hz. Es **100 % idempotente** frente a reenvíos.
   - **Interacciones discretas (`HOI`):** si no usáis `OD`, enviad **un único evento `HOI` por cada acción confirmada** (en sillas incluid `object_id`: `"chair_1"` / `"chair_2"` para evitar doble conteo por reenvío).
   - **Inactividad:** no enviéis `HOI`/`OD`/`GE` si no hay acción real; enviar `HAR: {"action": "idle"}` (o no enviar nada) deja correr el temporizador de rescate de ENG-US. Para forzar rescate inmediato, enviad `{"phase": state.phase, "inactive": true}`.
4. **Deduplicación e idempotencia:** enviad siempre `time` (ISO-8601) y, en eventos discretos o con QoS 1, un `eventId` único (p. ej. `"uah-00042"`). El motor registra los últimos `eventId` vistos e ignora duplicados.
5. **Cómo interpreta ENG-US cada mensaje recibido (contadores visibles en *Configuración → Transporte MQTT*):**
   - **`processed`:** JSON válido, sesión activa y `phase` coincide con `acceptedPhases` del paso actual.
   - **`ignored`:** mensaje bien formado pero descartado limpiamente (no hay sesión activa, sesión pausada/cerrada, `evaluationId` distinto o `phase` de otro paso).
   - **`malformed`:** JSON corrupto, falta `phase`, `OD.count` fuera de `0..100` o `status` fuera de `in_progress | completed | inactive`.
   - **`oversized`:** supera `65 536` bytes y se descarta antes de parsear.

### 4.3 Contratos JSON exactos

#### A. Estado publicado por el Asistente (`neureye/assistant/state`, `retain: true`)

```json
{
  "version": 1,
  "evaluationId": "8f3c2a10-6b44-4d1e-9c12-51f0a8e12b34",
  "status": "active",
  "phase": "F1.2.1",
  "acceptedPhases": ["F1.2.1", "P2.1", "P2.2", "2.1"],
  "nodeId": "2.1",
  "dialogueNodeId": "2.2.q1",
  "visitId": "v-0012",
  "detectors": ["HAR", "POSE", "GE(drawer_1)", "HOI"],
  "time": "2026-12-09T10:30:12.410Z"
}
```

#### B. Inferencia enviada por Visión (`neureye/vision/events`)

```json
{
  "time": "2026-12-09T10:30:15.120Z",
  "phase": "F1.1.1",
  "evaluationId": "8f3c2a10-6b44-4d1e-9c12-51f0a8e12b34",
  "eventId": "uah-00042",
  "HAR": { "action": "walking", "confidence": 0.94 },
  "POSE": { "zone": "initial_chair", "body_position": "sitting" },
  "GE": { "target": "drawer_1" },
  "HOI": { "interaction": "raise", "object": "chair", "object_id": "chair_1" },
  "OD": { "object": "fork", "count": 4 }
}
```

- **Vocabulario de bloques (enviar solo los aplicables en la fase):**
  - `HAR.action`: `"sitting" | "standing" | "walking" | "eat_gesture" | "cutting_gesture" | "table_review" | "idle"`
  - `POSE`: `zone` (`"initial_chair"` u otra zona) · `body_position` (`"sitting" | "standing"`)
  - `GE.target`: `"fridge" | "drawer_1" | "drawer_3" | "cabinet_2" | "table"`
  - `HOI`: `interaction` (`"raise" | "lower" | "open" | "close" | "carry" | "spread" | "place" | "fold" | "correct"`), `object`, `object_id?`
  - `OD`: `object` (`"chair" | "plate_flat" | "plate_deep" | "fork" | "knife" | "spoon" | "napkin" | "glass"`), `count` (`0..100`)
- **Señales de alto nivel opcionales:** `"completed": true` (o `"status": "completed"`), `"inactive": true` (o `"status": "inactive"`), `"milestone": "<codigo>"`, `"observation": "no_fridge_gaze" | "unclassified_cutlery" | "stood_up"`.

#### C. Resultado manual publicado por el Asistente (`neureye/assistant/outcomes`, `retain: false`)

```json
{
  "version": 1,
  "evaluationId": "8f3c2a10-6b44-4d1e-9c12-51f0a8e12b34",
  "phase": "F1.4.1",
  "nodeId": "3.2",
  "visitId": "v-0018",
  "action": "next",
  "outcomeCode": "3.2.wrong_order",
  "outcomeLabel": "Coloca los platos hondos en orden/posición incorrecta o incompletos",
  "result": "completed_with_errors",
  "source": "wizard_of_oz",
  "nextNodeId": "4.1",
  "time": "2026-12-09T10:33:10.420Z"
}
```

Valores de `result`: `"completed" | "completed_with_errors" | "wrong_object" | "observation" | "not_completed" | "milestone"`.

### 4.4 Tabla operativa de handlers por fase (URJC v15)

| Fase (`phase`) | Nodo / Tarea | Qué debe enviar Visión | Efecto exacto en el Asistente | Rescate |
| :--- | :--- | :--- | :--- | :---: |
| **`F0.1`** | `F0.1.saludo`, `F0.1.dolor` | `HAR(sitting)` o `POSE(initial_chair)` | Registra postura sentada inicial en auditoría (avance verbal). | — |
| **`F0.2`** | `F0.2` · Imán nevera | `GE(fridge)` | Marca mirada a nevera. Si termina `F0.2` con cámara activa sin `GE(fridge)` → anota `F0.2.b01`. | — |
| **`F0.3`** | `F0.3.dia`, `F0.3.manana` | `HAR(standing)` | Registra bipedestación anticipada en auditoría (avance verbal). | — |
| **`F0.4.1`** | `F0.4.sopa` · Gesto sopa | `HAR(eat_gesture)` | `task_completed` → pasa a `F0.4.pan`. | 20 s |
| **`F0.4.2`** | `F0.4.pan` · Gesto pan | `HAR(cutting_gesture)` | `task_completed` → pasa a `F0.4.explicacion`. | 20 s |
| **`F1.1.1`** | `1.1` · Subir 2 sillas | 2 `HOI(raise, chair, object_id)` distintos **o** `OD(chair, 2)` | `task_completed` → `1.2`. Si agota rescate → salta a `1.3`. | 30 s |
| **`F1.1.2`** | `1.2` · Bajar 2 sillas | 2 `HOI(lower, chair, object_id)` distintos **o** `OD(chair, 2)` | `task_completed` → `1.3`. Si agota rescate → salta a `F2.1`. | 30 s |
| **`F1.1.3`** | `1.3` · Guardar cubiertos (cajón 3) | `GE(drawer_3)`/`HOI(open, drawer_3)` y al terminar **`HOI(close, drawer_3)`** (o `completed: true`) | `task_completed` → `2.1`. `observation: "unclassified_cutlery"` anota `1.3.b03`. | 90 s |
| **`F1.2.1`** | `2.1` + Doble tarea `2.2` · Mantel | 1) `GE(drawer_1)` / `HOI(open, drawer_1)` / `HOI(carry, tablecloth)`<br>2) `HOI(spread, tablecloth)` | 1) Hito `at_drawer_1` (lanza `2.2.q1..q7`).<br>2) `task_completed` (avanza a `3.1` al acabar diálogo). | 90 s |
| **`F1.3.1`** | `3.1` + Doble tarea · Platos llanos | 1) `GE(cabinet_2)` / `HOI(open, cabinet_2)`<br>2) 4 `HOI(place, plate_flat)` **o** `OD(plate_flat, 4)` | 1) Hito `opening_cabinet_2` (pregunta nº personas).<br>2) `task_completed` → `3.2`. Si `OD(plate_deep >= 4)` con 0 llanos → rama `3.1.b03` (salta a `4.1`). | 90 s |
| **`F1.4.1`** | `3.2` · Platos hondos | 4 `HOI(place, plate_deep)` **o** `OD(plate_deep, 4)` | `task_completed` → `4.1`. | 90 s |
| **`F1.5.1`** | `4.1` + Doble tarea `4.2` · Buscar cubiertos | `GE(drawer_3)` **o** `HOI(open, drawer_3)` | Hito `at_cutlery_drawer` (lanza `4.2.q1..q4`) y publica `phase: "F1.5.2"`. | — |
| **`F1.5.2`** | `4.1` · Colocar cubiertos | `OD` con `fork >= 4`, `knife >= 4` y `spoon >= 4` (o `completed: true`) | `task_completed` → `5.1` al cerrar diálogo. | 90 s |
| **`F1.6.1`** | `5.1` · Recoger servilletas y sentarse | `HOI(open, drawer_1)` (o `carry: napkin`) + posterior `HAR(sitting)` / `POSE(sitting)` | `task_completed` → `5.2`. Si agota rescate → salta a `6.1`. | 90 s |
| **`F1.6.2`** | `5.2` · Doblar y colocar servilletas sentado | - `standing`/`walking` → observación `5.2.b02`<br>- Fin: `OD(napkin, 4)` o 4 `HOI(place, napkin)` | Anota si se levanta sin cortar el paso; con 4 servilletas → `task_completed` (`6.1`). | 90 s |
| **`F1.7.1`** | `6.1` + Doble tarea `6.2..6.4` · Vasos | 1) `GE(cabinet_2)` / `HOI(open, cabinet_2)` / 1.er `HOI(place, glass)`<br>2) 4 `HOI(place, glass)` **o** `OD(glass, 4)` | 1) Hito `at_cabinet_2` (lanza `6.2..6.4`).<br>2) `task_completed` → `7.1` tras diálogo. | 90 s |
| **`F2.8.1`** | `7.1` · Revisión de mesa y sentarse | `HAR(table_review)` / `GE(table)` / `HOI(correct)` + posterior `POSE(initial_chair, sitting)` (o `HAR(sitting)`) | Registra revisión/correcciones y al volver a sentarse → `task_completed` (`F2.1`). | 90 s |
| **`F2.9.1`** | `F3.1` · Memoria prospectiva final | `GE(fridge)` | Registra orientación visual espontánea hacia la nevera en auditoría. | — |

### 4.5 Cliente mínimo de referencia en Python (`paho-mqtt`)

```python
import json, ssl, time
import paho.mqtt.client as mqtt

BROKER = "616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud"
state = {"status": None, "phase": None, "evaluationId": None, "visitId": None}

client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, transport="websockets")
client.ws_set_options(path="/mqtt")
client.username_pw_set("neureye", "<PASSWORD_MQTT>")
client.tls_set(cert_reqs=ssl.CERT_REQUIRED)

def on_message(_c, _u, msg):
    data = json.loads(msg.payload.decode())
    if msg.topic == "neureye/assistant/state":
        if data.get("visitId") != state["visitId"]:
            pass  # Reiniciar contadores locales de paso si los hubiera
        state.update(
            status=data.get("status"),
            phase=data.get("phase"),
            evaluationId=data.get("evaluationId"),
            visitId=data.get("visitId"),
        )
        print("Estado asistente:", state["status"], state["phase"], "detectores:", data.get("detectors"))
    elif msg.topic == "neureye/assistant/outcomes":
        print("Resultado Hombre de paja:", data.get("nodeId"), data.get("outcomeCode"), data.get("result"))

def send_vision(**detectors):
    if state["status"] != "active" or not state["phase"]:
        return  # No enviar si está pausado o cerrado
    payload = {
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "phase": state["phase"],
        "evaluationId": state["evaluationId"],
        **detectors,
    }
    client.publish("neureye/vision/events", json.dumps(payload), qos=0)

client.on_message = on_message
client.connect(BROKER, 8884, 60)
client.subscribe("neureye/assistant/state")
client.subscribe("neureye/assistant/outcomes")
client.loop_start()
time.sleep(1)

# Ejemplo: si la fase activa es F0.4.1, completar el gesto de comer sopa
if state["phase"] == "F0.4.1":
    send_vision(HAR={"action": "eat_gesture"})
time.sleep(2)
client.loop_stop()
```

---

## 5. Resolución rápida de incidencias (URJC y UAH)

| Síntoma | Causa habitual | Qué hacer |
| :--- | :--- | :--- |
| *«El servicio de voz no está disponible»* | Servicio de voz detenido o arrancando. | Continuar temporalmente por entrada escrita o avisar al equipo ENG-US. |
| No se escucha al asistente tras pulsar «Activar voz» | El navegador bloqueó la reproducción automática. | Pulsar **«Reactivar audio»** en el panel de voz y revisar el volumen del equipo. |
| El asistente no capta voces muy suaves | Supresión de ruido agresiva del navegador. | Desmarcar **«Supresión de ruido del navegador»** en el panel de voz. |
| Marta habla demasiado rápido | Ritmo por defecto. | Cambiar **Ritmo de voz** a **«Pausada»** o **«Muy pausada»** en directo. |
| El asistente no avanza al recibir un mensaje MQTT | `status` distinto de `active`, `phase` no coincide con `neureye/assistant/state`, o el detector no cumple la condición de cierre (p. ej. falta `HOI.close(drawer_3)` en `F1.1.3` o `sitting` en `F1.6.1`/`F2.8.1`). | Leer el estado retenido en `neureye/assistant/state` y comprobar en **Configuración → Transporte MQTT** si el mensaje se contó como `processed`, `ignored` o `malformed`. |
| El paso motor no salta a rescate pese a inactividad | Visión está enviando `HOI`/`OD`/`GE` repetidos que reinician el reloj de rescate. | Enviar solo `HAR: {"action": "idle"}` (o nada) cuando no haya acción real, o enviar `"inactive": true` para disparar el rescate de inmediato. |
| Visión no está disponible durante un ensayo clínico | Prueba sin cámaras o caída temporal de Visión. | Usar **Evaluación manual de actividad física (Hombre de paja)** y pulsar **«Registrar y avanzar»**; el protocolo avanza y publica el resultado en `neureye/assistant/outcomes`. |
