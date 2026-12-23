import express, { Request, Response } from 'express';
import cors from 'cors';
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { URL } from 'url';
import dns from 'dns';
import {
  BusPing,
  AlertMessage,
  RouteConfig,
  StopInfo,
  calculateDistanceMeters,
  SmsSendRequest,
} from '@school-bus/shared';

export interface LegacyNotifierConfig {
  podId: string;
  port: number;
  mockGatewayUrl: string;
  peerPodUrls?: string[]; // e.g. ['http://localhost:3001', 'http://localhost:3002', 'http://localhost:3003', 'http://localhost:3004']
  headlessService?: string; // e.g. 'legacy-notifier-headless'
}

export class LegacyNotifierPod {
  public podId: string;
  private port: number;
  private mockGatewayUrl: string;
  private peerPodUrls: string[];
  private headlessService?: string;

  private app: express.Application;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;

  // In-memory state: NO Redis
  private routes = new Map<string, RouteConfig>(); // tripId -> RouteConfig
  private isInside = new Map<string, boolean>(); // key: `${tripId}:${stopId}` -> boolean
  private connectedParents = new Map<string, WebSocket>(); // parentId -> WebSocket
  private appAlertsSent = 0;
  private smsAlertsSent = 0;

  constructor(config: LegacyNotifierConfig) {
    this.podId = config.podId;
    this.port = config.port;
    this.mockGatewayUrl = config.mockGatewayUrl;
    this.peerPodUrls = config.peerPodUrls ?? [];
    this.headlessService = config.headlessService;

    this.app = express();
    this.configureMiddleware();
    this.configureRoutes();
  }

  private configureMiddleware(): void {
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
  }

