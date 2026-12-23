export * from './prng.js';
export * from './generator.js';
export * from './trajectories.js';
export * from './simulator.js';
/**
 * Checkpoint 1 Verification Function:
 * Generates pings for a fixed seed twice, and verifies that every single ping, coordinate,
 * sequence number, and timestamp offset is 100% identical.
 */
export declare function verifyDeterministicPings(seed?: number): {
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
};
//# sourceMappingURL=index.d.ts.map