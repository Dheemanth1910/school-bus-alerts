/**
 * Checkpoint 1 Verification Suite
 * 1. Verifies same seed produces 100% identical pings
 * 2. Verifies 50 buses, 4 stops per bus, 10 parents per stop = 2,000 parents
 * 3. Verifies exactly 1,000 SMS, 1,000 App (50 closed)
 * 4. Verifies scripted jitter (exactly 10 entries into <= 500m zone at each stop)
 * 5. Verifies loop-back route passes within 450m of later stop
 * 6. Verifies MockSmsGateway records and enforces idempotency
 */

import http from 'http';

// Haversine distance
const R = 6371000;
function toRad(deg) { return (deg * Math.PI) / 180; }
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// PRNG
class SeededRandom {
  constructor(seed) {
    if (typeof seed === 'string') {
      let hash = 0;
      for (let i = 0; i < seed.length; i++) {
        hash = (Math.imul(31, hash) + seed.charCodeAt(i)) | 0;
      }
      this.state = hash >>> 0;
    } else {
      this.state = seed >>> 0;
    }
    if (this.state === 0) this.state = 1;
  }
  next() {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  nextFloat(min, max) { return min + this.next() * (max - min); }
  shuffle(array) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
  }
}

function coordinateAtDistanceMeters(refLat, refLon, distanceMeters, headingDegrees = 0) {
  const radHeading = (headingDegrees * Math.PI) / 180;
  const dByR = distanceMeters / R;
  const refLatRad = (refLat * Math.PI) / 180;
  const refLonRad = (refLon * Math.PI) / 180;

  const latRad = Math.asin(
    Math.sin(refLatRad) * Math.cos(dByR) +
      Math.cos(refLatRad) * Math.sin(dByR) * Math.cos(radHeading)
  );

  const lonRad =
    refLonRad +
    Math.atan2(
      Math.sin(radHeading) * Math.sin(dByR) * Math.cos(refLatRad),
      Math.cos(dByR) - Math.sin(refLatRad) * Math.sin(latRad)
    );

  return { lat: (latRad * 180) / Math.PI, lon: (lonRad * 180) / Math.PI };
}

function generateWorld(seed) {
  const rng = new SeededRandom(seed);
  const busCount = 50;
  const stopsPerBus = 4;
  const parentsPerStop = 10;
  const totalParents = busCount * stopsPerBus * parentsPerStop; // 2000

  const channelPool = [];
  for (let i = 0; i < 1000; i++) channelPool.push({ channel: 'SMS', appClosed: false });
  for (let i = 0; i < 1000; i++) channelPool.push({ channel: 'APP', appClosed: i < 50 });
  rng.shuffle(channelPool);

  const routes = [];
  const allParents = [];
  const baseLat = 37.7749;
  const baseLon = -122.4194;
  let pIdx = 0;

  for (let b = 0; b < busCount; b++) {
    const busId = `bus-${String(b + 1).padStart(2, '0')}`;
    const tripId = `trip-${String(b + 1).padStart(2, '0')}`;
    const busCenterLat = baseLat + (b % 10) * 0.03 + rng.nextFloat(-0.005, 0.005);
    const busCenterLon = baseLon + Math.floor(b / 10) * 0.03 + rng.nextFloat(-0.005, 0.005);

    const stops = [];
    for (let s = 0; s < stopsPerBus; s++) {
      const stopId = `${tripId}-stop-${s}`;
      const stopLat = busCenterLat + s * 0.025;
      const stopLon = busCenterLon + (s % 2 === 0 ? 0.01 : -0.01);

      const stopParents = [];
      for (let p = 0; p < parentsPerStop; p++) {
        const studentIndex = pIdx + 1;
        const studentId = `student-${String(studentIndex).padStart(4, '0')}`;
        const parentId = `parent-${String(studentIndex).padStart(4, '0')}`;
        const assignment = channelPool[pIdx++];
        const parent = {
          parentId,
          studentId,
          channel: assignment.channel,
          phone: `+1555${String(studentIndex).padStart(7, '0')}`,
          appClosed: assignment.appClosed,
        };
        stopParents.push(parent);
        allParents.push(parent);
      }

      stops.push({ stopId, stopIndex: s, lat: stopLat, lon: stopLon, parents: stopParents });
    }

    routes.push({ tripId, busId, stops, isLoopBackRoute: b === 0 });
  }

  return { routes, allParents };
}

