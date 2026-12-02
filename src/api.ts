const basePath = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
/** Every browser request (API, SSE, WebSocket, worklet) goes through here so the public prefix is applied once. */
export const publicUrl = (path: string) => basePath + path.replace(/^\/+/, '');
export const publicWebSocketUrl = (path: string) => {
  const url = new URL(publicUrl(path), window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
};
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(publicUrl(`api${path}`), {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Neur-Eye': '1' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error(
      'No se puede conectar con la aplicación. Comprueba la conexión e inténtalo de nuevo.',
    );
  }
  const data: unknown = await res.json().catch(() => null);
  if (res.status === 401 && !['/auth/login', '/auth/bootstrap', '/auth/status'].includes(path))
    window.dispatchEvent(new Event('neur-eye-auth-expired'));
  if (!res.ok)
    throw new ApiError(
      res.status,
      data && typeof data === 'object' && 'error' in data
        ? String(data.error)
        : 'No se pudo completar la operación.',
    );
  return data as T;
}
export const navigate = (path: string) => {
  window.location.hash = path;
};
export const formatDate = (date: string, short = false) =>
  new Intl.DateTimeFormat('es-ES', {
    day: '2-digit',
    month: short ? 'short' : 'long',
    ...(short ? {} : { year: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Madrid',
  }).format(new Date(date));
export const duration = (seconds: number) =>
  `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, '0')}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0')}`;
