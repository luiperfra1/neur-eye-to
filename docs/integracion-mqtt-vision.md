# Especificación de Integración MQTT · Subsistema de Visión (ENG-UAH) ↔ Asistente Conversacional (ENG-US)

**Proyecto:** NeurEYE · Actividad 01 «Poner la mesa para cuatro personas» (URJC v15)  
**Versión del contrato:** `1.0`

---

## 1. Arquitectura general y reparto de responsabilidades

1. **Subsistema de Visión (ENG-UAH)**: publica en tiempo real (`TR`) por MQTT las inferencias observables (`HAR`, `POSE`, `GE`, `HOI`, `OD`) asociadas a la fase activa.
2. **Asistente Conversacional (ENG-US)**:
   - Publica en tiempo real el **estado y la fase activa** (`neureye/assistant/state`, con `retain: true`) cada vez que comienza, avanza, se pausa o finaliza un paso del protocolo, indicando exactamente qué `phase` y qué `detectors` espera en ese instante.
   - Se suscribe a `neureye/vision/+` y traduce determinísticamente las inferencias de visión en eventos internos del protocolo:
     - **`milestone_reached`**: activa las preguntas de **doble tarea** mientras la persona realiza la acción motora.
     - **`task_completed`**: cierra automáticamente un paso físico cuando la acción observable se ha completado (incluso si el paciente no dice *«listo»* o *«ya está»*).
     - **`observation`**: registra observaciones clínicas en tiempo real sin interrumpir el paso (p. ej., levantarse al colocar servilletas en `F1.6.2` o ausencia de mirada a la nevera en `F0.2`).
     - **`task_not_completed` (temporización / rescate)**: **toda la temporización de rescate de la ADL la computa el asistente (ENG-US)**. Si no llega actividad observable dentro de la ventana de rescate del paso (90 s en tareas de mesa; 20–30 s en gestos/sillas) —o si Visión envía explícitamente inactividad—, el asistente emite automáticamente la repetición/rescate verbal pautado por TO-URJC.

---

## 2. Conexión al Broker MQTT (HiveMQ Cloud)

El broker compartido requiere **TLS activo** y validación de certificado:

| Parámetro | Valor (WebSockets TLS) | Valor alternativo (MQTT nativo TLS) |
| :--- | :--- | :--- |
| **Host** | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` | `616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud` |
| **Protocolo** | `wss://` | `mqtts://` |
| **Puerto** | `8884` | `8883` |
| **Basepath** | `/mqtt` | *(no aplica)* |
| **URL completa** | `wss://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8884/mqtt` | `mqtts://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8883` |
| **TLS / Certificado** | Obligatorio (`rejectUnauthorized: true`) | Obligatorio |
| **Credenciales** | Usuario `neureye` *(contraseña entregada por canal privado del equipo)* | Igual |
| **Tamaño máx. payload** | `65 536` bytes (UTF-8 JSON) | `65 536` bytes |

---

## 3. Topics MQTT

| Dirección | Topic | QoS / Retain | Propósito |
| :--- | :--- | :---: | :--- |
| **Visión → Asistente** | `neureye/vision/events` *(o cualquier subtopic `neureye/vision/<canal>`)* | QoS 0 o 1, `retain: false` | Envío de inferencias observables en tiempo real (`HAR`, `POSE`, `GE`, `HOI`, `OD`). El asistente escucha el comodín de un nivel `neureye/vision/+`. |
| **Asistente → Visión** | `neureye/assistant/state` | QoS 0, **`retain: true`** | Estado actual de la sesión y fase activa para que Visión sepa qué detectores ejecutar en cada momento. |
| **Asistente → Otros sistemas** | `neureye/assistant/outcomes` | QoS 0, `retain: false` | Resultado de cada acción física marcada manualmente por la terapeuta (modo «Hombre de paja») al registrar y avanzar. |

---

## 4. Mensaje Asistente → Visión (`neureye/assistant/state`)

