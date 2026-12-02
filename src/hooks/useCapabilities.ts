import { useEffect, useState } from 'react';
import { api } from '../api';

export type Capabilities = { mode: 'mock' | 'pipecat'; voiceAvailable: boolean };
let cached: Capabilities | null = null;

/** Authenticated capability lookup. It never touches the microphone. */
export function useCapabilities() {
  const [capabilities, setCapabilities] = useState<Capabilities | null>(cached);
  useEffect(() => {
    if (cached) return;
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
  }, []);
  return capabilities;
}
