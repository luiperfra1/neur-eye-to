# NEUR-EYE TOS · Manual de Uso, Funcionalidades e Integración

**Documento técnico-funcional para los equipos de Visión (UAH) y Validación Clínica (URJC)**  
**Proyecto:** NeurEYE · Actividad 01 «Poner la mesa para cuatro personas» (Protocolo URJC v15)  
**Responsable de la aplicación:** Equipo de Ingeniería (ENG-US) · **Versión del documento:** 1.0

---

> ### Cómo leer este documento
> - **Equipo clínico (URJC):** lee las secciones **1**, **2** y **4**. No requiere conocimientos técnicos.
> - **Equipo de visión (UAH):** lee las secciones **1**, **3** y **4**. Contiene el contrato MQTT completo listo para implementar.

---

## 1. Visión general y funcionalidades de la aplicación

**NEUR-EYE TOS** es una aplicación web de apoyo a la terapia ocupacional que dirige mediante un asistente conversacional por voz (**Marta**) la actividad de la vida diaria *«Poner la mesa para cuatro personas»* bajo supervisión continua de la terapeuta.

### Alcance y principios de seguridad

- **Prototipo de investigación** pendiente de validación clínica: debe utilizarse con datos seudonimizados/ficticios y **no emite puntuaciones ni diagnósticos clínicos automáticos**.
- **Supervisión humana obligatoria:** la terapeuta puede pausar, repetir, silenciar el micrófono, avanzar o registrar manualmente cualquier actividad física en cualquier momento.
- **Una sola evaluación activa por sala:** evita mezclar señales de audio o visión entre sesiones.
- **Privacidad del audio:** el micrófono solo se activa al pulsar *«Activar voz»*, el audio se procesa en tiempo real y **nunca se almacenan grabaciones**. Las transcripciones de texto solo se guardan si la terapeuta activa expresamente la conservación.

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

1. **Acceso:** abre la URL del entorno (p. ej. `https://deepknowledge.lsi.us.es/ocupacional/`) e inicia sesión con tu usuario y contraseña de terapeuta.
2. **Revisar configuración (opcional, solo la primera vez):**
   - En el menú lateral **Configuración**, decide si deseas activar **«Permitir conservar transcripciones»** y el plazo de conservación (1–365 días).
   - En la columna derecha puedes comprobar de un vistazo que **Modo conversacional** indica `pipecat (voz y texto)` y, si la sala usa cámaras, que **Transporte MQTT** aparece como `Conectado`.
3. **Seleccionar o crear paciente:**
   - Entra en **Pacientes → Nuevo paciente** (o selecciona uno existente).
   - Introduce código seudónimo y alias; opcionalmente indica dificultades y adaptaciones.
4. **Iniciar la prueba:**
   - Dentro de la ficha del paciente, pulsa **«Iniciar prueba»**.
   - Selecciona el protocolo **Actividad 01 · Poner la mesa (URJC)**, decide si conservar la transcripción de esa sesión y confirma el inicio.

### 2.2 Controles durante la sesión

La pantalla de evaluación se divide en tres áreas de control pensadas para intervenir sin interrumpir a la persona:

#### A. Control de voz y audio

- **Activar voz / Detener voz:** el micrófono empieza apagado por seguridad. Pulsa **«Activar voz»** cuando la persona esté lista y acepta el permiso del navegador. «Detener voz» apaga el audio sin pausar la evaluación.
- **Silenciar micro / Activar micro:** apaga únicamente la entrada de micrófono manteniendo activa la voz del asistente (útil si hablas con el paciente o hay ruido puntual en la sala). Mientras está silenciado puedes seguir enviando respuestas por escrito.
- **Indicador de entrada:** muestra en tiempo real si el micrófono detecta `Sin señal`, `Ruido ambiente` o `Voz detectada`.
- **Ritmo de voz (`Normal` · `Pausada` · `Muy pausada`):** cambia al instante la velocidad a la que habla Marta sin reiniciar la sesión.
- **Supresión de ruido del navegador:** activada por defecto; **desactívala** en salas tranquilas si el paciente tiene voz muy suave o disartria para evitar que el navegador recorte sílabas.
- **No interrupción de locuciones:** las instrucciones del asistente no se cortan a mitad de frase por ruidos de platos, sillas o comentarios de fondo. Si la persona responde mientras Marta aún está hablando, su respuesta se procesa al terminar la frase.
- **Entrada escrita de respaldo:** en la parte inferior del chat siempre puedes escribir una respuesta en nombre del paciente si hay cualquier incidencia con el audio.

