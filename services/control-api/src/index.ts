import express, { Request, Response } from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import fs from 'fs';
import * as k8s from '@kubernetes/client-node';
import Redis from 'ioredis';
import {
  Simulator,
  SimulationReport,
  generateWorld,
  GeneratedWorld,
  ParentTimelineEvent,
} from '@school-bus/simulator';
import { ParentInfo } from '@school-bus/shared';

interface EventLog {
  id: string;
  timestamp: number;
  type: 'INFO' | 'START' | 'PROGRESS' | 'POD_KILLED' | 'RECONNECTED' | 'COMPLETED' | 'ERROR';
  message: string;
  podId?: string;
  data?: unknown;
}

export class ControlApiService {
  private app: express.Application;
  private server: http.Server | null = null;
  private port: number;

  private mockGatewayUrl: string;
  private redisUrl: string;
  private k8sNamespace: string;
  private legacyUrls: string[];
  private pilotUrls: string[];

  private activeSystem: 'legacy' | 'pilot' = 'legacy';
  private isRunning = false;
  private currentRunId: string | null = null;
  private activeSimulator: Simulator | null = null;
  private generatedWorld: GeneratedWorld;

  private latestLegacyReport: SimulationReport | null = null;
  private latestPilotReport: SimulationReport | null = null;
  private runHistory: SimulationReport[] = [];
  private eventLogs: EventLog[] = [];
  private sseClients: Response[] = [];

  private k8sApi: k8s.CoreV1Api | null = null;
  private k8sAvailable = false;

  constructor() {
    this.port = parseInt(process.env.PORT || '5000', 10);
    this.mockGatewayUrl = process.env.MOCK_GATEWAY_URL || 'http://localhost:4001';
    this.redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    this.k8sNamespace = process.env.K8S_NAMESPACE || process.env.POD_NAMESPACE || 'school-bus';

    const defaultLegacy = 'http://localhost:3101,http://localhost:3102,http://localhost:3103,http://localhost:3104';
    const defaultPilot = 'http://localhost:3201,http://localhost:3202,http://localhost:3203,http://localhost:3204';

    this.legacyUrls = (process.env.LEGACY_NOTIFIER_URLS || process.env.LEGACY_POD_URLS || defaultLegacy)
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    this.pilotUrls = (process.env.PILOT_NOTIFIER_URLS || process.env.PILOT_POD_URLS || defaultPilot)
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

    this.generatedWorld = generateWorld({ seed: 42 });

    this.initK8s();

    this.app = express();
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
    this.setupRoutes();
  }

  private initK8s(): void {
    try {
      const kc = new k8s.KubeConfig();
      if (process.env.KUBERNETES_SERVICE_HOST) {
        kc.loadFromCluster();
        this.k8sApi = kc.makeApiClient(k8s.CoreV1Api);
        this.k8sAvailable = true;
        console.log('[ControlApi] Initialized Kubernetes in-cluster client.');
      } else {
        kc.loadFromDefault();
        if (kc.getCurrentCluster()) {
          this.k8sApi = kc.makeApiClient(k8s.CoreV1Api);
          this.k8sAvailable = true;
          console.log('[ControlApi] Initialized Kubernetes client from local kubeconfig.');
        }
      }
    } catch (err: unknown) {
      this.k8sAvailable = false;
      console.log('[ControlApi] Kubernetes client not available (running in local/standalone mode).');
    }
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (_req: Request, res: Response) => {
      res.status(200).json({ status: 'ok', activeSystem: this.activeSystem, isRunning: this.isRunning });
    });

    // Current status
    this.app.get('/api/status', async (_req: Request, res: Response) => {
      res.status(200).json({
        activeSystem: this.activeSystem,
        isRunning: this.isRunning,
        currentRunId: this.currentRunId,
        notifierUrls: await this.getActiveUrls(),
        k8sAvailable: this.k8sAvailable,
        hasLegacyReport: !!this.latestLegacyReport,
        hasPilotReport: !!this.latestPilotReport,
      });
    });

    // System toggle (Legacy vs Pilot)
    this.app.post('/api/system/toggle', (req: Request, res: Response) => {
      if (this.isRunning) {
        res.status(400).json({ error: 'Cannot toggle system while simulation is running' });
        return;
      }

      const { system } = req.body as { system?: 'legacy' | 'pilot' };
      if (system !== 'legacy' && system !== 'pilot') {
        res.status(400).json({ error: 'Invalid system. Must be "legacy" or "pilot"' });
        return;
      }

      this.activeSystem = system;
      this.logEvent('INFO', `Active platform switched to ${this.activeSystem.toUpperCase()}`);
      res.status(200).json({ success: true, activeSystem: this.activeSystem });
    });