Cada cambio de paso o estado publica un JSON retenido (**sin datos personales ni transcripciones**):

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
  "time": "2026-12-06T18:30:12.410Z"
}
```

- `status`: `"active" | "paused" | "completed" | "cancelled" | "error"`. Cuando pasa a `"completed"` o `"cancelled"`, `phase` y `nodeId` pasan a `null`.
- En el paso `4.1` (*Cubiertos*), el asistente publica inicialmente `"phase": "F1.5.1"` (*búsqueda*) y cambia automáticamente a `"phase": "F1.5.2"` (*colocación*) en cuanto se alcanza el cajón 3 (aceptando ambos códigos en todo momento).

### 4.1 Resultado de acciones marcadas manualmente (`neureye/assistant/outcomes`)

Cuando la terapeuta evalúa manualmente una tarea física (modo «Hombre de paja») y pulsa **«Registrar y avanzar»** (o simula un hito/observación), el asistente publica inmediatamente un evento no retenido en `neureye/assistant/outcomes` para sincronizar al resto de subsistemas:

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
  "time": "2026-12-07T12:33:10.420Z"
}
```

Valores posibles de `result`: `"completed" | "completed_with_errors" | "wrong_object" | "observation" | "not_completed" | "milestone"`.

---

## 5. Formato de Mensaje Visión → Asistente (`neureye/vision/events`)

El asistente acepta directamente la estructura JSON definida en la **Tabla MQTT por fase de ENG-UAH**, con campos opcionales adicionales para trazabilidad o señalización explícita:

