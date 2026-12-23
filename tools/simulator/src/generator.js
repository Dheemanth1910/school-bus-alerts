"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateWorld = generateWorld;
const prng_js_1 = require("./prng.js");
/**
 * Generates deterministic world: 50 buses, 4 stops/bus, 10 parents/stop (2,000 total).
 * 1,000 SMS parents, 1,000 App parents (50 closed app).
 */
function generateWorld(config) {
    const rng = new prng_js_1.SeededRandom(config.seed);
    const busCount = config.busCount ?? 50;
    const stopsPerBus = config.stopsPerBus ?? 4;
    const parentsPerStop = config.parentsPerStop ?? 10;
    const totalParents = busCount * stopsPerBus * parentsPerStop; // 2,000
    // Total SMS: 1,000, Total App: 1,000 (50 closed app)
    const targetSmsCount = totalParents / 2; // 1,000
    const targetAppCount = totalParents / 2; // 1,000
    const targetClosedAppCount = 50;
    // Create pool of channel assignments
    const channelPool = [];
    for (let i = 0; i < targetSmsCount; i++) {
        channelPool.push({ channel: 'SMS', appClosed: false });
    }
    for (let i = 0; i < targetAppCount; i++) {
        channelPool.push({ channel: 'APP', appClosed: i < targetClosedAppCount });
    }
    rng.shuffle(channelPool);
    const routes = [];
    const allParents = [];
    const smsParents = [];
    const appParents = [];
    const closedAppParents = [];
    // Base coordinates (Metropolitan area, e.g. San Francisco ~37.7749, -122.4194)
    // 1 degree latitude ~ 111,000 meters.
    // 1 meter in lat ~ 1 / 111,000 ~ 0.000009 degrees.
    const baseLat = 37.7749;
    const baseLon = -122.4194;
    let globalParentIndex = 0;
    for (let b = 0; b < busCount; b++) {
        const busId = `bus-${String(b + 1).padStart(2, '0')}`;
        const tripId = `trip-${String(b + 1).padStart(2, '0')}`;
        const isLoopBack = b === 0; // Bus 1 / Trip 1 has the loop-back route
        // Each bus has an anchor center
        const busCenterLat = baseLat + (b % 10) * 0.03 + rng.nextFloat(-0.005, 0.005);
        const busCenterLon = baseLon + Math.floor(b / 10) * 0.03 + rng.nextFloat(-0.005, 0.005);
        const stops = [];
        // Place stops at least 2,500m apart so geofences don't inadvertently overlap
        // (except for the deliberate loop-back leg on trip 0)
        for (let s = 0; s < stopsPerBus; s++) {
            const stopId = `${tripId}-stop-${s}`;
            const stopLat = busCenterLat + (s * 0.025);
            const stopLon = busCenterLon + ((s % 2 === 0 ? 0.01 : -0.01));
            const stopParents = [];
            for (let p = 0; p < parentsPerStop; p++) {
                const studentIndex = globalParentIndex + 1;
                const studentId = `student-${String(studentIndex).padStart(4, '0')}`;
                const parentId = `parent-${String(studentIndex).padStart(4, '0')}`;
                const assignment = channelPool[globalParentIndex];
                globalParentIndex++;
                const parent = {
                    parentId,
                    studentId,
                    channel: assignment.channel,
                    phone: `+1555${String(studentIndex).padStart(7, '0')}`,
                    appClosed: assignment.appClosed,
                };
                stopParents.push(parent);
                allParents.push(parent);
                if (parent.channel === 'SMS') {
                    smsParents.push(parent);
                }
                else {
                    appParents.push(parent);
                    if (parent.appClosed) {
                        closedAppParents.push(parent);
                    }
                }
            }
            stops.push({
                stopId,
                stopIndex: s,
                lat: stopLat,
                lon: stopLon,
                parents: stopParents,
            });
        }
        routes.push({
            tripId,
            busId,
            stops,
            isLoopBackRoute: isLoopBack,
        });
    }
    return {
        routes,
        allParents,
        smsParents,
        appParents,
        closedAppParents,
    };
}
//# sourceMappingURL=generator.js.map