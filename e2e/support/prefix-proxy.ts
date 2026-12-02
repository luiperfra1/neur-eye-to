import { createServer, request, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';

export type PrefixProxy = {
  port: number;
  /** Paths forwarded to the TOS app after the prefix was stripped. */
  forwarded: string[];
  /** Anything that reached the root site: a TOS call landing here is a bug. */
  rootHits: string[];
  /** Kills every proxied WebSocket without a close frame, like a network drop (browser sees 1006). */
  dropUpgrades(): void;
  close(): Promise<void>;
};

/** Local Nginx stand-in: strips `prefix` towards the app; everything else is a sentinel root site. */
export async function startPrefixProxy(
  appPort: number,
  prefix = '/ocupacional',
): Promise<PrefixProxy> {
  const forwarded: string[] = [];
  const rootHits: string[] = [];
  const upgraded = new Set<import('node:stream').Duplex>();
  const strip = (url: string) => (url.startsWith(`${prefix}/`) ? url.slice(prefix.length) : null);
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === prefix) {
      res.writeHead(301, { Location: `${prefix}/` }).end();
      return;
    }
    const target = strip(url);
    if (target === null) {
      rootHits.push(`${req.method} ${url}`);
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Sentinel root site</h1>');
      return;
    }
    forwarded.push(target);
    const upstream = request(
      {
        host: '127.0.0.1',
        port: appPort,
        method: req.method,
        path: target,
        headers: { ...req.headers, 'x-forwarded-proto': 'http', 'x-forwarded-for': '127.0.0.1' },
      },
      (response) => {
        // No buffering: SSE must flow as it is produced.
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    const target = strip(req.url ?? '/');
    if (target === null) {
      rootHits.push(`UPGRADE ${req.url}`);
      socket.destroy();
      return;
    }
    forwarded.push(`UPGRADE ${target}`);
    upgraded.add(socket);
    socket.on('close', () => upgraded.delete(socket));
    const upstream = connect(appPort, '127.0.0.1', () => {
      let headers = `${req.method} ${target} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        headers += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      upstream.write(`${headers}X-Forwarded-Proto: http\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    forwarded,
    rootHits,
    dropUpgrades: () => upgraded.forEach((socket) => socket.destroy()),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
