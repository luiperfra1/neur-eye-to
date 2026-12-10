# NEUR-EYE TO: primer despliegue desde macOS a Linux con GPU

Guía preparada el 3 de diciembre de 2026 sobre el repositorio `luiperfra1/neur-eye-to`, revisado hasta `a5584b3`. Si publicas correcciones posteriores, despliega su commit y anota su SHA.

**Supuestos de esta guía:** servidor `deepknowledge.lsi.us.es`, Linux, arquitectura x86_64, usuario `lsoriamo`, RTX 3090 en GPU 0, Nginx y Docker/NVIDIA Container Toolkit ya operativos. Son los datos comprobados anteriormente en esta conversación. En otro servidor hay que sustituir dominio, usuario y rutas; si no es Linux x86_64, adapta la instalación de Python/Node antes de ejecutar estos bloques.

El repositorio actual no contiene Dockerfiles ni Compose. Esta guía propone Node y Python en servicios systemd independientes y Ollama en un contenedor separado. No requiere publicar imágenes en GHCR.

| Componente | Dirección |
|---|---|
| Acceso desde el navegador | `https://deepknowledge.lsi.us.es/ocupacional/` |
| Node: IU/API/SSE/WebSocket | `127.0.0.1:18081` |
| Servicio Python privado | `127.0.0.1:8766` |
| Ollama exclusivo de esta prueba | `127.0.0.1:11435` |
| Código | `/home/lsoriamo/neur-eye-to` |
| Base de datos, cachés y estado | `/home/lsoriamo/neur-eye-to-state` |
| Node aislado para esta aplicación | `/home/lsoriamo/.local/opt/neur-eye-to-node` |

Fisio conserva su raíz y su puerto 18080. No hay que cambiar DNS. Los puertos nuevos sólo escuchan en loopback; el acceso público pasa por el HTTPS existente de Nginx. Esta instalación admite una única evaluación simultánea, conforme al diseño actual del repositorio.

## 1. En el Mac: publicar el código

En Terminal, entra en tu copia local del repositorio. Usa tu ruta real:

```bash
cd /Users/luismi/Proyectos/NeurEYE/neur-eye-to
git status --short
git log -1 --oneline
```

Si quedan cambios que quieras desplegar, commitéalos desde VS Code. No incluyas `.env`, bases de datos, secretos, `.venv` ni `node_modules`.

Publica y anota el SHA:

```bash
git push origin main
git rev-parse HEAD
```

El Mac sólo publica el código. Las dependencias y la compilación se harán en Linux. El despliegue crea una base independiente; no copia automáticamente usuarios ni datos de tu instalación del Mac.

Conecta:

```bash
ssh -i ~/.ssh/deepknowledge_rsa lsoriamo@deepknowledge.lsi.us.es
```

## 2. En Linux: comprobar el servidor

Todos los bloques siguientes, salvo donde se indique «Mac», se ejecutan dentro de SSH.

```bash
cat /etc/os-release
uname -m
nvidia-smi
sudo docker info --format '{{json .Runtimes}}'
sudo ss -ltnp | grep -E ':(18081|8766|11435)\b' || true
df -h / /home
```

Esperado: Linux, `x86_64`, driver NVIDIA funcionando y los tres puertos libres. Si un puerto está ocupado, identifica el proceso antes de cambiarlo o detenerlo. No hace falta reinstalar el driver que ya funciona ni reiniciar Docker.

Instala los paquetes de soporte:

```bash
sudo apt-get update
sudo apt-get install -y git curl ca-certificates xz-utils build-essential python3.12-venv python3.12-dev libgomp1 libsndfile1 espeak-ng ffmpeg
/usr/bin/python3.12 --version
```

Usaremos `/usr/bin/python3.12` y un venv propio aunque tu terminal muestre `(base)` de Conda.

## 3. Instalar Node 24 aislado

El proyecto requiere Node >=24.13. La versión 24.23.0 del canal 24 está disponible en la distribución oficial al preparar esta guía. Se instala en tu home, sin sustituir el Node del sistema o el de JupyterHub.

```bash
TO_NODE_TMP=$(mktemp -d)
cd "$TO_NODE_TMP"
curl -fLO https://nodejs.org/dist/v24.23.0/node-v24.23.0-linux-x64.tar.xz
curl -fLO https://nodejs.org/dist/v24.23.0/SHASUMS256.txt
sha256sum --check --ignore-missing SHASUMS256.txt
```

