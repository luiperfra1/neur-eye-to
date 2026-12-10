# Privacidad y seguridad del prototipo

**Solo datos ficticios. Pendiente de validación clínica y de seguridad.** Estas medidas técnicas son una base de desarrollo, no una afirmación de conformidad normativa ni habilitación para tratar datos sanitarios reales.

## Medidas implementadas

- Minimización: código seudónimo y alias obligatorios; franjas de edad opcionales; sin DNI, dirección, contacto o fecha exacta de nacimiento. Las notas y el contexto son opcionales y tienen límites.
- Una cuenta local de terapeuta, alta inicial solo en loopback y deshabilitada al existir usuario. Contraseñas con sal aleatoria y scrypt. Sin contraseñas por defecto ni recuperación remota.
- Token de sesión aleatorio de 256 bits; solo se guarda su hash SHA-256 en SQLite. Cookie HttpOnly, SameSite=Strict, vencimiento absoluto 12 horas, Secure configurable para HTTPS. Sin tokens en localStorage/sessionStorage.
- Todos los datos y eventos de pacientes requieren sesión válida. SSE verifica caducidad cada 10 segundos y cierra conexiones caducadas. La cuenta representa un único puesto, con acceso al conjunto de datos de esa instalación.
- Sin CORS; las mutaciones requieren JSON y cabecera `X-Neur-Eye: 1`; si existe Origin, debe coincidir con el origen del servidor. No se confía en cabeceras de proxy.
- Ocho intentos fallidos de acceso por IP en 15 minutos. El límite vive en memoria y se reinicia al arrancar; no es un mecanismo de defensa para un servicio público.
- Validación estricta Zod, límite de cuerpo 32 KiB (160 KiB solo en la edición del informe clínico), consultas parametrizadas, renderizado de texto sin HTML, errores genéricos y ausencia de registros de cuerpos/conversaciones.
- Cabeceras de seguridad Helmet; CSP en producción; Permissions-Policy limita el micrófono al propio origen y deshabilita cámara y geolocalización. Solo el modo de voz (`CONVERSATION_MODE=pipecat`) pide el micrófono, y únicamente cuando la terapeuta pulsa «Activar voz». El modo desarrollo permite los recursos necesarios para Vite y no se debe publicar.
- Conversación solo en memoria inicialmente. Conservarla exige habilitación global y consentimiento/configuración explícitos por sesión.
- Identidad y textos libres excluidos del contexto del adaptador; datos e instrucciones de sistema separados; listas cerradas para dificultades/adaptaciones. Sin herramientas ni acciones externas del simulador.
- Auditoría de acciones con IDs, actor y fecha. No incluye texto clínico, contraseñas ni datos del proveedor. Conservación **indefinida por defecto**. Puede fijarse un plazo de 1 a 365 días en Configuración. Con un plazo, al arrancar y cada hora se eliminan las evaluaciones cerradas anteriores a él, las fichas archivadas sin historial restante y la auditoría antigua; las sesiones de acceso caducadas se eliminan siempre. Las instalaciones con el antiguo valor por defecto (30 días) pasan una vez a conservación indefinida; otro plazo elegido se respeta. Las evaluaciones con informe clínico firmado son registro clínico y no se eliminan: se conservan con su paciente, su transcripción si se autorizó y la auditoría de su informe. Su borrado debe decidirse según la política de historia clínica de la institución.
- Datos de aplicación, archivos `.env`, SQLite, dependencias, cachés y artefactos de pruebas excluidos de Git. Los ejemplos son ficticios y se cargan solo al solicitarlo.

- Grabación de audio (solo modo de voz): requiere el permiso global «Permitir grabar el audio de las sesiones de voz» (activo por defecto) y la casilla «Grabar el audio de esta evaluación», que aparece marcada al iniciar cada evaluación y la terapeuta puede desmarcar. Un indicador rojo «Grabando audio» está visible mientras se graba. Se graban la persona (canal izquierdo) y el asistente (canal derecho), tal como se oyen en la sesión. Lo graba el navegador (WebM/Opus, unos 3–5 MB por 15 minutos) y lo sube a Node en trozos de 4 segundos mientras dura la sesión; el servicio de voz no guarda audio. Los archivos se guardan sin cifrar en `RECORDINGS_DIR` (por defecto, carpeta `recordings` junto a la base), una carpeta por evaluación, con un límite de 300 MB por evaluación. Solo se escuchan con sesión iniciada, desde la pestaña «Conversación» de la evaluación. Son datos de salud y voz identificable: se borran con su evaluación (conservación) y no se exportan en el JSON. La auditoría registra el inicio de cada parte, nunca su contenido. Las copias de seguridad de SQLite no incluyen esta carpeta.
- Indicadores de habla (`SPEECH_FEATURES`, activos por defecto): el servicio de voz mide el audio que ya recibe el reconocedor, sin guardarlo. La evaluación conserva solo números por turno: tiempos, pausas, tono, intensidad, relación armónicos-ruido, señal/ruido, núcleos silábicos, reparto del espectro de modulación, número y duración de las repeticiones oídas, confianza del reconocimiento y recuentos de palabras, sílabas, titubeos, repeticiones, fragmentos de palabra y repeticiones enfáticas. Lleva además el paso del protocolo y la hora. **No se guardan ni el audio ni las palabras**, tampoco cuando no se conservan las transcripciones. Estos números no se envían por SSE a la vista en directo. Sí aparecen en `GET /api/evaluations/:id` y en la exportación JSON, como el resto de la evaluación. Son datos de salud derivados de la voz: tienen la misma protección que la evaluación y se borran con ella. El modelo del informe recibe los valores agregados, nunca los turnos. La escucha adaptada al habla guarda en la evaluación solo si está activa, quién o qué la activó y los nombres de las marcas que la motivaron («habla muy lenta»…), sin audio ni palabras.
- Modelo de lenguaje: se elige en Configuración entre un modelo local de Ollama (nada sale del servidor) y Gemini (las frases de la conversación van a Google; solo con datos ficticios). La clave de Gemini solo se lee del `.env` del servicio de voz; la interfaz nunca la recibe ni la guarda. El cambio se rechaza con una evaluación en curso y queda en la auditoría (`conversation.llm_changed`).
- Informe clínico: los hallazgos los calculan reglas en Node. Al modelo solo llegan hechos seudonimizados (sin alias, código, nombre de la terapeuta ni fechas; las valoraciones previas se nombran como «hace N meses»). Por defecto (`REPORT_LLM=local`) los redacta Ollama en el propio servidor; `active` los enviaría al proveedor configurado, Gemini incluido. Firmar el borrador lo congela con el nombre de la terapeuta, la fecha y un hash SHA-256 del contenido; queda en la auditoría.

