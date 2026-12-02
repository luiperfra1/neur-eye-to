# Protocolo URJC «Poner la mesa» (Actividad 01)

Demostración técnica de un recorrido guiado. No es validación clínica ni produce puntuación global.

## Arquitectura
- Node es la única autoridad del recorrido (`server/protocol/`). El LLM nunca devuelve navegación.
- El paciente puede pedir repetición; no puede avanzar, retroceder ni terminar.
- Python (`services/conversation`) solo locuta (`/speak`) y propone una clasificación (`/classify`); Node valida el código contra el enum del nodo.
- Visión: manual desde el panel del terapeuta. MQTT desactivado (`server/protocol/mqtt.ts`), mapeo pendiente.

## Pendiente / simplificaciones
- Migración SQLite específica: hoy `protocolExecution` viaja en el JSON de la evaluación.
- Diferencias Word/PDF por revisar: 2.2 q3/q4 (marca con «no»), redacción F2.5, 5.2 desplegar/plegar.
- El camino `TTSSpeakFrame` del pipeline real no está probado.

## Ejecución en Mac (pipecat + visión manual)
```
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
export PROTOCOL_VISION_MODE=manual MQTT_ENABLED=false MQTT_PROCESS_EVENTS=false
npm run dev
```
Crear la evaluación con la escala «urjc-actividad01» y adaptador de voz `pipecat`.