Continúa sólo si la comprobación de ese archivo indica `OK`:

```bash
mkdir -p "$HOME/.local/opt/neur-eye-to-node"
tar -xJf node-v24.23.0-linux-x64.tar.xz --strip-components=1 -C "$HOME/.local/opt/neur-eye-to-node"
export PATH="$HOME/.local/opt/neur-eye-to-node/bin:$PATH"
node --version
npm --version
```

En una nueva sesión SSH puedes repetir el `export PATH=...` anterior. Los servicios usarán rutas absolutas y no dependerán de que lo hagas.

## 4. Descargar el proyecto y crear el estado

Para una carpeta nueva:

```bash
cd /home/lsoriamo
git clone https://github.com/luiperfra1/neur-eye-to.git
cd /home/lsoriamo/neur-eye-to
git rev-parse HEAD
```

Comprueba que coincide con el SHA publicado desde el Mac. Si ya existe esta carpeta y es un checkout de este mismo repo, usa `git status --short` y `git pull --ff-only` en vez de clonar encima. No sobrescribas una carpeta de otra aplicación.

```bash
mkdir -p /home/lsoriamo/neur-eye-to-state/huggingface
mkdir -p /home/lsoriamo/neur-eye-to-state/cache
mkdir -p /home/lsoriamo/neur-eye-to-state/ollama
mkdir -p /home/lsoriamo/neur-eye-to-state/backups
chmod 700 /home/lsoriamo/neur-eye-to-state
npm ci --include=dev
```

Se incluyen las dependencias de desarrollo porque el comando de producción actual utiliza `tsx`, que está declarado en ese grupo. No uses `npm ci --omit=dev` con este código.

## 5. Crear la configuración de Linux

Este bloque crea un `.env` NUEVO con secreto aleatorio. Si ya existe, se detiene para no sobrescribirlo: revisa entonces sus valores manualmente. No copies el `.env` del Mac, que puede contener `mlx`, URL locales o puertos distintos.

```bash
cd /home/lsoriamo/neur-eye-to
umask 077
/usr/bin/python3.12 -I - <<'PY'
from pathlib import Path
import secrets

p = Path('.env')
if p.exists():
    raise SystemExit('Ya existe .env. Revísalo; no se ha sobrescrito.')

text = '''NODE_ENV=production
PORT=18081
DATABASE_PATH=/home/lsoriamo/neur-eye-to-state/neur-eye-to.sqlite
COOKIE_SECURE=true
PUBLIC_ORIGIN=https://deepknowledge.lsi.us.es
PUBLIC_BASE_PATH=/ocupacional/
STATIC_DIR=/home/lsoriamo/neur-eye-to/dist
CONVERSATION_MODE=pipecat
CONVERSATION_SERVICE_URL=http://127.0.0.1:8766
CONVERSATION_INIT_TIMEOUT_MS=180000
CONVERSATION_TURN_TIMEOUT_MS=45000
CONVERSATION_INTERNAL_TOKEN=TOKEN_GENERADO
LLM_BASE_URL=http://127.0.0.1:11435/v1
LLM_MODEL=gemma3:12b
LLM_MAX_TOKENS=220
WHISPER_DEVICE=cuda
WHISPER_MODEL=large-v3-turbo
WHISPER_COMPUTE_TYPE=float16
WHISPER_NO_SPEECH_PROB=0.75
CUDA_VISIBLE_DEVICES=0
PHONON_MODEL_URI=hf://gradium/phonon-40m-es
PHONON_VOICE=Alicia
VAD_CONFIDENCE=0.68
VAD_START_SECS=0.3
VAD_STOP_SECS=1.4
VAD_STOP_SECS_SHORT=0.9
VAD_MIN_VOLUME=0.5
PROTOCOL_ALLOW_BARGE_IN=false
PROTOCOL_USER_TURN_GRACE_MS=1000
HF_HOME=/home/lsoriamo/neur-eye-to-state/huggingface
XDG_CACHE_HOME=/home/lsoriamo/neur-eye-to-state/cache
PYTHONNOUSERSITE=1
'''
p.write_text(text.replace('TOKEN_GENERADO', secrets.token_hex(32)))
p.chmod(0o600)
print('Configuración creada; el secreto no se muestra.')
PY
```