#### B. Panel del protocolo guiado y modo «Hombre de paja»

Muestra la fase actual, el estado (*Presentando instrucción*, *Esperando respuesta*, *Acción y preguntas en curso*...) y el texto exacto de la instrucción.

- **Evaluación manual de actividad física (Hombre de paja):** en cada paso motor aparece un bloque compacto justo debajo de la instrucción con opciones clínicas adaptadas a esa tarea (p. ej., en platos hondos: *«Coloca los 4 platos hondos correctamente encima de los llanos»*, *«Coloca los platos hondos en orden/posición incorrecta o incompletos»*, *«Pone platos llanos en vez de hondos»*, *«No consigue colocar los platos hondos»*).
  - **Cómo usarlo:** selecciona la opción correspondiente y pulsa **«Registrar y avanzar»**. El resultado queda guardado en el informe de la sesión y se publica automáticamente por MQTT al resto de subsistemas.
  - **Observaciones sin avanzar:** en pasos con incidencias clínicas específicas (p. ej., *«Se levanta para colocar las servilletas»* en `5.2` o *«Deja cubiertos sin guardar»* en `1.3`), aparece el botón **«Solo registrar observación (sin avanzar)»** para anotar el evento sin interrumpir la tarea.
- **Botones de navegación del protocolo:**
  - **Tarea anterior:** vuelve al paso previo *(nota: no deshace cambios físicos en la cocina)*.
  - **Repetir instrucción:** vuelve a locutar la instrucción actual.
  - **Siguiente tarea / Registrar y avanzar:** avanza al siguiente paso (en preguntas verbales, «Siguiente tarea» omite la pregunta sin inventar respuesta).
- **Problemas de comunicación:** casilla situada debajo de los botones de tarea. Al activarla, la guía omite preguntas verbales no esenciales y da las instrucciones físicas sin exigir confirmación oral (*«listo»* / *«ya está»*).
- **Indicador de visión:** informa si la sesión opera con `Visión: subsistema MQTT activo` (con los controles manuales siempre disponibles como supervisión) o en `Visión: simulación manual`.

#### C. Comportamiento esperado del protocolo URJC v15

- **Doble tarea:** en tareas motoras como extender el mantel (`2.1`), coger platos llanos (`3.1`), cubiertos (`4.1`) y vasos (`6.1`), el asistente intercala preguntas verbales mientras la persona realiza la acción física. La transición al paso siguiente espera a que concluyan tanto la acción como la pregunta en curso.
- **Rescates automáticos:** si el paciente no responde a una pregunta o permanece inactivo en una tarea física durante la ventana configurada (20–30 s en gestos/sillas; 90 s en tareas de mesa), Marta realiza un recordatorio/rescate verbal suave y, si persiste el bloqueo, avisa en pantalla a la terapeuta.
- **Memoria prospectiva (imán de la nevera):** se presenta al inicio (`F0.2`) sin repetirla por silencio, y se comprueba espontáneamente al finalizar la actividad (`F3.1`).
- **Control de dolor:** escala numérica de `0` (nada de dolor) a `5` (peor dolor imaginable); si el paciente da un valor fuera de rango o una duda, Marta aclara el motivo y vuelve a preguntar dentro del límite de intentos pautado.

#### D. Pausa, reconexión y cierre

