# Verificación de NEUR-EYE TOS

Fecha: **2 de diciembre de 2026**, zona Europe/Madrid. Entorno: Windows, Node.js 24.13, navegador Chromium aislado mediante Playwright. Datos exclusivamente ficticios y bases de pruebas temporales distintas de la instalación local.

Resultado final local: **TypeScript y build correctos; 12 pruebas de dominio/API aprobadas; 1 recorrido completo de navegador aprobado; 0 vulnerabilidades conocidas en dependencias de producción según `npm audit`**. La instalación final también informó cero vulnerabilidades incluyendo dependencias de desarrollo. No se detectaron errores de JavaScript en el recorrido del navegador.

## Historia comprobada

Crear cuenta local → cargar casos ficticios → crear paciente → editar ficha → iniciar demostración → enviar mensaje → recibir respuesta simulada → pausar → reanudar → simular desconexión → reconectar → finalizar → guardar observaciones → recargar detalle → consultar historial → archivar/restaurar → conservar otra transcripción con autorización explícita → cerrar sesión → volver a entrar.

## Capas

| Frontera           | Comprobación                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Interfaz → API     | Playwright utiliza formularios y controles reales sobre la compilación de producción                                     |
| API → dominio      | Pruebas HTTP verifican autenticación, protección de origen/cabecera, esquemas, paciente y evaluación                     |
| Dominio → SQLite   | Prueba de reapertura de archivo, transacciones, índice único de sesión abierta, conservación y auditoría                 |
| Adaptador → sesión | Inicio, pausa/reanudación, error, reconexión, cancelación, interrupción y descarte de respuestas pendientes              |
| API/SSE → interfaz | Estados visibles, controles bloqueados cuando corresponde, historial y notas persistidas tras recargar                   |
| Privacidad         | Sin conservación no hay mensajes en SQLite ni en el detalle final; conservación exige habilitación y selección de sesión |

Las pruebas unitarias/de integración también cubren inicio simultáneo, fallo de factoría, inicialización/envío fallidos, fallo al detener un adaptador, bloqueo de pacientes archivados, recuperación tras reinicio, cierre definitivo y ausencia de texto libre en el paquete de prompts.

## Revisión visual

Capturas del recorrido en `artifacts/screenshots/`, excluidas de Git:

- 1440 × 1000: inicio, ficha y evaluación activa.
- 1024 × 768: evaluación en tablet horizontal; se comprueba que **Finalizar prueba** está dentro del viewport.
- 768 × 1024: evaluación, detalle, configuración y pacientes en tablet vertical.
- 390 × 844: inicio y listado de pacientes en móvil.

Se revisan visualmente las capturas y se comprueba ausencia de desbordamiento horizontal en sesión/tablet y móvil. Las correcciones incluyeron navegación oculta inerte cuando está cerrada, fichas de paciente en móvil, texto de conversación de 16 px, controles principales táctiles de al menos 44 px y cierre de sesión accesible. Los controles de pausa y finalización permanecen visibles mediante posicionamiento sticky; en tablet se conserva la identidad del paciente en la cabecera.

El intento inicial de usar el navegador personal terminó por limitaciones del control de URL en Windows. Con autorización expresa del usuario, la verificación se realizó en un Chromium de pruebas aislado. No se utilizaron sus pestañas ni sesiones personales para la prueba.

## Comandos reproducibles

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd test
npm.cmd run build
npx.cmd playwright install chromium
npm.cmd run test:e2e
npm.cmd audit
```

`npm run test:e2e:voice` compila dos builds (raíz y `/ocupacional/`), levanta un servicio privado falso con el contrato de `wire.ts`, un proxy inverso de prueba que quita el prefijo (con un sitio raíz centinela que falla si recibe una llamada de TOS) y Chromium con micrófono falso (`--use-file-for-fake-audio-capture`, tono sintético no clínico). Cubre activación, recepción, reproducción, final por SSE sin duplicados, barge-in, pausa, cierre de sesión, permiso denegado, parada antes del permiso, doble clic, desmontaje, cookie con prefijo y 390/768/1440 px. No prueba micrófono ni altavoz físicos, el servicio Python real ni Nginx real.

Las pruebas de navegador crean una cuenta ficticia únicamente en una base temporal, sirven el build en `127.0.0.1:4311` y generan capturas/informe. No introducen credenciales por defecto en la aplicación. La CI privada ejecuta los mismos checks en Ubuntu/Node 24; el resultado remoto debe consultarse en GitHub Actions.

## Límites de la evidencia

Esta verificación demuestra el flujo técnico del simulador, no administración válida de una escala ni calidad de un modelo conversacional. No se ha conectado un modelo real, usado micrófono, evaluado con pacientes reales ni hecho una auditoría clínica/RGPD. Los viewports de tablet no equivalen a probar hardware físico, lectores de pantalla o todos los navegadores. El despliegue institucional HTTPS, cifrado en reposo y autenticación multiusuario siguen pendientes.
