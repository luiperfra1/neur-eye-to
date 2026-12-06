import { useEffect, useState } from 'react';
import { api } from '../api';

export type MqttCapability = {
  enabled: boolean;
  status: 'disabled' | 'connecting' | 'connected' | 'error';
  processingEnabled: boolean;
  topics?: string[];
  stateTopic?: string | null;
  received?: number;
  processed?: number;
  ignored?: number;
  malformed?: number;
  oversized?: number;
  lastReceivedAt?: string | null;
};
export type Capabilities = {
  mode: 'mock' | 'pipecat';
  voiceAvailable: boolean;
  inputRate?: number;
  outputRate?: number;
  ttsDurationDelta?: number;
  mqtt?: MqttCapability;
};
let cached: Capabilities | null = null;
const listeners = new Set<(value: Capabilities | null) => void>();

/** Clears cached capabilities (logout, auth expiry, login) so server mode changes take effect without reload. */
export function resetCapabilitiesCache() {
  cached = null;
  for (const fn of listeners) fn(null);
}

if (typeof window !== 'undefined') {
  window.addEventListener('neur-eye-auth-expired', resetCapabilitiesCache);
}

/** Authenticated capability lookup. It never touches the microphone. */
export function useCapabilities() {
  const [capabilities, setCapabilities] = useState<Capabilities | null>(cached);
  useEffect(() => {
    listeners.add(setCapabilities);
    return () => {
      listeners.delete(setCapabilities);
    };
  }, []);
  useEffect(() => {
    if (capabilities !== null) return;
    if (cached) {
      setCapabilities(cached);
      return;
    }
    let alive = true;
    api<Capabilities>('/conversation/capabilities')
      .then((value) => {
        cached = value;
        if (alive) setCapabilities(value);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [capabilities]);
  return capabilities;
}
