# NEUR-EYE TOS

Aplicación independiente de terapia ocupacional del ecosistema NEUR-EYE. **Prototipo de investigación pendiente de validación clínica y de seguridad.** Solo datos ficticios. Por defecto el asistente es un simulador técnico por texto; con `CONVERSATION_MODE=pipecat` se usa el servicio de voz privado (ver `docs/conversation-integration.md`). En ningún caso se administra ni puntúa una escala clínica validada.

El nombre visible es **NEUR-EYE TOS**. La carpeta y el repositorio conservan el identificador `neur-eye-to`.

## Vídeo de demostración

[![Ver la prueba de funcionamiento de NEUR-EYE TOS](docs/demo/portada.jpg)](docs/demo/NEUR-EYE-TOS-prueba-funcionamiento.mp4)

[Ver o descargar el vídeo MP4](docs/demo/NEUR-EYE-TOS-prueba-funcionamiento.mp4) · 1:46 · Rótulos en español · Sin audio.

Grabación real con pacientes ficticios: creación y edición de ficha, interacción simulada, pausa, reanudación, desconexión, recuperación, cierre y consulta del historial. [Detalles y comprobaciones](docs/demo/README.md).

## Ejecutar en Windows

Requisitos: Node.js **24.13 o superior**, npm y Git. No hacen falta Docker, bases de datos externas ni claves de IA.

```powershell
cd C:\Users\maner\Desktop\ESTUDIOS\neur-eye-to
npm.cmd ci
npm.cmd run dev
```

Abre **http://127.0.0.1:4310**. En el primer acceso crea tu cuenta local con una contraseña de al menos 12 caracteres. No existe una contraseña por defecto. El alta inicial solo está disponible en loopback y se deshabilita después de crear la cuenta. No es un sistema multiusuario.

En otros sistemas usa `npm` en lugar de `npm.cmd`. La advertencia experimental de `node:sqlite` en Node 24.13 es esperable; esta API forma parte de Node y no requiere módulos nativos adicionales.

Para servir la compilación de producción:

```powershell
npm.cmd run build
npm.cmd start
```

Detén el proceso anterior antes de arrancar otro en el mismo puerto. No expongas directamente el prototipo en Internet. El servidor escucha deliberadamente en `127.0.0.1`; para utilizar una tablet física consulta [privacidad y despliegue](docs/privacy-security.md).

## Demostración completa

1. Crea la cuenta local. En Inicio puedes cargar cuatro pacientes ficticios de forma explícita o crear uno nuevo.
2. **Pacientes → Nuevo paciente**: introduce código seudónimo y alias. Edad, contexto, observaciones, dificultades y adaptaciones son opcionales.
3. Abre la ficha y pulsa **Iniciar prueba**. La única prueba disponible es **Demostración conversacional**.
4. Confirma el inicio. La conversación es temporal salvo que hayas habilitado su conservación en Configuración y la marques expresamente para esa sesión.
5. Escribe «continuar» o cualquier mensaje ficticio. El simulador acusa recibo sin interpretar ni puntuar el texto.
6. Prueba **Pausar**, **Reanudar**, **Probar desconexión** y **Reconectar**. La reconexión nunca reenvía mensajes automáticamente.
7. Pulsa **Finalizar prueba → Confirmar cierre**. Se detienen las respuestas pendientes y queda el registro en el historial.
8. Consulta el detalle y guarda observaciones de la terapeuta. También puedes cancelar o interrumpir una sesión; ambos estados permanecen trazados.

El sistema admite **una sola evaluación abierta en toda la instalación**. Es una decisión intencional de seguridad para esta versión de un solo puesto. El botón «Sesión abierta» permite recuperar sus controles. Salir de la pantalla de sesión o perder el canal de eventos pausa la interacción tras 1,5 segundos sin suscriptores. Un reinicio del proceso marca cualquier sesión abierta como interrumpida; no intenta reconstruir un asistente en ejecución.

