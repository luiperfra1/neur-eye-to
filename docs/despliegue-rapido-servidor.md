# NEUR-EYE TOS — Manual rápido de actualización en servidor

Guía de **copiar y pegar** para desplegar actualizaciones en `deepknowledge.lsi.us.es` (`/ocupacional/`).  
Para el primer despliegue desde cero, consulta la guía detallada: [Guia_Despliegue_NEUREYE_TO_Mac_Linux.md](Guia_Despliegue_NEUREYE_TO_Mac_Linux.md).

- **URL pública:** `https://deepknowledge.lsi.us.es/ocupacional/`
- **Código:** `/home/lsoriamo/neur-eye-to`
- **Estado / SQLite / backups:** `/home/lsoriamo/neur-eye-to-state`
- **Servicios systemd:** `neur-eye-to-voice` (`127.0.0.1:8766`) y `neur-eye-to-web` (`127.0.0.1:18081`)

---

## 1. En el Mac: subir cambios y conectar por SSH

```bash
cd /Users/luismi/Proyectos/NeurEYE/neur-eye-to
git status --short
git push origin main
git rev-parse --short HEAD
```

Conectar al servidor:

```bash
ssh -i ~/.ssh/deepknowledge_rsa lsoriamo@deepknowledge.lsi.us.es
```

---

## 2. En el servidor: actualización completa (copiar y pegar)

> Hazlo cuando no haya una evaluación en curso. Hace copia de seguridad de `.env` y SQLite, actualiza el código, recompila la interfaz y reinicia los servicios en orden. La copia no incluye las grabaciones de audio (`neur-eye-to-state/recordings`), que pueden ocupar mucho: cópialas aparte si las necesitas.

```bash
set -e
sudo systemctl stop neur-eye-to-web neur-eye-to-voice
cd /home/lsoriamo/neur-eye-to

# 1) Copia de seguridad rápida (commit + .env + SQLite)
TO_BACKUP_DIR="/home/lsoriamo/neur-eye-to-state/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$TO_BACKUP_DIR" && chmod 700 "$TO_BACKUP_DIR"
git rev-parse HEAD > "$TO_BACKUP_DIR/commit.txt"
cp -a .env "$TO_BACKUP_DIR/app.env"
/usr/bin/python3.12 -I - "$TO_BACKUP_DIR" <<'PY'
from pathlib import Path
import sqlite3, sys
src = Path('/home/lsoriamo/neur-eye-to-state/neur-eye-to.sqlite')
if src.exists():
    with sqlite3.connect(f'file:{src}?mode=ro', uri=True) as a, sqlite3.connect(str(Path(sys.argv[1]) / 'neur-eye-to.sqlite')) as b:
        a.backup(b)
    print('Backup SQLite OK:', sys.argv[1])
PY

# 2) Descargar cambios, dependencias Node y compilar producción
git pull --ff-only
export PATH="$HOME/.local/opt/neur-eye-to-node/bin:$PATH"
npm ci --include=dev
PUBLIC_BASE_PATH=/ocupacional/ npm run build

# 3) Arrancar Python y esperar a ready:true
sudo systemctl start neur-eye-to-voice
echo "Esperando a neur-eye-to-voice..."
until curl -sf http://127.0.0.1:8766/health/ready; do sleep 2; done
echo ""

# 4) Arrancar Node y verificar
sudo systemctl start neur-eye-to-web
sleep 2
curl -i https://deepknowledge.lsi.us.es/ocupacional/api/health
systemctl is-active neur-eye-to-voice neur-eye-to-web
```

---

## 3. Casos puntuales

### Si cambiaron dependencias de Python (`services/conversation/requirements*`)

Ejecuta esto antes de arrancar `neur-eye-to-voice`:

```bash
cd /home/lsoriamo/neur-eye-to
.venv/bin/python -I -m pip install -r services/conversation/requirements.lock.txt -r services/conversation/requirements.in
.venv/bin/python -I -m pip check
```

### Si solo has editado `.env` (sin cambios de código)

```bash
sudo systemctl restart neur-eye-to-voice
until curl -sf http://127.0.0.1:8766/health/ready; do sleep 2; done
echo ""
sudo systemctl restart neur-eye-to-web
systemctl is-active neur-eye-to-voice neur-eye-to-web
```

### Variables recientes de `.env` (solo la primera vez que actualices a esta versión)

Edita `/home/lsoriamo/neur-eye-to/.env` con `nano /home/lsoriamo/neur-eye-to/.env` y añade las que te falten.

> **Importante en Linux (`systemd`):** no pongas comentarios `# ...` al final de la misma línea de una variable (solo en líneas propias), porque `EnvironmentFile` de systemd no recorta comentarios en línea.

