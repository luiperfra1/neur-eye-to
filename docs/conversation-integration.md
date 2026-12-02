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

## Voz futura

No hay STT ni TTS en esta versión. Una integración de voz debe pedir permisos explícitos, mostrar captura activa y cerrar `MediaStreamTrack.stop()`, colas TTS y conexiones al pausar/finalizar. Las grabaciones no se conservarán por defecto. La transcripción debe conservar incertidumbre y posibilidad de corrección: un error STT no es un resultado incorrecto. Si no puede comprenderse con fiabilidad, solicita a la terapeuta intervención. Los errores de habla nunca deben convertirse en inferencias cognitivas.

## Desconexión y cierre

El cliente SSE se reconecta para recuperar el estado, sin volver a enviar entradas. El servidor pausa al perder todos suscriptores. Una recuperación del transporte conversacional requiere **Reconectar**. El adaptador debe distinguir caída recuperable de sesión externa inexistente; si no puede garantizar continuidad, exige cerrar como interrumpida e iniciar otra. No mezcles dos sesiones en una transcripción.

Un fallo de `stop()` deja la evaluación en error para que se resuelva; no se afirma que el modelo externo se haya detenido. Debe existir un mecanismo operativo de desconexión remota y confirmación de cierre antes de usar datos reales. El simulador sí cancela sus temporizadores y deja de emitir inmediatamente.

## Credenciales y datos

Las credenciales futuras se cargarán solo en el servidor desde variables de entorno excluidas de Git o un gestor institucional. Nunca mediante `VITE_`, código cliente, parámetros URL o registros. No copies credenciales del repositorio de Fisio. Configura destino permitido, minimización de contexto, cifrado en tránsito y autorización organizativa antes de cualquier salida de datos. No hay telemetría ni llamadas a proveedores en el adaptador actual.
