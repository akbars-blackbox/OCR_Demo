/**
 * Browser signal bridge over CDP. PHASE-1-SENSING.md §1.6.
 *
 * "Optional but high value for web projects… Keep this behind a setting,
 * default on for detected web projects. It must degrade to nothing if
 * unavailable — never block capture."
 *
 * Every failure path here is a no-op plus a debug log: no target on the port,
 * a rejected upgrade, a browser that closes mid-session, a screenshot that
 * times out. The risk table's mitigation for "CDP bridge fragile across
 * frameworks" is *shipping it optional*, so the code is written so that the
 * worst outcome of every branch is "no browser signals this session".
 *
 * Screenshots are downsampled to a 1920px long edge before they leave the
 * browser, via `Page.getLayoutMetrics` + a scaled clip. PLAN-00 §3 puts image
 * tokens as "the single easiest way to blow the budget", and downsampling at
 * capture time is the only place it can be done without a native image
 * dependency.
 */

import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Attachment, IncidentKind, ParsedError } from '@omni/core';
import { MiniWebSocket } from './ws.js';
import type { OmniController } from '../controller.js';

const MAX_SCREENSHOT_EDGE = 1920;
const RECONNECT_MS = 15_000;
const CALL_TIMEOUT_MS = 5_000;

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export class BrowserCapture implements vscode.Disposable {
  private ws: MiniWebSocket | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private disposed = false;
  private attachedUrl: string | undefined;
  private announcedUnavailable = false;

  constructor(
    private readonly controller: OmniController,
    private readonly output: vscode.LogOutputChannel,
    private readonly storageDir: string,
  ) {}

  start(): void {
    if (!this.enabled()) {
      this.output.debug('browser bridge disabled by setting');
      return;
    }
    if (!this.controller.profile.isWebProject) {
      this.output.debug('browser bridge idle: not a detected web project');
      return;
    }
    this.schedule(0);
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('omni').get<boolean>('capture.browser', true);
  }

  private port(): number {
    return vscode.workspace.getConfiguration('omni').get<number>('capture.browser.port', 9222);
  }

  private schedule(delay = RECONNECT_MS): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tryAttach(), delay);
  }

  private async tryAttach(): Promise<void> {
    if (this.disposed || this.ws?.isOpen) {
      this.schedule();
      return;
    }

    const targets = await this.listTargets().catch(() => null);
    const page = targets?.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);

    if (!page?.webSocketDebuggerUrl) {
      if (!this.announcedUnavailable) {
        this.announcedUnavailable = true;
        this.output.info(
          `no CDP target on port ${this.port()} — browser signals are off. ` +
            'Start the browser with --remote-debugging-port to enable them.',
        );
      }
      this.schedule();
      return;
    }

    this.announcedUnavailable = false;
    this.connect(page);
  }

  private listTargets(): Promise<CdpTarget[]> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port: this.port(), path: '/json/list', timeout: 2000 },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as CdpTarget[]);
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }

  private connect(target: CdpTarget): void {
    const ws = new MiniWebSocket(target.webSocketDebuggerUrl!);
    this.ws = ws;

    ws.on('open', () => {
      this.attachedUrl = target.url;
      this.output.info(`browser bridge attached to ${target.url}`);
      void this.send('Runtime.enable');
      void this.send('Log.enable');
      void this.send('Network.enable');
      void this.send('Page.enable');
    });

    ws.on('message', (raw: string) => {
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (!p) return;
        if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
        else p.resolve(msg.result);
        return;
      }
      void this.onEvent(msg.method, msg.params);
    });

    ws.on('error', (err: Error) => {
      this.output.debug(`browser bridge error: ${err.message}`);
      this.teardown();
      this.schedule();
    });

    ws.on('close', () => {
      if (this.attachedUrl) this.output.debug('browser bridge disconnected');
      this.teardown();
      this.schedule();
    });

    ws.connect();
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const ws = this.ws;
    if (!ws?.isOpen) return Promise.reject(new Error('not connected'));

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, CALL_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private async onEvent(method: string, params: any): Promise<void> {
    try {
      switch (method) {
        case 'Runtime.exceptionThrown':
          await this.onException(params);
          break;
        case 'Log.entryAdded':
          await this.onLogEntry(params);
          break;
        case 'Network.responseReceived':
          await this.onResponse(params);
          break;
        default:
          break;
      }
    } catch (err) {
      this.output.debug(`browser event handling failed: ${String(err)}`);
    }
  }

  private async onException(params: any): Promise<void> {
    const details = params?.exceptionDetails;
    if (!details) return;

    const text: string =
      details.exception?.description ??
      `${details.text ?? 'Uncaught error'} ${details.exception?.value ?? ''}`.trim();

    await this.emit(text, 'runtime', await this.screenshot());
  }

  private async onLogEntry(params: any): Promise<void> {
    const entry = params?.entry;
    if (!entry || entry.level !== 'error') return;
    // Network errors arrive here too; Network.responseReceived handles those
    // with a status code, which is strictly more information.
    if (entry.source === 'network') return;

    const text: string = entry.text ?? '';
    if (!text.trim()) return;
    const location = entry.url ? `\n    at ${entry.url}:${entry.lineNumber ?? 0}:0` : '';
    await this.emit(`${text}${location}`, 'runtime', await this.screenshot());
  }

  private async onResponse(params: any): Promise<void> {
    const status: number = params?.response?.status ?? 0;
    if (status < 400) return;
    const url: string = params?.response?.url ?? '';
    // Ignore the dev server's own HMR and asset 404s, which are noisy and
    // almost never the bug the developer is chasing.
    if (/\/@vite\/|\/@react-refresh|\.map$|favicon\.ico$/.test(url)) return;

    await this.emit(
      `HTTP ${status} ${params?.response?.statusText ?? ''} for ${url}`.trim(),
      'network',
      undefined,
    );
  }

  private async emit(
    text: string,
    kind: IncidentKind,
    attachment: Attachment | undefined,
  ): Promise<void> {
    const parsed: ParsedError | undefined =
      kind === 'network'
        ? {
            kind: 'network',
            language: 'js',
            message: text,
            frames: [],
            confidence: 0.7,
            parser: 'browser:network',
            details: { url: this.attachedUrl },
          }
        : undefined;

    await this.controller.capture({
      source: 'browser',
      raw: text,
      origin: this.attachedUrl ?? 'browser',
      ...(attachment ? { attachments: [attachment] } : {}),
      ...(parsed ? { parsed, force: true } : {}),
      longRunning: true,
    });
  }

  /**
   * Best-effort. A screenshot is evidence, not a requirement — Phase 1 captures
   * it and never interprets it (§1 "out of scope: any screenshot analysis").
   */
  private async screenshot(): Promise<Attachment | undefined> {
    if (!this.ws?.isOpen) return undefined;
    try {
      const metrics = await this.send('Page.getLayoutMetrics');
      const css = metrics?.cssVisualViewport ?? metrics?.layoutViewport ?? {};
      const width = Math.round(css.clientWidth ?? css.pageX ?? 1280) || 1280;
      const height = Math.round(css.clientHeight ?? 800) || 800;
      const scale = Math.min(1, MAX_SCREENSHOT_EDGE / Math.max(width, height));

      const result = await this.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 70,
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width, height, scale },
      });

      const data: string | undefined = result?.data;
      if (!data) return undefined;

      const buffer = Buffer.from(data, 'base64');
      const dir = path.join(this.storageDir, 'attachments');
      fs.mkdirSync(dir, { recursive: true });
      const id = randomUUID();
      const file = path.join(dir, `${id}.jpg`);
      fs.writeFileSync(file, buffer);

      return {
        id,
        kind: 'screenshot',
        contentType: 'image/jpeg',
        path: path.relative(this.storageDir, file).replace(/\\/g, '/'),
        bytes: buffer.byteLength,
        meta: { width: Math.round(width * scale), height: Math.round(height * scale), scale },
      };
    } catch (err) {
      this.output.debug(`screenshot unavailable: ${String(err)}`);
      return undefined;
    }
  }

  private teardown(): void {
    for (const [, p] of this.pending) p.reject(new Error('connection closed'));
    this.pending.clear();
    this.ws = undefined;
    this.attachedUrl = undefined;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    try {
      this.ws?.close();
    } catch {
      /* already gone */
    }
    this.teardown();
  }
}