Se propone `gemma3:12b` para la primera comprobación. Puedes elegir otro modelo cambiando `LLM_MODEL` y descargando exactamente ese nombre en Ollama. Reinicia Python tras cambiarlo. Node y Python reciben el mismo secreto desde este archivo.

`PUBLIC_ORIGIN` lleva sólo esquema y dominio, sin `/ocupacional`. `PUBLIC_BASE_PATH` sí incluye `/ocupacional/`. La cookie segura se usará mediante HTTPS; no intentes iniciar sesión directamente en el puerto HTTP 18081.

Los tiempos anteriores son los del código actual; no resuelven por sí solos las incidencias de conversación pendientes de la revisión.

## 6. Ollama separado, en GPU 0

Este contenedor y su almacenamiento son propios de TO. No sustituyen `neureye-ollama-1` de Fisio. Su modelo también consume VRAM; las aplicaciones comparten físicamente la RTX 3090.

```bash
sudo docker pull ollama/ollama:latest
TO_OLLAMA_IMAGE=$(sudo docker image inspect ollama/ollama:latest --format '{{index .RepoDigests 0}}')
sudo docker run -d \
  --name neur-eye-to-ollama \
  --restart unless-stopped \
  --gpus '"device=0"' \
  -p 127.0.0.1:11435:11434 \
  -e OLLAMA_NUM_PARALLEL=1 \
  -e OLLAMA_KEEP_ALIVE=10m \
  -v /home/lsoriamo/neur-eye-to-state/ollama:/root/.ollama \
  "$TO_OLLAMA_IMAGE"
```

Se usa el digest de la imagen descargada para identificar la versión del contenedor. Si ya existe `neur-eye-to-ollama`, inspecciónalo y arráncalo con `sudo docker start neur-eye-to-ollama`; no ejecutes otra creación con el mismo nombre.

```bash
sudo docker exec neur-eye-to-ollama ollama pull gemma3:12b
curl --fail-with-body http://127.0.0.1:11435/api/tags
```

Prueba el endpoint que utilizará Python:

```bash
curl --fail-with-body --max-time 120 \
  http://127.0.0.1:11435/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemma3:12b","messages":[{"role":"user","content":"Responde únicamente LISTO."}],"max_tokens":20,"stream":false,"reasoning_effort":"none"}'
```

Debe devolver un JSON con `choices` y una respuesta. Si da error HTTP, resuelve ese error antes de probar la voz. La primera carga puede tardar más que las siguientes.

## 7. Python y bibliotecas CUDA en su propio entorno

```bash
cd /home/lsoriamo/neur-eye-to
/usr/bin/python3.12 -I -m venv .venv
.venv/bin/python -I -m pip install --upgrade pip
.venv/bin/python -I -m pip install -r services/conversation/requirements.lock.txt -r services/conversation/requirements.in
.venv/bin/python -I -m pip install nvidia-cublas-cu12 'nvidia-cudnn-cu12==9.*'
.venv/bin/python -I -m pip check
```

Whisper/CTranslate2 necesita cuBLAS de CUDA 12 y cuDNN 9. El driver NVIDIA es un componente diferente; que `nvidia-smi` muestre «CUDA 13» no significa que debas instalar un toolkit 13 para esta aplicación. No borres los CUDA antiguos del servidor para seguir esta guía.

Las dependencias bloqueadas más `requirements.in` conservan las versiones y solicitan también los extras de Pipecat. No instales `requirements.macos.in` en Linux.

Crea un lanzador que encuentre las bibliotecas del venv antes de iniciar Python:

```bash
cat > /home/lsoriamo/neur-eye-to-state/start-voice.sh <<'SH'
#!/bin/bash
set -euo pipefail
cd /home/lsoriamo/neur-eye-to
unset PYTHONPATH PYTHONHOME LD_PRELOAD
export PYTHONNOUSERSITE=1
export LD_LIBRARY_PATH="$(.venv/bin/python -I - <<'PY'
from pathlib import Path
import nvidia.cublas
import nvidia.cudnn
paths = [Path(p.__path__[0]) / 'lib' for p in (nvidia.cublas, nvidia.cudnn)]
if not all(p.is_dir() for p in paths):
    raise SystemExit('No se encuentran las bibliotecas NVIDIA del venv')
print(':'.join(str(p) for p in paths))
PY
)"
exec .venv/bin/python -I -m uvicorn app:create_app \
  --factory \
  --app-dir services/conversation \
  --env-file .env \
  --host 127.0.0.1 \
  --port 8766 \
  --workers 1
SH
chmod 700 /home/lsoriamo/neur-eye-to-state/start-voice.sh
```

