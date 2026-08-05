/**
 * A minimal WebSocket client, enough for the Chrome DevTools Protocol.
 *
 * Why this exists rather than a dependency: the CDP bridge (§1.6) is optional
 * and must "degrade to nothing if unavailable — never block capture", so it is
 * the wrong place to add a transitive dependency tree to the extension bundle.
 * And `globalThis.WebSocket` cannot be relied on: it is only a global from Node
 * 22, while the VS Code versions we support ship Electron builds on Node 20.
 *
 * Scope is deliberately narrow — this talks to a local devtools endpoint over
 * plain HTTP, so there is no TLS, no permessage-deflate, and no fragmentation
 * beyond what CDP actually sends. It is not a general-purpose implementation
 * and should not grow into one.
 */

import * as net from 'node:net';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

type Opcode = 0x0 | 0x1 | 0x2 | 0x8 | 0x9 | 0xa;

export class MiniWebSocket extends EventEmitter {
  private socket: net.Socket | undefined;
  private buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private closed = false;
  /** Reassembly buffer for continuation frames. */
  private fragments: Buffer[] = [];
  private fragmentOpcode: Opcode | undefined;

  constructor(private readonly url: string) {
    super();
  }

  connect(timeoutMs = 5000): void {
    let parsed: URL;
    try {
      parsed = new URL(this.url);
    } catch (err) {
      this.fail(err);
      return;
    }

    const port = Number(parsed.port || 80);
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(key + GUID)
      .digest('base64');

    const socket = net.connect({ host: parsed.hostname, port });
    this.socket = socket;
    socket.setTimeout(timeoutMs);

    socket.on('timeout', () => {
      if (!this.handshakeDone) this.fail(new Error('websocket handshake timed out'));
      socket.setTimeout(0);
    });
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.emit('close');
      }
    });

    socket.on('connect', () => {
      const path = `${parsed.pathname}${parsed.search}`;
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: ${parsed.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
    });

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (!this.handshakeDone) {
        const end = this.buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const header = this.buffer.subarray(0, end).toString('latin1');
        this.buffer = this.buffer.subarray(end + 4);

        if (!/^HTTP\/1\.1 101/.test(header)) {
          this.fail(new Error(`websocket upgrade rejected: ${header.split('\r\n')[0]}`));
          return;
        }
        const accept = /sec-websocket-accept:\s*(\S+)/i.exec(header)?.[1];
        if (accept !== expectedAccept) {
          this.fail(new Error('websocket accept key mismatch'));
          return;
        }
        this.handshakeDone = true;
        socket.setTimeout(0);
        this.emit('open');
      }
      this.drain();
    });
  }

  private drain(): void {
    for (;;) {
      const frame = this.readFrame();
      if (!frame) return;

      const { fin, opcode, payload } = frame;

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this.writeFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x0) {
        this.fragments.push(payload);
      } else {
        this.fragments = [payload];
        this.fragmentOpcode = opcode;
      }

      if (!fin) continue;

      const full = Buffer.concat(this.fragments);
      this.fragments = [];
      const op = this.fragmentOpcode;
      this.fragmentOpcode = undefined;
      if (op === 0x1) this.emit('message', full.toString('utf8'));
    }
  }

  private readFrame(): { fin: boolean; opcode: Opcode; payload: Buffer } | null {
    const buf = this.buffer;
    if (buf.length < 2) return null;

    const first = buf[0]!;
    const second = buf[1]!;
    const fin = (first & 0x80) !== 0;
    const opcode = (first & 0x0f) as Opcode;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(64 * 1024 * 1024)) {
        this.fail(new Error('websocket frame too large'));
        return null;
      }
      length = Number(big);
      offset += 8;
    }

    let mask: Buffer | undefined;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buf.length < offset + length) return null;

    const payload = Buffer.from(buf.subarray(offset, offset + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
    }
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }

  send(data: string): void {
    this.writeFrame(0x1, Buffer.from(data, 'utf8'));
  }

  private writeFrame(opcode: Opcode, payload: Buffer): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;

    const mask = crypto.randomBytes(4);
    const length = payload.length;
    const header: number[] = [0x80 | opcode];

    if (length < 126) header.push(0x80 | length);
    else if (length < 65536) header.push(0x80 | 126, (length >> 8) & 0xff, length & 0xff);
    else {
      header.push(0x80 | 127);
      const big = Buffer.alloc(8);
      big.writeBigUInt64BE(BigInt(length));
      for (const byte of big) header.push(byte);
    }

    const masked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) masked[i] = payload[i]! ^ mask[i % 4]!;

    try {
      socket.write(Buffer.concat([Buffer.from(header), mask, masked]));
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('error', err instanceof Error ? err : new Error(String(err)));
    this.destroy();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.writeFrame(0x8, Buffer.alloc(0));
    } catch {
      /* the socket is going away regardless */
    }
    this.destroy();
    this.emit('close');
  }

  private destroy(): void {
    try {
      this.socket?.destroy();
    } catch {
      /* already gone */
    }
    this.socket = undefined;
  }

  get isOpen(): boolean {
    return this.handshakeDone && !this.closed;
  }
}