function generateRoutePings(route, runId, epochStart = 1700000000000) {
  const pings = [];
  let currentTime = epochStart;
  let seq = 1;

  for (let sIdx = 0; sIdx < route.stops.length; sIdx++) {
    const stop = route.stops[sIdx];

    // Loop-back scenario on trip 0: pass within 450m of stop 3 before stop 1
    if (route.isLoopBackRoute && sIdx === 1 && route.stops.length >= 4) {
      const stop3 = route.stops[3];
      const nearStop3Coord = coordinateAtDistanceMeters(stop3.lat, stop3.lon, 440, 90);
      pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...nearStop3Coord });
      currentTime += 500;
      const awayStop3Coord = coordinateAtDistanceMeters(stop3.lat, stop3.lon, 1200, 90);
      pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...awayStop3Coord });
      currentTime += 500;
    }

    // Approach from >500m
    const initialFar = coordinateAtDistanceMeters(stop.lat, stop.lon, 800, 0);
    pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...initialFar });
    currentTime += 500;

    const approach505 = coordinateAtDistanceMeters(stop.lat, stop.lon, 505, 0);
    pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...approach505 });
    currentTime += 500;

    // Jitter: 10 entries into <= 500m zone
    for (let entry = 1; entry <= 10; entry++) {
      const inside = coordinateAtDistanceMeters(stop.lat, stop.lon, 495, 0);
      pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...inside });
      currentTime += 500;

      if (entry < 10) {
        const outside = coordinateAtDistanceMeters(stop.lat, stop.lon, 505, 0);
        pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...outside });
        currentTime += 500;
      }
    }

    // Stop arrival (<= 50m)
    const arrival = coordinateAtDistanceMeters(stop.lat, stop.lon, 15, 0);
    pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...arrival });
    currentTime += 500;

    // Departure (> 1000m)
    const departure = coordinateAtDistanceMeters(stop.lat, stop.lon, 1150, 0);
    pings.push({ runId, tripId: route.tripId, busId: route.busId, seq: seq++, timestamp: currentTime, ...departure });
    currentTime += 500;
  }

  return pings;
}