Usa un único worker: el estado de sesión y los modelos se mantienen en memoria y no están diseñados para repartir una evaluación entre varios procesos. No uses `--reload` para este despliegue.

## 8. Compilar la IU y crear el usuario inicial

```bash
cd /home/lsoriamo/neur-eye-to
export PATH="$HOME/.local/opt/neur-eye-to-node/bin:$PATH"
PUBLIC_BASE_PATH=/ocupacional/ npm run build
```

Aquí la compilación sí es necesaria para servir producción. No lanza las suites de tests. El prefijo se fija al compilar; cambiar después sólo el `.env` no reescribe las URLs del JavaScript generado.

La primera cuenta de producción se crea desde SSH. La contraseña debe tener al menos 12 caracteres y no se mostrará ni quedará escrita en el comando:

```bash
read -r -s -p 'Contraseña inicial para luismi: ' NEUR_EYE_ADMIN_PASSWORD
printf '\n'
export NEUR_EYE_ADMIN_PASSWORD
node node_modules/tsx/dist/cli.mjs scripts/bootstrap-admin.ts luismi 'Luismi Soria'
unset NEUR_EYE_ADMIN_PASSWORD
```

Debe indicar «Cuenta inicial creada». Si ya existe una cuenta, el script la rechaza: no borres la base para volver a crearlo. Inicia sesión con la cuenta existente.

## 9. Crear los servicios systemd

Primero el servicio de voz:

```bash
sudo tee /etc/systemd/system/neur-eye-to-voice.service > /dev/null <<'UNIT'
[Unit]
Description=NEUR-EYE TO private voice service
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=simple
User=lsoriamo
Group=lsoriamo
WorkingDirectory=/home/lsoriamo/neur-eye-to
Environment=HOME=/home/lsoriamo
Environment=PATH=/usr/bin:/bin
EnvironmentFile=/home/lsoriamo/neur-eye-to/.env
ExecStart=/home/lsoriamo/neur-eye-to-state/start-voice.sh
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
```

Después Node:

```bash
sudo tee /etc/systemd/system/neur-eye-to-web.service > /dev/null <<'UNIT'
[Unit]
Description=NEUR-EYE TO web and API
Wants=network-online.target neur-eye-to-voice.service
After=network-online.target neur-eye-to-voice.service

[Service]
Type=simple
User=lsoriamo
Group=lsoriamo
WorkingDirectory=/home/lsoriamo/neur-eye-to
Environment=HOME=/home/lsoriamo
Environment=PATH=/home/lsoriamo/.local/opt/neur-eye-to-node/bin:/usr/bin:/bin
EnvironmentFile=/home/lsoriamo/neur-eye-to/.env
ExecStart=/home/lsoriamo/.local/opt/neur-eye-to-node/bin/node /home/lsoriamo/neur-eye-to/node_modules/tsx/dist/cli.mjs server/index.ts
Restart=on-failure
RestartSec=5
TimeoutStopSec=20
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
```

