export * from './prng.js';
export * from './generator.js';
export * from './trajectories.js';
export * from './simulator.js';

import { generateWorld } from './generator.js';
import { generateRoutePings } from './trajectories.js';

/**
 * Checkpoint 1 Verification Function:
 * Generates pings for a fixed seed twice, and verifies that every single ping, coordinate,
 * sequence number, and timestamp offset is 100% identical.
 */
export function verifyDeterministicPings(seed = 42): {
  identical: boolean;
  totalBuses: number;
  totalParents: number;
  smsParents: number;
  appParents: number;
  closedAppParents: number;
  totalPingsBus0: number;
  firstPingRun1: unknown;
  firstPingRun2: unknown;
  hashRun1: string;
  hashRun2: string;
} {
  const world1 = generateWorld({ seed });
  const world2 = generateWorld({ seed });

  const runId = 'test-run-seed-verify';
  const fixedEpoch = 1700000000000;

  const pingsRun1 = generateRoutePings(world1.routes[0], { runId }, fixedEpoch);
  const pingsRun2 = generateRoutePings(world2.routes[0], { runId }, fixedEpoch);

  const json1 = JSON.stringify(pingsRun1);
  const json2 = JSON.stringify(pingsRun2);

  const identical = json1 === json2;

  // Simple string hash
  const hashString = (str: string) => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (Math.imul(31, hash) + str.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(16);
  };

  return {
    identical,
    totalBuses: world1.routes.length,
    totalParents: world1.allParents.length,
    smsParents: world1.smsParents.length,
    appParents: world1.appParents.length,
    closedAppParents: world1.closedAppParents.length,
    totalPingsBus0: pingsRun1.length,
    firstPingRun1: pingsRun1[0],
    firstPingRun2: pingsRun2[0],
    hashRun1: hashString(json1),
    hashRun2: hashString(json2),
  };
}

if (process.env.RUN_STANDALONE === 'true' || require.main === module) {
  const res = verifyDeterministicPings(42);
  console.log('[Checkpoint 1] Seed Determinism Verification:');
  console.log(JSON.stringify(res, null, 2));
}
