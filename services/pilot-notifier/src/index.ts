import express, { Request, Response } from 'express';
import cors from 'cors';
import http from 'http';
import WebSocket, { WebSocketServer } from 'ws';
import { URL } from 'url';
import Redis from 'ioredis';
import {
  BusPing,
  AlertMessage,
  AppAckMessage,
  RouteConfig,
  calculateDistanceMeters,
  SmsSendRequest,
  DeliveryLogRecord,
} from '@school-bus/shared';
import { GEOFENCE_LUA_SCRIPT } from './lua.js';
import { MongoDeliveryStorage } from './storage.js';

export interface PilotNotifierConfig {
  podId: string;
  port: number;
  redisUrl: string;
  mongoUri: string;
  mockGatewayUrl: string;
}

export class PilotNotifierPod {
  public podId: string;
  private port: number;
  private mockGatewayUrl: string;

  private app: express.Application;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;

  // Redis clients
  private redis: Redis;
  private redisSub: Redis;

  // Mongo storage
  private storage: MongoDeliveryStorage;

  // In-memory route metadata for fast distance calculations
  private routes = new Map<string, RouteConfig>(); // tripId -> RouteConfig
  private connectedParents = new Map<string, WebSocket>(); // parentId -> WebSocket

  private isRunning = false;
  private dispatchWorkerTimer: NodeJS.Timeout | null = null;

  private alertsDelivered = 0;
  private stalePingsIgnored = 0;
  private seqPingsIgnored = 0;
  private activeJobs = new Set<Promise<void>>();
  private maxConcurrentJobs = 100;

  constructor(config: PilotNotifierConfig) {
    this.podId = config.podId;
    this.port = config.port;
    this.mockGatewayUrl = config.mockGatewayUrl;

    this.redis = new Redis(config.redisUrl, { lazyConnect: true });
    this.redisSub = new Redis(config.redisUrl, { lazyConnect: true });
    this.storage = new MongoDeliveryStorage(config.mongoUri);

    this.app = express();
    this.configureMiddleware();
    this.configureRoutes();
  }

  private configureMiddleware(): void {
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
  }

  private configureRoutes(): void {
    this.app.get('/health', (_req: Request, res: Response) => {
      res.status(200).json({
        status: 'ok',
        podId: this.podId,
        port: this.port,
        connectedParents: this.connectedParents.size,
        alertsDelivered: this.alertsDelivered,
        stalePingsIgnored: this.stalePingsIgnored,
        seqPingsIgnored: this.seqPingsIgnored,
      });
    });

    this.app.post('/config/routes', (req: Request, res: Response) => {
      const routes = req.body as RouteConfig[];
      if (Array.isArray(routes)) {
        for (const r of routes) {
          this.routes.set(r.tripId, r);
        }
      }
      res.status(200).json({ success: true, count: this.routes.size });
    });

    this.app.post('/reset', async (_req: Request, res: Response) => {
      try {
        await this.storage.reset();
        res.status(200).json({ success: true, message: `Pod ${this.podId} storage reset` });
      } catch (err: unknown) {
        res.status(500).json({ success: false, error: (err as Error).message });
      }
    });

    this.app.get('/status', (_req: Request, res: Response) => {
      res.status(200).json({
        podId: this.podId,
        connectedParentsCount: this.connectedParents.size,
        alertsDelivered: this.alertsDelivered,
        stalePingsIgnored: this.stalePingsIgnored,
        seqPingsIgnored: this.seqPingsIgnored,
      });
    });

    this.app.post('/api/kill', (_req: Request, res: Response) => {
      console.log(`[PilotNotifierPod:${this.podId}] Received kill command. Shutting down.`);
      res.status(200).json({ success: true, podId: this.podId, status: 'KILLED' });
      setTimeout(async () => {
        await this.stop();
      }, 50);
    });
  }