Arranca primero Python:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now neur-eye-to-voice.service
sudo journalctl -u neur-eye-to-voice -f
```

El primer arranque descarga modelos de Whisper y Phonon, y puede tardar varios minutos. Escribe `Ctrl+C` para salir del seguimiento del diario: esto no detiene el servicio.

```bash
curl -i http://127.0.0.1:8766/health/ready
```

Espera a **HTTP 200 con `{"ready":true}`**. Un servicio systemd `active` no demuestra que los modelos estén preparados. Si termina el arranque y sigue en 503, revisa el diario; el servicio puede seguir escuchando aunque su preparación haya fallado.

Cuando esté listo:

```bash
sudo systemctl enable --now neur-eye-to-web.service
curl -i http://127.0.0.1:18081/api/health
systemctl is-active neur-eye-to-voice neur-eye-to-web
```

El health de Node debe devolver 200. No requiere haber iniciado sesión. La advertencia experimental de SQLite y algunos textos de arranque antiguos del repositorio no indican que esté en modo mock: revisa `CONVERSATION_MODE` y el comportamiento en la IU.

## 10. Nginx: publicar bajo /ocupacional/

En tu servidor el archivo identificado anteriormente es:

```text
/etc/nginx/conf.d/neureye.conf
```

Haz una copia y edita:

```bash
sudo cp -a /etc/nginx/conf.d/neureye.conf "/etc/nginx/conf.d/neureye.conf.bak-$(date +%Y%m%d-%H%M%S)"
sudo nano /etc/nginx/conf.d/neureye.conf
```

Conserva el certificado, el `server_name`, el mapa existente y la ubicación `/` de Fisio. Dentro del `server` HTTPS, añade o SUSTITUYE las ubicaciones de ocupacional por estas; no dejes dos bloques para la misma ruta:

```nginx
location = /ocupacional {
    return 308 /ocupacional/;
}