// Verification runner
async function runVerification() {
  console.log('=== CHECKPOINT 1 VERIFICATION SUITE ===\n');

  // Test 1: Seed Determinism
  const seed = 12345;
  const worldA = generateWorld(seed);
  const worldB = generateWorld(seed);

  const pingsA = [];
  const pingsB = [];
  for (let i = 0; i < worldA.routes.length; i++) {
    pingsA.push(...generateRoutePings(worldA.routes[i], 'run-check-1'));
    pingsB.push(...generateRoutePings(worldB.routes[i], 'run-check-1'));
  }

  const jsonA = JSON.stringify(pingsA);
  const jsonB = JSON.stringify(pingsB);
  const isIdentical = jsonA === jsonB;

  console.log(`[Test 1] Seed Determinism: ${isIdentical ? 'PASS' : 'FAIL'}`);
  console.log(`         Total Pings: ${pingsA.length} vs ${pingsB.length}`);
  console.log(`         Bytes: ${jsonA.length} vs ${jsonB.length}`);

  // Test 2: Hierarchy & Counts
  const totalBuses = worldA.routes.length;
  const totalParents = worldA.allParents.length;
  const smsParents = worldA.allParents.filter(p => p.channel === 'SMS').length;
  const appParents = worldA.allParents.filter(p => p.channel === 'APP').length;
  const closedParents = worldA.allParents.filter(p => p.channel === 'APP' && p.appClosed).length;

  console.log(`\n[Test 2] Hierarchy & Channels:`);
  console.log(`         Buses: ${totalBuses} (expected 50) - ${totalBuses === 50 ? 'PASS' : 'FAIL'}`);
  console.log(`         Total Parents: ${totalParents} (expected 2000) - ${totalParents === 2000 ? 'PASS' : 'FAIL'}`);
  console.log(`         SMS Parents: ${smsParents} (expected 1000) - ${smsParents === 1000 ? 'PASS' : 'FAIL'}`);
  console.log(`         App Parents: ${appParents} (expected 1000) - ${appParents === 1000 ? 'PASS' : 'FAIL'}`);
  console.log(`         Closed App Parents: ${closedParents} (expected 50) - ${closedParents === 50 ? 'PASS' : 'FAIL'}`);

  // Test 3: Scripted Jitter Zone Entries
  console.log(`\n[Test 3] Scripted Jitter Geofence Entries (Standard Route - Bus 2):`);
  let allStandardStopsPass = true;
  for (let s = 0; s < 4; s++) {
    const stop = worldA.routes[1].stops[s];
    const routePings = generateRoutePings(worldA.routes[1], 'run-check-1');

    let entries = 0;
    let wasInside = false;
    for (const p of routePings) {
      const dist = calculateDistanceMeters(p.lat, p.lon, stop.lat, stop.lon);
      const isInside = dist <= 500;
      if (isInside && !wasInside) entries++;
      wasInside = isInside;
    }
    const stopPass = entries === 10;
    if (!stopPass) allStandardStopsPass = false;
    console.log(`         Stop ${s}: ${entries} entries (expected 10) - ${stopPass ? 'PASS' : 'FAIL'}`);
  }

  // Test 4: Loop-back Route (Bus 1)
  console.log(`\n[Test 4] Loop-back Route Verification (Bus 1):`);
  const route0 = worldA.routes[0];
  const stop3 = route0.stops[3];
  const route0Pings = generateRoutePings(route0, 'run-check-1');
  
  // Verify early approach to Stop 3 happens before Stop 1 arrival
  let loopBackEarlyEntry = false;
  let sawStop1Arrival = false;
  for (const p of route0Pings) {
    const distToStop1 = calculateDistanceMeters(p.lat, p.lon, route0.stops[1].lat, route0.stops[1].lon);
    if (distToStop1 <= 50) sawStop1Arrival = true;

    const distToStop3 = calculateDistanceMeters(p.lat, p.lon, stop3.lat, stop3.lon);
    if (!sawStop1Arrival && distToStop3 <= 450) {
      loopBackEarlyEntry = true;
    }
  }
  console.log(`         Approached within 450m of Stop 3 before reaching Stop 1: ${loopBackEarlyEntry ? 'YES (PASS)' : 'NO (FAIL)'}`);

  // Also test Mock SMS Gateway idempotency behavior
  console.log(`\n[Test 5] Mock SMS Gateway Idempotency:`);
  let gatewayPass = false;
  try {
    const { MockSmsGateway } = await import('../../services/mock-gateway/dist/index.js');
    const gateway = new MockSmsGateway(4001);
    const req1 = {
      idempotencyKey: 'alert:trip-01:student-0001',
      runId: 'test-run',
      tripId: 'trip-01',
      stopId: 'trip-01-stop-0',
      studentId: 'student-0001',
      parentId: 'parent-0001',
      phone: '+15550001',
      message: 'Bus is near',
      podId: 'pod-1',
      timestamp: Date.now(),
    };
    const res1 = gateway.handleSend(req1);
    const res2 = gateway.handleSend(req1); // identical repeat

    gatewayPass = res1.status === 'DELIVERED' && res2.status === 'REJECTED_DUPLICATE';
    console.log(`         First send: ${res1.status} (expected DELIVERED)`);
    console.log(`         Repeat send with same key: ${res2.status} (expected REJECTED_DUPLICATE)`);
    console.log(`         Idempotency check: ${gatewayPass ? 'PASS' : 'FAIL'}`);
  } catch (err) {
    console.error('         Gateway test error:', err);
  }

  console.log(`\n=======================================`);
  const allPassed = isIdentical && totalBuses === 50 && totalParents === 2000 &&
                    smsParents === 1000 && appParents === 1000 && closedParents === 50 &&
                    allStandardStopsPass && loopBackEarlyEntry && gatewayPass;
  console.log(`OVERALL CHECKPOINT 1: ${allPassed ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED'}`);
  console.log(`=======================================\n`);
}

runVerification();