- **Pausar / Reanudar:** detiene audio, temporizadores y respuestas en curso. Al reanudar, **el micrófono nunca se enciende automáticamente**; debes volver a pulsar «Activar voz» si lo necesitas.
- **Reconectar:** restablece el enlace si se produjo un corte temporal de red sin duplicar mensajes.
- **Finalizar y guardar evaluación / Cancelar evaluación:** solicita confirmación, cierra el audio y guarda el registro completo en el historial.

### 2.3 Revisión post-sesión y exportación

En **Evaluaciones**, selecciona cualquier sesión cerrada para:

1. Revisar la cronología de pasos, respuestas registradas, observaciones clínicas y duración activa.
2. Escribir y guardar **Observaciones de la terapeuta** asociadas a esa sesión.
3. Descargar los datos estructurados con **«Exportar JSON»** (registro completo de eventos, respuestas y metadatos) o **«Exportar CSV»** (tabla lista para Excel/SPSS/R).

---

## 3. Especificación técnica de integración MQTT (Equipo de Visión UAH)

Esta sección define el contrato de integración en tiempo real entre el subsistema de visión (**ENG-UAH**) y el asistente conversacional (**ENG-US**).

### 3.1 Reparto de responsabilidades y flujo de mensajes

- **ENG-US (Asistente):** mantiene el estado maestro de la sesión, publica la fase y los detectores esperados en `neureye/assistant/state` (`retain: true`), computa **toda la temporización de rescate** (20–30 s / 90 s) y traduce de forma determinista las inferencias recibidas en acciones del protocolo (`milestone_reached`, `task_completed`, `observation`, `task_not_completed`).
- **ENG-UAH (Visión):** lee `neureye/assistant/state` para activar los detectores correspondientes a la fase activa y publica inferencias observables (`HAR`, `POSE`, `GE`, `HOI`, `OD`) en `neureye/vision/events` (o cualquier subtopic `neureye/vision/<canal>`).
- **Otros subsistemas / Sincronización Hombre de paja:** cuando la terapeuta marca manualmente un resultado físico en la interfaz, ENG-US publica el resultado en `neureye/assistant/outcomes`.

```mermaid
sequenceDiagram
    participant UAH as Visión (ENG-UAH)
    participant MQTT as Broker HiveMQ
    participant US as Asistente (ENG-US)

    US->>MQTT: PUBLISH neureye/assistant/state (retain=true) {phase: "F1.2.1", detectors: [...]}
    MQTT->>UAH: Estado y fase activa
    UAH->>MQTT: PUBLISH neureye/vision/events {phase: "F1.2.1", GE: {target: "drawer_1"}}
    MQTT->>US: Evento visión -> milestone_reached (inicia doble tarea 2.2.q1..q7)
    UAH->>MQTT: PUBLISH neureye/vision/events {phase: "F1.2.1", HOI: {interaction: "spread", object: "tablecloth"}}
    MQTT->>US: Evento visión -> task_completed (avanza al cerrar diálogo)
    Note over US,MQTT: Si la terapeuta registra manualmente (Hombre de paja):
    US->>MQTT: PUBLISH neureye/assistant/outcomes (retain=false) {nodeId, outcomeCode, result, source: "wizard_of_oz"}
```

### 3.2 Conexión al Broker MQTT (HiveMQ Cloud)

| Parámetro | WebSockets TLS *(usado por ENG-US)* | MQTT nativo TLS *(alternativa)* |
| :--- | :--- | :--- |
| **Host** | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` |
| **Protocolo / Puerto** | `wss://` · puerto `8884` · basepath `/mqtt` | `mqtts://` · puerto `8883` |
| **URL completa** | `wss://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8884/mqtt` | `mqtts://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8883` |
| **TLS** | Obligatorio con validación de certificado (`rejectUnauthorized: true`) | Obligatorio |
| **Autenticación** | Usuario `neureye` *(contraseña distribuida por canal privado)* | Igual |
| **Payload máximo** | `65 536` bytes (JSON UTF-8) | `65 536` bytes |

### 3.3 Topics y formatos JSON

