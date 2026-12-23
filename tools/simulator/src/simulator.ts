import WebSocket from 'ws';
import {
  BusPing,
  AlertMessage,
  AppAckMessage,
  ParentInfo,
  RouteConfig,
  SmsRecord,
} from '@school-bus/shared';
import { generateWorld, GeneratedWorld } from './generator.js';
import { generateRoutePings, TrajectoryOptions } from './trajectories.js';

export interface ParentTimelineEvent {
  timestamp: number;
  channel: 'APP' | 'SMS';
  podId: string;
  delayMs: number;
  status: 'DELIVERED' | 'REJECTED_DUPLICATE';
  alertId?: string;
  isDuplicate: boolean;
}

export interface ParentSimState {
  parent: ParentInfo;
  socket?: WebSocket;
  connectedPod?: string;
  rawAlerts: AlertMessage[];
  displayedAlerts: AlertMessage[];
  seenAlertIds: Set<string>;
}

export interface SimulationReport {
  runId: string;
  system: 'legacy' | 'pilot';
  seed: number | string;
  totalParents: number;
  parentsWithZero: number;
  parentsWithOne: number;
  parentsWithTwoOrMore: number;
  totalAppRawMessages: number;
  totalAppDisplayedMessages: number;
  totalSmsDelivered: number;
  totalSmsRejected: number;
  totalMessagesDelivered: number;
  p95DelayMs: number;
  maxDelayMs: number;
  messagesPerPod: Record<string, number>;
  parentCounts: Record<string, { appRaw: number; appDisplayed: number; sms: number; total: number }>;
  parentTimelines?: Record<string, ParentTimelineEvent[]>;
}

export interface SimulatorOptions {
  runId: string;
  system: 'legacy' | 'pilot';
  seed: number | string;
  notifierUrls: string[];
  mockGatewayUrl: string;
  pingIntervalMs?: number;
  includeStalePingBurst?: boolean;
  skipStopIndex?: number;
  onProgress?: (progress: { completedPings: number; totalPings: number; currentDelivered: number }) => void;
}

export class Simulator {
  private options: SimulatorOptions;
  private world: GeneratedWorld;
  private parentStates = new Map<string, ParentSimState>();
  private busSockets: (WebSocket | null)[] = [];
  private isRunning = false;

  constructor(options: SimulatorOptions) {
    this.options = options;
    this.world = generateWorld({ seed: options.seed });

    for (const parent of this.world.allParents) {
      this.parentStates.set(parent.parentId, {
        parent,
        rawAlerts: [],
        displayedAlerts: [],
        seenAlertIds: new Set<string>(),
      });
    }
  }

  public getWorld(): GeneratedWorld {
    return this.world;
  }

  public getParentStates(): Map<string, ParentSimState> {
    return this.parentStates;
  }

