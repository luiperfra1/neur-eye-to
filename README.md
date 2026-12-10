# NEUR-EYE TOS

Aplicación de terapia ocupacional del ecosistema NEUR-EYE. Guía a la persona evaluada por voz o texto en la **Actividad 01 «Poner la mesa para cuatro personas» (protocolo URJC v15)**, se coordina con el subsistema de visión por MQTT y deja a la terapeuta el control de la sesión.

> **Prototipo de investigación pendiente de validación clínica y de seguridad. Utilízalo solo con datos ficticios.** No administra ni puntúa ninguna escala clínica validada y no ofrece diagnóstico.

El nombre visible es **NEUR-EYE TOS**. La carpeta y el repositorio mantienen el identificador `neur-eye-to`.

[![Ver la prueba de funcionamiento de NEUR-EYE TOS](docs/demo/portada.jpg)](docs/demo/NEUR-EYE-TOS-prueba-funcionamiento.mp4)

[Vídeo de demostración](docs/demo/NEUR-EYE-TOS-prueba-funcionamiento.mp4) (1:46, sin audio, grabado con el simulador). [Detalles de la grabación](docs/demo/README.md).

## Contenido

- [Funcionalidades](#funcionalidades)
- [Arranque rápido (simulador, sin IA)](#arranque-rápido-simulador-sin-ia)
- [Voz real y protocolo URJC](#voz-real-y-protocolo-urjc)
- [Integración con visión (MQTT)](#integración-con-visión-mqtt)
- [Configuración](#configuración)
- [Pruebas](#pruebas)
- [Despliegue en servidor](#despliegue-en-servidor)
- [Estructura del repositorio](#estructura-del-repositorio)
- [Documentación](#documentación)
- [Límites conocidos](#límites-conocidos)

## Funcionalidades

| Módulo                         | Qué ofrece                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Inicio**                     | Métricas calculadas a partir de los registros reales del prototipo y acceso a la sesión abierta.                                                         |
| **Pacientes**                  | Alta, edición, búsqueda, filtros y archivo de fichas seudonimizadas (código, alias, dificultades y adaptaciones).                                        |
| **Evaluación guiada URJC v15** | Recorrido de las fases `F0`–`F3` con doble tarea, control del dolor, memoria prospectiva y rescates automáticos ante silencio o inactividad.             |
| **Voz en tiempo real**         | Reconocimiento de voz con Whisper, diálogo conversacional o estricto con Gemini u Ollama y síntesis en español con Phonon, con ritmo de habla ajustable. |
| **Modo «Hombre de paja»**      | La terapeuta marca el resultado de cada tarea física cuando visión no está conectada; el resultado se publica por MQTT.                                  |
| **Integración MQTT**           | Recepción de eventos del subsistema de visión (UAH) y publicación del estado y de los resultados del asistente.                                          |
| **Historial y exportación**    | Detalle de las sesiones, observaciones de la terapeuta y exportación en JSON, CSV o impresión.                                                           |
| **Configuración**              | Conservación de transcripciones (1 a 365 días), estado de la voz y de MQTT y auditoría sin contenido conversacional.                                     |

Principios de diseño:

- **Node es la única autoridad del recorrido.** El LLM solo locuta y propone clasificaciones, que Node valida contra las opciones de cada paso. El modelo nunca decide la navegación.
- **Una sola evaluación abierta en toda la instalación.** Si se reinicia el proceso, la sesión abierta queda marcada como interrumpida y no se reconstruye.
- **Sin dependencias externas en el modo por defecto.** El simulador (`CONVERSATION_MODE=mock`) no necesita claves, GPU, Docker ni bases de datos externas.

## Arranque rápido (simulador, sin IA)

Requisitos: **Node.js 24.13 o superior**, npm y Git.

```bash
npm ci
npm run dev
```

Abre **http://127.0.0.1:4310**. En el primer acceso crea la cuenta local con una contraseña de al menos 12 caracteres. No hay contraseña por defecto. El alta inicial solo está disponible desde loopback y se desactiva cuando ya existe una cuenta.

- En Windows usa `npm.cmd` en lugar de `npm`.
- El aviso experimental de `node:sqlite` es normal. Esa API forma parte de Node y no requiere módulos nativos.
- Compilación de producción: `npm run build && npm start`.

Recorrido de prueba:

1. En **Inicio**, carga los pacientes ficticios o crea uno en **Pacientes → Nuevo paciente**.
2. Abre la ficha, pulsa **Iniciar prueba** y confirma.
3. Escribe mensajes y prueba **Pausar**, **Reanudar**, **Probar desconexión** y **Reconectar**. La reconexión nunca reenvía mensajes automáticamente.
4. Termina con **Finalizar prueba → Confirmar cierre** y consulta el detalle en el historial.

## Voz real y protocolo URJC

Con `CONVERSATION_MODE=pipecat`, Node delega la voz en un servicio Python privado ([services/conversation/](services/conversation/)) basado en Pipecat. El servicio no accede a SQLite ni guarda audio.

Requisitos adicionales: Python 3.12 y un LLM, que puede ser Ollama en local (por ejemplo `qwen2.5:7b-instruct`) o la API de Gemini, esta última solo con datos ficticios. Whisper funciona con `cuda`, `cpu` o `mlx` (Apple Silicon).

```bash
# 1. Entorno Python (en macOS añade -r services/conversation/requirements.macos.in para MLX)
python3.12 -m venv .venv
.venv/bin/pip install -r services/conversation/requirements.in

# 2. En .env: CONVERSATION_MODE=pipecat, CONVERSATION_SERVICE_URL=http://127.0.0.1:8766
#    y el mismo CONVERSATION_INTERNAL_TOKEN (≥ 32 caracteres aleatorios) para Node y Python.

# 3. Servicio de voz (un solo worker; espera hasta que /health/ready responda)
.venv/bin/python -I -m uvicorn app:create_app --factory \
  --app-dir services/conversation --env-file .env \
  --host 127.0.0.1 --port 8766 --workers 1

# 4. En otra terminal, la aplicación. Sin visión conectada, en modo manual:
PROTOCOL_VISION_MODE=manual MQTT_ENABLED=false npm run dev
```

Crea la evaluación con la escala **«urjc-actividad01»**. El micrófono solo se solicita al pulsar **Activar voz** y el texto escrito sigue disponible si falla el audio. Las fases y los ritmos del protocolo se describen en [docs/protocol-urjc.md](docs/protocol-urjc.md) y el contrato Node ↔ Python en [docs/conversation-integration.md](docs/conversation-integration.md).

## Integración con visión (MQTT)

| Dirección              | Topic                        | Contenido                                                            |
| ---------------------- | ---------------------------- | -------------------------------------------------------------------- |
| Visión → asistente     | `neureye/vision/+`           | Eventos observables (por ejemplo, el gesto de comer sopa completado) |
| Asistente → visión     | `neureye/assistant/state`    | Fase activa y lo que se espera observar                              |
| Asistente → ecosistema | `neureye/assistant/outcomes` | Resultados marcados manualmente con el modo Hombre de paja           |

Para activarla, define `MQTT_ENABLED=true`, `MQTT_URL`, `MQTT_USERNAME` y `MQTT_PASSWORD`. Con `MQTT_PROCESS_EVENTS=true` el protocolo pasa a usar la visión por MQTT. Los contratos JSON, la tabla de handlers por fase y un cliente de ejemplo en Python están en [docs/integracion-mqtt-vision.md](docs/integracion-mqtt-vision.md).

## Configuración

Copia `.env.example` a `.env`. El archivo solo lo lee el servidor y nunca llega al navegador. No pongas secretos en variables con prefijo `VITE_`.

| Variable                                                   | Por defecto                 | Uso                                                         |
| ---------------------------------------------------------- | --------------------------- | ----------------------------------------------------------- |
| `PORT`                                                     | `4310`                      | Puerto HTTP local                                           |
| `DATABASE_PATH`                                            | `./data/neur-eye-to.sqlite` | Base de datos SQLite                                        |
| `COOKIE_SECURE`                                            | `false`                     | Actívala solo con HTTPS                                     |
| `CONVERSATION_MODE`                                        | `mock`                      | `mock` (simulador) o `pipecat` (voz real)                   |
| `CONVERSATION_SERVICE_URL` / `CONVERSATION_INTERNAL_TOKEN` | —                           | Conexión privada con el servicio Python                     |
| `LLM_PROVIDER` / `LLM_MODEL` / `GEMINI_API_KEY`            | `auto`                      | Elección del LLM (Gemini, con Ollama como respaldo)         |
| `WHISPER_DEVICE` / `WHISPER_MODEL`                         | — / `large-v3-turbo`        | Reconocimiento de voz                                       |
| `PHONON_VOICE` / `PHONON_DURATION_DELTA`                   | `Alicia` / —                | Voz y ritmo de la síntesis                                  |
| `PROTOCOL_*`                                               | ver `.env.example`          | Tiempos de espera, recordatorios, rescates y modo de visión |
| `MQTT_*`                                                   | desactivado                 | Broker, topics y límites de mensaje                         |
| `PUBLIC_BASE_PATH` / `PUBLIC_ORIGIN` / `STATIC_DIR`        | `/`                         | Publicación bajo un prefijo, por ejemplo `/ocupacional/`    |

La lista completa, con comentarios, está en [.env.example](.env.example).

**Conservación de datos.** La política de transcripciones se configura en **Configuración** y se aplica al arrancar y después cada hora. `npm run purge` muestra qué se borraría y `npm run purge -- --apply` lo borra.

## Pruebas

```bash
npm run check                  # TypeScript
npm test                       # dominio, API y voz con servicio Python simulado
npm run build
npx playwright install chromium  # una vez por equipo
npm run test:e2e               # recorrido completo e informe clínico en navegador
npm run test:e2e:voice         # voz con micrófono falso y prefijo /ocupacional/

# Servicio Python
cd services/conversation
pip install -r requirements.in -r requirements-dev.txt && pytest
```

Las pruebas usan bases temporales y datos ficticios, y no modifican `data/neur-eye-to.sqlite`. La integración continua ([.github/workflows/ci.yml](.github/workflows/ci.yml)) ejecuta `check`, `test` y `test:e2e` en cada push. Más información en [docs/verification.md](docs/verification.md).

## Despliegue en servidor

El servidor escucha deliberadamente solo en `127.0.0.1`. No lo expongas directamente a Internet: publícalo detrás de Nginx con HTTPS.

- Primer despliegue (Linux con GPU, systemd, Ollama y Nginx bajo `/ocupacional/`): [docs/Guia_Despliegue_NEUREYE_TO_Mac_Linux.md](docs/Guia_Despliegue_NEUREYE_TO_Mac_Linux.md)
- Actualizaciones, logs y vuelta atrás: [docs/despliegue-rapido-servidor.md](docs/despliegue-rapido-servidor.md)
- Ejemplo de Nginx: [docs/nginx-ocupacional.example.conf](docs/nginx-ocupacional.example.conf)

Con un prefijo, compila con `PUBLIC_BASE_PATH=/ocupacional/ npm run build`. En producción el alta inicial por HTTP está desactivada, así que el primer usuario se crea con:

```bash
NEUR_EYE_ADMIN_PASSWORD='…' npx tsx scripts/bootstrap-admin.ts <usuario> "<nombre>"
```

## Estructura del repositorio

```text
src/                     Cliente React + TypeScript (Vite): vistas, voz y cliente HTTP
shared/                  Tipos y esquemas Zod comunes a cliente y servidor
server/                  API Express, autenticación, SQLite y sesiones (SSE)
server/protocol/         Motor del protocolo URJC: reductor, diálogo, clasificador y MQTT
server/conversation/     Adaptadores de conversación (simulador y Pipecat) y pasarela de audio
services/conversation/   Servicio Python de voz: Pipecat, Whisper, LLM y Phonon
config/protocols/        Definición del protocolo URJC Actividad 01
config/scales/           Catálogo versionado de escalas
prompts/v1/              Módulos de prompts editables y versionados
scripts/                 Alta de administrador, purga y generación del protocolo
tests/  e2e/             Pruebas de dominio/API y de navegador (Playwright)
docs/                    Manuales, arquitectura, integración y despliegue
```

## Documentación

| Para                                        | Documento                                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Equipos clínico (URJC) y de visión (UAH)    | [Manual de uso, funcionalidades e integración](docs/manual-integracion-y-uso-UAH-URJC.md) |
| Protocolo URJC y comportamiento del diálogo | [docs/protocol-urjc.md](docs/protocol-urjc.md)                                            |
| Contrato MQTT con visión                    | [docs/integracion-mqtt-vision.md](docs/integracion-mqtt-vision.md)                        |
| Arquitectura y modelo de datos              | [docs/architecture.md](docs/architecture.md)                                              |
| Servicio de voz y adaptadores               | [docs/conversation-integration.md](docs/conversation-integration.md)                      |
| Prompts y escalas                           | [docs/prompts.md](docs/prompts.md) · [docs/scales.md](docs/scales.md)                     |
| Privacidad y seguridad                      | [docs/privacy-security.md](docs/privacy-security.md)                                      |
| Atribuciones                                | [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)                                          |

## Límites conocidos

Pendiente: validación clínica y de seguridad, pruebas de voz y accesibilidad con usuarios reales, autenticación institucional y permisos multiusuario, cifrado en reposo, revisión de protección de datos, copias de seguridad y estrategia de recuperación. La cancelación de la síntesis de voz es cooperativa y el comportamiento de los modelos no está validado. Estas medidas técnicas no implican conformidad con el RGPD ni aptitud para uso clínico.