| Dirección | Topic | QoS / Retain | Propósito |
| :--- | :--- | :---: | :--- |
| **Asistente → Visión** | `neureye/assistant/state` | QoS 0 · **`retain: true`** | Fase activa, detectores esperados y estado de sesión. |
| **Visión → Asistente** | `neureye/vision/events` *(admite `neureye/vision/+`)* | QoS 0 o 1 · `retain: false` | Inferencias observables en tiempo real (`HAR`, `POSE`, `GE`, `HOI`, `OD`). |
| **Asistente → Ecosistema** | `neureye/assistant/outcomes` | QoS 0 · `retain: false` | Resultado de cada tarea física registrada manualmente (Hombre de paja). |

#### A. Mensaje de estado (`neureye/assistant/state`, `retain: true`)

Se publica sin datos personales ni transcripciones en cada cambio de paso o estado (`active`, `paused`, `completed`, `cancelled`, `error`; al cerrar sesión `phase` y `nodeId` pasan a `null`):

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

#### B. Mensaje de visión (`neureye/vision/events`)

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

- **`phase`** *(obligatorio)*: código de fase ENG-UAH (`F0.1` … `F2.9.1`). Mensajes de otra fase se descartan sin error.
- **`time`** *(recomendado, ISO-8601)*, **`evaluationId`** *(opcional; si se omite se enruta a la sesión activa)*, **`eventId`** *(opcional, deduplicación idempotente)*.
- **Bloques de detectores** *(enviar solo los aplicables en la fase)*:
  - `HAR`: `{ "action": "sitting" | "standing" | "walking" | "eat_gesture" | "cutting_gesture" | "table_review" | "idle", "confidence"?: number }`
  - `POSE`: `{ "zone": "initial_chair" | string, "body_position": "sitting" | "standing" }`
  - `GE`: `{ "target": "fridge" | "drawer_1" | "drawer_3" | "cabinet_2" | "table" }`
  - `HOI`: `{ "interaction": "raise" | "lower" | "open" | "close" | "carry" | "spread" | "place" | "fold" | "correct", "object": string, "object_id"?: string }`
  - `OD`: `{ "object": "chair" | "plate_flat" | "plate_deep" | "fork" | "knife" | "spoon" | "napkin" | "glass", "count": number }`
- **Señales de alto nivel opcionales:** `"completed": true` (o `"status": "completed"`) cierra el paso motor actual; `"inactive": true` (o `"status": "inactive"`) dispara un rescate verbal inmediato; `"observation": "no_fridge_gaze" | "unclassified_cutlery" | "stood_up"` registra la observación clínica asociada.

#### C. Resultado de acción manual (`neureye/assistant/outcomes`, `retain: false`)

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

### 3.4 Tabla operativa de handlers por fase (URJC v15)

