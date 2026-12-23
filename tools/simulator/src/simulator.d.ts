import WebSocket from 'ws';
import { AlertMessage, ParentInfo, SmsRecord } from '@school-bus/shared';
import { GeneratedWorld } from './generator.js';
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
    parentCounts: Record<string, {
        appRaw: number;
        appDisplayed: number;
        sms: number;
        total: number;
    }>;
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
    onProgress?: (progress: {
        completedPings: number;
        totalPings: number;
        currentDelivered: number;
    }) => void;
}
export declare class Simulator {
    private options;
    private world;
    private parentStates;
    private busSockets;
    private isRunning;
    constructor(options: SimulatorOptions);
    getWorld(): GeneratedWorld;
    getParentStates(): Map<string, ParentSimState>;
    private connectParentSocket;
    /**
     * Connect all non-closed App parents across the notifier replicas.
     * Round-robin connects to notifierUrls to distribute sockets evenly.
     */
    connectParents(): Promise<void>;
    private connectBusSocket;
    /**
     * Runs the simulation: emits bus pings for all 50 buses.
     */
    runSimulation(): Promise<void>;
    /**
     * Stops simulation and closes all sockets.
     */
    stop(): Promise<void>;
    /**
     * Generates final report aggregating parent app receipts and mock gateway SMS receipts.
     */
    buildReport(smsRecords: SmsRecord[]): Promise<SimulationReport>;
}
//# sourceMappingURL=simulator.d.ts.map