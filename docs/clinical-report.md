# Informe clínico

**Prototipo sin validación clínica.** El informe es un borrador de ayuda a la redacción: no puntúa instrumentos ni diagnostica.

## Qué es

Al cerrar una evaluación del protocolo, la pestaña «Resultados» ofrece «Generar borrador». El informe:

1. Resume la valoración actual a partir de las 16 variables y de la interacción con el asistente y la visión.
   Además describe **cómo habló** la persona: ritmo, pausas, tono, voz y forma del discurso. Ver [indicadores de habla](speech-indicators.md).
2. La compara con las valoraciones del mismo paciente y protocolo de los **últimos 24 meses**, incluidas las parciales, interrumpidas o canceladas (se indica). Si cambia la versión del protocolo entre ellas, se dice expresamente.
3. Queda como **borrador** hasta que la terapeuta lo revisa, lo edita si hace falta y lo **firma**. Firmado es definitivo: no se edita ni se regenera, y guarda nombre, fecha y un hash del contenido.
   Por defecto los datos se conservan indefinidamente. Si se fija un plazo de conservación, la limpieza no elimina las evaluaciones con informe firmado, para que la evolución de 24 meses tenga con qué comparar.
4. Después de la firma solo admite **anexos**: una rectificación o una ampliación, de una sección o de todo el informe. Cada anexo se firma al añadirse y no se modifica ni se retira. El informe firmado y su hash no cambian. El hash de cada anexo incluye el del informe y el del anexo anterior, así que alterar o quitar uno rompe la cadena.

Al imprimir se despliegan todos los bloques plegados (los datos del informe, las tablas de habla, las fuentes y los detalles del protocolo) y al terminar vuelven a plegarse. Los botones y el formulario de anexo no se imprimen.

## Cómo se construye (híbrido)

| Parte | Quién la hace |
| --- | --- |
| Hallazgos (marcas, sumas, cobertura, cambios, recomendaciones, limitaciones) | Reglas en Node (`server/clinical/findings.ts`; habla en `server/clinical/speech.ts`) |
| Texto de «Síntesis», «Hallazgos por dominio», «Interacción» y «Evolución» | El modelo, solo a partir de los hallazgos; si falla o no pasa la comprobación, la plantilla de reglas |
| «Habla y expresión», «Recomendaciones» y «Limitaciones» | Siempre las reglas |
| Revisión y firma | La terapeuta |

Comprobación del texto del modelo (`rejectReason`): cada cifra debe estar en los hallazgos; cada cifra con unidad («9 marcas», «3 tareas») debe contar lo mismo que en los hallazgos o en la plantilla; no puede añadir términos diagnósticos o de gravedad (demencia, trastorno, leve, grave…) que los hallazgos no usen, y no puede interpretar los hallazgos como una condición («compatible con depresión», «sugiere disartria», «indica afasia»…). La sección que no pasa se sustituye por la plantilla y el informe lo indica.

Sin puntos de corte: las marcas (−1 / −0,5 por criterio del documento de la UAH) se describen y, cuando las hay, se recomienda confirmar con el instrumento de referencia. Una variable sin marcas en tareas no evaluadas no se presenta como normal: se da su cobertura (tareas evaluadas de las que podían marcarla).

Los cambios se cuantifican aunque sean pequeños («Heminegligencia de 0 a −0,5: 0,5 más de marcas»), frente a la valoración anterior y a la primera del periodo.

## Habla y expresión

Sección nueva (reglas `clinical-findings-2`): tres perfiles con 17 indicadores de cómo habla la persona.

- **Ritmo y prosodia**, relacionado con el estado de ánimo (variables 16 y 15).
- **Articulación y voz**, relacionado con el habla motora (variable 13).
- **Lenguaje y coherencia**, relacionado con el lenguaje (variable 14).

