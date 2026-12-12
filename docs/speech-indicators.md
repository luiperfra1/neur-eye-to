# Indicadores de habla: cómo lo dice, no qué dice

**Prototipo sin validación clínica.** Estos indicadores describen el habla de la persona durante la actividad. No diagnostican depresión, disartria ni afasia, y aún no tienen valores de referencia para esta población ni para este equipo.

## Qué añaden al informe

Las 16 variables del protocolo valoran lo que la persona **dice**. Los indicadores de habla describen **cómo lo dice**: el ritmo, las pausas, el tono, la voz y la forma del discurso. Se agrupan en tres perfiles, cada uno junto a las variables de contenido con las que se relaciona:

| Perfil | Se relaciona con | La literatura lo asocia a | Variables de contenido | Instrumento al que se remite |
| --- | --- | --- | --- | --- |
| Ritmo y prosodia | el estado de ánimo | síntomas depresivos | 16 (y 15) | DASS-21 (y LARS) |
| Articulación y voz | el habla motora | disartria | 13 | valoración del habla / diagnóstico médico |
| Lenguaje y coherencia | el lenguaje | afasia | 14 | QAB |

El informe los presenta en la sección **«Habla y expresión»**, que siempre redactan las reglas. En «Resultados → datos», cada perfil tiene una tabla con el valor de esta valoración, el de la anterior, el cambio y su dirección, y la base del cálculo. Si un indicador no se calcula, la tabla dice por qué. Las fuentes aparecen con su DOI.

## De dónde salen los datos

```
micrófono ─▶ VAD ─▶ segmento PCM 16 kHz ─▶ Whisper ─▶ texto
                         │
                         └─▶ speech_features.analyze_segment (hilo aparte)
                               ─▶ SpeechMeter (por turno) ─▶ patient.transcript / patient.turn_empty { speech }
                                                                   │
Node: sessions.recordSpeech ◀──────────────────────────────────────┘
      + recuentos del texto (palabras, sílabas, titubeos, repeticiones, fragmentos) + nodo del protocolo
      ─▶ evaluation.speech (solo números)
```

