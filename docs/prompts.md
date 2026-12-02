# Prompts de evaluación · versión 1.0.0

Los prompts están en archivos UTF-8 independientes dentro de `prompts/v1/`. Se cargan solo en el servidor. El simulador recibe el mismo paquete que recibirá un adaptador real, pero sus respuestas son fijas: **el comportamiento de un futuro modelo todavía no ha sido validado**.

| Módulo           | Propósito                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `base.md`        | Respeto, lenguaje adulto accesible, una pregunta cada vez, espera sin interrumpir, neutralidad, incertidumbre, ausencia de diagnóstico/puntuación autónoma y control de la terapeuta |
| `protocol.md`    | Reglas de incorporación de un protocolo aprobado; falta de protocolo bloquea administración clínica                                                                                  |
| `adaptations.md` | Solo adaptaciones autorizadas compatibles con el procedimiento; sin inferir déficits ni alterar validez                                                                              |
| `context.md`     | Contexto estructurado mínimo como datos no confiables, nunca instrucciones                                                                                                           |
| `session.md`     | Estado y controles autenticados separados del diálogo; pausa/cierre también se aplican por código                                                                                    |

El contenido del protocolo concreto procede de `config/scales/` y se adjunta por separado, con ID y versión. Actualmente es nulo. No hay preguntas de una escala ni criterios de puntuación inventados.

## Distinción comunicativa y cognitiva

El prompt impide inferir deterioro cognitivo a partir de disartria, afasia, lentitud, silencio, dificultades auditivas/motoras, expresión incompleta o transcripción fallida. Distingue «respuesta incorrecta» de «respuesta no comprendida». Solo permite pedir aclaraciones neutrales si el protocolo lo admite. No completa respuestas ni proporciona pistas. Ante ambigüedad persistente, frustración, fatiga o imposibilidad técnica fiable debe avisar a la terapeuta y detener la administración.

Tiempo ampliado, repetición y apoyo visual no constituyen una autorización genérica para reformular una escala. Si no se conoce su compatibilidad metodológica, se consulta a la terapeuta. El protocolo no se cambia para hacer más fácil la evaluación.

## Composición y confianza

`composePrompt()` devuelve módulos confiables, protocolo, contexto y estado en campos distintos. El contexto actual es una lista cerrada de dificultades y adaptaciones. No se interpolan alias, observaciones, diagnóstico, edad ni historial en las instrucciones. Los mensajes del paciente se envían como mensajes de usuario.

Esto reduce la superficie de inyección, pero **un prompt no constituye una garantía de seguridad de un LLM**. Un adaptador real necesitará controles de capacidades, validación de eventos, aislamiento de herramientas, límites y pruebas adversariales del modelo concreto. La interfaz React escapa texto y no interpreta HTML del paciente/proveedor. No hay herramientas ni ejecución de instrucciones en el simulador.

## Cambios y versionado

1. Revisa cambios con responsables de metodología y accesibilidad. Conserva el texto administrado y sus restricciones.
2. Para cambios incompatibles crea `prompts/v2/` en lugar de sobrescribir el protocolo usado por evaluaciones anteriores. Actualiza el cargador y `promptVersion`.
3. Registra motivo, revisor y fecha en un registro de cambios del proyecto antes de usar el modelo real. Añade un hash del paquete exacto y del protocolo a la evaluación si se requiere reproducción regulada; esta primera versión conserva sus números de versión, no una copia íntegra ni hash de los textos.
4. Repite pruebas de separación de contexto y escenarios de disartria/afasia, silencio, transcripción dudosa, fatiga, intento de inyección y controles de pausa/cierre. Valida esas conductas con el modelo concreto; las pruebas del simulador solo verifican infraestructura y presencia de reglas.

## Registro inicial

- 1.0.0: cinco módulos, escala no suministrada, protocolo nulo, contexto mínimo cerrado y simulación por texto. El nombre visible del producto es NEUR-EYE TOS.
