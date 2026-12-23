import { BusPing, RouteConfig } from '@school-bus/shared';
export interface TrajectoryOptions {
    runId: string;
    pingIntervalMs?: number;
    includeStalePingBurst?: boolean;
    skipStopIndex?: number;
}
/**
 * Calculates a coordinate at exact distance (meters) along North heading from a reference point.
 */
export declare function coordinateAtDistanceMeters(refLat: number, refLon: number, distanceMeters: number, headingDegrees?: number): {
    lat: number;
    lon: number;
};
/**
 * Generates the scripted pings for a route:
 * - Approaches from >500m (e.g. 700m, 600m, 505m)
 * - Alternates around 500m (505m <-> 495m) exactly 10 times entering the zone
 * - Drives to the stop (<= 50m)
 * - Leaves beyond 1000m (e.g. 1100m)
 * - If loop-back route, passes within 450m of later stop (Stop 3) before looping to Stop 1
 */
export declare function generateRoutePings(route: RouteConfig, options: TrajectoryOptions, startEpochMs?: number): BusPing[];
/**
 * Validates that a trajectory enters the <= 500m geofence for a stop exactly the expected number of times.
 */
export declare function countGeofenceEntries(pings: BusPing[], stopLat: number, stopLon: number, thresholdMeters?: number): number;
//# sourceMappingURL=trajectories.d.ts.map