  /**
   * Ingest: Any pod accepts a bus connection.
   * Ignore pings older than 60 s by server time, and pings whose seq is not higher than last one.
   */
  public async handleBusPing(ping: BusPing): Promise<void> {
    const serverTime = Date.now();

    // RULE 1: Ignore pings older than 60 s by server time. Log them.
    if (serverTime - ping.timestamp > 60000) {
      this.stalePingsIgnored++;
      console.log(`[${this.podId}] Ignored stale ping (>60s old): trip=${ping.tripId}, seq=${ping.seq}, age=${serverTime - ping.timestamp}ms`);
      return;
    }

    const route = this.routes.get(ping.tripId);
    if (!route) return;

    // Load current route cursor from Redis
    const stateKey = `geofence:${ping.tripId}`;
    const cursorStr = await this.redis.hget(stateKey, 'cursor');
    const cursor = cursorStr ? parseInt(cursorStr, 10) : 0;

    if (cursor >= route.stops.length) {
      return; // Trip finished
    }

    const currentStop = route.stops[cursor];
    if (!currentStop) return;

    const dist = calculateDistanceMeters(ping.lat, ping.lon, currentStop.lat, currentStop.lon);

    // Call atomic Redis Lua script
    try {
      const result = (await this.redis.eval(
        GEOFENCE_LUA_SCRIPT,
        2,
        stateKey,
        'stream:alerts',
        ping.seq,
        ping.timestamp,
        dist,
        currentStop.stopId,
        cursor,
        JSON.stringify(currentStop.parents),
        ping.runId,
        ping.tripId,
        ping.busId
      )) as [string, string, string, string];

      const [status] = result;
      if (status === 'IGNORED_SEQ') {
        this.seqPingsIgnored++;
        console.log(`[${this.podId}] Ignored out-of-order ping seq ${ping.seq} for trip ${ping.tripId}`);
      }
    } catch (err) {
      console.error(`[${this.podId}] Error evaluating geofence Lua script:`, err);
    }
  }

  /**
   * Dispatcher: Consumer group, one consumer per pod.
   * Reclaims idle jobs with XAUTOCLAIM (6 s idle threshold).
   * Claims with SET alert:{tripId}:{studentId} pending NX PX 5000.
   * Processes jobs concurrently so that waiting on one parent does not block others.
   */
  private async runDispatcherLoop(): Promise<void> {
    if (!this.isRunning) return;

    const streamKey = 'stream:alerts';
    const groupName = 'pilot-dispatchers';
    const consumerName = `consumer-${this.podId}`;

    try {
      // 1. Reclaim jobs idle for 6 s with XAUTOCLAIM
      try {
        const claimRes = (await (this.redis as unknown as {
          xautoclaim: (k: string, g: string, c: string, minIdle: number, start: string, countStr: string, count: number) => Promise<[string, Array<[string, string[]]>]>;
        }).xautoclaim(streamKey, groupName, consumerName, 6000, '0-0', 'COUNT', 50)) as [string, Array<[string, string[]]>];

        if (claimRes && claimRes[1] && claimRes[1].length > 0) {
          for (const j of claimRes[1]) {
            this.dispatchJob(j[0], j[1]);
          }
        }
      } catch {
        // XAUTOCLAIM may throw if stream does not exist yet
      }

      // 2. Read new jobs via XREADGROUP if capacity is available
      if (this.activeJobs.size < this.maxConcurrentJobs) {
        const fetchLimit = Math.min(50, this.maxConcurrentJobs - this.activeJobs.size);
        const readRes = (await this.redis.xreadgroup(
          'GROUP',
          groupName,
          consumerName,
          'COUNT',
          fetchLimit,
          'BLOCK',
          200,
          'STREAMS',
          streamKey,
          '>'
        )) as Array<[string, Array<[string, string[]]>]> | null;

        if (readRes && readRes.length > 0) {
          for (const [, messages] of readRes) {
            for (const m of messages) {
              this.dispatchJob(m[0], m[1]);
            }
          }
        }
      }
    } catch (err: unknown) {
      const msg = (err as Error)?.message || '';
      if (msg.includes('NOGROUP')) {
        try {
          await this.redis.xgroup('CREATE', streamKey, groupName, '0', 'MKSTREAM');
        } catch {}
      }
    } finally {
      if (this.isRunning) {
        this.dispatchWorkerTimer = setTimeout(() => this.runDispatcherLoop(), 20);
      }
    }
  }

  private dispatchJob(jobId: string, fields: string[]): void {
    const jobPromise = this.processJob(jobId, fields)
      .catch((err) => {
        console.error(`[${this.podId}] Error processing job ${jobId}:`, err);
      })
      .finally(() => {
        this.activeJobs.delete(jobPromise);
      });

    this.activeJobs.add(jobPromise);
  }

