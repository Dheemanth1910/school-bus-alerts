"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.coordinateAtDistanceMeters = coordinateAtDistanceMeters;
exports.generateRoutePings = generateRoutePings;
exports.countGeofenceEntries = countGeofenceEntries;
const shared_1 = require("@school-bus/shared");
/**
 * Calculates a coordinate at exact distance (meters) along North heading from a reference point.
 */
function coordinateAtDistanceMeters(refLat, refLon, distanceMeters, headingDegrees = 0) {
    // Earth radius ~ 6,371,000 m
    const R = 6371000;
    const radHeading = (headingDegrees * Math.PI) / 180;
    const dByR = distanceMeters / R;
    const refLatRad = (refLat * Math.PI) / 180;
    const refLonRad = (refLon * Math.PI) / 180;
    const latRad = Math.asin(Math.sin(refLatRad) * Math.cos(dByR) +
        Math.cos(refLatRad) * Math.sin(dByR) * Math.cos(radHeading));
    const lonRad = refLonRad +
        Math.atan2(Math.sin(radHeading) * Math.sin(dByR) * Math.cos(refLatRad), Math.cos(dByR) - Math.sin(refLatRad) * Math.sin(latRad));
    return {
        lat: (latRad * 180) / Math.PI,
        lon: (lonRad * 180) / Math.PI,
    };
}
/**
 * Generates the scripted pings for a route:
 * - Approaches from >500m (e.g. 700m, 600m, 505m)
 * - Alternates around 500m (505m <-> 495m) exactly 10 times entering the zone
 * - Drives to the stop (<= 50m)
 * - Leaves beyond 1000m (e.g. 1100m)
 * - If loop-back route, passes within 450m of later stop (Stop 3) before looping to Stop 1
 */
function generateRoutePings(route, options, startEpochMs = Date.now()) {
    const pings = [];
    const interval = options.pingIntervalMs ?? 500;
    let currentTime = startEpochMs;
    let seq = 1;
    const pushPing = (lat, lon, customTime) => {
        pings.push({
            runId: options.runId,
            tripId: route.tripId,
            busId: route.busId,
            seq: seq++,
            timestamp: customTime ?? currentTime,
            lat,
            lon,
        });
        currentTime += interval;
    };
    // If stale ping burst is requested at start of run
    if (options.includeStalePingBurst && route.busId === 'bus-01') {
        const staleTime = currentTime - 90000; // 90 seconds old (> 60s stale threshold)
        const firstStop = route.stops[0];
        const staleCoord = coordinateAtDistanceMeters(firstStop.lat, firstStop.lon, 480);
        for (let i = 0; i < 3; i++) {
            pushPing(staleCoord.lat, staleCoord.lon, staleTime + i * 500);
        }
    }
    for (let sIdx = 0; sIdx < route.stops.length; sIdx++) {
        const stop = route.stops[sIdx];
        const isSkipped = options.skipStopIndex === sIdx;
        // Loop-back scenario on trip 1: before reaching stop 1, pass within 450m of stop 3!
        if (route.isLoopBackRoute && sIdx === 1 && route.stops.length >= 4) {
            const stop3 = route.stops[3];
            // Approach to 440m of Stop 3
            const nearStop3Coord = coordinateAtDistanceMeters(stop3.lat, stop3.lon, 440, 90);
            pushPing(nearStop3Coord.lat, nearStop3Coord.lon);
            // Move away from Stop 3 back towards Stop 1
            const awayStop3Coord = coordinateAtDistanceMeters(stop3.lat, stop3.lon, 1200, 90);
            pushPing(awayStop3Coord.lat, awayStop3Coord.lon);
        }
        // 1. Approach from outside (>500m)
        const initialFar = coordinateAtDistanceMeters(stop.lat, stop.lon, 800, 0);
        pushPing(initialFar.lat, initialFar.lon);
        const approach505 = coordinateAtDistanceMeters(stop.lat, stop.lon, 505, 0);
        pushPing(approach505.lat, approach505.lon);
        // 2. Scripted Jitter: alternate between 495m (inside <= 500m) and 505m (outside)
        // Exactly 10 entries into the <= 500m zone
        for (let entry = 1; entry <= 10; entry++) {
            // Enter zone: 495m
            const insideCoord = coordinateAtDistanceMeters(stop.lat, stop.lon, 495, 0);
            pushPing(insideCoord.lat, insideCoord.lon);
            // If not the last entry, exit zone: 505m
            if (entry < 10) {
                const outsideCoord = coordinateAtDistanceMeters(stop.lat, stop.lon, 505, 0);
                pushPing(outsideCoord.lat, outsideCoord.lon);
            }
        }
        // 3. Drive to stop or skip
        if (isSkipped) {
            // For skipped stop test: bus triggered at 495m, closest approach was 350m,
            // then moves 200m farther than closest approach (350 + 200 = 550m) without reaching <= 50m
            const closestApproach = coordinateAtDistanceMeters(stop.lat, stop.lon, 350, 0);
            pushPing(closestApproach.lat, closestApproach.lon);
            const skipMoveAway = coordinateAtDistanceMeters(stop.lat, stop.lon, 580, 0);
            pushPing(skipMoveAway.lat, skipMoveAway.lon);
        }
        else {
            // Normal arrival: within 50m of stop (advance cursor)
            const stopArrival = coordinateAtDistanceMeters(stop.lat, stop.lon, 15, 0);
            pushPing(stopArrival.lat, stopArrival.lon);
        }
        // 4. Leave beyond 1,000 m (re-arms geofence in Pilot)
        const departureFar = coordinateAtDistanceMeters(stop.lat, stop.lon, 1150, 0);
        pushPing(departureFar.lat, departureFar.lon);
    }
    return pings;
}
/**
 * Validates that a trajectory enters the <= 500m geofence for a stop exactly the expected number of times.
 */
function countGeofenceEntries(pings, stopLat, stopLon, thresholdMeters = 500) {
    let entries = 0;
    let wasInside = false;
    for (const p of pings) {
        const dist = (0, shared_1.calculateDistanceMeters)(p.lat, p.lon, stopLat, stopLon);
        const isInside = dist <= thresholdMeters;
        if (isInside && !wasInside) {
            entries++;
        }
        wasInside = isInside;
    }
    return entries;
}
//# sourceMappingURL=trajectories.js.map