  private configureRoutes(): void {
    // Health check
    this.app.get('/health', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'ok',
        podId: this.podId,
        port: this.port,
        connectedParents: this.connectedParents.size,
        appAlertsSent: this.appAlertsSent,
        smsAlertsSent: this.smsAlertsSent,
      });
    });

    // Configure routes
    this.app.post('/config/routes', (req: Request, res: Response) => {
      const routes = req.body as RouteConfig[];
      if (Array.isArray(routes)) {
        for (const r of routes) {
          this.routes.set(r.tripId, r);
        }
      }
      res.status(200).json({ success: true, count: this.routes.size });
    });

    // Reset pod state
    this.app.post('/reset', (_req: Request, res: Response) => {
      this.isInside.clear();
      this.appAlertsSent = 0;
      this.smsAlertsSent = 0;
      res.status(200).json({ success: true, message: `Pod ${this.podId} state reset` });
    });

    // Peer discovery update
    this.app.post('/config/peers', (req: Request, res: Response) => {
      const peers = req.body.peers as string[];
      if (Array.isArray(peers)) {
        this.peerPodUrls = peers;
      }
      res.status(200).json({ success: true, peers: this.peerPodUrls });
    });

    // Internal relay endpoint: ingest pod relays raw ping to peer pods
    this.app.post('/internal/relay-ping', async (req: Request, res: Response) => {
      const ping = req.body as BusPing;
      try {
        await this.processRelayedPing(ping);
        res.status(200).json({ success: true, podId: this.podId });
      } catch (err: unknown) {
        res.status(500).json({ success: false, error: (err as Error).message });
      }
    });

    // Status / metrics
    this.app.get('/status', (_req: Request, res: Response) => {
      res.status(200).json({
        podId: this.podId,
        connectedParents: Array.from(this.connectedParents.keys()),
        appAlertsSent: this.appAlertsSent,
        smsAlertsSent: this.smsAlertsSent,
      });
    });

    this.app.post('/api/kill', (_req: Request, res: Response) => {
      console.log(`[LegacyNotifierPod:${this.podId}] Received kill command. Shutting down.`);
      res.status(200).json({ success: true, podId: this.podId, status: 'KILLED' });
      setTimeout(async () => {
        await this.stop();
      }, 50);
    });
  }

  /**
   * Discovers all 4 pod URLs via headless service DNS or static config.
   */
  private async getPeerUrls(): Promise<string[]> {
    if (this.peerPodUrls.length > 0) {
      return this.peerPodUrls;
    }

    if (!this.headlessService) {
      return [`http://localhost:${this.port}`];
    }

    return new Promise((resolve) => {
      dns.resolve4(this.headlessService!, (err, addresses) => {
        if (err || !addresses || addresses.length === 0) {
          resolve([`http://localhost:${this.port}`]);
          return;
        }
        const urls = addresses.map((ip) => `http://${ip}:${this.port}`);
        resolve(urls);
      });
    });
  }

  /**
   * Legacy Ingest Pod logic:
   * 1. No stale-ping check (processes even >60s old pings).
   * 2. No stop ordering (checks distance to all stops of this trip).
   * 3. App alerts: ingest pod checks distance and sends ONLY to app parents connected to itself.
   * 4. SMS alerts: ingest pod relays every ping to all 4 pods (including itself via internal/relay-ping or peers).
   *    Each pod checks distance and sends SMS itself.
   */
  public async handleBusPing(ping: BusPing): Promise<void> {
    const route = this.routes.get(ping.tripId);
    if (!route) {
      return;
    }

    // FLAW 1: No stale-ping check (ping is processed regardless of timestamp)
    // FLAW 2: No stop ordering (iterate through ALL stops on route)
    for (const stop of route.stops) {
      const dist = calculateDistanceMeters(ping.lat, ping.lon, stop.lat, stop.lon);
      const stopKey = `${ping.tripId}:${stop.stopId}`;
      const nowInside = dist <= 500;
      const wasInside = this.isInside.get(stopKey) || false;
      this.isInside.set(stopKey, nowInside);

      // Outside-to-inside transition detected on ingest pod
      if (nowInside && !wasInside) {
        // FLAW 3: Ingest pod checks distance and sends only to app parents connected to itself!
        for (const parent of stop.parents) {
          if (parent.channel === 'APP') {
            const socket = this.connectedParents.get(parent.parentId);
            if (socket && socket.readyState === WebSocket.OPEN) {
              const alert: AlertMessage = {
                alertId: `legacy-app-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
                runId: ping.runId,
                tripId: ping.tripId,
                stopId: stop.stopId,
                stopIndex: stop.stopIndex,
                studentId: parent.studentId,
                parentId: parent.parentId,
                channel: 'APP',
                busId: ping.busId,
                sentAt: Date.now(),
                podId: this.podId,
              };
              socket.send(JSON.stringify(alert));
              this.appAlertsSent++;
            }
            // If parent is connected to another pod, legacy ingest pod has no way to reach it! (0 messages)
          }
        }
      }
    }

    // FLAW 4: Ingest pod relays every ping to all 4 pods
    // Discover peer pods and forward the ping
    const peers = await this.getPeerUrls();
    const relayPromises = peers.map(async (peerUrl) => {
      try {
        // If peer is self, process locally; otherwise HTTP POST
        if (peerUrl.includes(`:${this.port}`)) {
          await this.processRelayedPing(ping);
        } else {
          await fetch(`${peerUrl}/internal/relay-ping`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(ping),
          });
        }
      } catch {
        // Legacy has no retries or error handling
      }
    });

    await Promise.all(relayPromises);
  }

  /**
   * Process a relayed ping on any pod (for SMS delivery):
   * Each pod checks distance independently with its own in-memory isInside flag and sends SMS.
   */
  public async processRelayedPing(ping: BusPing): Promise<void> {
    const route = this.routes.get(ping.tripId);
    if (!route) return;

    for (const stop of route.stops) {
      const dist = calculateDistanceMeters(ping.lat, ping.lon, stop.lat, stop.lon);
      const stopKey = `sms:${ping.tripId}:${stop.stopId}`;
      const nowInside = dist <= 500;
      const wasInside = this.isInside.get(stopKey) || false;
      this.isInside.set(stopKey, nowInside);

      if (nowInside && !wasInside) {
        // Pod fires SMS for every SMS parent at this stop
        for (const parent of stop.parents) {
          if (parent.channel === 'SMS') {
            const smsRequest: SmsSendRequest = {
              // FLAW 5: No idempotency key or shared deduplication key
              runId: ping.runId,
              tripId: ping.tripId,
              stopId: stop.stopId,
              studentId: parent.studentId,
              parentId: parent.parentId,
              phone: parent.phone || '+15550000',
              message: `School bus ${ping.busId} is near your stop`,
              podId: this.podId,
              timestamp: Date.now(),
            };

            try {
              await fetch(`${this.mockGatewayUrl}/sms/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(smsRequest),
              });
              this.smsAlertsSent++;
            } catch {
              // No retries in legacy
            }
          }
        }
      }
    }
  }

  public start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.app);

      this.wss = new WebSocketServer({ server: this.server });

      this.wss.on('connection', (ws: WebSocket, req) => {
        const parsedUrl = new URL(req.url || '/', `http://localhost:${this.port}`);
        const pathname = parsedUrl.pathname;

        // Bus WebSocket: /ws/bus?tripId=...&busId=...
        if (pathname === '/ws/bus') {
          ws.on('message', async (data: WebSocket.RawData) => {
            try {
              const ping = JSON.parse(data.toString()) as BusPing;
              await this.handleBusPing(ping);
            } catch {
              // Ignore malformed
            }
          });
          return;
        }

        // Parent WebSocket: /ws/parent?parentId=...&studentId=...
        if (pathname === '/ws/parent') {
          const parentId = parsedUrl.searchParams.get('parentId');
          if (parentId) {
            this.connectedParents.set(parentId, ws);

            ws.on('close', () => {
              this.connectedParents.delete(parentId);
            });

            ws.on('error', () => {
              this.connectedParents.delete(parentId);
            });
          }
          return;
        }
      });

      this.server.listen(this.port, () => {
        const addr = this.server?.address();
        this.port = typeof addr === 'object' && addr ? addr.port : this.port;
        console.log(`[LegacyNotifierPod:${this.podId}] Listening on port ${this.port}`);
        resolve(this.port);
      });

      this.server.on('error', reject);
    });
  }

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.wss) {
        try {
          for (const client of this.wss.clients) {
            try { client.terminate(); } catch {}
          }
          this.wss.close();
        } catch {}
      }
      if (this.server && this.server.listening) {
        try {
          if (typeof this.server.closeAllConnections === 'function') {
            this.server.closeAllConnections();
          }
        } catch {}
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  public getConnectedParentCount(): number {
    return this.connectedParents.size;
  }
}

// Standalone execution
if (process.env.RUN_STANDALONE === 'true' || require.main === module) {
  const podId = process.env.POD_ID || 'legacy-pod-1';
  const port = parseInt(process.env.PORT || '3001', 10);
  const mockGatewayUrl = process.env.MOCK_GATEWAY_URL || 'http://localhost:4001';
  const peers = process.env.PEER_POD_URLS ? process.env.PEER_POD_URLS.split(',') : [];

  const pod = new LegacyNotifierPod({
    podId,
    port,
    mockGatewayUrl,
    peerPodUrls: peers,
    headlessService: process.env.HEADLESS_SERVICE,
  });

  pod.start().catch((err) => {
    console.error(`Failed to start ${podId}:`, err);
    process.exit(1);
  });
}
