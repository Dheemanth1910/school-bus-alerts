"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Simulator = void 0;
const ws_1 = __importDefault(require("ws"));
const generator_js_1 = require("./generator.js");
const trajectories_js_1 = require("./trajectories.js");
class Simulator {
    options;
    world;
    parentStates = new Map();
    busSockets = [];
    isRunning = false;
    constructor(options) {
        this.options = options;
        this.world = (0, generator_js_1.generateWorld)({ seed: options.seed });
        for (const parent of this.world.allParents) {
            this.parentStates.set(parent.parentId, {
                parent,
                rawAlerts: [],
                displayedAlerts: [],
                seenAlertIds: new Set(),
            });
        }
    }
    getWorld() {
        return this.world;
    }
    getParentStates() {
        return this.parentStates;
    }
    connectParentSocket(parent, state, urlIndex) {
        const urls = this.options.notifierUrls;
        if (urls.length === 0)
            return Promise.resolve();
        const targetUrl = urls[urlIndex % urls.length];
        const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/parent?parentId=${parent.parentId}&studentId=${parent.studentId}`;
        return new Promise((resolve) => {
            try {
                const ws = new ws_1.default(wsUrl);
                state.socket = ws;
                ws.on('open', () => {
                    resolve();
                });
                ws.on('message', (data) => {
                    try {
                        const msg = JSON.parse(data.toString());
                        state.connectedPod = msg.podId || state.connectedPod;
                        state.rawAlerts.push(msg);
                        // App ignores repeated alert ID
                        if (!state.seenAlertIds.has(msg.alertId)) {
                            state.seenAlertIds.add(msg.alertId);
                            state.displayedAlerts.push(msg);
                        }
                        // Parent app sends ACK back over WebSocket
                        if (ws.readyState === ws_1.default.OPEN) {
                            const ack = {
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
                    }
                    catch {
                        // Ignore malformed
                    }
                });
                ws.on('error', () => {
                    resolve();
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
            }
            catch {
                resolve();
            }
        });
    }
    /**
     * Connect all non-closed App parents across the notifier replicas.
     * Round-robin connects to notifierUrls to distribute sockets evenly.
     */
    async connectParents() {
        const urls = this.options.notifierUrls;
        if (urls.length === 0)
            return;
        let urlIdx = 0;
        const connectPromises = [];
        for (const parent of this.world.appParents) {
            if (parent.appClosed) {
                // 50 app parents have app closed
                continue;
            }
            const state = this.parentStates.get(parent.parentId);
            connectPromises.push(this.connectParentSocket(parent, state, urlIdx));
            urlIdx++;
        }
        await Promise.all(connectPromises);
    }
    connectBusSocket(route, busIdx, urlIdx) {
        const urls = this.options.notifierUrls;
        return new Promise((resolve) => {
            const targetUrl = urls[urlIdx % urls.length];
            const wsUrl = `${targetUrl.replace(/^http/, 'ws')}/ws/bus?tripId=${route.tripId}&busId=${route.busId}&runId=${this.options.runId}`;
            const ws = new ws_1.default(wsUrl);
            ws.on('open', () => resolve(ws));
            ws.on('error', () => resolve(ws));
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
    async runSimulation() {
        this.isRunning = true;
        const trajectories = [];
        const trajectoryOptions = {
            runId: this.options.runId,
            pingIntervalMs: this.options.pingIntervalMs ?? 500,
            includeStalePingBurst: this.options.includeStalePingBurst,
            skipStopIndex: this.options.skipStopIndex,
        };
        const startTime = Date.now();
        for (const route of this.world.routes) {
            const pings = (0, trajectories_js_1.generateRoutePings)(route, trajectoryOptions, startTime);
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
            if (!this.isRunning)
                break;
            for (let b = 0; b < trajectories.length; b++) {
                const ping = trajectories[b][step];
                if (ping) {
                    completedPings++;
                    const ws = this.busSockets[b];
                    if (ws && ws.readyState === ws_1.default.OPEN) {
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
        // Wait 4 seconds for any trailing delivery / SMS fallback timeouts
        await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    /**
     * Stops simulation and closes all sockets.
     */
    async stop() {
        this.isRunning = false;
        for (const ws of this.busSockets) {
            if (ws) {
                try {
                    ws.close();
                }
                catch { }
            }
        }
        this.busSockets = [];
        for (const state of this.parentStates.values()) {
            if (state.socket) {
                try {
                    state.socket.close();
                }
                catch { }
                state.socket = undefined;
            }
        }
    }
    /**
     * Generates final report aggregating parent app receipts and mock gateway SMS receipts.
     */
    async buildReport(smsRecords) {
        const parentCounts = {};
        const parentTimelines = {};
        const messagesPerPod = {};
        const delays = [];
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
            const seenInTimeline = new Set();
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
            }
            else {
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
            if (counts.total === 0)
                zeroCount++;
            else if (counts.total === 1)
                oneCount++;
            else
                twoOrMoreCount++;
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
exports.Simulator = Simulator;
//# sourceMappingURL=simulator.js.map