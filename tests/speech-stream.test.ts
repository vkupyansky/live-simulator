// @vitest-environment node

import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiConfig } from '../api/config.js';
import { createApi } from '../api/app.js';
import type { AiGateway } from '../api/gateway.js';

const apps: Awaited<ReturnType<typeof createApi>>[] = [];
const sockets: WebSocket[] = [];
const servers: WebSocketServer[] = [];
const config: ApiConfig = {
  appDomain: 'live.example.test',
  mistralApiKey: 'mistral-unit-test-secret',
  mistralApiBaseUrl: 'https://api.mistral.test',
  mistralContextModel: 'mistral-medium-3-5',
  mistralCommentModel: 'mistral-small-2603',
  deepgramApiKey: 'deepgram-unit-test-secret',
  deepgramStreamingBaseUrl: 'wss://api.deepgram.test',
  deepgramModel: 'flux-general-multi',
  deepgramLanguageHint: 'ru',
  deepgramEotThreshold: 0.7,
  deepgramEotTimeoutMs: 1_200,
};

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function endpoint(): Promise<string> {
  const gateway: AiGateway = {
    probeCapabilities: vi.fn(),
    analyzeContext: vi.fn(),
    generateComments: vi.fn(),
  };
  const app = await createApi({ config, gateway });
  apps.push(app);
  return app.listen({ host: '127.0.0.1', port: 0 });
}

function client(base: string, origin: string, query: string): WebSocket {
  const socket = new WebSocket(
    `${base.replace('http:', 'ws:')}/api/v1/transcriptions/stream?${query}`,
    {
      origin,
    },
  );
  sockets.push(socket);
  return socket;
}

describe('isolated speech WebSocket contract', () => {
  it('forwards binary audio and a Cyrillic transcript through real ws sockets', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(server);
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null)
      throw new Error('Missing isolated endpoint');
    const base = `http://127.0.0.1:${address.port}`;
    const connection = new Promise<WebSocket>((resolve) => server.once('connection', resolve));
    const socket = client(base, base, 'sessionId=isolated-session&sampleRate=48000');
    const opened = once(socket, 'open');
    const peer = await connection;
    await opened;

    const audio = Buffer.from([1, 2, 3, 4]);
    const received = once(peer, 'message');
    socket.send(audio);
    const [payload, isBinary] = await received;
    expect(payload).toEqual(audio);
    expect(isBinary).toBe(true);

    const message = once(socket, 'message');
    peer.send(
      JSON.stringify({
        type: 'transcript',
        transcript: 'Проверка изолированного потока',
        language: 'ru',
      }),
    );
    const [transcript] = await message;
    expect(JSON.parse(String(transcript))).toEqual({
      type: 'transcript',
      transcript: 'Проверка изолированного потока',
      language: 'ru',
    });
    const closed = once(socket, 'close');
    socket.close(1000);
    await closed;
  });

  it.each([
    [
      'https://other.example.test',
      'sessionId=isolated-session&sampleRate=48000',
      'origin-rejected',
    ],
    [undefined, 'sessionId=isolated-session&sampleRate=12345', 'invalid-request'],
  ])(
    'rejects invalid origin or query before connecting to the provider',
    async (origin, query, reason) => {
      const fetch = vi.fn(() => {
        throw new Error('External requests are forbidden');
      });
      vi.stubGlobal('fetch', fetch);
      const base = await endpoint();
      const socket = client(base, origin ?? base, query);
      const [code, detail] = await once(socket, 'close');
      expect(code).toBe(1008);
      expect(String(detail)).toBe(reason);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
