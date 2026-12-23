# School Bus "Near" Alert Platform (Legacy vs. Pilot)

A production-grade Forward Deployed Engineer (FDE) demonstration reproducing critical real-world failure modes in a Legacy alert platform and demonstrating a fault-tolerant, horizontally scalable Pilot platform.

Both systems run side-by-side with an interactive React dashboard, live simulation controls, SSE telemetry streaming, and automated verification suites.

---

## 1. System Architecture: Legacy vs. Pilot

```
+---------------------------------------------------------------------------------------------------------+
|                                           INCOMING TELEMETRY                                            |
|                                50 Buses | 4 Stops/Bus | 2,000 Parents                                   |
+---------------------------------------------------------------------------------------------------------+
                                                     |
                         +---------------------------+---------------------------+
                         |                                                       |
                         v                                                       v
        +-----------------------------------+                   +-----------------------------------+
        |          LEGACY PLATFORM          |                   |          PILOT PLATFORM           |
        |   (Flawed In-Memory Prototype)    |                   |   (Distributed State & Queues)    |
        +-----------------------------------+                   +-----------------------------------+
        | - 4 Replicas with In-Memory State |                   | - 4+ Stateless Worker Replicas    |
        | - No distributed lock or cursor   |                   | - Redis Lua Atomic Geofence       |
        | - Peer HTTP relaying disabled     |                   | - Redis Streams (Consumer Groups) |
        | - No SMS idempotency keys         |                   | - Redis Pub/Sub (Cross-Pod App)   |
        | - Dropouts produce 0 alerts       |                   | - App ACK + 3s SMS Fallback       |
        +-----------------------------------+                   +-----------------------------------+
                         |                                                       |
           [Observed Failure Modes]                                   [Empirical Guarantees]
     * 40 SMS per parent (10 jitter x 4 pods)                  * Exactly 1 message per parent
     * Off-pod App parents get 0 alerts                        * 100% delivery under replica kill
     * Ingest pod crash loses remaining trip                   * Recovery in <10s (measured: 9.2s)
     * Loop-back triggers Stop 3 prematurely                   * Sequential route cursor enforced
```

---

## 2. Legacy Flaws & How They Are Reproduced

The Legacy platform (`services/legacy-notifier`) intentionally preserves three architectural flaws responsible for user complaints:

### Flaw 1: 40 SMS Messages Per Parent
- **Root Cause**: Geofencing state is kept in local pod RAM (`new Map()`). Jitter across the 500m boundary causes 10 entry events per stop. Because bus pings are round-robined or load-balanced across 4 replicas, each pod triggers SMS dispatches independently. Furthermore, SMS requests omit an idempotency key.
- **Result**: `10 boundary crossings × 4 pods = 40 SMS messages per parent`.

### Flaw 2: App Misses (Off-Pod Parents Get 0 Alerts)
- **Root Cause**: App parents connect WebSockets to arbitrary pods. When an ingest pod detects a bus arrival, it only searches its own local WebSocket connection pool. An internal peer-to-peer HTTP broadcast endpoint exists in the code but is commented out / disabled.
- **Result**: Parents connected to the ingest pod receive 10 duplicate alerts; parents connected to the other 3 pods receive **0 alerts**. App parents who close the app receive **0 alerts** because there is no ACK-timeout fallback to SMS.

### Flaw 3: Ingest Pod Single Point of Failure
- **Root Cause**: Trip state and route progress live exclusively on the pod handling the bus socket. If that pod crashes or restarts mid-burst, all connection state is lost, no failover occurs, and all subsequent stops on that trip receive **0 alerts**.

### Flaw 4: Premature Loop-Back Triggering
- **Root Cause**: Distance calculations check proximity to all stops simultaneously (`dist <= 500m`) without tracking route progress. When a bus passes within 440m of Stop 3 on its way to Stop 1, Stop 3 parents receive premature notifications.

---

## 3. Pilot Architecture & How Flaws Are Fixed

The Pilot platform (`services/pilot-notifier`) replaces in-memory state with an atomic distributed architecture:

| Component | Technology | Implementation Details |
| :--- | :--- | :--- |
| **Atomic Geofence** | Redis Lua Script (`lua.ts`) | Evaluates proximity atomically. Enforces **500m trigger / 1000m re-arm hysteresis**, seq order (`seq > last_seq`), and route cursor (`stopIndex === cursor`). |
| **Work Dispatch** | Redis Streams | Geofence trigger atomically `XADD`s alert jobs to `stream:alerts`. Pods form consumer group `pilot-dispatchers` (`XREADGROUP`). |
| **Kill Resilience** | `XAUTOCLAIM` | Surviving pods scan for idle jobs with `XAUTOCLAIM stream:alerts pilot-dispatchers <consumer> 6000 0-0 COUNT 50`. Jobs claimed from dead replicas are processed immediately. |
| **Cross-Pod App Delivery** | Redis Pub/Sub | Dispatched jobs publish to channel `channel:parent-alerts`. Every pod receives the event and checks its local parent sockets. |
| **Delivery Reliability** | App ACK + 3s Fallback | If an App parent does not send an `ACK` over WebSocket within 3,000 ms, the system automatically falls back to SMS. |
| **Persistent Deduplication** | MongoDB Unique Index | Compound index on `{ runId: 1, tripId: 1, studentId: 1 }` guarantees database-level uniqueness across distributed workers. |
| **SMS Idempotency** | UUID Key Header | SMS dispatches send `Idempotency-Key: alert:{tripId}:{studentId}`. The mock SMS gateway (`services/mock-gateway`) rejects repeats with HTTP 409. |