```env
# LLM (Gemini con respaldo en Ollama local)
LLM_PROVIDER=auto
LLM_MODEL=gemini-3.5-flash-lite
OLLAMA_MODEL=gemma3:12b
GEMINI_API_KEY=<TU_CLAVE_GEMINI>

# Voz Phonon más pausada y sin interrupciones de locución por ruido
PHONON_DURATION_DELTA=0.30
PROTOCOL_ALLOW_BARGE_IN=false

# Presupuestos ampliados de protocolo
PROTOCOL_CLASSIFY_BUDGET_MS=15000
PROTOCOL_ASSIST_BUDGET_MS=15000

# Respuesta más ágil: Whisper turbo, fin de turno corto en preguntas cerradas, LLM sin arranques en frío
WHISPER_MODEL=large-v3-turbo
VAD_STOP_SECS_SHORT=0.9
PROTOCOL_USER_TURN_GRACE_SHORT_MS=500
GEMINI_COOLDOWN_SECS=60
OLLAMA_KEEPALIVE_SECS=240

# Informe clínico: el texto del borrador lo redacta Ollama en local (por defecto). Con «active» usaría
# Gemini y los hallazgos seudonimizados saldrían del servidor; con «off» solo la plantilla de reglas.
REPORT_LLM=local

# Grabaciones de audio y modelo elegido en Configuración, junto al resto del estado.
# La elección de modelo hecha en Configuración prevalece sobre LLM_PROVIDER/LLM_MODEL/OLLAMA_MODEL;
# para volver al .env, borra $SERVICE_STATE_DIR/llm.json y reinicia neur-eye-to-voice.
RECORDINGS_DIR=/home/lsoriamo/neur-eye-to-state/recordings
SERVICE_STATE_DIR=/home/lsoriamo/neur-eye-to-state/voice

# Integración MQTT (Visión + publicación de resultados del Hombre de paja)
MQTT_ENABLED=true
MQTT_PROCESS_EVENTS=true
MQTT_URL=wss://616ba14947c64993b5bebd71bbc017be.s1.eu.hivemq.cloud:8884/mqtt
MQTT_TOPICS=neureye/vision/+
MQTT_STATE_TOPIC=neureye/assistant/state
MQTT_OUTCOME_TOPIC=neureye/assistant/outcomes
MQTT_USERNAME=neureye
MQTT_PASSWORD=<PASSWORD_MQTT>
MQTT_MAX_PAYLOAD_BYTES=65536
PROTOCOL_VISION_MODE=mqtt
PROTOCOL_MOTOR_RESCUE_MS=90000
```

---

## 4. Comprobación y logs en tiempo real

```bash
# Estado rápido de servicios y endpoints
systemctl is-active neur-eye-to-voice neur-eye-to-web
curl -s http://127.0.0.1:8766/health/ready; echo ""
curl -s http://127.0.0.1:18081/api/health; echo ""

# Seguir logs de ambos servicios en directo (Ctrl+C para salir)
sudo journalctl -u neur-eye-to-voice -u neur-eye-to-web -f
```

Últimos errores si algo no levanta:

```bash
sudo journalctl -u neur-eye-to-voice -n 80 --no-pager
sudo journalctl -u neur-eye-to-web -n 80 --no-pager
```

### Si aparece «No se pudo guardar la grabación del audio»

El aviso dice el motivo detrás de los dos puntos o, si el servidor no lo dio, el código de error. El servicio web lo anota también en su registro:

```bash
sudo journalctl -u neur-eye-to-web -n 200 --no-pager | grep -E "Grabaciones|Error no previsto"
ls -ld /home/lsoriamo/neur-eye-to-state /home/lsoriamo/neur-eye-to-state/recordings
df -h /home/lsoriamo/neur-eye-to-state
```

- **«no se puede escribir en … (EACCES/ENOENT/…)»**: la carpeta de `RECORDINGS_DIR` no existe y no se puede crear, o no es del usuario `lsoriamo`. Corrige la ruta en `.env` o el propietario (`sudo chown -R lsoriamo:lsoriamo /home/lsoriamo/neur-eye-to-state/recordings`) y reinicia `neur-eye-to-web`. Al arrancar, el servicio ya avisa en el registro si la carpeta no sirve.
- **«no queda espacio en el disco»**: libera espacio (por ejemplo, modelos de Ollama que ya no uses: `ollama list` y `ollama rm <modelo>`).
- **`(sin conexión con el servidor)`**: la red del navegador o Nginx cortó la subida; revisa `sudo tail -n 60 /var/log/nginx/error.log`.

En el Mac, un `.env` copiado del servidor deja `RECORDINGS_DIR` y `SERVICE_STATE_DIR` apuntando a `/home/lsoriamo/…`, que no existe: para probar en local, comenta esas dos líneas.

---

## 5. Rollback rápido a un commit anterior

Si una actualización falla, consulta el SHA previo guardado en el último backup y vuelve a él:

```bash
cat /home/lsoriamo/neur-eye-to-state/backups/*/commit.txt | tail -n 5
```

```bash
sudo systemctl stop neur-eye-to-web neur-eye-to-voice
cd /home/lsoriamo/neur-eye-to
git checkout <SHA_ANTERIOR>
export PATH="$HOME/.local/opt/neur-eye-to-node/bin:$PATH"
npm ci --include=dev
PUBLIC_BASE_PATH=/ocupacional/ npm run build
sudo systemctl start neur-eye-to-voice
until curl -sf http://127.0.0.1:8766/health/ready; do sleep 2; done
echo ""
sudo systemctl start neur-eye-to-web
```
