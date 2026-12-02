# Recursos y dependencias

- `public/brand.png`: copia del icono NeurEYE de `neur_eye_fisio/apps/mobile/src/utils/LogoNeurEYE-favicon-rounded.png`, repositorio del usuario `luiperfra1/neur_eye_fisio`. Se reutiliza por indicación expresa del usuario para coherencia del ecosistema. El repositorio original no se modificó. Esta copia no concede una licencia general sobre la marca ni autoriza su redistribución pública.
- Iconografía de interfaz: `lucide-react`, licencia ISC. Se utiliza mediante la dependencia npm, conservando sus avisos.
- React (MIT), Express (MIT), Helmet (MIT), Zod (MIT), TypeScript (Apache-2.0), Vite (MIT), tsx (MIT), Playwright (Apache-2.0) y sus dependencias conservan las licencias incluidas en sus respectivos paquetes. `package-lock.json` registra las versiones instaladas.
- El mockup del usuario se utilizó como referencia de composición; no se incorporó la fotografía al producto ni al repositorio.

El proyecto no añade una licencia pública al código institucional. Antes de redistribuirlo, el equipo debe determinar las licencias y autorizaciones aplicables.

# Servicio de voz (`services/conversation/`)

- Adaptación de `phonon_tts_service.py` y de la estructura de pipeline de `conversational/web/voice-assistant-web/backend/` (repositorio del usuario `luiperfra1`, commit 7de1468, licencia MIT). Se conserva el aviso de copyright del repositorio original.
- Pipecat (BSD-2-Clause), faster-whisper (MIT), Silero VAD (MIT), FastAPI (MIT), Uvicorn (BSD-3-Clause), `ptts` y el modelo Phonon: licencias y términos de los modelos a verificar antes de redistribuir. Los pesos de los modelos no se incluyen en este repositorio.