  /**
   * Parse flat Redis stream array into a typed object
   */
  private parseStreamMessage(fields: string[]): Record<string, string> {
    const obj: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) {
      obj[fields[i]] = fields[i + 1];
    }
    return obj;
  }

  /**
   * Processes an individual alert job from the Redis Stream:
   * 1. Key: alert:{tripId}:{studentId}
   * 2. If 'sent': XACK and return
   * 3. If another consumer holds 'pending': leave unacknowledged and return
   * 4. Otherwise: claim with SET key pending NX PX 5000
   * 5. Deliver via PubSub (App) or SMS fallback
   * 6. After confirmed delivery: SET key sent EX 86400, then XACK
   */
  private async processJob(jobId: string, fields: string[]): Promise<void> {
    if (!this.isRunning) return;
    const job = this.parseStreamMessage(fields);
    const { runId, tripId, busId, stopId, stopIndex, studentId, parentId, channel, phone, gpsTime } = job;

    const alertKey = `alert:${tripId}:${studentId}`;

    // Check existing state
    const existingVal = await this.redis.get(alertKey);
    if (existingVal === 'sent') {
      // Already sent: acknowledge job and send nothing
      await this.redis.xack('stream:alerts', 'pilot-dispatchers', jobId);
      return;
    }

    if (existingVal === 'pending') {
      // Another consumer holds pending: leave unacknowledged
      return;
    }

    // Claim with SET key pending NX PX 5000
    const claimed = await this.redis.set(alertKey, 'pending', 'PX', 5000, 'NX');
    if (!claimed) {
      return;
    }

    const alertId = `pilot-${runId}-${tripId}-${studentId}`;
    const sentAt = Date.now();
    let deliveryConfirmed = false;
    let deliveredChannel: 'APP' | 'SMS' = 'APP';

    if (channel === 'APP') {
      // Publish alert on Redis Pub/Sub channel
      const alertMsg: AlertMessage = {
        alertId,
        runId,
        tripId,
        stopId,
        stopIndex: parseInt(stopIndex, 10) || 0,
        studentId,
        parentId,
        channel: 'APP',
        busId,
        sentAt,
        podId: this.podId,
      };

      await this.redis.publish('channel:alerts', JSON.stringify(alertMsg));

      // Wait up to 3 seconds for acknowledgement in Redis
      const ackKey = `ack:${alertId}`;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 3000) {
        const ack = await this.redis.get(ackKey);
        if (ack === '1') {
          deliveryConfirmed = true;
          deliveredChannel = 'APP';
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    // No acknowledgement within 3 s or channel === 'SMS': send SMS
    if (!deliveryConfirmed) {
      deliveredChannel = 'SMS';
      const smsReq: SmsSendRequest = {
        idempotencyKey: alertKey, // Idempotency key equal to alert key
        runId,
        tripId,
        stopId,
        studentId,
        parentId,
        phone: phone || '+15550000',
        message: `School bus ${busId} is near your stop`,
        podId: this.podId,
        timestamp: Date.now(),
      };

      try {
        const res = await fetch(`${this.mockGatewayUrl}/sms/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Idempotency-Key': alertKey,
          },
          body: JSON.stringify(smsReq),
        });

        if (res.ok) {
          deliveryConfirmed = true;
        } else if (res.status === 409) {
          // Mock gateway rejected as duplicate: already delivered
          deliveryConfirmed = true;
        }
      } catch (err) {
        console.error(`[${this.podId}] Error sending SMS to gateway:`, err);
      }
    }

    if (deliveryConfirmed) {
      // After a confirmed delivery: set the key to sent for 24 h, then acknowledge the job
      await this.redis.set(alertKey, 'sent', 'EX', 86400);
      await this.redis.xack('stream:alerts', 'pilot-dispatchers', jobId);
      this.alertsDelivered++;

      const gpsTimeMs = parseInt(gpsTime, 10) || sentAt;
      const deliveryTime = Date.now();
      const delayMs = Math.max(0, deliveryTime - gpsTimeMs);

      const logRecord: DeliveryLogRecord = {
        runId,
        tripId,
        stopId,
        stopIndex: parseInt(stopIndex, 10) || 0,
        studentId,
        parentId,
        podId: this.podId,
        channel: deliveredChannel,
        status: 'DELIVERED',
        gpsTime: gpsTimeMs,
        deliveryTime,
        delayMs,
      };

      await this.storage.logDelivery(logRecord);
    }
  }

  public async start(): Promise<number> {
    await this.redis.connect();
    await this.redisSub.connect();
    await this.storage.connect();

    // Ensure consumer group exists
    try {
      await this.redis.xgroup('CREATE', 'stream:alerts', 'pilot-dispatchers', '$', 'MKSTREAM');
    } catch (err: unknown) {
      // BUSYGROUP is expected if already exists
      if (!(err as Error).message.includes('BUSYGROUP')) {
        console.warn('[PilotNotifierPod] xgroup warning:', (err as Error).message);
      }
    }

    // Subscribe to Redis Pub/Sub for parent alerts
    await this.redisSub.subscribe('channel:alerts');
    this.redisSub.on('message', (_channel: string, message: string) => {
      try {
        const alert = JSON.parse(message) as AlertMessage;
        const socket = this.connectedParents.get(alert.parentId);
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(alert));
        }
      } catch {
        // Ignore malformed
      }
    });

    this.isRunning = true;
    this.runDispatcherLoop();

    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.app);
      this.wss = new WebSocketServer({ server: this.server });

      this.wss.on('connection', (ws: WebSocket, req) => {
        const parsedUrl = new URL(req.url || '/', `http://localhost:${this.port}`);
        const pathname = parsedUrl.pathname;

        // Bus WebSocket: /ws/bus
        if (pathname === '/ws/bus') {
          ws.on('message', async (data: WebSocket.RawData) => {
            try {
              const ping = JSON.parse(data.toString()) as BusPing;
              await this.handleBusPing(ping);
            } catch {
              // Ignore
            }
          });
          return;
        }

        // Parent WebSocket: /ws/parent?parentId=...&studentId=...
        if (pathname === '/ws/parent') {
          const parentId = parsedUrl.searchParams.get('parentId');
          if (parentId) {
            this.connectedParents.set(parentId, ws);

            // Handle ACK messages from parent app
            ws.on('message', async (data: WebSocket.RawData) => {
              try {
                const ack = JSON.parse(data.toString()) as AppAckMessage;
                if (ack && ack.type === 'ACK' && ack.alertId) {
                  // Store ACK in Redis for dispatcher
                  await this.redis.set(`ack:${ack.alertId}`, '1', 'EX', 60);
                }
              } catch {
                // Ignore
              }
            });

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
        console.log(`[PilotNotifierPod:${this.podId}] Listening on port ${this.port}`);
        resolve(this.port);
      });

      this.server.on('error', reject);
    });
  }

  public async stop(): Promise<void> {
    if (!this.isRunning && !this.server) return;
    this.isRunning = false;
    if (this.dispatchWorkerTimer) {
      clearTimeout(this.dispatchWorkerTimer);
    }
    if (this.wss) {
      try {
        for (const client of this.wss.clients) {
          try { client.terminate(); } catch {}
        }
        this.wss.close();
      } catch {}
      this.wss = undefined as any;
    }
    if (this.server) {
      const s = this.server;
      this.server = undefined as any;
      try {
        if (typeof s.closeAllConnections === 'function') {
          s.closeAllConnections();
        }
      } catch {}
      if (s.listening) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    }
    try {
      this.redis.disconnect();
      this.redisSub.disconnect();
      await this.storage.close();
    } catch {}
  }
}

// Standalone execution
if (process.env.RUN_STANDALONE === 'true' || require.main === module) {
  const podId = process.env.POD_ID || 'pilot-pod-1';
  const port = parseInt(process.env.PORT || '3001', 10);
  const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
  const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/school_bus_alerts';
  const mockGatewayUrl = process.env.MOCK_GATEWAY_URL || 'http://localhost:4001';

  const pod = new PilotNotifierPod({
    podId,
    port,
    redisUrl,
    mongoUri,
    mockGatewayUrl,
  });

  pod.start().catch((err) => {
    console.error(`Failed to start ${podId}:`, err);
    process.exit(1);
  });
}