1. **Acústica, en el servicio de voz** (`services/conversation/speech_features.py`). Usa el mismo audio que recibe Whisper, que nunca se guarda, y analiza cada segmento en un hilo aparte (unos 80 ms por cada 25 s de habla):
   - Energía en tramas de 25 ms con un salto de 10 ms. El umbral de voz se adapta al ruido de cada segmento: suelo + máx(6 dB, 0,3·SNR).
   - Pausas de 250 ms o más dentro del habla. Se cuentan aparte las largas, de 2 s o más.
   - Tono (F0) con YIN (de Cheveigné y Kawahara, 2002) entre 60 y 400 Hz, en semitonos respecto a 100 Hz. Se eliminan los saltos de octava y los tramos sonoros aislados.
   - Relación armónicos-ruido (HNR) por autocorrelación normalizada (Boersma, 1993).
   - Variación de la intensidad, en dB.
   - Núcleos silábicos: máximos locales del nivel en tramos sonoros, dentro de 25 dB del máximo y separados por una caída de al menos 2 dB (método de de Jong y Wempe, 2009). Dan una velocidad de articulación que no depende de lo que Whisper haya entendido.
   - Espectro de modulación de la envolvente (EMS; Liss *et al.*, 2010): la envolvente de amplitud del tramo hablado (1 s o más), sin su media y con ventana de Hann, pasa por una FFT. Se guarda qué parte de la energía de modulación cae en 0,5–3 Hz (lenta), 3–6 Hz (silábica) y 6–10 Hz (rápida). El habla sana se organiza en sílabas de unos 4–5 por segundo; la disartria la ralentiza y la desordena, y la energía se va a la banda lenta.
   - Repeticiones de un sonido, una sílaba o una palabra corta tres veces o más seguidas (iteraciones de tipo tartamudeo o palilalia; Benke *et al.*, 2000). Se buscan en la señal porque Whisper suele dejarlas fuera del texto. Método en [Habla apresurada y repeticiones](#habla-apresurada-y-repeticiones).
   - SNR del segmento.
   - Confianza media de Whisper (log-probabilidad).
   - Tiempo desde que termina de sonar la pregunta hasta que la persona empieza a hablar, o si empezó antes de que terminara.

   Un turno junta sus segmentos y calcula las pausas entre ellos. Se analizan también los turnos con voz que Whisper no transcribe: el registro dice cuántos fueron.
2. **Texto, en Node** (`server/speech/text.ts`). Cuenta las palabras y las sílabas, con un silabeo ortográfico del español. Cuenta también los titubeos («eh», «mmm»…), las repeticiones inmediatas, los fragmentos de palabra («ca casa», «t-t-tengo»), las palabras o frases cortas dichas tres veces seguidas («la mesa la mesa la mesa») y las repeticiones enfáticas («no, no, no»), y calcula la diversidad léxica (MATTR con ventana de 25 palabras; Covington y McFall, 2010) solo sobre las respuestas a preguntas abiertas. **Las palabras no se guardan**: solo sus recuentos.
3. **Contexto del protocolo.** Cada turno lleva el tipo de paso: pregunta, dolor, motor o memoria. Así se excluyen del ritmo los pasos motores, en los que la persona habla mientras hace otra cosa, y de la latencia los de memoria, en los que pensar antes de responder es lo esperable.

## Los indicadores

Dirección significa la dirección en la que la literatura asocia el cambio al perfil. El margen es el cambio mínimo, a la precisión mostrada, para no considerarlo estable. Es orientativo y está pendiente de calibrar.

**Ritmo y prosodia (estado de ánimo)**

| Indicador | Cálculo | Dirección | Margen |
| --- | --- | --- | --- |
| Velocidad de habla (síl/s) | sílabas / tiempo de habla con pausas, en respuestas de 3 palabras o más y 0,8 s o más | ↓ | 0,3 |
| Tiempo en pausas (%) | tiempo en pausas / tiempo de habla | ↑ | 5 puntos |
| Duración media de las pausas (s) | tiempo en pausas / número de pausas | ↑ | 0,15 |
| Tiempo hasta empezar a responder (s, mediana) | preguntas y dolor, sin memoria | ↑ | 0,3 |
| Variación del tono (semitonos) | desviación típica combinada dentro de cada turno | ↓ | 0,5 |
| Variación de la intensidad (dB) | ídem | ↓ | 1 |

**Articulación y voz (disartria)**

| Indicador | Cálculo | Dirección | Margen |
| --- | --- | --- | --- |
| Velocidad de articulación (síl/s) | sílabas / tiempo articulando (sin pausas) | ↓ | 0,3 |
| Confianza del reconocimiento de voz (%) | media de exp(log-probabilidad) de Whisper | ↓ | 5 puntos |
| Turnos con voz que no se pudieron transcribir (%) | turnos con 0,5 s o más de voz y sin texto | ↑ | 5 puntos |
| Relación armónicos-ruido (dB) | media ponderada por tramas sonoras | ↓ | 2 |
| Respuestas dichas muy deprisa (%) | respuestas con 1,5 s o más articulando y 8,5 síl/s o más / respuestas de 1,5 s o más (5 como mínimo) | ↑ | 10 puntos |
| Repeticiones de sonidos, sílabas o palabras por minuto de habla | por turno, el mayor de lo escrito (fragmentos + series de tres) y lo oído (repeticiones acústicas menos las enfáticas del texto); 20 s de habla como mínimo; no se da con ruido ni en valoraciones anteriores a la medida | ↑ | 0,5 |

**Lenguaje y coherencia (afasia)**

| Indicador | Cálculo | Dirección | Margen |
| --- | --- | --- | --- |
| Palabras por respuesta abierta | media en preguntas abiertas | ↓ | 2 |
| Diversidad léxica (MATTR-25) | media de la proporción de palabras distintas en ventanas móviles de 25 | ↓ | 0,05 |
| Titubeos por 100 palabras | «eh», «ehm», «mmm»… | ↑ | 1 |
| Repeticiones inmediatas por 100 palabras | la misma palabra seguida, salvo las enfáticas («sí, sí», «no, no», «muy muy»…) | ↑ | 1 |
| Pausas largas (2 s o más) por minuto de habla | todos los turnos hablados | ↑ | 0,5 |
| Respuestas ambiguas o que no se ajustan a la pregunta (%) | intentos ambiguos o no pertinentes / respuestas | ↑ | 5 puntos |
| Repeticiones pedidas | suma de las tareas | ↑ | 1 |

Las variaciones de tono e intensidad se calculan **dentro de cada turno** y se combinan después. Así, los cambios de nivel entre turnos, por ejemplo por la distancia al micrófono, no las inflan.

## Cómo se interpretan

- **Sin puntos de corte ni normas de población.** La primera valoración con medidas de habla es la **línea base de la persona**. Las siguientes se comparan con la anterior y con la primera del periodo de 24 meses. Los cambios se dan con su cifra aunque sean pequeños («tiempo en pausas 24 % (+8 puntos respecto a la anterior, en la dirección descrita)»).
- **Tendencia.** Puede ser *en la dirección descrita*, *en la dirección contraria* o *sin cambio apreciable* (por debajo del margen). Se decide con el cambio redondeado a la precisión que se muestra, para que «+5 %» nunca aparezca como estable frente a un margen de 5.
- **Recomendaciones** (`speechNotes`). **Desactivadas por defecto** (`"recommendations": false` en `config/clinical/speech-indicators.v1.json`): el umbral de dos indicadores no está justificado, los indicadores no tienen normas ni fiabilidad conocida entre sesiones y sus cambios tienen muchas causas posibles. Con la regla desactivada, «Habla y expresión» describe los indicadores igual que antes, «Recomendaciones» no añade nada a partir de ellos, «Limitaciones» dice que no se deriva ninguna recomendación y que su interpretación corresponde a la terapeuta, y la recomendación de la regla R3 sobre la disartria ya no remite a los indicadores. Se puede reactivar poniendo `true` si un estudio justifica la regla. Activada, siempre remite al instrumento de la variable relacionada, nunca a un diagnóstico:
  - Ritmo y prosodia: 2 o más indicadores en la dirección descrita → «valorar el estado de ánimo (variable 16 · referencia: DASS-21…)».
  - Articulación y voz: 2 o más indicadores, o al menos 2 turnos con voz sin transcribir que sumen el 10 % o más → valorar la inteligibilidad y la articulación (variable 13).
  - Lenguaje y coherencia: 2 o más indicadores, o 3 o más respuestas ambiguas o no pertinentes → valorar el lenguaje (variable 14 · QAB).
- **Rango de referencia opcional.** Si se configura `reference: { low, high }` para un indicador, un valor fuera del rango también cuenta como señal, salvo que la tendencia vaya en contra. Hoy todos los rangos son `null`.
- **Junto al contenido.** El texto de cada perfil menciona también las marcas de sus variables de contenido en la misma valoración, para que la terapeuta vea si ambas vías coinciden.

### Texto del modelo

«Habla y expresión» no la redacta el modelo. El modelo recibe los hechos de habla y puede mencionarlos en una frase de la síntesis. La comprobación `rejectReason` rechaza un texto que interprete los hallazgos como una condición («compatible con depresión», «sugiere disartria», «indica afasia»…). En ese caso se usa la plantilla y el informe lo indica.

## Detección en directo: escucha adaptada al habla

Los indicadores anteriores solo se usan en el informe, al terminar. Esta parte usa algunas de las mismas medidas **durante la sesión**, para que el asistente no fuerce a hablar a quien tiene dificultades para hacerlo.

**Por qué.** En grabaciones reales de conversaciones con personas con alteraciones de la comunicación (no incluidas en el repositorio) el asistente repetía preguntas que sí se habían respondido. «Hola, bem» (por «bien»), una parafasia o un «tre» mal reconocido se trataban como respuestas incoherentes o poco claras. La persona tenía que repetir, y no podía hacerlo mejor.

**Marcas por turno** (`server/speech/difficulty.ts`). Se calculan sobre cada turno con voz. Los cinco primeros miden **cómo suena la voz**; los dos últimos, cómo le fue al reconocedor, y solo apoyan a los anteriores.

| Marca | Se activa si | Etiqueta para la terapeuta |
| --- | --- | --- |
| `slow_modulation` | 1 s o más de habla y 82 % o más de la energía de modulación por debajo de 3 Hz | ritmo del habla alterado |
| `slow_rate` | con 3 sílabas o más en el texto: menos de 2,5 síl/s articulando; con 1–2 sílabas: 700 ms o más por sílaba; sin texto: menos de 3,2 núcleos/s (4 núcleos y 1,2 s como mínimo) | habla muy lenta |
| `fast_rate` | 1,5 s o más articulando, 8 sílabas o más en el texto y 8,5 síl/s o más | habla muy rápida |
| `sound_repetition` | un sonido, sílaba o palabra tres veces seguidas: oído por el servicio de voz (y no explicado por un «no, no, no» enfático del texto) o escrito por Whisper («ca casa», «ta ta ta tengo», «yo yo yo») | repite sonidos, sílabas o palabras |
| `long_pause` | pausa interna de 1,5 s o más en una respuesta corta que no es de memoria | pausas largas al responder |
| `low_confidence` | hay texto y la log-probabilidad media de Whisper es −1 o menor | voz difícil de reconocer |
| `unintelligible` | 300 ms o más de voz sin texto útil, o una respuesta que no se ha podido entender | respuestas que no se entienden |

**Cuándo se activa.** Cada turno aporta como mucho 2 puntos. La escucha adaptada se activa sola con 2 puntos, siempre que al menos una marca sea de la voz (`slow_modulation`, `slow_rate`, `fast_rate`, `sound_repetition` o `long_pause`): un ruido o una respuesta fuera de tema no bastan. Se activa una sola vez y nunca si la terapeuta ya ha tocado la casilla. Se registra la auditoría `protocol.speech_tolerance.detected.<marcas>`. Si la ficha del paciente tiene la dificultad «comunicación», la sesión empieza ya con la escucha adaptada.

**Qué cambia.**

- Toda pregunta espera como una abierta: más silencio antes de dar la respuesta por terminada.
- Las respuestas a preguntas abiertas se aceptan sin juzgar su coherencia: no se envían al modelo para decidir si son incoherentes.
- En las preguntas cerradas, una palabra que suena como una sola de las opciones se toma por ella («tre» → 3, «lune» → lunes). Se usa una clave fonética del español (`server/speech/sound-alike.ts`) y solo si la coincidencia es única.
- El modelo, cuando se le consulta, recibe el hecho `habla` y la regla de aceptar intentos con errores de articulación o parafasias si se relacionan con la pregunta.
- Si aun así no se entiende la respuesta, se pide **una sola vez más**, con calma: «No se preocupe, tómese su tiempo. Con una palabra basta.», y la pregunta. La segunda vez el asistente no insiste: avisa a la terapeuta (`speech_not_understood`), que decide entre «Repetir instrucción» y «Siguiente tarea».
- El panel explica por qué se activó y propone «Problemas de comunicación» si la persona no puede responder de palabra.

**Qué no cambia.** No cambia la puntuación, no omite preguntas y no es un diagnóstico. La terapeuta puede desactivarla o activarla en el panel («Escucha adaptada al habla»); entonces lo que se oiga después no la vuelve a cambiar. El informe dice en sus limitaciones que se usó y por qué, porque se aceptaron respuestas aproximadas.

**Valores medidos** (grabaciones de teléfono, sin calibrar):

| Medida | Persona con disartria | Voz sintética del asistente | Persona con afasia fluente |
| --- | --- | --- | --- |
| Energía de modulación < 3 Hz | 0,87–0,91 | 0,51–0,78 | 0,48–0,69 |
| Núcleos por segundo | 2,1–3,0 | 3,7–5,4 | 4,6–5,2 |
| Sílabas por segundo (texto) | 0,75–1,7 | 3,6–6,8 | 5,2–8,8 |

La HNR, la prominencia del pico cepstral (CPPS; Jannetts y Lowit, 2014) y la variación del tono no separaron los grupos en estas grabaciones, y no se usan.

**Límites.**

- **Umbrales provisionales.** Salen de pocas grabaciones de una sola sesión y de la voz sintética. Están puestos lejos del habla sana, de modo que una persona sin dificultades no active la escucha, pero una disartria leve o una afasia sin enlentecimiento pueden no activarla. Hay que validarlos con más grabaciones de la URJC.
- **Afasia fluente.** No se detecta por la voz, que suena normal. Para ella cuentan la ficha del paciente y la casilla de la terapeuta.
- **Por qué estas medidas.** El EMS y la velocidad son las medidas automáticas que mejor predicen cuánto cuesta entender a una persona con disartria (Fletcher *et al.*, 2017), también en español (Moya-Galé *et al.*, 2023). Se calculan sobre respuestas cortas y espontáneas, sin tareas especiales. Otras medidas clásicas, como la centralización de formantes (Sapir *et al.*, 2010) o las baterías de Rusz *et al.* (2011), piden vocales sostenidas, diadococinesias o lectura, que esta actividad no incluye.
- **Clasificadores espectrales.** Los estudios con MFCC o energía en bandas de Bark en las transiciones sonoro/sordo (Orozco-Arroyave *et al.*, 2016; Vásquez-Correa *et al.*, 2019) discriminan mejor, pero necesitan datos en español etiquetados por logopedas para entrenarse. La gravedad de la disartria entre hablantes distintos sigue siendo difícil de clasificar (Joshy y Rajan, 2022, en torno a un 49 % de acierto), y los modelos se degradan al cambiar de idioma o de enfermedad (Rios-Urrego *et al.*, 2024).

### Habla apresurada y repeticiones

**Por qué.** Hasta ahora la escucha adaptada solo reconocía el habla lenta de la disartria. Pero en las alteraciones de la comunicación el habla también puede acelerarse o atropellarse, y repetir sonidos, sílabas o palabras:

- En la enfermedad de Parkinson aparecen repeticiones de dos tipos, unas hiperfluentes parecidas a la palilalia y otras disfluentes parecidas al tartamudeo. Las tenía el 28,3 % de los pacientes, casi todos en fase avanzada (Benke *et al.*, 2000).
- El habla se acelera a lo largo de una lectura más que en los controles (Skodda y Schlegel, 2008). Una sílaba repetida pierde el ritmo y se acelera (Skodda *et al.*, 2010). La «festinación oral» se vio en el 45 % de los pacientes (Moreau *et al.*, 2007).
- Las disfluencias de tipo tartamudeo aumentan con años de tratamiento dopaminérgico (Tykalová *et al.*, 2015).

**Por qué no se veía.** Whisper transcribe el habla que se quería decir: suele quitar las repeticiones y los fragmentos. Los modelos automáticos detectan bien los titubeos y los fragmentos, pero fallan sobre todo con las repeticiones de sonidos y las múltiples (Romana *et al.*, 2024). El texto solo, por tanto, no basta.

**Repeticiones en la señal** (`speech_features._repetitions`). Se basa en que, si una unidad se repite, el espectro se parece a sí mismo desplazado un periodo:

1. Coeficientes cepstrales MFCC 1–12: 26 bandas mel de 100 a 7600 Hz y tramas de 25 ms cada 10 ms. A cada banda se le resta su suelo de ruido (percentil 10) antes del logaritmo, y se normalizan media y varianza sobre las tramas de voz.
2. Para cada periodo L entre 0,12 y 0,8 s se mide la distancia de cada trama a la que está un periodo después. Se permite un desfase de ±L/8 (2 tramas como mínimo), porque las repeticiones no son exactas, y las dos tramas deben ser de voz.
3. Hay repetición en t si se cumplen tres condiciones:
   - la unidad 1 se parece a la 2;
   - la 2 se parece a la 3: tres veces como mínimo, como en el tartamudeo y la palilalia, porque dos pueden ser énfasis;
   - el parecido al periodo L es al menos 1,6 veces mayor que a medio periodo, para que una vocal sostenida no cuente.

   «Se parece» significa una distancia media, sobre L, menor que 0,65 veces la mediana del segmento.
4. Los tramos solapados se unen. Se guardan el número de repeticiones y su duración total, no el audio ni el texto. Los segmentos de más de 30 s no se analizan. Cuesta unos 50 ms por cada 10 s de habla y 0,15 s por un segmento de 25 s.

**Repeticiones en el texto** (`server/speech/text.ts`).

- *Fragmentos*: hasta tres letras que no son una palabra corta del español, una o varias veces, delante de la palabra que empiezan («ca casa», «pe pe pero», «t-t-tengo»). «De decir» o «pa pasear» no cuentan.
- *Series*: una palabra o una frase de dos o tres palabras tres veces seguidas («yo yo yo», «la mesa la mesa la mesa»). Cada serie cuenta una vez.
- Las palabras enfáticas («no, no, no», «sí, sí») no cuentan, pero se registran: si el servicio de voz oyó una repetición y el texto tiene un «no, no, no», esa repetición queda explicada y se descuenta.
- Por turno, se toma el mayor de lo escrito y lo oído, sin sumarlos: suele ser la misma repetición vista de dos maneras.

**Habla apresurada.** Son las sílabas del texto por segundo articulando: 8,5 o más en una respuesta con 1,5 s o más de articulación. El español se habla a unas 7,8 síl/s (Pellegrino *et al.*, 2011). En respuestas más cortas no se juzga, porque dónde se cortan el primer y el último sonido cambia demasiado la velocidad. Una frase real de 1,3 s de la persona con afasia fluente da 9,5 o 7,7 síl/s según ese corte. Los núcleos silábicos y el centro del espectro de modulación no separaron el habla rápida de la normal, y no se usan para esto.

**Validación** (provisional):

- Corpus sintético en español con 4 voces de macOS (`say`): 7 frases normales (dos de ellas con «No, no, no» y «Sí, sí»), 3 dichas muy deprisa y 7 con sílabas, sonidos o palabras repetidos, con ruido blanco añadido.

  | Ruido (SNR) | Repeticiones halladas | Falsas alarmas en frases sin repetir |
  | --- | --- | --- |
  | 50 dB | 28 de 28 | 0 de 36 |
  | 40 dB | 26 de 28 | 0 de 36 |
  | 30 dB | 20 de 28 | 0 de 36 |

  El «No, no, no» enfático se oye como repetición (4 de 4 a 50 dB), como se espera; el texto lo explica y se descuenta.

- Velocidad: las frases normales iban de 4,5 a 8,1 síl/s y las rápidas de 8,2 a 15. Con 8,5 síl/s se detectan 11 de las 12 rápidas y ninguna normal.
- En las grabaciones reales disponibles (SNR mediana de 44 dB) no hubo falsas alarmas ni de repetición ni de habla rápida. Esas grabaciones no tienen repeticiones verdaderas.
- Las falsas alarmas empiezan con un umbral de 0,7 en lugar de 0,65, en frases normales sintéticas y en un tramo real con «sí, sí» y perseveración.

**Límites.**

- **Sin validación en pacientes.** Los umbrales salen de voz sintética y de pocas grabaciones reales sin repeticiones. Hay que validarlos con grabaciones de la URJC de personas que aceleran o repiten, etiquetadas por una logopeda. Los metaanálisis de detección automática del tartamudeo dan un acierto medio del 87 % con una heterogeneidad muy alta entre estudios (Jokar *et al.*, 2026).
- **Ruido.** Con ruido se pierden repeticiones (20 de 28 a 30 dB). Nunca aparecen de más, pero una bajada entre sesiones puede deberse solo al ruido. Con una SNR mediana por debajo de 15 dB el informe no da este indicador.
- **Qué no distingue.** No separa el tartamudeo adquirido de la palilalia ni de una repetición voluntaria. Tampoco detecta los bloqueos (silencios con tensión), que aparecen como pausas.
- **Énfasis.** Una repetición enfática que Whisper no escriba («no, no, no» transcrito como «no») cuenta como repetición.

## Calidad de la muestra

Los umbrales están en `config/clinical/speech-indicators.v1.json → quality`:

- Menos de 5 turnos con voz o menos de 10 s de habla: **muestra insuficiente**. No se calcula ningún indicador y se añade una limitación.
- Cada indicador exige su mínimo (5 respuestas, 5 pausas, 5 s de voz sonora, 3 respuestas abiertas, 49 palabras abiertas para MATTR, 50 palabras para las tasas, 20 s para las pausas largas…). Si no se alcanza, la tabla da el motivo.
- Con una SNR mediana por debajo de 15 dB no se valoran el tono, la intensidad ni la HNR, y se indica.
- Las valoraciones parciales o interrumpidas cuentan si alcanzan los mínimos. Las valoraciones anteriores a esta función no tienen medidas y no entran en la comparación.

## Límites conocidos

- **Inespecificidad.** La lentitud, las pausas y la monotonía aparecen en la depresión, pero también en la disartria, la afasia, la fatiga, el deterioro cognitivo, la apatía y con fármacos sedantes. Los tres perfiles se solapan y no permiten distinguir entre ellos.
- **Dispositivo y sala.** El micrófono, la distancia, el ruido y el eco cambian la HNR, la intensidad y la confianza del reconocimiento. Solo deben compararse valoraciones hechas en condiciones parecidas.
- **Whisper normaliza.** Tiende a omitir titubeos y repeticiones, por lo que esos recuentos son mínimos. Las repeticiones de sonidos y sílabas se buscan también en la señal (ver [Habla apresurada y repeticiones](#habla-apresurada-y-repeticiones)). Y puede «corregir» palabras mal articuladas, por lo que la confianza del reconocimiento es poco sensible a la disartria leve (Gutz *et al.*, 2022).
- **Silabeo ortográfico.** Es aproximado. Los números escritos en cifras se cuentan por su forma hablada hasta el 10 y, a partir de ahí, se estiman.
- **Latencia técnica.** El tiempo hasta responder incluye el retardo del VAD y de la reproducción. Es constante con el mismo equipo, pero no es la latencia conversacional pura de Stivers *et al.* (2009).
- **Segmentación.** Una pausa más larga que el silencio de fin de turno (1,4 s en preguntas abiertas y 0,9 s en cerradas, más la unión lógica de turnos) puede partir la respuesta. Entonces esa parte no cuenta como pausa interna.
- **Tarea.** Son respuestas a un guion, no habla espontánea ni lectura estandarizada: los valores no son comparables con los de otros estudios.
- **Diferencias individuales.** El tono y la intensidad dependen del sexo, la edad, la prótesis dental y la audición. Por eso solo se compara a la persona consigo misma.
- **Corte.** Se conservan 600 turnos por valoración. Si hay más, se dice cuántos quedaron fuera.

## Calibración pendiente

1. **Márgenes (`minChange`).** Grabar a 15–20 personas sanas y a otras tantas estables, dos veces en una semana, con el mismo equipo y la misma sala. Calcular la diferencia mínima detectable de cada indicador (DMD95 = 1,96·√2·EEM) y usarla como margen.
2. **Rangos de referencia (`reference`).** Solo con una muestra de esta población y este dispositivo. Hasta entonces deben seguir en `null`.
3. **Validez.** Comparar la evolución del perfil de ánimo con la DASS-21 o la GDS, el de articulación con una valoración logopédica de la disartria (inteligibilidad), y el de lenguaje con la QAB. El protocolo VOICE-DEP (Zabalza-Zudaire *et al.*, 2026), en español, es una referencia útil para el diseño.
4. Revisar el umbral de SNR y los mínimos de muestra con datos reales.

## Configuración y archivos

| Qué | Dónde |
| --- | --- |
| Activar o desactivar la medida | `SPEECH_FEATURES=true\|false` (servicio de voz; por defecto `true`) |
| Otras voces fuera de las medidas | `SPEAKER_SEPARATION=true\|false` (servicio de voz; por defecto `true`): los segmentos de otra voz no entran en el resumen del turno; un turno entero de otra voz no se registra (solo su id, para no contarlo en «respuestas fuera de lugar»); en un turno con otra voz dentro se guardan los números de los segmentos del paciente pero no los recuentos de palabras. Las peticiones de repetición (`repeat_requests`) salen del protocolo y no se filtran. Ver `services/conversation/speaker_voice.py` y `docs/conversation-integration.md` |
| Indicadores, márgenes, umbrales, fuentes | `config/clinical/speech-indicators.v1.json`, validado al cargar |
| Acústica | `services/conversation/speech_features.py`, `stt_factory.py` (`SpeechMeasuring`) |
| Texto | `server/speech/text.ts` |
| Registro por turno | `server/sessions.ts` (`recordSpeech`) → `evaluation.speech` |
| Detección en directo y escucha adaptada | `server/speech/difficulty.ts`, `server/speech/sound-alike.ts`, `server/sessions.ts` (`noteDifficulty`, `notUnderstood`) |
| Cálculo, tendencias, recomendaciones | `server/clinical/speech.ts` |
| Texto del informe | `server/clinical/narrative.ts` (`speechText`) |
| Tablas | `src/components/ClinicalReportView.tsx` (`SpeechData`) |
| Pruebas | `services/conversation/tests/test_speech_features.py`, `tests/speech.test.ts`, `tests/speech-difficulty.test.ts`, `tests/speech-tolerance.test.ts` |

En modo `mock`, sin servicio de voz, no hay medidas de habla: el informe dice «No hay medidas de habla para esta valoración».

## Bibliografía

Estado de ánimo y depresión
- Mundt JC *et al.* J Neurolinguistics. 2007;20(1):50-64. [doi:10.1016/j.jneuroling.2006.04.001](https://doi.org/10.1016/j.jneuroling.2006.04.001)
- Mundt JC *et al.* Biol Psychiatry. 2012;72(7):580-7. [doi:10.1016/j.biopsych.2012.03.015](https://doi.org/10.1016/j.biopsych.2012.03.015)
- Cannizzaro M *et al.* Brain Cogn. 2004;56(1):30-5. [doi:10.1016/j.bandc.2004.05.003](https://doi.org/10.1016/j.bandc.2004.05.003)
- Bouhuys AL, Mulder-Hajonides van der Meulen WR. J Commun Disord. 1984;17(4):277-88. [doi:10.1016/0021-9924(84)90031-5](https://doi.org/10.1016/0021-9924(84)90031-5)
- Yang Y, Fairbairn C, Cohn JF. IEEE Trans Affect Comput. 2013;4(2):142-150. [doi:10.1109/T-AFFC.2012.38](https://doi.org/10.1109/T-AFFC.2012.38)
- Martínez-Nicolás I *et al.* Front Psychol. 2025;16:1715538 (revisión en personas mayores). [doi:10.3389/fpsyg.2025.1715538](https://doi.org/10.3389/fpsyg.2025.1715538)
- Lin Y *et al.* J Affect Disord. 2026;403:121374. [doi:10.1016/j.jad.2026.121374](https://doi.org/10.1016/j.jad.2026.121374)
- Maran PL *et al.* J Affect Disord. 2026;405:121563. [doi:10.1016/j.jad.2026.121563](https://doi.org/10.1016/j.jad.2026.121563)
- Cummins N *et al.* Speech Commun. 2015;71:10-49.
- Low DM, Bentley KH, Ghosh SS. Laryngoscope Investig Otolaryngol. 2020;5(1):96-116. [doi:10.1002/lio2.354](https://doi.org/10.1002/lio2.354)
- Zabalza-Zudaire *et al.* PLoS One. 2026 (protocolo VOICE-DEP, en español). [doi:10.1371/journal.pone.0353827](https://doi.org/10.1371/journal.pone.0353827)

Disartria y voz
- Kim Y, Kent RD, Weismer G. J Speech Lang Hear Res. 2011;54(2):417-29. [doi:10.1044/1092-4388(2010/10-0020)](https://doi.org/10.1044/1092-4388(2010/10-0020))
- Tröger J *et al.* Front Digit Health. 2024;6:1440986. [doi:10.3389/fdgth.2024.1440986](https://doi.org/10.3389/fdgth.2024.1440986)
- Gutz SE *et al.* J Speech Lang Hear Res. 2022;65(6):2128-2143. [doi:10.1044/2022_JSLHR-21-00589](https://doi.org/10.1044/2022_JSLHR-21-00589)
- Vinet P *et al.* JMIR Form Res. 2026;10:e85230. [doi:10.2196/85230](https://doi.org/10.2196/85230)
- Rusz J *et al.* Mov Disord. 2021;36(4):803-814. [doi:10.1002/mds.28465](https://doi.org/10.1002/mds.28465)

Detección de disartria por la señal (escucha adaptada)
- Liss JM, LeGendre S, Lotto AJ. Discriminating dysarthria type from envelope modulation spectra. J Speech Lang Hear Res. 2010;53(5):1246-55. [doi:10.1044/1092-4388(2010/09-0121)](https://doi.org/10.1044/1092-4388(2010/09-0121))
- Moya-Galé G *et al.* Acoustic predictors of ease of understanding in Spanish speakers with dysarthria associated with Parkinson's disease. J Speech Lang Hear Res. 2023;66(8S):2999-3012. [doi:10.1044/2022_JSLHR-22-00284](https://doi.org/10.1044/2022_JSLHR-22-00284)
- Fletcher AR *et al.* Predicting intelligibility gains in dysarthria through automated speech feature analysis. J Speech Lang Hear Res. 2017;60(11):3058-3068. [doi:10.1044/2017_JSLHR-S-16-0453](https://doi.org/10.1044/2017_JSLHR-S-16-0453)
- Illner V *et al.* Toward automated articulation rate analysis via connected speech in dysarthrias. J Speech Lang Hear Res. 2022. [doi:10.1044/2021_JSLHR-21-00549](https://doi.org/10.1044/2021_JSLHR-21-00549)
- de Jong NH, Wempe T. Praat script to detect syllable nuclei and measure speech rate automatically. Behav Res Methods. 2009;41(2):385-90. [doi:10.3758/BRM.41.2.385](https://doi.org/10.3758/BRM.41.2.385)
- Orozco-Arroyave JR *et al.* Automatic detection of Parkinson's disease in running speech spoken in three different languages. J Acoust Soc Am. 2016;139(1):481-500. [doi:10.1121/1.4939739](https://doi.org/10.1121/1.4939739)
- Vásquez-Correa JC *et al.* Multimodal assessment of Parkinson's disease: a deep learning approach. IEEE J Biomed Health Inform. 2019;23(4):1618-1630. [doi:10.1109/JBHI.2018.2866873](https://doi.org/10.1109/JBHI.2018.2866873)
- Rios-Urrego CD, Rusz J, Orozco-Arroyave JR. NPJ Digit Med. 2024;7(1):37. [doi:10.1038/s41746-024-01027-6](https://doi.org/10.1038/s41746-024-01027-6)
- Rusz J *et al.* Quantitative acoustic measurements for characterization of speech and voice disorders in early untreated Parkinson's disease. J Acoust Soc Am. 2011;129(1):350-67. [doi:10.1121/1.3514381](https://doi.org/10.1121/1.3514381)
- Sapir S *et al.* Formant centralization ratio: a proposal for a new acoustic measure of dysarthric speech. J Speech Lang Hear Res. 2010;53(1):114-25. [doi:10.1044/1092-4388(2009/08-0184)](https://doi.org/10.1044/1092-4388(2009/08-0184))
- Jannetts S, Lowit A. Cepstral analysis of hypokinetic and ataxic voices: correlations with perceptual and other acoustic measures. J Voice. 2014;28(6):673-80. [doi:10.1016/j.jvoice.2014.01.013](https://doi.org/10.1016/j.jvoice.2014.01.013)
- Joshy AA, Rajan R. Automated dysarthria severity classification: a study on acoustic features and deep learning techniques. IEEE Trans Neural Syst Rehabil Eng. 2022;30:1147-1157. [doi:10.1109/TNSRE.2022.3169814](https://doi.org/10.1109/TNSRE.2022.3169814)

Habla apresurada y repeticiones
- Benke T, Hohenstein C, Poewe W, Butterworth B. Repetitive speech phenomena in Parkinson's disease. J Neurol Neurosurg Psychiatry. 2000;69(3):319-24. [doi:10.1136/jnnp.69.3.319](https://doi.org/10.1136/jnnp.69.3.319)
- Skodda S, Schlegel U. Speech rate and rhythm in Parkinson's disease. Mov Disord. 2008;23(7):985-992. [doi:10.1002/mds.21996](https://doi.org/10.1002/mds.21996)
- Skodda S, Flasskamp A, Schlegel U. Instability of syllable repetition as a model for impaired motor processing: is Parkinson's disease a "rhythm disorder"? J Neural Transm (Vienna). 2010;117(5):605-12. [doi:10.1007/s00702-010-0390-y](https://doi.org/10.1007/s00702-010-0390-y)
- Moreau C *et al.* Oral festination in Parkinson's disease: biomechanical analysis and correlation with festination and freezing of gait. Mov Disord. 2007;22(10):1503-1506. [doi:10.1002/mds.21549](https://doi.org/10.1002/mds.21549)
- Tykalová T *et al.* Effect of dopaminergic medication on speech dysfluency in Parkinson's disease: a longitudinal study. J Neural Transm (Vienna). 2015;122(8):1135-42. [doi:10.1007/s00702-015-1363-y](https://doi.org/10.1007/s00702-015-1363-y)
- Romana A, Niu M, Perez M, Mower Provost E. FluencyBank Timestamped: an updated data set for disfluency detection and automatic intended speech recognition. J Speech Lang Hear Res. 2024;67(11):4203-4215. [doi:10.1044/2024_JSLHR-24-00070](https://doi.org/10.1044/2024_JSLHR-24-00070)
- Jokar *et al.* J Fluency Disord. 2026;88:106222 (metaanálisis de detección automática del tartamudeo). [doi:10.1016/j.jfludis.2026.106222](https://doi.org/10.1016/j.jfludis.2026.106222)
- Pellegrino F, Coupé C, Marsico E. A cross-language perspective on speech information rate. Language. 2011;87(3):539-558. [doi:10.1353/lan.2011.0057](https://doi.org/10.1353/lan.2011.0057)

Lenguaje y afasia
- Covington MA, McFall JD. J Quant Linguist. 2010;17(2):94-100.
- Cunningham KT *et al.* J Speech Lang Hear Res. 2020;63(3):710-721. [doi:10.1044/2019_JSLHR-19-00226](https://doi.org/10.1044/2019_JSLHR-19-00226)
- MacWhinney B *et al.* Aphasiology. 2010;24(6-8):856-868. [doi:10.1080/02687030903452632](https://doi.org/10.1080/02687030903452632)
- Fromm D *et al.* Am J Speech Lang Pathol. 2017;26(3):762-768. [doi:10.1044/2016_AJSLP-16-0071](https://doi.org/10.1044/2016_AJSLP-16-0071)

Métodos de señal y conversación
- de Cheveigné A, Kawahara H. J Acoust Soc Am. 2002;111(4):1917-30. [doi:10.1121/1.1458024](https://doi.org/10.1121/1.1458024)
- Boersma P. Proc Inst Phonetic Sci Univ Amsterdam. 1993;17:97-110.
- Eyben F *et al.* IEEE Trans Affect Comput. 2016;7(2):190-202. [doi:10.1109/TAFFC.2015.2457417](https://doi.org/10.1109/TAFFC.2015.2457417)
- Stivers T *et al.* Proc Natl Acad Sci USA. 2009;106(26):10587-92. [doi:10.1073/pnas.0903616106](https://doi.org/10.1073/pnas.0903616106)