  private connectParentSocket(parent: ParentInfo, state: ParentSimState, urlIndex: number): Promise<void> {
    const urls = this.options.notifierUrls;
    if (urls.length === 0) return Promise.resolve();

    const targetUrl = urls[urlIndex % urls.length];
    const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/parent?parentId=${parent.parentId}&studentId=${parent.studentId}`;

    return new Promise<void>((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };
      const timeout = setTimeout(done, 1500);

      try {
        const ws = new WebSocket(wsUrl);
        state.socket = ws;

        ws.on('open', () => {
          clearTimeout(timeout);
          done();
        });

        ws.on('message', (data: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(data.toString()) as AlertMessage & { podId?: string };
            state.connectedPod = msg.podId || state.connectedPod;
            state.rawAlerts.push(msg);

            // App ignores repeated alert ID
            if (!state.seenAlertIds.has(msg.alertId)) {
              state.seenAlertIds.add(msg.alertId);
              state.displayedAlerts.push(msg);
            }

            // Parent app sends ACK back over WebSocket
            if (ws.readyState === WebSocket.OPEN) {
              const ack: AppAckMessage = {
                type: 'ACK',
                alertId: msg.alertId,
                runId: msg.runId,
                tripId: msg.tripId,
                studentId: msg.studentId,
                parentId: msg.parentId,
                receivedAt: Date.now(),
                podId: msg.podId || 'unknown',
              };
              ws.send(JSON.stringify(ack));
            }
          } catch {
            // Ignore malformed
          }
        });

        ws.on('error', () => {
          clearTimeout(timeout);
          done();
        });

        ws.on('close', () => {
          if (this.isRunning) {
            // Reconnect automatically to another pod when replica is killed
            setTimeout(() => {
              if (this.isRunning) {
                this.connectParentSocket(parent, state, urlIndex + 1);
              }
            }, 150);
          }
        });
      } catch {
        clearTimeout(timeout);
        done();
      }
    });
  }

  /**
   * Connect all non-closed App parents across the notifier replicas.
   * Round-robin connects to notifierUrls to distribute sockets evenly.
   */
  public async connectParents(): Promise<void> {
    const urls = this.options.notifierUrls;
    if (urls.length === 0) return;

    let urlIdx = 0;
    const connectPromises: Promise<void>[] = [];

    for (const parent of this.world.appParents) {
      if (parent.appClosed) {
        // 50 app parents have app closed
        continue;
      }

      const state = this.parentStates.get(parent.parentId)!;
      connectPromises.push(this.connectParentSocket(parent, state, urlIdx));
      urlIdx++;
    }

    await Promise.all(connectPromises);
  }

  private connectBusSocket(route: RouteConfig, busIdx: number, urlIdx: number): Promise<WebSocket> {
    const urls = this.options.notifierUrls;
    return new Promise<WebSocket>((resolve) => {
      const targetUrl = urls[urlIdx % urls.length];
      const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/bus?tripId=${route.tripId}&busId=${route.busId}&runId=${this.options.runId}`;
      const ws = new WebSocket(wsUrl);

      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve(ws);
        }
      };
      const timeout = setTimeout(done, 1500);

      ws.on('open', () => {
        clearTimeout(timeout);
        done();
      });
      ws.on('error', () => {
        clearTimeout(timeout);
        done();
      });
      ws.on('close', () => {
        if (this.isRunning) {
          setTimeout(() => {
            if (this.isRunning) {
              this.connectBusSocket(route, busIdx, urlIdx + 1).then((newWs) => {
                this.busSockets[busIdx] = newWs;
              });
            }
          }, 150);
        }
      });
    });
  }

  /**
   * Runs the simulation: emits bus pings for all 50 buses.
   */
  public async runSimulation(): Promise<void> {
    this.isRunning = true;
    const trajectories: BusPing[][] = [];
    const trajectoryOptions: TrajectoryOptions = {
      runId: this.options.runId,
      pingIntervalMs: this.options.pingIntervalMs ?? 500,
      includeStalePingBurst: this.options.includeStalePingBurst,
      skipStopIndex: this.options.skipStopIndex,
    };

    const startTime = Date.now();
    for (const route of this.world.routes) {
      const pings = generateRoutePings(route, trajectoryOptions, startTime);
      trajectories.push(pings);
    }

    const maxPings = Math.max(...trajectories.map((t) => t.length));
    const totalPingsCount = trajectories.reduce((sum, t) => sum + t.length, 0);

    // Connect each bus to a notifier pod
    const busConnectPromises = this.world.routes.map((route, idx) => {
      return this.connectBusSocket(route, idx, idx);
    });

    this.busSockets = await Promise.all(busConnectPromises);
    const interval = this.options.pingIntervalMs ?? 500;
    let completedPings = 0;

    // Emit step by step
    for (let step = 0; step < maxPings; step++) {
      if (!this.isRunning) break;

      for (let b = 0; b < trajectories.length; b++) {
        const ping = trajectories[b][step];
        if (ping) {
          completedPings++;
          let ws: WebSocket | null | undefined = this.busSockets[b];
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            ws = this.busSockets.find((s) => s && s.readyState === WebSocket.OPEN);
          }
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(ping));
          }
        }
      }

      if (this.options.onProgress && step % 5 === 0) {
        let currentDelivered = 0;
        for (const state of this.parentStates.values()) {
          currentDelivered += state.displayedAlerts.length;
        }
        this.options.onProgress({
          completedPings,
          totalPings: totalPingsCount,
          currentDelivered,
        });
      }

      if (interval > 0) {
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    }

    // Settle delivery before finishing run:
    // For Pilot: jobs may take up to 6s for XAUTOCLAIM if a pod was killed + 3s SMS fallback = 9s.
    // We poll until all parents receive an alert or maxWaitMs elapses.
    const maxWaitMs = this.options.system === 'pilot' ? 12000 : 2500;
    const waitStart = Date.now();

    while (Date.now() - waitStart < maxWaitMs) {
      if (!this.isRunning) break;

      let currentDelivered = 0;
      for (const state of this.parentStates.values()) {
        if (state.displayedAlerts.length > 0) {
          currentDelivered++;
        }
      }

      if (this.options.mockGatewayUrl && currentDelivered < this.world.allParents.length) {
        try {
          const res = await fetch(`${this.options.mockGatewayUrl}/api/sms/records?runId=${this.options.runId}`);
          if (res.ok) {
            const data = (await res.json()) as { records: any[] };
            const smsParents = new Set((data.records || []).map((r: any) => r.parentId));
            for (const parent of this.world.allParents) {
              const state = this.parentStates.get(parent.parentId);
              if (state && state.displayedAlerts.length === 0 && smsParents.has(parent.parentId)) {
                currentDelivered++;
              }
            }
          }
        } catch {}
      }

      if (this.options.onProgress) {
        this.options.onProgress({
          completedPings: totalPingsCount,
          totalPings: totalPingsCount,
          currentDelivered,
        });
      }

      if (this.options.system === 'pilot' && currentDelivered >= this.world.allParents.length) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /**
   * Stops simulation and closes all sockets.
   */
  public async stop(): Promise<void> {
    this.isRunning = false;
    for (const ws of this.busSockets) {
      if (ws) {
        try {
          (ws as any).terminate ? (ws as any).terminate() : ws.close();
        } catch {}
      }
    }
    this.busSockets = [];

    for (const state of this.parentStates.values()) {
      if (state.socket) {
        try {
          (state.socket as any).terminate ? (state.socket as any).terminate() : state.socket.close();
        } catch {}
        state.socket = undefined;
      }
    }
  }

  /**
   * Generates final report aggregating parent app receipts and mock gateway SMS receipts.
   */
  public async buildReport(smsRecords: SmsRecord[]): Promise<SimulationReport> {
    const parentCounts: Record<string, { appRaw: number; appDisplayed: number; sms: number; total: number }> = {};
    const parentTimelines: Record<string, ParentTimelineEvent[]> = {};
    const messagesPerPod: Record<string, number> = {};
    const delays: number[] = [];

    for (const parent of this.world.allParents) {
      parentCounts[parent.parentId] = { appRaw: 0, appDisplayed: 0, sms: 0, total: 0 };
      parentTimelines[parent.parentId] = [];
    }

    // Tally App messages
    let totalAppRaw = 0;
    let totalAppDisplayed = 0;

    for (const [parentId, state] of this.parentStates.entries()) {
      const counts = parentCounts[parentId];
      counts.appRaw = state.rawAlerts.length;
      counts.appDisplayed = state.displayedAlerts.length;
      totalAppRaw += counts.appRaw;
      totalAppDisplayed += counts.appDisplayed;

      const seenInTimeline = new Set<string>();
      for (const alert of state.rawAlerts) {
        const pod = alert.podId || 'unknown';
        const delay = alert.sentAt ? Math.max(0, Date.now() - alert.sentAt) : 0;
        const isDuplicate = seenInTimeline.has(alert.alertId);
        seenInTimeline.add(alert.alertId);

        parentTimelines[parentId].push({
          timestamp: alert.sentAt || Date.now(),
          channel: 'APP',
          podId: pod,
          delayMs: delay,
          status: 'DELIVERED',
          alertId: alert.alertId,
          isDuplicate,
        });

        if (!isDuplicate) {
          messagesPerPod[pod] = (messagesPerPod[pod] || 0) + 1;
          delays.push(delay);
        }
      }
    }

    // Tally SMS records from Mock Gateway
    let totalSmsDelivered = 0;
    let totalSmsRejected = 0;

    for (const sms of smsRecords) {
      const parentId = sms.parentId;
      const counts = parentCounts[parentId];
      const pod = sms.podId || 'unknown';
      const delay = 0; // SMS delivery is instantaneous in mock gateway

      if (sms.status === 'DELIVERED') {
        totalSmsDelivered++;
        if (counts) {
          counts.sms += 1;
        }
        messagesPerPod[pod] = (messagesPerPod[pod] || 0) + 1;
        delays.push(delay);

        if (parentTimelines[parentId]) {
          parentTimelines[parentId].push({
            timestamp: sms.receivedAt,
            channel: 'SMS',
            podId: pod,
            delayMs: delay,
            status: 'DELIVERED',
            alertId: sms.idempotencyKey,
            isDuplicate: false,
          });
        }
      } else {
        totalSmsRejected++;
        if (parentTimelines[parentId]) {
          parentTimelines[parentId].push({
            timestamp: sms.receivedAt,
            channel: 'SMS',
            podId: pod,
            delayMs: delay,
            status: 'REJECTED_DUPLICATE',
            alertId: sms.idempotencyKey,
            isDuplicate: true,
          });
        }
      }
    }

    // Sum totals per parent
    let zeroCount = 0;
    let oneCount = 0;
    let twoOrMoreCount = 0;

    for (const counts of Object.values(parentCounts)) {
      counts.total = counts.appDisplayed + counts.sms;
      if (counts.total === 0) zeroCount++;
      else if (counts.total === 1) oneCount++;
      else twoOrMoreCount++;
    }

    delays.sort((a, b) => a - b);
    const p95Idx = Math.floor(delays.length * 0.95);
    const p95DelayMs = delays.length > 0 ? delays[p95Idx] : 0;
    const maxDelayMs = delays.length > 0 ? delays[delays.length - 1] : 0;

    return {
      runId: this.options.runId,
      system: this.options.system,
      seed: this.options.seed,
      totalParents: this.world.allParents.length,
      parentsWithZero: zeroCount,
      parentsWithOne: oneCount,
      parentsWithTwoOrMore: twoOrMoreCount,
      totalAppRawMessages: totalAppRaw,
      totalAppDisplayedMessages: totalAppDisplayed,
      totalSmsDelivered,
      totalSmsRejected,
      totalMessagesDelivered: totalAppDisplayed + totalSmsDelivered,
      p95DelayMs,
      maxDelayMs,
      messagesPerPod,
      parentCounts,
      parentTimelines,
    };
  }
}
