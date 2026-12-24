/**
 * The receive path of `ws` under the settings the server uses: a real
 * WebSocketServer with `maxPayload`, and a raw TCP client that writes
 * masked frames one byte at a time or in large chunks.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as net from 'node:net';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

const LIMIT = 4096;
const BIG_LIMIT = 16 * 1024 * 1024;

interface Rig {
  http: Server;
  wss: WebSocketServer;
  received: number[];
  closes: number[];
}

const rigs: Rig[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const r of rigs.splice(0)) {
    r.wss.close();
    await new Promise((resolve) => r.http.close(resolve));
  }
});

async function startServer(maxPayload: number): Promise<Rig & { port: number }> {
  const http = createServer();
  const wss = new WebSocketServer({ server: http, maxPayload });
  const rig: Rig = { http, wss, received: [], closes: [] };
  wss.on('connection', (ws) => {
    ws.on('message', (data: Buffer) => rig.received.push(data.length));
    ws.on('close', (code) => rig.closes.push(code));
    ws.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  rigs.push(rig);
  return { ...rig, port: (http.address() as AddressInfo).port };
}

async function handshake(port: number): Promise<net.Socket> {
  const socket = net.connect(port, '127.0.0.1');
  sockets.push(socket);
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let text = '';
    socket.on('data', function onData(chunk) {
      text += chunk.toString('latin1');
      if (!text.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      if (text.includes(accept)) resolve();
      else reject(new Error(`handshake failed: ${text}`));
    });
  });
  return socket;
}

function maskedBinaryFrame(length: number): Buffer {
  const mask = randomBytes(4);
  const payload = randomBytes(length);
  for (let i = 0; i < length; i++) payload[i] ^= mask[i % 4];
  let header: Buffer;
  if (length < 126) header = Buffer.from([0x82, 0x80 | length]);
  else if (length < 65536) header = Buffer.from([0x82, 0x80 | 126, length >> 8, length & 0xff]);
  else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, mask, payload]);
}

/** The status code of the first close frame the server sends on `socket`. */
function closeCodeOf(socket: net.Socket): () => number | undefined {
  let seen = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => (seen = Buffer.concat([seen, chunk])));
  return () => (seen.length >= 4 && seen[0] === 0x88 ? seen.readUInt16BE(2) : undefined);
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function writeInChunks(socket: net.Socket, frame: Buffer, chunk: number): Promise<void> {
  for (let i = 0; i < frame.length; i += chunk) {
    if (socket.destroyed) return;
    socket.write(frame.subarray(i, i + chunk));
    if (chunk === 1 && i % 64 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('ws receive path with maxPayload', () => {
  it('delivers a payload of exactly maxPayload written one byte at a time', async () => {
    const rig = await startServer(LIMIT);
    const socket = await handshake(rig.port);
    await writeInChunks(socket, maskedBinaryFrame(LIMIT), 1);
    await until(() => rig.received.length === 1);
    expect(rig.received).toEqual([LIMIT]);
    expect(rig.closes).toEqual([]);
  });

  it('closes with 1009 on a payload one byte over maxPayload written one byte at a time', async () => {
    const rig = await startServer(LIMIT);
    const socket = await handshake(rig.port);
    const code = closeCodeOf(socket);
    await writeInChunks(socket, maskedBinaryFrame(LIMIT + 1), 1);
    await until(() => code() !== undefined);
    expect(code()).toBe(1009);
    expect(rig.received).toEqual([]);
  });

  it('delivers many one-byte-chunk messages in a row on one connection', async () => {
    const rig = await startServer(LIMIT);
    const socket = await handshake(rig.port);
    for (let i = 0; i < 50; i++) await writeInChunks(socket, maskedBinaryFrame(300), 1);
    await until(() => rig.received.length === 50);
    expect(rig.received.every((n) => n === 300)).toBe(true);
  });

  it('delivers a payload of exactly 16 MiB written in 64 KiB chunks and refuses one byte more', async () => {
    const rig = await startServer(BIG_LIMIT);
    const socket = await handshake(rig.port);
    await writeInChunks(socket, maskedBinaryFrame(BIG_LIMIT), 64 * 1024);
    await until(() => rig.received.length === 1);
    expect(rig.received).toEqual([BIG_LIMIT]);

    const code = closeCodeOf(socket);
    await writeInChunks(socket, maskedBinaryFrame(BIG_LIMIT + 1), 64 * 1024);
    await until(() => code() !== undefined);
    expect(code()).toBe(1009);
  });
});
