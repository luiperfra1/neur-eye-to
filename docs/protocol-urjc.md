# Protocolo URJC «Poner la mesa» (Actividad 01)

Demostración técnica de un recorrido guiado. No es validación clínica ni produce puntuación global.

## Arquitectura
- Node es la única autoridad del recorrido (`server/protocol/`). El LLM nunca devuelve navegación.
- El paciente puede pedir repetición; no puede avanzar, retroceder ni terminar.
- Python (`services/conversation`) solo locuta (`/speak`) y propone una clasificación (`/classify`); Node valida el código contra el enum del nodo.
- Visión: manual desde el panel del terapeuta. **MQTT no es operativo**: `server/protocol/mqtt.ts` es un stub sin topics ni payloads definidos; las marcas por esa vía quedarían `unknown`.
- Clasificación: primero determinista (`classifier.ts`: números, días, negaciones, autocorrecciones, resultados verbales de pasos motores); el LLM solo es respaldo y su resultado se descarta si el paso, la visita, la época o la pausa cambiaron.
- Marcas condicionales (`guards.ts`): solo se marcan `observed` si la condición aplica; si no aplica → `not_observed`; si no es evaluable → `unknown`.
- Identidad STT: Python no conoce el paso; Node ata cada transcripción al paso vigente cuando empezó el habla (`patient.speech_started`). Limitación: un habla nueva en otro paso puede sobrescribir el sello de una transcripción tardía.
- Mientras se clasifica la respuesta, la ventana de silencio queda retenida; una locución interrumpida se retira de pendientes. Una clasificación fallida o ininteligible no reabre repeticiones automáticas: actúa la terapeuta.
- Tras cerrar la evaluación, el panel muestra el recorrido guardado en solo lectura (si la definición no coincide, solo una nota).

## Pendiente / simplificaciones
- Migración SQLite específica: hoy `protocolExecution` viaja en el JSON de la evaluación.
- No validado con voz, modelos ni clínicamente; el camino real de `UserStartedSpeakingFrame` no está probado en un pipeline real.
- Diferencias Word/PDF por revisar: 2.2 q3/q4 (marca con «no»), redacción F2.5, 5.2 desplegar/plegar.
- El camino `TTSSpeakFrame` del pipeline real no está probado.

## Ejecución en Mac (pipecat + visión manual)
```
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
export PROTOCOL_VISION_MODE=manual MQTT_ENABLED=false MQTT_PROCESS_EVENTS=false
npm run dev
```
Crear la evaluación con la escala «urjc-actividad01» y adaptador de voz `pipecat`.