    // Start simulation run
    this.app.post('/api/run/start', async (req: Request, res: Response) => {
      if (this.isRunning) {
        res.status(400).json({ error: 'Simulation is already in progress' });
        return;
      }

      const {
        system,
        seed = 42,
        pingIntervalMs = 500,
        includeStalePingBurst = false,
        skipStopIndex,
      } = req.body as {
        system?: 'legacy' | 'pilot';
        seed?: number | string;
        pingIntervalMs?: number;
        includeStalePingBurst?: boolean;
        skipStopIndex?: number;
      };

      if (system && (system === 'legacy' || system === 'pilot')) {
        this.activeSystem = system;
      }

      try {
        const runId = `run_${this.activeSystem}_${Date.now()}`;
        this.currentRunId = runId;
        this.isRunning = true;

        // Reset Mock Gateway SMS records
        await this.resetMockGateway();

        // If Pilot, reset Redis state
        if (this.activeSystem === 'pilot') {
          await this.resetRedis();
        }

        this.logEvent('START', `Starting ${this.activeSystem.toUpperCase()} simulation run (ID: ${runId}, Seed: ${seed})`);

        // Initialize Simulator
        const urls = await this.getActiveUrls();
        this.activeSimulator = new Simulator({
          runId,
          system: this.activeSystem,
          seed,
          notifierUrls: urls,
          mockGatewayUrl: this.mockGatewayUrl,
          pingIntervalMs,
          includeStalePingBurst,
          skipStopIndex,
          onProgress: (prog: { completedPings: number; totalPings: number; currentDelivered: number }) => {
            this.broadcastSse({
              type: 'PROGRESS',
              runId,
              system: this.activeSystem,
              ...prog,
            });
          },
        });

        // Respond immediately with run accepted
        res.status(202).json({
          success: true,
          runId,
          system: this.activeSystem,
          seed,
          message: 'Simulation started successfully',
        });

        // Run simulation asynchronously
        this.executeRunAsync(this.activeSimulator, runId, this.activeSystem, seed);
      } catch (err: unknown) {
        this.isRunning = false;
        this.currentRunId = null;
        res.status(500).json({ error: (err as Error).message });
      }
    });

    // Kill one replica
    this.app.post('/api/pod/kill', async (_req: Request, res: Response) => {
      try {
        const killedPodInfo = await this.killOneReplica();
        this.logEvent('POD_KILLED', `Force-killed replica: ${killedPodInfo.podName}`, killedPodInfo.podName, killedPodInfo);
        res.status(200).json({ success: true, killed: killedPodInfo });
      } catch (err: unknown) {
        res.status(500).json({ success: false, error: (err as Error).message });
      }
    });

    // Reset state
    this.app.post('/api/run/reset', async (_req: Request, res: Response) => {
      try {
        if (this.activeSimulator) {
          await this.activeSimulator.stop();
          this.activeSimulator = null;
        }
        this.isRunning = false;
        this.currentRunId = null;

        await this.resetMockGateway();
        await this.resetRedis();

        this.logEvent('INFO', 'State reset: Simulation stopped, mock gateway and Redis cleared.');
        res.status(200).json({ success: true, message: 'All state reset' });
      } catch (err: unknown) {
        res.status(500).json({ success: false, error: (err as Error).message });
      }
    });

    // Get active/latest run details
    this.app.get('/api/run/active', (_req: Request, res: Response) => {
      const latest = this.activeSystem === 'pilot' ? this.latestPilotReport : this.latestLegacyReport;
      res.status(200).json({
        isRunning: this.isRunning,
        currentRunId: this.currentRunId,
        activeSystem: this.activeSystem,
        report: latest,
        recentEvents: this.eventLogs.slice(-50),
      });
    });

    // Side-by-side comparison report
    this.app.get('/api/reports/comparison', (_req: Request, res: Response) => {
      res.status(200).json({
        latestLegacy: this.latestLegacyReport,
        latestPilot: this.latestPilotReport,
      });
    });

    // Search parents
    this.app.get('/api/parents/search', (req: Request, res: Response) => {
      const q = ((req.query.q as string) || '').toLowerCase().trim();
      const all: ParentInfo[] = this.generatedWorld.allParents;

      let results: ParentInfo[];
      if (!q) {
        results = all.slice(0, 15);
      } else {
        results = all
          .filter(
            (p: ParentInfo) =>
              p.parentId.toLowerCase().includes(q) ||
              p.studentId.toLowerCase().includes(q) ||
              p.channel.toLowerCase().includes(q)
          )
          .slice(0, 25);
      }

      // Quick sample parents
      const sampleSms = all.find((p: ParentInfo) => p.channel === 'SMS');
      const sampleApp = all.find((p: ParentInfo) => p.channel === 'APP' && !p.appClosed);
      const sampleClosed = all.find((p: ParentInfo) => p.channel === 'APP' && p.appClosed);

      res.status(200).json({
        results,
        samples: {
          sms: sampleSms,
          app: sampleApp,
          appClosed: sampleClosed,
        },
      });
    });

