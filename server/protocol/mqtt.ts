// MQTT vision source: disabled by default. Vision stays manual (PROTOCOL_VISION_MODE=manual) until the
// topic/payload mapping is agreed; see docs/protocol-urjc.md.
export const mqttConfig = {
  enabled: process.env.MQTT_ENABLED === 'true',
  processEvents: process.env.MQTT_PROCESS_EVENTS === 'true',
};
