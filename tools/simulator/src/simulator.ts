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
}

export interface SimulatorOptions {
  runId: string;
  system: 'legacy' | 'pilot';
  seed: number | string;
  notifierUrls: string[]; // e.g. ['http://localhost:3001', 'http://localhost:3002', 'http://localhost:3003', 'http://localhost:3004']
  mockGatewayUrl: string; // e.g. 'http://localhost:4001'
  pingIntervalMs?: number;
  includeStalePingBurst?: boolean;
  skipStopIndex?: number;
  onProgress?: (progress: { completedPings: number; totalPings: number }) => void;
}

export class Simulator {
  private options: SimulatorOptions;
  private world: GeneratedWorld;
  private parentStates = new Map<string, ParentSimState>();
  private busSockets: WebSocket[] = [];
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
      const targetUrl = urls[urlIdx % urls.length];
      urlIdx++;

      const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/parent?parentId=${parent.parentId}&studentId=${parent.studentId}`;

      const p = new Promise<void>((resolve) => {
        try {
          const ws = new WebSocket(wsUrl);
          state.socket = ws;

          ws.on('open', () => {
            resolve();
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
            resolve();
          });

          ws.on('close', () => {
            // Reconnection handled if simulation is running
          });
        } catch {
          resolve();
        }
      });

      connectPromises.push(p);
    }

    await Promise.all(connectPromises);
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
    const urls = this.options.notifierUrls;

    // Connect each bus to a notifier pod
    const busConnectPromises = this.world.routes.map((route, idx) => {
      return new Promise<WebSocket>((resolve) => {
        // In legacy, bus stays on one pod (the "ingest pod").
        // In pilot, any pod accepts a bus connection.
        const targetUrl = urls[idx % urls.length];
        const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/bus?tripId=${route.tripId}&busId=${route.busId}&runId=${this.options.runId}`;
        const ws = new WebSocket(wsUrl);

        ws.on('open', () => resolve(ws));
        ws.on('error', () => resolve(ws));
        this.busSockets.push(ws);
      });
    });

    const activeBusSockets = await Promise.all(busConnectPromises);
    const interval = this.options.pingIntervalMs ?? 500;

    // Emit step by step
    for (let step = 0; step < maxPings; step++) {
      if (!this.isRunning) break;

      for (let b = 0; b < trajectories.length; b++) {
        const ping = trajectories[b][step];
        if (ping) {
          const ws = activeBusSockets[b];
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(ping));
          }
        }
      }

      if (interval > 0) {
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    }

    // Wait 4 seconds for any trailing delivery / SMS fallback timeouts
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }

  /**
   * Stops simulation and closes all sockets.
   */
  public async stop(): Promise<void> {
    this.isRunning = false;
    for (const ws of this.busSockets) {
      try {
        ws.close();
      } catch {}
    }
    this.busSockets = [];

    for (const state of this.parentStates.values()) {
      if (state.socket) {
        try {
          state.socket.close();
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
    const messagesPerPod: Record<string, number> = {};
    const delays: number[] = [];

    for (const parent of this.world.allParents) {
      parentCounts[parent.parentId] = { appRaw: 0, appDisplayed: 0, sms: 0, total: 0 };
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

      for (const alert of state.displayedAlerts) {
        const pod = alert.podId || 'unknown';
        messagesPerPod[pod] = (messagesPerPod[pod] || 0) + 1;
        if (alert.sentAt) {
          delays.push(Math.max(0, Date.now() - alert.sentAt));
        }
      }
    }

    // Tally SMS records from Mock Gateway
    let totalSmsDelivered = 0;
    let totalSmsRejected = 0;

    for (const sms of smsRecords) {
      if (sms.status === 'DELIVERED') {
        totalSmsDelivered++;
        const counts = parentCounts[sms.parentId];
        if (counts) {
          counts.sms += 1;
        }
        const pod = sms.podId || 'unknown';
        messagesPerPod[pod] = (messagesPerPod[pod] || 0) + 1;
      } else {
        totalSmsRejected++;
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
    };
  }
}
