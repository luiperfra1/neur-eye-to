# Incorporar una nueva escala

El catálogo está en `config/scales/*.json`, validado al cargarlo. Cada evaluación conserva ID y versión de escala y versión de prompts. No existe puntuación en esta versión.

```json
{
  "id": "identificador-institucional",
  "version": "1.0.0",
  "title": "Nombre aprobado por el equipo",
  "description": "Descripción autorizada",
  "mode": "clinical",
  "enabled": false,
  "protocol": null
}
```

Este ejemplo **no es una escala utilizable**. No añadas preguntas, reglas o puntuación deducidas de una descripción general ni copies material protegido sin autorización.

## Pasos

1. Recibe del equipo el protocolo íntegro autorizado, versión/licencia, población, instrucciones, orden exacto, límites de tiempo, repeticiones, aclaraciones, adaptaciones permitidas y criterios de suspensión.
2. Registra ese contenido como configuración independiente del cliente. El campo `protocol` acepta texto aprobado y versionado. Un protocolo complejo puede evolucionar a una estructura tipada de ítems manteniendo el mismo límite de dominio. No mezcles información introducida por el paciente con el protocolo.
3. Valida el protocolo con Zod y comprueba IDs únicos y versiones estables. Una nueva versión crea una nueva definición; no reinterpretes evaluaciones históricas automáticamente.
4. Integra el adaptador real del equipo y sus pruebas. La API actual solo permite el modo `simulation`: requiere un cambio explícito y revisado para habilitar administración clínica.
5. Actualiza el diálogo de inicio para leer y seleccionar el catálogo confiable de `/api/scales`. Actualmente muestra intencionalmente una sola demostración fija; no presenta escalas clínicas inactivas como utilizables.
6. Si se incorporan resultados, crea un tipo separado de propuesta de puntuación y resultado validado, con validador humano, fecha, versión de algoritmo y auditoría. No uses `result: null` como contenedor arbitrario ni permitas que el asistente publique puntuaciones definitivas.
7. Diseña pruebas de secuencia, tiempos, neutralidad, cambios de escala/versión, interrupción, adaptación autorizada y ausencia de pistas. Obtén validación metodológica y clínica antes de habilitar una escala.

El simulador actual no simula preguntas clínicas ni progreso de ítems. Su única función es verificar el ciclo técnico de evaluación y su persistencia.