| Fase (`phase`) | Nodo / Tarea | Qué espera el Asistente desde Visión | Efecto en el protocolo | Rescate |
| :--- | :--- | :--- | :--- | :---: |
| **`F0.1`** | `F0.1.saludo`, `F0.1.dolor` | `HAR(sitting)` o `POSE(initial_chair)` | Registra postura sentada inicial (avance verbal). | — |
| **`F0.2`** | `F0.2` · Imán nevera | `GE(fridge)` | Registra mirada. Si termina `F0.2` con cámara activa sin recibir `GE(fridge)`, anota `F0.2.b01` (*No dirige mirada*). Sin repetición por silencio. | — |
| **`F0.3`** | `F0.3.dia`, `F0.3.manana` | `HAR(standing)` | Registra bipedestación anticipada (avance verbal). | — |
| **`F0.4.1`** | `F0.4.sopa` · Gesto sopa | `HAR(eat_gesture)` | `task_completed` → pasa a `F0.4.pan`. | 20 s |
| **`F0.4.2`** | `F0.4.pan` · Gesto pan | `HAR(cutting_gesture)` | `task_completed` → pasa a explicación. | 20 s |
| **`F1.1.1`** | `1.1` · Subir 2 sillas | 2 `HOI(raise, chair, object_id)` distintos **o** `OD(chair, 2)` | `task_completed` → pasa a `1.2`. | 30 s |
| **`F1.1.2`** | `1.2` · Bajar 2 sillas | 2 `HOI(lower, chair, object_id)` distintos **o** `OD(chair, 2)` | `task_completed` → pasa a `1.3`. | 30 s |
| **`F1.1.3`** | `1.3` · Guardar cubiertos (cajón 3) | `GE(drawer_3)`/`HOI(open, drawer_3)` y al acabar **`HOI(close, drawer_3)`** (o `completed: true`) | `task_completed` → pasa a `2.1`. `observation: "unclassified_cutlery"` registra `1.3.b03`. | 90 s |
| **`F1.2.1`** | `2.1` + Doble tarea `2.2` · Mantel | 1) `GE(drawer_1)` / `HOI(open, drawer_1)` / `HOI(carry, tablecloth)`<br>2) `HOI(spread, tablecloth)` | 1) Hito `at_drawer_1` (lanza preguntas `2.2.q1..q7`).<br>2) `task_completed` (avanza a `3.1` al acabar diálogo). | 90 s |
| **`F1.3.1`** | `3.1` + Doble tarea · Platos llanos | 1) `GE(cabinet_2)` / `HOI(open, cabinet_2)`<br>2) 4 `HOI(place, plate_flat)` **o** `OD(plate_flat, 4)` | 1) Hito `opening_cabinet_2` (pregunta nº personas).<br>2) `task_completed` → `3.2`. Si `OD(plate_deep >= 4)` con 0 llanos → rama `3.1.b03` (salta a `4.1`). | 90 s |
| **`F1.4.1`** | `3.2` · Platos hondos | 4 `HOI(place, plate_deep)` **o** `OD(plate_deep, 4)` | `task_completed` → pasa a `4.1`. | 90 s |
| **`F1.5.1`** | `4.1` + Doble tarea `4.2` · Buscar cubiertos | `GE(drawer_3)` **o** `HOI(open, drawer_3)` | Hito `at_cutlery_drawer` (lanza `4.2.q1..q4`) y cambia `phase` publicada a `F1.5.2`. | — |
| **`F1.5.2`** | `4.1` · Colocar cubiertos | `OD` con `fork >= 4` **y** `knife >= 4` **y** `spoon >= 4` (o `completed: true`) | `task_completed` → pasa a `5.1` al acabar diálogo. | 90 s |
| **`F1.6.1`** | `5.1` · Recoger servilletas y sentarse | `HOI(open, drawer_1)` (o `carry: napkin`) + posterior `HAR(sitting)` / `POSE(sitting)` | `task_completed` → pasa a `5.2`. | 90 s |
| **`F1.6.2`** | `5.2` · Doblar y colocar servilletas sentado | - Si `standing`/`walking` → observación `5.2.b02`<br>- Fin: `OD(napkin, 4)` o 4 `HOI(place, napkin)` | Anota si se levanta sin cortar el paso; con 4 servilletas → `task_completed` (`6.1`). | 90 s |
| **`F1.7.1`** | `6.1` + Doble tarea `6.2..6.4` · Vasos | 1) `GE(cabinet_2)` / `HOI(open, cabinet_2)` / primer `HOI(place, glass)`<br>2) 4 `HOI(place, glass)` **o** `OD(glass, 4)` | 1) Hito `at_cabinet_2` (lanza `6.2..6.4`).<br>2) `task_completed` → `7.1` tras diálogo. | 90 s |
| **`F2.8.1`** | `7.1` · Revisión de mesa y sentarse | `HAR(table_review)` / `GE(table)` / `HOI(correct)` + posterior `POSE(initial_chair, sitting)` (o `HAR(sitting)`) | Registra revisión/correcciones y, al volver a sentarse → `task_completed` (bloque sentado `F2.1`). | 90 s |
| **`F2.9.1`** | `F3.1` · Memoria prospectiva final | `GE(fridge)` | Registra orientación visual espontánea hacia la nevera en auditoría. | — |

### 3.5 Reglas clave para implementar el cliente de Visión

