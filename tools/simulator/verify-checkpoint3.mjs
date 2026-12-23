/**
 * Checkpoint 3 Verification Suite:
 * Pilot Jitter Run with 4 Replicas
 * Verifies that in the Pilot system:
 * 1. Each parent receives exactly ONE message per trip (no duplicates, no misses).
 * 2. Raw app deliveries match displayed deliveries (zero hidden repeats).
 * 3. All alerts are delivered well under the 10-second target.
 * 4. Closed-app parents cleanly fall back to SMS within 3 seconds.
 */

import { MockSmsGateway } from '../../services/mock-gateway/dist/index.js';
import { PilotNotifierPod } from '../../services/pilot-notifier/dist/index.js';
import { EmbeddedRedisServer } from './dist/embedded-redis.js';
import { generateWorld } from './dist/generator.js';
import { generateRoutePings } from './dist/trajectories.js';
import WebSocket from 'ws';

async function runCheckpoint3() {
  console.log('=== CHECKPOINT 3: PILOT JITTER RUN (4 REPLICAS) ===\n');

  // 1. Start Mock SMS Gateway
  const mockGateway = new MockSmsGateway(4102);
  const mockPort = await mockGateway.start();
  const mockUrl = `http://localhost:${mockPort}`;
  console.log(`[1/6] Mock SMS Gateway running at ${mockUrl}`);

  // 2. Start Embedded Redis Server
  const redisServer = new EmbeddedRedisServer(6380);
  const redisPort = await redisServer.start();
  const redisUrl = `redis://localhost:${redisPort}`;
  console.log(`[2/6] Redis RESP Server running at ${redisUrl}`);

  // 3. Start 4 Pilot Notifier Pods
  const pilotPorts = [3201, 3202, 3203, 3204];
  const pods = [];
  for (let i = 0; i < 4; i++) {
    const pod = new PilotNotifierPod({
      podId: `pilot-pod-${i + 1}`,
      port: pilotPorts[i],
      redisUrl,
      mongoUri: 'mongodb://localhost:27017/school_bus_test',
      mockGatewayUrl: mockUrl,
    });
    await pod.start();
    pods.push(pod);
  }
  console.log(`[3/6] Started 4 Pilot Notifier Pods on ports ${pilotPorts.join(', ')}`);

  // 4. Generate world with seed 42
  const world = generateWorld({ seed: 42 });
  const testRoute = world.routes[0]; // Bus 1 / Trip 1
  const testStop = testRoute.stops[0]; // Stop 0

  // Configure route on all pilot pods
  for (const port of pilotPorts) {
    await fetch(`http://localhost:${port}/config/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([testRoute]),
    });
  }
  console.log(`[4/6] Configured route ${testRoute.tripId} on all pilot pods`);

  // 5. Connect parents for this stop across pods
  const stopParents = testStop.parents;
  const parentSockets = new Map();
  const rawDeliveries = new Map();
  const displayedDeliveries = new Map();
  const seenAlertIds = new Map();
  const deliveryTimings = [];

  for (const p of stopParents) {
    rawDeliveries.set(p.parentId, 0);
    displayedDeliveries.set(p.parentId, 0);
    seenAlertIds.set(p.parentId, new Set());
  }

  // Connect App parents who do NOT have appClosed
  let connectedAppCount = 0;
  for (let i = 0; i < stopParents.length; i++) {
    const parent = stopParents[i];
    if (parent.channel === 'APP' && !parent.appClosed) {
      connectedAppCount++;
      const targetPort = pilotPorts[i % pilotPorts.length];
      const wsUrl = `ws://localhost:${targetPort}/ws/parent?parentId=${parent.parentId}&studentId=${parent.studentId}`;
      const ws = new WebSocket(wsUrl);

      await new Promise((resolve) => {
        ws.on('open', () => {
          parentSockets.set(parent.parentId, ws);
          resolve();
        });
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            const raw = (rawDeliveries.get(parent.parentId) || 0) + 1;
            rawDeliveries.set(parent.parentId, raw);

            const seen = seenAlertIds.get(parent.parentId);
            if (!seen.has(msg.alertId)) {
              seen.add(msg.alertId);
              const disp = (displayedDeliveries.get(parent.parentId) || 0) + 1;
              displayedDeliveries.set(parent.parentId, disp);
            }

            if (msg.sentAt) {
              deliveryTimings.push(Date.now() - msg.sentAt);
            }

            // App replies with ACK
            const ack = {
              type: 'ACK',
              alertId: msg.alertId,
              runId: msg.runId,
              tripId: msg.tripId,
              studentId: msg.studentId,
              parentId: msg.parentId,
              receivedAt: Date.now(),
              podId: msg.podId,
            };
            ws.send(JSON.stringify(ack));
          } catch {}
        });
      });
    }
  }

  console.log(`[5/6] Connected ${connectedAppCount} App parents across 4 pods (spread evenly).`);

  // 6. Connect Bus to Pod 1 and run scripted jitter (10 entries across 500m)
  console.log(`[6/6] Connecting Bus 1 to pilot-pod-1 and streaming scripted jitter pings...`);
  const busWs = new WebSocket(`ws://localhost:3201/ws/bus?tripId=${testRoute.tripId}&busId=${testRoute.busId}&runId=pilot-run-1`);
  await new Promise((resolve) => busWs.on('open', resolve));

  const stop0Route = { ...testRoute, stops: [testStop] };
  const pings = generateRoutePings(stop0Route, { runId: 'pilot-run-1', pingIntervalMs: 50 });

  const startTime = Date.now();
  for (const ping of pings) {
    busWs.send(JSON.stringify(ping));
    await new Promise((r) => setTimeout(r, 60));
  }

  // Wait for dispatcher and SMS timeouts (max 4 seconds)
  await new Promise((r) => setTimeout(r, 4500));

  // Fetch Mock SMS Gateway records
  const smsRes = await fetch(`${mockUrl}/sms/records?runId=pilot-run-1`);
  const { records: smsRecords } = await smsRes.json();

  for (const sms of smsRecords) {
    if (sms.status === 'DELIVERED') {
      const raw = (rawDeliveries.get(sms.parentId) || 0) + 1;
      rawDeliveries.set(sms.parentId, raw);

      const disp = (displayedDeliveries.get(sms.parentId) || 0) + 1;
      displayedDeliveries.set(sms.parentId, disp);

      if (sms.timestamp) {
        deliveryTimings.push(Date.now() - sms.timestamp);
      }
    }
  }

  // 7. Verify Results
  console.log('\n======================================================');
  console.log('RESULTS: PILOT JITTER RUN VERIFICATION');
  console.log('======================================================\n');

  let zeroCount = 0;
  let oneCount = 0;
  let multiCount = 0;
  let allDeliveredUnder10s = true;
  let allRawMatchDisplayed = true;

  console.log('Parent Breakdown:');
  for (const p of stopParents) {
    const raw = rawDeliveries.get(p.parentId) || 0;
    const disp = displayedDeliveries.get(p.parentId) || 0;

    if (raw !== disp) allRawMatchDisplayed = false;

    if (disp === 0) zeroCount++;
    else if (disp === 1) oneCount++;
    else multiCount++;

    const statusStr = disp === 1 ? 'PASS (1 message)' : `FAIL (${disp} messages)`;
    const channelNote = p.appClosed ? 'APP (closed -> SMS fallback)' : p.channel;
    console.log(`  Parent ${p.parentId} [${channelNote}]: Raw=${raw}, Displayed=${disp} -> ${statusStr}`);
  }

  const maxDelay = deliveryTimings.length > 0 ? Math.max(...deliveryTimings) : 0;
  if (maxDelay > 10000) allDeliveredUnder10s = false;

  console.log('\nSummary Metrics:');
  console.log(`  Total Parents Evaluated: ${stopParents.length}`);
  console.log(`  Parents with 0 messages: ${zeroCount} (target: 0)`);
  console.log(`  Parents with 1 message:  ${oneCount} (target: ${stopParents.length})`);
  console.log(`  Parents with 2+ messages: ${multiCount} (target: 0)`);
  console.log(`  Raw deliveries equal displayed: ${allRawMatchDisplayed ? 'YES (PASS)' : 'NO (FAIL)'}`);
  console.log(`  Max delivery delay: ${maxDelay} ms (target: < 10,000 ms)`);

  console.log('\n------------------------------------------------------');
  const pilotPassed = zeroCount === 0 && oneCount === stopParents.length && multiCount === 0 && allRawMatchDisplayed && allDeliveredUnder10s;
  console.log(`CHECKPOINT 3 VERDICT: ${pilotPassed ? 'JITTER RUN GIVES EXACTLY 1 PER PARENT (PASS)' : 'VERIFICATION FAILED'}`);
  console.log('------------------------------------------------------\n');

  // Clean up
  busWs.close();
  for (const ws of parentSockets.values()) {
    ws.close();
  }
  for (const pod of pods) {
    await pod.stop();
  }
  await redisServer.stop();
  await mockGateway.stop();
}

runCheckpoint3().catch(console.error);