---

## 4. Empirical Test Results & Verification

All results are produced from actual end-to-end execution of `tools/simulator/verify-checkpoint5.mjs` using simulated parent sockets and the recorded mock SMS gateway database. See [RESULTS.md](file:///c:/Users/GangumallaDheemanthR/Desktop/FDE/RESULTS.md) for full metrics.

| Test | Pass Mark | Actual Result | Status |
| :--- | :--- | :--- | :---: |
| **1. Full Jitter Run (4 Replicas)** | 2,000 parents with exactly 1 msg (<10s) | Exactly 2,000 parents alerted, 0 dupes, 0 misses (p95: 7,197 ms, max: 7,211 ms) | **PASS** |
| **2. Kill Replica Mid-Burst** | 0 misses, 0 dupes, all under 10s | Exactly 2,000 parents alerted, 0 dupes, 0 misses (p95: 9,202 ms, max: 9,210 ms) | **PASS** |
| **3. 8 Replicas Load Run** | Same result (2,000 parents, 1 msg) | Exactly 2,000 parents alerted, 0 dupes, 0 misses (p95: 7,300 ms, max: 7,308 ms) | **PASS** |
| **4. Loop-Back Route** | No early alert for Stop 3 | Early alert: `false`. Stop 3 alerted strictly upon in-order arrival | **PASS** |
| **5. Stale Ping Burst** | No alerts from pings >60s old | Stale pings ignored. All 2,000 legitimate alerts delivered (0 dupes) | **PASS** |
| **6. Skipped Stop** | Cursor advances on skip | Bus approached to 350m then moved away; cursor auto-advanced to next stop | **PASS** |

### The Replica Kill Margin Measurement
> **Measured Figure**: Under a mid-burst replica kill, maximum alert latency was **9,210 ms** (p95: **9,202 ms**).
> 
> **Breakdown**: 6,000 ms `XAUTOCLAIM` idle window + 3,000 ms parent App ACK wait + ~210 ms network/reclaim execution.
> 
> **Safety Margin**: **790 ms** under the 10,000 ms SLA budget.

---

## 5. Quickstart & One-Command Setup

### Option A: Local Kubernetes via Kind (Recommended)

**Prerequisites**: Docker, Kind, and Kubectl installed.

```bash
# On Linux / macOS
chmod +x scripts/setup-kind.sh
./scripts/setup-kind.sh

# On Windows (PowerShell)
.\scripts\setup-kind.ps1
```

Once ready, open your browser to **http://localhost:3000** to interact with the dashboard.

### Option B: Local Standalone Development (Node.js)

```bash
# 1. Install dependencies and build all packages
npm install
npm run build

# 2. Run automated verification suites
node tools/simulator/verify-checkpoint1.mjs   # Seed determinism & PRNG
node tools/simulator/verify-checkpoint2.mjs   # Legacy flaw reproduction
node tools/simulator/verify-checkpoint3.mjs   # Pilot core verification
node tools/simulator/verify-checkpoint4.mjs   # Control API & dashboard integration
node tools/simulator/verify-checkpoint5.mjs   # Full failure modes & kill margin test

# 3. Start interactive local servers
npm run start:control-api    # Serves React dashboard on http://localhost:3000
```

---

## 6. Interactive Dashboard & Verification Controls

The React dashboard (`apps/dashboard`) provides real-time visibility and control:
- **System Toggle**: Switch between **Legacy** and **Pilot** platforms in one click (locked during an active run).
- **Run Controls**: `Run Simulation`, `Reset`, and `Kill Replica Mid-Burst`.
- **Live KPI Counters**: Delivered Parents, Exactly 1 Message, Duplicates (2+), Misses (0), and p95 Delivery Latency.
- **Pod Distribution**: Real-time chart of alerts processed per pod replica.
- **Parent Search & Timeline**: Inspect raw alert receipts, delivery channel, display deduplication, and SMS fallback timestamps for any parent.
- **Side-by-Side Comparison**: Live comparison table comparing Legacy flaw metrics against Pilot guarantees.

---

## 7. Known Architectural Limits & Production Roadmap

While the Pilot platform completely resolves the in-memory duplicates and misses, three architectural trade-offs remain for enterprise production:

1. **Provider Crash Without Upstream Idempotency**:
   - If the external SMS provider accepts an HTTP request but crashes before returning an HTTP 200 response, the Pilot worker may retry and dispatch a second SMS.
   - *Production Solution*: Require SMS gateways with two-phase commit or guaranteed idempotency deduplication headers (such as Twilio Idempotency or AWS SNS MessageDeduplicationId).

2. **Single Redis Instance SPOF**:
   - The cluster uses a standalone Redis instance with AOF persistence. If the Redis master goes down, geofence evaluations and stream consumer dispatch pause.
   - *Production Solution*: Deploy Redis Sentinel with automated failover or a 3-shard Redis Cluster with replication.

3. **Straight-Line Haversine Geofencing**:
   - Distances are calculated using the Haversine formula on spherical coordinates. In urban environments with winding roads, rivers, or highway loops, straight-line distance can trigger an alert when driving distance is still several kilometers away.
   - *Production Solution*: Integrate an ETA routing engine (such as OSRM or Google Maps Distance Matrix API) that triggers alerts based on travel duration (e.g. `<= 5 minutes away`) rather than geometric radius.