    // Parent timeline
    this.app.get('/api/parents/:parentId/timeline', (req: Request, res: Response) => {
      const parentId = req.params.parentId;
      const parent = this.generatedWorld.allParents.find((p: ParentInfo) => p.parentId === parentId);

      if (!parent) {
        res.status(404).json({ error: `Parent ${parentId} not found` });
        return;
      }

      const latest = this.activeSystem === 'pilot' ? this.latestPilotReport : this.latestLegacyReport;
      const timeline: ParentTimelineEvent[] = latest?.parentTimelines?.[parentId] || [];
      const counts = latest?.parentCounts?.[parentId] || { appRaw: 0, appDisplayed: 0, sms: 0, total: 0 };

      res.status(200).json({
        parent,
        system: this.activeSystem,
        runId: latest?.runId || null,
        counts,
        timeline,
      });
    });

    // Server-Sent Events (SSE)
    this.app.get('/api/events', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      this.sseClients.push(res);

      // Send initial state
      res.write(`data: ${JSON.stringify({ type: 'CONNECTED', activeSystem: this.activeSystem, isRunning: this.isRunning })}\n\n`);

      req.on('close', () => {
        this.sseClients = this.sseClients.filter((client) => client !== res);
      });
    });

    // Static dashboard serving (production / container mode)
    const dashboardDist = path.resolve(__dirname, '../../../../apps/dashboard/dist');
    const localDashboardDist = path.resolve(__dirname, '../../../apps/dashboard/dist');
    const activeDist = fs.existsSync(dashboardDist)
      ? dashboardDist
      : fs.existsSync(localDashboardDist)
      ? localDashboardDist
      : null;

    if (activeDist) {
      this.app.use(express.static(activeDist));
      this.app.get('*', (req: Request, res: Response, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/health')) {
          return next();
        }
        res.sendFile(path.join(activeDist, 'index.html'));
      });
      console.log(`[ControlApi] Serving static React dashboard from ${activeDist}`);
    }
  }

  private async getActiveUrls(): Promise<string[]> {
    if (this.k8sAvailable && this.k8sApi) {
      try {
        const labelSelector = `app=${this.activeSystem}-notifier`;
        const api = this.k8sApi as any;
        let pods: any[] = [];

        try {
          const res = await api.listNamespacedPod({ namespace: this.k8sNamespace, labelSelector });
          pods = res?.items || res?.body?.items || [];
        } catch {
          const res = await api.listNamespacedPod(this.k8sNamespace, undefined, undefined, undefined, undefined, labelSelector);
          pods = res?.body?.items || res?.items || [];
        }

        const runningPodIps = pods
          .filter(
            (p: any) =>
              !p.metadata?.deletionTimestamp &&
              p.status?.phase === 'Running' &&
              p.status?.podIP &&
              p.status?.containerStatuses?.every((c: any) => c.ready)
          )
          .map((p: any) => `http://${p.status.podIP}:3000`);

        if (runningPodIps.length > 0) {
          return runningPodIps;
        }
      } catch (err: unknown) {
        console.warn('[ControlApi] Failed to discover notifier pods via k8s API:', (err as Error).message);
      }
    }

    return this.activeSystem === 'pilot' ? this.pilotUrls : this.legacyUrls;
  }

  private logEvent(type: EventLog['type'], message: string, podId?: string, data?: unknown): void {
    const event: EventLog = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
      type,
      message,
      podId,
      data,
    };
    this.eventLogs.push(event);
    if (this.eventLogs.length > 200) {
      this.eventLogs.shift();
    }
    this.broadcastSse({ type: 'EVENT', event });
  }

  private broadcastSse(data: unknown): void {
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {}
    }
  }

  private async executeRunAsync(
    sim: Simulator,
    runId: string,
    system: 'legacy' | 'pilot',
    seed: number | string
  ): Promise<void> {
    try {
      this.generatedWorld = generateWorld({ seed });
      const urls = await this.getActiveUrls();

      // Configure world routes across all active notifier replicas
      this.logEvent('PROGRESS', `Syncing route definitions across active replicas (${urls.length} pods found)...`);
      const routeSyncPromises = urls.map(async (url) => {
        try {
          await fetch(`${url}/config/routes`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(this.generatedWorld.routes),
          });
        } catch {}
      });
      await Promise.all(routeSyncPromises);

      // If legacy system, inform all legacy pods of each other's URLs for full peer mesh relay
      if (system === 'legacy') {
        const peerSyncPromises = urls.map(async (url) => {
          try {
            await fetch(`${url}/config/peers`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ peers: urls }),
            });
          } catch {}
        });
        await Promise.all(peerSyncPromises);
      }

      this.logEvent('PROGRESS', 'Connecting parents across available replicas...');
      await sim.connectParents();

      this.logEvent('PROGRESS', 'Emitting bus trajectory pings...');
      await sim.runSimulation();

      this.logEvent('PROGRESS', 'Collecting SMS delivery records from mock gateway...');
      let smsRecords: any[] = [];
      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          const smsRes = await fetch(`${this.mockGatewayUrl}/api/sms/records?runId=${runId}`);
          if (smsRes.ok) {
            const smsData = (await smsRes.json()) as { records: unknown[] };
            smsRecords = (smsData.records || []) as any[];
            break;
          }
        } catch {
          if (attempt === 5) throw new Error('Failed to retrieve SMS records from mock gateway');
          await new Promise((r) => setTimeout(r, 400));
        }
      }

      const report = await sim.buildReport(smsRecords);

      if (system === 'pilot') {
        this.latestPilotReport = report;
      } else {
        this.latestLegacyReport = report;
      }
      this.runHistory.push(report);

      this.isRunning = false;
      this.currentRunId = null;

      this.logEvent(
        'COMPLETED',
        `Run ${runId} completed: ${report.parentsWithOne} with 1 message, ${report.parentsWithTwoOrMore} duplicates, ${report.parentsWithZero} misses.`
      );

      this.broadcastSse({
        type: 'RUN_COMPLETED',
        report,
      });
    } catch (err: unknown) {
      this.isRunning = false;
      this.currentRunId = null;
      this.logEvent('ERROR', `Simulation run failed: ${(err as Error).message}`);
      this.broadcastSse({
        type: 'RUN_FAILED',
        error: (err as Error).message,
      });
    }
  }

  private async killOneReplica(): Promise<{ podName: string; mode: 'k8s' | 'http' }> {
    if (this.k8sAvailable && this.k8sApi) {
      try {
        const labelSelector = `app=${this.activeSystem}-notifier`;
        const api = this.k8sApi as any;
        let pods: any[] = [];

        try {
          const res = await api.listNamespacedPod({ namespace: this.k8sNamespace, labelSelector });
          pods = res?.items || res?.body?.items || [];
        } catch {
          const res = await api.listNamespacedPod(this.k8sNamespace, undefined, undefined, undefined, undefined, labelSelector);
          pods = res?.body?.items || res?.items || [];
        }

        if (pods.length > 0) {
          const target = pods[Math.floor(Math.random() * pods.length)];
          const podName = target.metadata?.name || 'unknown-pod';
          try {
            await api.deleteNamespacedPod({ name: podName, namespace: this.k8sNamespace, gracePeriodSeconds: 0 });
          } catch {
            await api.deleteNamespacedPod(podName, this.k8sNamespace, undefined, undefined, 0);
          }
          return { podName, mode: 'k8s' };
        }
      } catch (k8sErr: unknown) {
        console.warn('[ControlApi] K8s pod delete failed, falling back to HTTP pod kill:', (k8sErr as Error).message);
      }
    }

    // Fallback or Local standalone mode: trigger kill on one of the replica ports
    const urls = await this.getActiveUrls();
    const targetUrl = urls[Math.floor(Math.random() * urls.length)];
    try {
      await fetch(`${targetUrl}/api/kill`, { method: 'POST' });
    } catch {}

    const podName = targetUrl.replace('http://', '');
    return { podName: `replica-${podName}`, mode: 'http' };
  }

  private async resetMockGateway(): Promise<void> {
    try {
      await fetch(`${this.mockGatewayUrl}/api/sms/reset`, { method: 'POST' });
    } catch (err: unknown) {
      console.warn('[ControlApi] Failed to reset mock gateway:', (err as Error).message);
    }
  }

  private async resetRedis(): Promise<void> {
    try {
      const redis = new Redis(this.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
      await redis.connect();
      await redis.flushall();
      try {
        await redis.xgroup('CREATE', 'stream:alerts', 'pilot-dispatchers', '$', 'MKSTREAM');
      } catch {}
      redis.disconnect();
    } catch (err: unknown) {
      console.warn('[ControlApi] Redis flushall skipped:', (err as Error).message);
    }
  }

  public start(): Promise<void> {
    return new Promise((resolve) => {
      this.server = this.app.listen(this.port, () => {
        console.log(`[ControlApi] Listening on http://localhost:${this.port}`);
        resolve();
      });
    });
  }

  public stop(): Promise<void> {
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {}
    }
    this.sseClients = [];

    return new Promise((resolve) => {
      if (this.server) {
        if (typeof (this.server as any).closeAllConnections === 'function') {
          (this.server as any).closeAllConnections();
        }
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }
}

export async function main(): Promise<void> {
  const service = new ControlApiService();
  await service.start();
}

if (require.main === module) {
  main();
}