No hay valores de referencia: la primera valoración con medidas es la línea base de la persona y se describe su evolución. De estos indicadores no se deriva ninguna recomendación: la regla que recomendaba valorar con el instrumento de la variable relacionada cuando dos o más indicadores de un perfil cambiaban en la dirección que la literatura asocia a depresión, disartria o afasia está desactivada por defecto, porque no está justificada (`"recommendations": false` en `config/clinical/speech-indicators.v1.json`; detalles en [speech-indicators.md](speech-indicators.md)). Los informes generados antes de esta función siguen con `clinical-findings-1` y no tienen esta sección hasta que se regeneran. Método, umbrales, límites y bibliografía: [speech-indicators.md](speech-indicators.md).

## Correspondencias con los instrumentos

`config/clinical/variable-mapping.v1.json` relaciona cada variable con su instrumento y cada paso del protocolo con el ítem que más se le parece. Está redactado a partir de los documentos del RBMT, BPI-SF, LARS y DASS-21 y **debe revisarlo el equipo clínico**. Puntos a revisar:

- **LARS:** en 4.2.q3 («¿se emociona con facilidad?») y 2.2.q5 («¿está preocupado…?») la actividad marca apatía con la respuesta afirmativa; en la LARS emocionarse o preocuparse puntúa como ausencia de apatía. La nota aparece en el informe solo cuando se marcan esos pasos.
- **BPI-SF:** la actividad usa dolor 0–5 y el BPI-SF 0–10; las tres medidas de la sesión no sustituyen a las de 24 horas.
- **DASS-21 / Mini-DASS:** el catálogo cita Mini-DASS y el documento recibido es la DASS-21 completa; las correspondencias usan la numeración de la DASS-21.
- Marcos temporales distintos: LARS (4 semanas), DASS-21 (7 días), BPI-SF (24 horas) frente al «ahora» de la actividad.

## Configuración

| Variable | Dónde | Valor por defecto | Efecto |
| --- | --- | --- | --- |
| `REPORT_LLM` | Python | `local` | `local`: Ollama en el servidor, nada sale de él. `active`: el proveedor configurado (Gemini incluido). `off`: solo plantilla. |
| `REPORT_MAX_TOKENS` | Python | 1800 | Longitud máxima del texto del modelo. |
| `REPORT_TIMEOUT_SECS` | Python | 150 | Plazo de la llamada al modelo. |
| `CLINICAL_REPORT_TIMEOUT_MS` | Node | 170000 | Espera máxima del borrador; si vence, plantilla. |
| `SPEECH_FEATURES` | Python | `true` | Mide cómo habla la persona (solo números; sin audio ni palabras). `false`: el informe dice que no hay medidas de habla. |

En modo `mock` (sin servicio de voz) el borrador usa siempre la plantilla y no hay medidas de habla.

## API

- `POST /api/evaluations/:id/clinical-report` `{ replaceEdited?: boolean }`: genera o regenera el borrador (409 si está firmado o si hay cambios de la terapeuta y no se confirma).
- `PUT /api/evaluations/:id/clinical-report` `{ expectedRevision, sections: [{ id, text }] }`: edita el borrador.
- `POST /api/evaluations/:id/clinical-report/sign` `{ expectedRevision }`: firma.
- `POST /api/evaluations/:id/clinical-report/addenda` `{ expectedRevision, kind: 'correction' | 'addition', section: id | null, text }`: añade y firma un anexo (409 si el informe no está firmado o ha cambiado).

El informe se guarda en el documento de la evaluación (`clinicalReport`) y se incluye en la exportación JSON. Acciones auditadas: `clinical_report.generated`, `.regenerated`, `.edited`, `.signed`, `.addendum_signed`.

La prueba de navegador [e2e/clinical-report.spec.ts](../e2e/clinical-report.spec.ts) recorre el informe completo con un caso ficticio que tiene dos valoraciones con medidas de habla: genera el borrador, comprueba la sección de habla, las tablas y las fuentes, edita, firma, imprime y añade dos anexos.