1. **Emisión continua segura (1–5 Hz):** `GE`, `HAR` y `POSE` pueden enviarse de forma periódica; el asistente deduplica hitos, observaciones y cierres por `visitId`.
2. **Conteos (`OD` frente a `HOI`):** siempre que sea posible, enviad el recuento total acumulado en `OD` (`{"object": "plate_flat", "count": 4}`), que es idempotente. Si usáis solo eventos discretos `HOI`, enviad uno por acción completada (y `object_id` único en sillas: `chair_1`, `chair_2`).
3. **Cierre explícito en `F1.1.3`:** la instrucción pide cerrar el cajón 3 al terminar de guardar cubiertos; el cierre automático se dispara con `HOI { "interaction": "close", "object": "drawer", "object_id": "drawer_3" }` (o `"completed": true`).
4. **Sedestación final en `F1.6.1` y `F2.8.1`:** tras detectar la acción previa (abrir cajón 1 / revisar mesa), el envío de `POSE { "zone": "initial_chair", "body_position": "sitting" }` (o `HAR.action = "sitting"`) cierra el paso.
5. **Métricas `noTR` (post-procesado):** las inferencias fuera de tiempo real (p. ej., arrugas del mantel o análisis facial de cierre) no bloquean la sesión y pueden publicarse en un subtopic propio como `neureye/vision/summary`.

### 3.6 Script mínimo de prueba en Python (`paho-mqtt`)

```python
import json, ssl, time
import paho.mqtt.client as mqtt

BROKER = "616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud"

client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, transport="websockets")
client.ws_set_options(path="/mqtt")
client.username_pw_set("neureye", "<PASSWORD_MQTT>")
client.tls_set(cert_reqs=ssl.CERT_REQUIRED)

client.on_message = lambda _c, _u, m: print(m.topic, m.payload.decode())
client.connect(BROKER, 8884, 60)
client.subscribe("neureye/assistant/state")
client.subscribe("neureye/assistant/outcomes")
client.loop_start()

# Ejemplo: completar el gesto de comer sopa (fase F0.4.1)
client.publish(
    "neureye/vision/events",
    json.dumps({
        "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "phase": "F0.4.1",
        "HAR": {"action": "eat_gesture"},
    }),
    qos=0,
)
time.sleep(2)
client.loop_stop()
```

Para comprobar la recepción en la aplicación web, abre **Configuración → Transporte MQTT**: los contadores `recibidos` y `procesados` aumentan en tiempo real.

---

## 4. Resolución rápida de incidencias (URJC y UAH)

| Síntoma | Causa habitual | Qué hacer |
| :--- | :--- | :--- |
| *«El servicio de voz no está disponible»* | El servicio de voz no ha terminado de arrancar o no responde. | Continuar temporalmente por entrada escrita o avisar al equipo técnico (ENG-US) para verificar el servicio de voz. |
| No se escucha al asistente tras pulsar «Activar voz» | El navegador bloqueó la reproducción automática de audio. | Pulsar el botón **«Reactivar audio»** que aparece en el panel de voz y comprobar el volumen del equipo. |
| El asistente no entiende voces muy suaves | Supresión de ruido agresiva del navegador. | Desmarcar **«Supresión de ruido del navegador»** en el panel de voz. |
| Marta habla demasiado rápido para el paciente | Ritmo por defecto. | Cambiar **Ritmo de voz** a **«Pausada»** o **«Muy pausada»** en directo. |
| El asistente no avanza con un mensaje MQTT de Visión | `phase` no coincide con la fase publicada en `neureye/assistant/state`, o el formato del detector no coincide con la tabla. | Consultar el mensaje retenido en `neureye/assistant/state`, verificar `phase` y revisar los contadores en **Configuración → Transporte MQTT** (`recibidos` / `procesados`). |
| Visión no está disponible durante una prueba clínica | Ensayo sin cámaras o caída temporal de Visión. | Utilizar el panel **Evaluación manual de actividad física (Hombre de paja)** y pulsar **«Registrar y avanzar»**; el protocolo continúa con normalidad y registra igualmente cada resultado. |