```json
{
  "time": "2026-12-06T18:30:15.120Z",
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

### Campos soportados
- **`phase`** *(obligatorio, string)*: código de fase ENG-UAH (`"F0.1"`, `"F0.2"`, ..., `"F2.9.1"`). Se ignoran mensajes cuya `phase` no corresponda al paso activo.
- **`time`** *(recomendado, ISO-8601 string)*: instante de observación.
- **`evaluationId`** *(opcional, UUID)*: si se incluye, enruta el mensaje únicamente a esa sesión; si se omite (entorno de sala única), se enruta a la sesión activa en curso.
- **`eventId`** *(opcional, string)*: identificador único para deduplicación idempotente.
- **Bloques de detectores** *(todos opcionales según la fase)*:
  - `HAR`: `{ "action": "sitting" | "standing" | "walking" | "eat_gesture" | "cutting_gesture" | "table_review" | "idle" }`
  - `POSE`: `{ "zone": "initial_chair" | string, "body_position": "sitting" | "standing" }`
  - `GE`: `{ "target": "fridge" | "drawer_1" | "drawer_3" | "cabinet_2" | "table" }`
  - `HOI`: `{ "interaction": "raise" | "lower" | "open" | "close" | "carry" | "spread" | "place" | "fold" | "correct", "object": string, "object_id"?: string }`
  - `OD`: `{ "object": "chair" | "plate_flat" | "plate_deep" | "fork" | "knife" | "spoon" | "napkin" | "glass", "count": number }`
- **Señales explícitas opcionales** *(por si algún detector prefiere emitir conclusión de alto nivel)*:
  - `"completed": true` o `"status": "completed"` → fuerza `task_completed` en el paso motor actual.
  - `"inactive": true` o `"status": "inactive"` → dispara inmediatamente un escalón de rescate/repetición (`task_not_completed`).
  - `"observation": "no_fridge_gaze" | "unclassified_cutlery" | "stood_up"` → registra la observación clínica correspondiente.

---

## 6. Tabla completa de Handlers implementados por Fase

| Fase Visión (`phase`) | Nodo Asistente (`nodeId`) | Detectores esperados | Regla exacta en el Handler del Asistente | Efecto en el Protocolo |
| :--- | :--- | :--- | :--- | :--- |
| **`F0.1`** | `F0.1.saludo`, `F0.1.dolor` | `HAR(sitting)`, `POSE(initial_chair)` | `HAR.action="sitting"` o `POSE.zone="initial_chair"` | Registra postura inicial sentada en auditoría; el avance depende de la respuesta verbal. |
| **`F0.2`** | `F0.2` *(Imán nevera)* | `HAR`, `POSE`, `GE(fridge)` | `GE.target="fridge"` | Registra que miró a la nevera. **Si termina `F0.2` con cámara activa sin haber recibido nunca `GE.target="fridge"`**, registra automáticamente la observación clínica `F0.2.b01` (*No dirige la mirada hacia la nevera*). En `F0.2` nunca se repite la instrucción en voz alta por silencio. |
| **`F0.3`** | `F0.3.dia`, `F0.3.manana` | `HAR`, `POSE` | `HAR.action="standing"` | Registra bipedestación anticipada en auditoría; el avance es verbal. |
| **`F0.4.1`** | `F0.4.sopa` *(motor)* | `HAR`, `POSE` | `HAR.action="eat_gesture"` | **`task_completed`** → avanza automáticamente a `F0.4.pan` sin exigir que diga *«listo»*. Rescate tras 20 s sin actividad. |
| **`F0.4.2`** | `F0.4.pan` *(motor)* | `HAR`, `POSE` | `HAR.action="cutting_gesture"` | **`task_completed`** → avanza automáticamente a `F0.4.explicacion`. Rescate tras 20 s sin actividad. |
| **`F1.1.1`** | `1.1` *(Subir 2 sillas)* | `HAR`, `HOI`, `OD` | Acumula `HOI { interaction:"raise", object:"chair", object_id:"chair_1" / "chair_2" }` (2 sillas distintas) **o** `OD { object:"chair", count: 2 }` | Al llegar a **2 sillas subidas** (o `"completed": true`) → **`task_completed`**, avanza a `1.2`. Rescate tras 30 s sin actividad. |
| **`F1.1.2`** | `1.2` *(Bajar 2 sillas)* | `HAR`, `HOI`, `OD` | Acumula `HOI { interaction:"lower", object:"chair", object_id:"chair_1" / "chair_2" }` (2 sillas distintas) **o** `OD { object:"chair", count: 2 }` | Al llegar a **2 sillas bajadas** (o `"completed": true`) → **`task_completed`**, avanza a `1.3`. Rescate tras 30 s sin actividad. |
| **`F1.1.3`** | `1.3` *(Guardar cubiertos cajón 3)* | `HAR`, `POSE`, `GE(drawer_3)`, `HOI` | 1) `GE.target="drawer_3"` o `HOI { interaction:"open", object:"drawer", object_id:"drawer_3" }`<br>2) Cierre: `HOI { interaction:"close", object:"drawer", object_id:"drawer_3" }` (o `"completed": true`) | Marca apertura del cajón 3 y, al detectar **`close` del cajón 3** (o `"completed": true`), emite **`task_completed`** → avanza a `2.1`. Si recibe `"observation":"unclassified_cutlery"`, registra `1.3.b03`. Rescate a los **90 s**. |
| **`F1.2.1`** | `2.1` + Doble tarea `2.2.q1..q7` *(Mantel)* | `HAR`, `POSE`, `GE(drawer_1)`, `HOI` | 1) `GE.target="drawer_1"` **o** `HOI.open(drawer_1)` **o** `HOI { interaction:"carry", object:"tablecloth" }`<br>2) `HOI { interaction:"spread", object:"tablecloth" }` | 1) Dispara **hito de doble tarea `at_drawer_1`** → el asistente inicia las preguntas `2.2.q1..q7` durante el despliegue.<br>2) `spread` dispara **`task_completed`** de la parte motora (espera a cerrar el diálogo activo antes de pasar a `3.1`). Rescate a los **90 s**. |
| **`F1.3.1`** | `3.1` + Doble tarea `3.1.personas` *(Platos llanos)* | `GE(cabinet_2)`, `HAR`, `POSE`, `HOI`, `OD` | 1) `GE.target="cabinet_2"` **o** `HOI { interaction:"open", object:"cabinet", object_id:"cabinet_2" }`<br>2) 4 eventos `HOI { interaction:"place", object:"plate_flat" }` **o** `OD { object:"plate_flat", count: 4 }` | 1) Dispara **hito de doble tarea `opening_cabinet_2`** → pregunta `3.1.personas`.<br>2) Con **4 platos llanos** → **`task_completed`**, avanza a `3.2`. *(Si `OD` reporta `plate_deep >= 4` y `plate_flat == 0`, aplica rama de error `3.1.b03` → salta a `4.1`)*. Rescate a los **90 s**. |
| **`F1.4.1`** | `3.2` *(Platos hondos)* | `GE(cabinet_2)`, `HAR`, `POSE`, `HOI`, `OD` | 4 eventos `HOI { interaction:"place", object:"plate_deep" }` **o** `OD { object:"plate_deep", count: 4 }` | Con **4 platos hondos** colocados → **`task_completed`**, avanza a `4.1`. Rescate a los **90 s**. |
| **`F1.5.1`** | `4.1` + Doble tarea `4.2.q1..q4` *(Buscar cubiertos)* | `GE(drawer_3)`, `HAR`, `POSE`, `HOI` | `GE.target="drawer_3"` **o** `HOI { interaction:"open", object:"drawer", object_id:"drawer_3" }` | Dispara **hito de doble tarea `at_cutlery_drawer`** → inicia las preguntas `4.2.q1..q4` y cambia `phase` publicada a `F1.5.2`. |
| **`F1.5.2`** | `4.1` *(Colocar cubiertos)* | `HAR`, `POSE`, `OD` | Acumula recuentos `OD` para `"fork"`, `"knife"` y `"spoon"` | Cuando **`fork >= 4` Y `knife >= 4` Y `spoon >= 4`** (12 piezas, o `"completed": true`) → **`task_completed`**, avanza a `5.1` al concluir el diálogo. Rescate a los **90 s**. |
| **`F1.6.1`** | `5.1` *(Recoger servilletas y sentarse)* | `HAR`, `POSE`, `HOI` | 1) `HOI { interaction:"open", object:"drawer", object_id:"drawer_1" }` (o `carry: napkin`)<br>2) Posteriormente `HAR.action="sitting"` **o** `POSE.body_position="sitting"` | Cuando abre el cajón 1 / coge servilletas y **vuelve a sentarse** → **`task_completed`**, avanza a `5.2`. Rescate a los **90 s**. |
| **`F1.6.2`** | `5.2` *(Doblar y colocar servilletas sentado)* | `HAR`, `POSE`, `HOI`, `OD` | - Si `HAR.action="standing" \| "walking"` o `POSE.body_position="standing"`<br>- Fin: `OD { object:"napkin", count: 4 }` (o 4 eventos `HOI.place` de `napkin`) | - Si se levanta: registra observación clínica **`5.2.b02`** (*Se levanta para colocarlas*) sin cortar el paso.<br>- Con **4 servilletas** en mesa → **`task_completed`**, avanza a `6.1`. Rescate a los **90 s**. |
| **`F1.7.1`** | `6.1` + Doble tarea `6.2..6.4` *(Vasos)* | `GE(cabinet_2)`, `HAR`, `POSE`, `HOI`, `OD` | 1) `GE.target="cabinet_2"` **o** `HOI.open(cabinet_2)` **o** primer `HOI.place(glass)`<br>2) 4 eventos `HOI { interaction:"place", object:"glass" }` **o** `OD { object:"glass", count: 4 }` | 1) Dispara **hito de doble tarea `at_cabinet_2`** → inicia preguntas `6.2`, `6.3` (*nombre del asistente*), `6.4`.<br>2) Con **4 vasos** → **`task_completed`**, avanza a `7.1` tras el diálogo. Rescate a los **90 s**. |
| **`F2.8.1`** | `7.1` *(Revisión perimetral y sentarse)* | `HAR`, `POSE`, `GE(table)`, `HOI`, `OD` | 1) `HAR.action="table_review"` / `GE.target="table"` / `HOI { interaction:"correct", ... }`<br>2) `POSE { zone:"initial_chair", body_position:"sitting" }` (o `HAR.action="sitting"` tras revisar) | Registra la revisión y las correcciones (`HOI.correct`), y cuando la persona **vuelve a sentarse en la silla inicial** → **`task_completed`**, avanza al bloque conversacional sentado (`F2.1`). Rescate a los **90 s**. |
| **`F2.9.1`** | `F3.1` *(Memoria prospectiva final)* | `GE(fridge)` | `GE.target="fridge"` | Registra en auditoría `protocol.vision.f291.gaze_fridge` (orientación visual espontánea hacia la nevera al recordar el imán). |

---

## 7. Notas importantes para el equipo de Visión (ENG-UAH)

1. **Mensajes parciales o repetidos a alta frecuencia (idempotencia)**:
   - Podéis emitir `GE`, `HAR` o `POSE` de forma continua (p. ej. 1–5 Hz) sin problema: el asistente deduplica hitos (`milestone_reached`), observaciones (`5.2.b02`, `F0.2.b01`) y cierres (`task_completed`) por visita (`visitId`).
   - **Importante en eventos discretos `HOI` sin `OD`** (`place` de platos/vasos o `raise`/`lower` de sillas): si no enviáis el conteo total por `OD`, enviad **un único evento `HOI` por cada acción completada** (o incluid `object_id` único como `"chair_1"`, `"chair_2"`), o bien enviad el recuento acumulado en `OD` (`{"object": "plate_flat", "count": 4}`), que es totalmente idempotente frente a reenvíos.
2. **Cierre del cajón 3 en `F1.1.3` (*Guardar cubiertos*)**:
   - En la tabla de ejemplo aparecía la apertura `"HOI": {"interaction": "open", "object": "drawer", "object_id": "drawer_3"}`. Dado que la instrucción pide *«cuando los haya guardado todos, cierre el cajón»*, para que el asistente dé por terminada la tarea automáticamente por visión enviad al finalizar:
     ```json
     { "time": "...", "phase": "F1.1.3", "HOI": { "interaction": "close", "object": "drawer", "object_id": "drawer_3" } }
     ```
     *(o bien `{"time": "...", "phase": "F1.1.3", "completed": true}`)*.
3. **Sedestación al finalizar `F1.6.1` (*Recoger servilletas*) y `F2.8.1` (*Revisión de mesa*)**:
   - Ambos pasos terminan cuando la persona vuelve a sentarse, por lo que basta con emitir `{"phase": "F1.6.1", "POSE": {"zone": "initial_chair", "body_position": "sitting"}}` (o `"HAR": {"action": "sitting"}`) tras haber abierto el cajón / revisado la mesa.
4. **Inferencias `noTR` (post-procesado)**:
   - Las métricas marcadas como `noTR` en el documento v15 (arrugas del mantel, errores finos de lateralidad sin intervención, expresión facial final en cierre) no bloquean el diálogo en tiempo real, pero podéis publicarlas en un subtopic separado como `neureye/vision/summary` si deseáis centralizar el registro.

---

## 8. Ejemplo rápido de prueba desde Python (`paho-mqtt`)

```python
import json, ssl, time
import paho.mqtt.client as mqtt

BROKER = "616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud"

client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, transport="websockets")
client.ws_set_options(path="/mqtt")
client.username_pw_set("neureye", "<PASSWORD>")
client.tls_set(cert_reqs=ssl.CERT_REQUIRED)

def on_message(_c, _u, msg):
    print("Estado actual del asistente:", msg.topic, msg.payload.decode())

client.on_message = on_message
client.connect(BROKER, 8884, 60)
client.subscribe("neureye/assistant/state")
client.loop_start()

# Ejemplo: completar F0.4.1 (gesto de comer sopa)
payload = {
    "time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "phase": "F0.4.1",
    "HAR": {"action": "eat_gesture"}
}
client.publish("neureye/vision/events", json.dumps(payload), qos=0)
time.sleep(2)
client.loop_stop()
```