## Qué incluye

- Inicio con métricas derivadas de registros reales del prototipo, sin cifras precargadas ni tendencias inventadas.
- Alta, edición, búsqueda, filtros, archivo/restauración y ficha del paciente.
- Historial y detalle con estado, fecha, terapeuta, duración activa, observaciones y política de transcripción de la sesión.
- Interfaz adaptable a escritorio, tablet y móvil, navegación táctil, diálogo con foco contenido, etiquetas accesibles y reducción de movimiento.
- API autenticada, validación estricta, cookies HttpOnly/SameSite, protección de mutaciones, limitación de intentos y cabeceras de seguridad.
- SQLite local, catálogo de escalas versionado, cinco módulos de prompts, adaptador desacoplado y eventos SSE.
- Auditoría sin contenido de conversaciones y conservación configurable de 1 a 365 días.
- Pruebas de dominio, API y navegador aislado.

## Arquitectura y decisiones

**React + TypeScript estricto + Vite** para el cliente; **Express + Node.js + SQLite** para API y persistencia. Comparten tipos y esquemas Zod. Un mismo origen sirve cliente, API y SSE, sin CORS ni tokens en almacenamiento del navegador. La aplicación no depende de servicios externos para funcionar después de la instalación.

Se revisó el repositorio hermano `neur_eye_fisio` sin modificarlo. Se conservaron React/TypeScript, la separación cliente/servidor, la paleta clínica azul petróleo/turquesa, esquinas redondeadas y navegación lateral. Se reutilizó su icono NeurEYE con atribución en [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). El mockup suministrado orientó la composición de las vistas. Se eligió web responsive en lugar de Expo para ejecutar en cualquier navegador de tablet, y SQLite en lugar de PostgreSQL para evitar infraestructura adicional en esta demostración local. El módulo de persistencia concentra la futura migración.

```text
src/                         Interfaz React, cliente HTTP y vistas
shared/domain.ts             Tipos, estados y validación de pacientes
server/app.ts                Rutas HTTP, límites y controles de acceso
server/auth.ts               Cuenta local, contraseñas y cookies
server/database.ts           Repositorios SQLite, auditoría y conservación
server/sessions.ts           Coordinador del ciclo de vida de evaluación
server/conversation/         Contrato de integración y simulador
server/prompts.ts            Composición de prompts y contexto mínimo
config/scales/               Catálogo independiente de escalas
prompts/v1/                  Cinco módulos editables y versionados
tests/                       Pruebas de dominio y API
e2e/                         Recorrido y revisión visual con Playwright
docs/                        Arquitectura, integración, seguridad y verificación
```

## Configuración

Opcionalmente copia `.env.example` a `.env`. Se carga solo en el servidor; nunca se incorpora al cliente.

| Variable        | Valor por defecto           | Uso                                                             |
| --------------- | --------------------------- | --------------------------------------------------------------- |
| `PORT`          | `4310`                      | Puerto HTTP local                                               |
| `DATABASE_PATH` | `./data/neur-eye-to.sqlite` | Base de datos local, relativa al directorio de ejecución        |
| `COOKIE_SECURE` | `false`                     | Activar únicamente con HTTPS; con HTTP impediría iniciar sesión |

No se requiere ninguna credencial externa. `.env`, credenciales, bases de datos y sus archivos auxiliares, copias locales, registros, dependencias, cachés, trazas y artefactos de pruebas están excluidos de Git. La demo revisada de `docs/demo/` se incluye expresamente; las grabaciones en bruto y los datos usados para generarla permanecen en `artifacts/`, sin versionar. No añadas claves a variables con prefijo `VITE_`, que se publican en el navegador.

La política de transcripciones y conservación se modifica desde **Configuración**. La autorización se captura al crear cada evaluación; cambiar la opción global afecta a nuevas sesiones, sin revocar automáticamente autorizaciones anteriores. La limpieza se ejecuta al arrancar y cada hora. Para inspeccionarla sin borrar datos:

```powershell
npm.cmd run purge
# Aplicar explícitamente la política guardada en SQLite:
npm.cmd run purge -- --apply
```

Se eliminan evaluaciones cerradas anteriores al plazo y pacientes archivados antiguos sin evaluaciones restantes. Los pacientes activos permanecen. La política no elimina copias de seguridad ni garantiza borrado forense del archivo SQLite.

## Validación

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build
npm.cmd audit
# Una vez por equipo, para las pruebas de navegador:
npx.cmd playwright install chromium
npm.cmd run test:e2e
npm.cmd run test:e2e:voice   # voz con micrófono falso, servicio Python simulado y prefijo /ocupacional/
```

Las pruebas usan bases temporales separadas y exclusivamente datos ficticios. No emplean ni modifican `data/neur-eye-to.sqlite`. [Informe de verificación](docs/verification.md).

## Conectar el sistema conversacional del proyecto

Implementa `ConversationAdapter` en un nuevo módulo de `server/conversation/` e inyéctalo con la factoría de `Sessions`. Mantén `MockAdapter` para desarrollo. El contrato recibe instrucciones de sistema separadas de contexto estructurado y mensajes del paciente. Implementa cancelación efectiva, cierre de audio/red, eventos tipados y reconexión supervisada. No basta con cambiar el prompt.

La integración real y el modo clínico permanecen deliberadamente deshabilitados. Lee la [guía de integración](docs/conversation-integration.md), los [prompts](docs/prompts.md) y la [guía de escalas](docs/scales.md) antes de conectarlos.

## Voz en la interfaz y prefijo `/ocupacional/`

- El micrófono solo se solicita al pulsar «Activar voz» (nunca al cargar la página). Captura en un AudioWorklet con remuestreo continuo a PCM16 mono 16 kHz (tramas de 640 bytes) y reproduce PCM16 24 kHz con cola programada. «Detener voz» no pausa la evaluación; pausar, finalizar, cancelar o cerrar sesión liberan micrófono, contextos y sockets primero en local. El texto escrito sigue disponible si falla el audio.
- Bajo el prefijo público compila con `PUBLIC_BASE_PATH=/ocupacional/ npm run build` (por defecto `/`) y define `PUBLIC_ORIGIN`, `STATIC_DIR` si el build está fuera de `dist` y `PUBLIC_BASE_PATH` en el servidor. Todas las URL (API, SSE, WebSocket, worklet, imagen) se derivan de `publicUrl` en `src/api.ts`. La cookie es `neur_eye_tos_session` con `Path=/ocupacional`. Ejemplo de Nginx: [docs/nginx-ocupacional.example.conf](docs/nginx-ocupacional.example.conf).
- En producción o con `PUBLIC_ORIGIN` el alta inicial por HTTP está desactivada (404); crea el primer usuario con `NEUR_EYE_ADMIN_PASSWORD=… npx tsx scripts/bootstrap-admin.ts <usuario> "<nombre>"`.

## Documentación y límites

- [Arquitectura y modelo de datos](docs/architecture.md)
- [Integración del sistema conversacional](docs/conversation-integration.md)
- [Diseño y mantenimiento de prompts](docs/prompts.md)
- [Incorporación de nuevas escalas](docs/scales.md)
- [Privacidad, seguridad y límites de despliegue](docs/privacy-security.md)
- [Verificación](docs/verification.md)

Pendiente: escala concreta y autorización metodológica, adaptador del equipo, voz y accesibilidad con usuarios reales, validación clínica y de seguridad, autenticación institucional y permisos multiusuario, cifrado en reposo, infraestructura HTTPS para dispositivos físicos, revisión de protección de datos, copias de seguridad y estrategia de recuperación. No se afirma conformidad RGPD ni aptitud clínica por disponer de estas medidas técnicas.
