"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyDeterministicPings = verifyDeterministicPings;
__exportStar(require("./prng.js"), exports);
__exportStar(require("./generator.js"), exports);
__exportStar(require("./trajectories.js"), exports);
__exportStar(require("./simulator.js"), exports);
const generator_js_1 = require("./generator.js");
const trajectories_js_1 = require("./trajectories.js");
/**
 * Checkpoint 1 Verification Function:
 * Generates pings for a fixed seed twice, and verifies that every single ping, coordinate,
 * sequence number, and timestamp offset is 100% identical.
 */
function verifyDeterministicPings(seed = 42) {
    const world1 = (0, generator_js_1.generateWorld)({ seed });
    const world2 = (0, generator_js_1.generateWorld)({ seed });
    const runId = 'test-run-seed-verify';
    const fixedEpoch = 1700000000000;
    const pingsRun1 = (0, trajectories_js_1.generateRoutePings)(world1.routes[0], { runId }, fixedEpoch);
    const pingsRun2 = (0, trajectories_js_1.generateRoutePings)(world2.routes[0], { runId }, fixedEpoch);
    const json1 = JSON.stringify(pingsRun1);
    const json2 = JSON.stringify(pingsRun2);
    const identical = json1 === json2;
    // Simple string hash
    const hashString = (str) => {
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
//# sourceMappingURL=index.js.map