La política global de conservación de transcripciones se aplica a nuevas sesiones. Las autorizaciones capturadas por sesiones existentes se mantienen; no hay una función de revocación y purga inmediata de una transcripción individual en esta versión.

## Datos en reposo y copias

SQLite no está cifrado por la aplicación. Quien tenga acceso al archivo puede leerlo. Se requieren cuentas del sistema con permisos mínimos, cifrado del disco, bloqueo de estación y copias cifradas antes de cualquier piloto con datos reales. El borrado SQLite no garantiza eliminación forense en disco, WAL, copias o snapshots; debe integrarse en la política institucional. No compartas la carpeta `data/` ni incluyas bases en incidencias o capturas.

El prototipo no gestiona copias de seguridad. Para datos ficticios, detén la aplicación antes de copiar la carpeta de datos o usa la API de copia de SQLite si desarrollas una operación en caliente. La conservación no elimina backups externos. No borres la base original para recuperar credenciales sin una copia y un procedimiento administrativo.

## Tablet física y publicación

La UI es responsive y se comprueba mediante viewports de tablet. El servidor solo escucha en loopback: otra tablet no puede acceder directamente. Para un piloto físico se necesita un proxy HTTPS institucional que controle autenticación/red y que publique únicamente el servicio autorizado. `COOKIE_SECURE=true` requiere HTTPS. Debido a la comprobación estricta de Origin y a que no se confía en proxies, una publicación bajo otro dominio requiere configurar explícitamente un origen permitido de servidor, gestionar correctamente el proxy de confianza y probar CSRF/cookies/SSE; no basta con abrir puertos ni cambiar `host` a `0.0.0.0`.

No se ha desplegado un servicio externo ni configurado un túnel. El repositorio privado contiene código, pruebas ficticias y documentación, nunca la base local.

## Antes de usar datos reales

Corresponde al equipo y a sus responsables de protección de datos determinar finalidad, base jurídica, información a participantes, consentimiento cuando proceda, contratos, análisis de riesgos y necesidades de evaluación de impacto. Deben validar metodología clínica, accesibilidad y condiciones de uso de la escala, además de autenticación institucional, separación por roles y organización, acceso mínimo por paciente, cifrado, continuidad, incidentes, conservación y pruebas de seguridad. No se ha realizado una auditoría independiente ni una validación de cumplimiento.

## Riesgos y límites conocidos

- Un proceso y una cuenta; sin aislamiento entre equipos/usuarios ni control de permisos por paciente.
- SQLite y hashes de credenciales en el mismo equipo; la cuenta del sistema operativo es una frontera esencial.
- No hay recuperación de contraseña en la interfaz, MFA ni cierre de sesiones desde un panel administrativo.
- Una caída guarda la última duración persistida; las conversaciones no conservadas se pierden por diseño.
- La auditoría es consultable pero no está firmada ni encadenada criptográficamente; un administrador con acceso a SQLite puede modificarla.
- La protección de prompts del simulador no demuestra robustez de un LLM futuro.
- La conversación tiene un límite de 200 mensajes por sesión. Para el adaptador externo deben añadirse duración máxima, timeouts remotos y protocolos de cierre confirmados.
- Un resultado favorable de `npm audit` se limita a vulnerabilidades conocidas por el registro en la fecha de ejecución.

Referencias técnicas: [seguridad en Express](https://expressjs.com/en/advanced/best-practice-security/), [SQLite en Node](https://nodejs.org/api/sqlite.html), [Vite](https://vite.dev/guide/). Se han usado como referencias de implementación; no sustituyen una revisión del despliegue real.
