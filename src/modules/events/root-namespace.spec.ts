import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import WebSocket from 'ws';
import { rejectRootNamespace } from './redis-io.adapter';

/**
 * What matters here is which peers Socket.IO's connect timeout reaps, so this runs a real server and raw
 * Engine.IO frames instead of mocks. The connect timeout is short, but the heartbeat budget leaves room for
 * the event loop to be busy while the full Jest suite is running.
 */
describe('rejectRootNamespace', () => {
  const CONNECT_TIMEOUT = 2000;
  let httpServer: HttpServer;
  let io: Server;
  let peers: WebSocket[];

  beforeEach(async () => {
    peers = [];
    httpServer = createServer();
    io = new Server(httpServer, { connectTimeout: CONNECT_TIMEOUT, pingInterval: 60_000, pingTimeout: 60_000 });
    rejectRootNamespace(io);
    io.of('/events');
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    for (const ws of peers) ws.terminate();
    await io.close();
  });

  /** A websocket peer that answers pings like a live client and sends `connect` once the server has opened. */
  const open = (connect: string): { frames: string[]; closed: () => boolean } => {
    const { port } = httpServer.address() as AddressInfo;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    peers.push(ws);
    const frames: string[] = [];
    let closed = false;
    ws.on('message', (data: Buffer) => {
      const frame = data.toString();
      frames.push(frame);
      if (frame === '2') ws.send('3');
      if (frame.startsWith('0')) ws.send(connect);
    });
    ws.on('error', () => {
      // A failed test can terminate a socket before its handshake completes.
    });
    ws.on('close', () => {
      closed = true;
    });
    return { frames, closed: () => closed };
  };
  const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async (condition: () => boolean, timeout = CONNECT_TIMEOUT + 2_000): Promise<void> => {
    const deadline = Date.now() + timeout;
    while (!condition() && Date.now() < deadline) await wait(10);
  };

  it('refuses a CONNECT to the root namespace, so the connect timeout closes the peer', async () => {
    const peer = open('40');

    await waitFor(() => peer.frames.some(frame => frame.startsWith('44') && frame.includes('Invalid namespace')));
    expect(peer.frames.some(frame => frame.startsWith('44') && frame.includes('Invalid namespace'))).toBe(true);
    expect(peer.closed()).toBe(false);

    // The server closes the Engine.IO transport at the timeout, but the websocket close event can arrive
    // later while the runner is busy.
    await waitFor(() => peer.closed(), CONNECT_TIMEOUT + 2_000);
    expect(peer.closed()).toBe(true);
  });

  it('still admits a peer that joins /events, and keeps it past the connect timeout', async () => {
    const peer = open('40/events,');

    await waitFor(() => peer.frames.some(frame => frame.startsWith('40/events,')));
    expect(peer.frames.some(frame => frame.startsWith('40/events,'))).toBe(true);

    await wait(CONNECT_TIMEOUT + 100);
    expect(peer.closed()).toBe(false);
  });
});