location ^~ /ocupacional/ {
    proxy_pass http://127.0.0.1:18081/;
    proxy_http_version 1.1;

    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Prefix /ocupacional;

    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $neureye_connection_upgrade;

    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

La variable `$neureye_connection_upgrade` es la del mapa que ya mostraste en este servidor:

```nginx
map $http_upgrade $neureye_connection_upgrade {
    default upgrade;
    '' close;
}
```

Debe existir una sola definición de ese mapa, fuera del bloque `server` y dentro del contexto `http` de Nginx. En tu configuración ya estaba al inicio de `neureye.conf`; no lo dupliques. La barra FINAL de `proxy_pass` elimina el prefijo antes de llegar a Node.

Comprueba y recarga sólo si es válido:

```bash
sudo nginx -t
```

Si sale correcto:

```bash
sudo systemctl reload nginx
curl -i https://deepknowledge.lsi.us.es/ocupacional/api/health
```

No hace falta emitir otro certificado: la ruta nueva utiliza el mismo dominio HTTPS. No abras 18081, 8766 o 11435 al exterior.

## 11. En el navegador del Mac: probar

Abre:

<https://deepknowledge.lsi.us.es/ocupacional/>

1. Inicia sesión con `luismi` y la contraseña creada por SSH.
2. Crea un paciente ficticio e inicia una evaluación nueva.
3. Pulsa «Activar voz», acepta el micrófono y habla.
4. Comprueba transcripción, respuesta, audio, interrupción y finalización.
5. Si pruebas URJC, elige ese protocolo desde el formulario; no cambies `CONVERSATION_MODE` a `clinical`: los modos de adaptador son `mock` y `pipecat`.

Mientras pruebas, puedes observar en SSH:

```bash
sudo journalctl -u neur-eye-to-voice -u neur-eye-to-web -f
```

Y desde otra conexión:

```bash
nvidia-smi
sudo docker exec neur-eye-to-ollama ollama ps
```

El estado Docker de Ollama no prueba por sí solo que Whisper funcione. Deben pasar el health de Python y una intervención real. Si los errores de conversación conocidos se repiten con los servicios sanos, siguen siendo incidencias del código, no algo que Linux corrija automáticamente.

## 12. Diagnóstico corto

| Síntoma | Comprobar |
|---|---|
| 502 bajo `/ocupacional/` | Health local de Node, `systemctl status neur-eye-to-web`, upstream 18081 y log de Nginx |
| IU en blanco o recursos 404 | Compilación con `PUBLIC_BASE_PATH=/ocupacional/`; barra final de `proxy_pass`; recarga completa de la pestaña |
| No inicia sesión | Acceder por HTTPS; origen sin ruta; cookie con Path `/ocupacional`; no abrir el puerto HTTP directo |
| Voz no disponible | Health de Python en 8766, `.env` compartido, modo `pipecat`, WebSocket y diario |
| `libcublas.so.12` / `libcudnn.so.9` no encontrados | Paquetes NVIDIA del venv y arrancar mediante `start-voice.sh`, que fija `LD_LIBRARY_PATH` |
| Python sigue en 503 tras el arranque | Diario del servicio: GPU, descarga de modelos, dependencia o excepción de preparación |
| Falta memoria GPU | `nvidia-smi`; otros modelos en la misma tarjeta; probar otro modelo/tamaño explícitamente, sin parar Fisio a ciegas |
| Ollama no encuentra el modelo | Descargar exactamente el valor de `LLM_MODEL` dentro de `neur-eye-to-ollama` |
| Cambiar `.env` no cambia el modelo | Reiniciar Python; Node conserva su propio estado y se reinicia también para cambios del adaptador |
| Cuenta inicial 404 en el navegador | Es esperado en producción; se crea por `scripts/bootstrap-admin.ts` |

Comandos útiles:

```bash
sudo journalctl -u neur-eye-to-voice -n 100 --no-pager
sudo journalctl -u neur-eye-to-web -n 100 --no-pager
sudo docker logs --tail 80 neur-eye-to-ollama
sudo tail -n 60 /var/log/nginx/error.log
```

No pegues el `.env` ni secretos en logs o chats. El script de configuración evita imprimir el token.

## 13. Actualizar después y conservar los datos

En el Mac: terminar/commitear cambios y `git push origin main`.

En Linux, cuando no haya una evaluación en curso:

```bash
sudo systemctl stop neur-eye-to-web neur-eye-to-voice
cd /home/lsoriamo/neur-eye-to
TO_BACKUP_DIR="/home/lsoriamo/neur-eye-to-state/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$TO_BACKUP_DIR"
chmod 700 "$TO_BACKUP_DIR"
git rev-parse HEAD > "$TO_BACKUP_DIR/commit.txt"
cp -a .env "$TO_BACKUP_DIR/app.env"
```

Con la aplicación detenida, crea una copia consistente de SQLite:

```bash
/usr/bin/python3.12 -I - "$TO_BACKUP_DIR" <<'PY'
from pathlib import Path
import sqlite3
import sys
src = Path('/home/lsoriamo/neur-eye-to-state/neur-eye-to.sqlite')
if src.exists():
    with sqlite3.connect(f'file:{src}?mode=ro', uri=True) as a:
        with sqlite3.connect(str(Path(sys.argv[1]) / 'neur-eye-to.sqlite')) as b:
            a.backup(b)
    print('Copia de SQLite creada.')
else:
    print('Todavía no existe base de datos.')
PY
```

Actualiza el código:

```bash
git status --short
git pull --ff-only
export PATH="$HOME/.local/opt/neur-eye-to-node/bin:$PATH"
npm ci --include=dev
PUBLIC_BASE_PATH=/ocupacional/ npm run build
```

Si cambiaron los requirements, actualiza el venv antes de arrancar:

```bash
.venv/bin/python -I -m pip install -r services/conversation/requirements.lock.txt -r services/conversation/requirements.in
.venv/bin/python -I -m pip check
```

Después arranca Python, comprueba su readiness y arranca Node:

```bash
sudo systemctl start neur-eye-to-voice
curl -i http://127.0.0.1:8766/health/ready
```

Cuando devuelva 200 con `ready:true`:

```bash
sudo systemctl start neur-eye-to-web
curl -i https://deepknowledge.lsi.us.es/ocupacional/api/health
```

Un cambio normal de código no requiere recrear Ollama ni volver a descargar sus modelos. El código y las dependencias pueden reconstruirse; conserva el directorio de estado y el `.env` con sus permisos.

## Fuentes comprobadas

- Código y configuración del proyecto: <https://github.com/luiperfra1/neur-eye-to/tree/a5584b3dd44e6fc73234c7d9f29687d357e2b50c>
- Arranque Node: `server/index.ts`; bootstrap: `scripts/bootstrap-admin.ts`; prefijo: `vite.config.ts`; configuración de voz: `server/conversation/config.ts`, `services/conversation/config.py`.
- Distribución oficial Node 24: <https://nodejs.org/dist/latest-v24.x/>
- Bibliotecas CUDA de faster-whisper y configuración Linux: <https://github.com/SYSTRAN/faster-whisper#gpu>
- Ejecución oficial de Ollama con NVIDIA en Docker: <https://docs.ollama.com/docker>

Esta guía se ha contrastado con el código y la documentación; no se ha ejecutado sobre tu servidor. No requiere suites de tests pesadas. Sí requiere compilar la IU y comprobar los servicios/modelos reales durante el despliegue.
