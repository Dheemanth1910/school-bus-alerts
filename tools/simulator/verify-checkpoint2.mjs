/**
 * Checkpoint 2 Verification Suite:
 * Baseline Legacy Run with 4 Replicas
 * Verifies that the scripted jitter scenario reproduces the exact legacy flaws:
 * 1. Each SMS parent receives exactly 40 messages (10 geofence entries x 4 pods)
 * 2. App parents connected to the Ingest Pod receive exactly 10 messages
 * 3. App parents connected to the other 3 pods receive exactly 0 messages
 */

import { MockSmsGateway } from '../../services/mock-gateway/dist/index.js';
import { LegacyNotifierPod } from '../../services/legacy-notifier/dist/index.js';
import { generateWorld } from './dist/generator.js';
import { generateRoutePings } from './dist/trajectories.js';
import WebSocket from 'ws';

async function runCheckpoint2() {
  console.log('=== CHECKPOINT 2: LEGACY BASELINE RUN (4 REPLICAS) ===\n');

  // 1. Start Mock SMS Gateway
  const mockGateway = new MockSmsGateway(4101);
  const mockPort = await mockGateway.start();
  const mockUrl = `http://localhost:${mockPort}`;
  console.log(`[1/5] Mock SMS Gateway running at ${mockUrl}`);

  // 2. Start 4 Legacy Notifier Replicas
  const peerPorts = [3101, 3102, 3103, 3104];
  const peerUrls = peerPorts.map((p) => `http://localhost:${p}`);

  const pods = [];
  for (let i = 0; i < 4; i++) {
    const pod = new LegacyNotifierPod({
      podId: `legacy-pod-${i + 1}`,
      port: peerPorts[i],
      mockGatewayUrl: mockUrl,
      peerPodUrls: peerUrls,
    });
    await pod.start();
    pods.push(pod);
  }
  console.log(`[2/5] Started 4 Legacy Notifier Pods on ports ${peerPorts.join(', ')}`);

  // 3. Generate world with seed 42
  const world = generateWorld({ seed: 42 });
  const testRoute = world.routes[0]; // Bus 1 / Trip 1
  const testStop = testRoute.stops[0]; // Stop 0

  // Configure route on all 4 pods
  for (const podUrl of peerUrls) {
    await fetch(`${podUrl}/config/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([testRoute]),
    });
  }
  console.log(`[3/5] Configured route ${testRoute.tripId} on all 4 legacy pods`);

  // 4. Connect simulated App parents across the 4 pods
  // To clearly demonstrate the flaw, we place App parents across the pods:
  // - Parent A on Ingest Pod (Pod 1, port 3001)
  // - Parent B, C, D on Other Pods (Pods 2, 3, 4, ports 3002, 3003, 3004)
  const appParents = testStop.parents.filter((p) => p.channel === 'APP' && !p.appClosed);
  const smsParents = testStop.parents.filter((p) => p.channel === 'SMS');

  console.log(`\nTest Stop Parents: ${testStop.parents.length} total (${smsParents.length} SMS, ${appParents.length} App)`);

  const parentSockets = new Map();
  const parentMessageCounts = new Map();

  for (let i = 0; i < appParents.length; i++) {
    const parent = appParents[i];
    const targetPort = peerPorts[i % peerPorts.length];
    const targetPodId = `legacy-pod-${(i % peerPorts.length) + 1}`;
    parentMessageCounts.set(parent.parentId, {
      channel: 'APP',
      targetPodId,
      messages: 0,
    });

    const wsUrl = `ws://localhost:${targetPort}/ws/parent?parentId=${parent.parentId}&studentId=${parent.studentId}`;
    const ws = new WebSocket(wsUrl);

    await new Promise((resolve) => {
      ws.on('open', () => {
        parentSockets.set(parent.parentId, ws);
        resolve();
      });
      ws.on('message', () => {
        const entry = parentMessageCounts.get(parent.parentId);
        if (entry) entry.messages++;
      });
    });
  }

  for (const p of smsParents) {
    parentMessageCounts.set(p.parentId, {
      channel: 'SMS',
      targetPodId: 'N/A (Mock Gateway)',
      messages: 0,
    });
  }

  console.log(`[4/5] Connected ${appParents.length} App parents across pods.`);
  for (const [pId, info] of parentMessageCounts.entries()) {
    if (info.channel === 'APP') {
      console.log(`      Parent ${pId} (APP) -> connected to ${info.targetPodId}`);
    }
  }

  // 5. Connect Bus 1 to Ingest Pod (Pod 1, port 3101)
  console.log(`\n[5/5] Ingest Pod: legacy-pod-1 (port 3101). Starting scripted jitter pings...`);
  const busWs = new WebSocket(`ws://localhost:3101/ws/bus?tripId=${testRoute.tripId}&busId=${testRoute.busId}&runId=legacy-run-1`);
  await new Promise((resolve) => busWs.on('open', resolve));

  // Generate pings for Stop 0 only
  const stop0Route = { ...testRoute, stops: [testStop] };
  const pings = generateRoutePings(stop0Route, { runId: 'legacy-run-1', pingIntervalMs: 50 });

  // Send pings through Bus WebSocket
  for (const ping of pings) {
    busWs.send(JSON.stringify(ping));
    await new Promise((r) => setTimeout(r, 60));
  }

  // Wait for peer relays and mock gateway requests to settle
  await new Promise((r) => setTimeout(r, 2000));

  // Fetch Mock Gateway SMS records
  const smsRecordsRes = await fetch(`${mockUrl}/sms/records`);
  const { records: smsRecords } = await smsRecordsRes.json();

  for (const record of smsRecords) {
    const entry = parentMessageCounts.get(record.parentId);
    if (entry) {
      entry.messages++;
    }
  }

  // 6. Report results
  console.log('\n======================================================');
  console.log('RESULTS: LEGACY BEHAVIOR VERIFICATION');
  console.log('======================================================\n');

  let allSms40 = true;
  let ingestApp10 = true;
  let otherApp0 = true;

  console.log('--- SMS Parents (Expected: 40 messages = 10 entries x 4 pods) ---');
  for (const p of smsParents) {
    const count = parentMessageCounts.get(p.parentId).messages;
    const pass = count === 40;
    if (!pass) allSms40 = false;
    console.log(`  Parent ${p.parentId} (SMS): ${count} messages [${pass ? 'PASS (40)' : `FAIL (${count})`}]`);
  }

  console.log('\n--- App Parents Connected to Ingest Pod (legacy-pod-1) (Expected: 10 messages) ---');
  for (const p of appParents) {
    const info = parentMessageCounts.get(p.parentId);
    if (info.targetPodId === 'legacy-pod-1') {
      const pass = info.messages === 10;
      if (!pass) ingestApp10 = false;
      console.log(`  Parent ${p.parentId} (APP on Ingest Pod): ${info.messages} messages [${pass ? 'PASS (10)' : `FAIL (${info.messages})`}]`);
    }
  }

  console.log('\n--- App Parents Connected to Other Pods (Pods 2, 3, 4) (Expected: 0 messages) ---');
  for (const p of appParents) {
    const info = parentMessageCounts.get(p.parentId);
    if (info.targetPodId !== 'legacy-pod-1') {
      const pass = info.messages === 0;
      if (!pass) otherApp0 = false;
      console.log(`  Parent ${p.parentId} (APP on ${info.targetPodId}): ${info.messages} messages [${pass ? 'PASS (0)' : `FAIL (${info.messages})`}]`);
    }
  }

  console.log('\n------------------------------------------------------');
  const patternMatched = allSms40 && ingestApp10 && otherApp0;
  console.log(`CHECKPOINT 2 VERDICT: ${patternMatched ? 'THE 40, 10, AND 0 PATTERN APPEARS (PASS)' : 'PATTERN DID NOT MATCH (FAIL)'}`);
  console.log('------------------------------------------------------\n');

  // Clean up
  busWs.close();
  for (const ws of parentSockets.values()) {
    ws.close();
  }
  for (const pod of pods) {
    await pod.stop();
  }
  await mockGateway.stop();
}

runCheckpoint2().catch(console.error);
