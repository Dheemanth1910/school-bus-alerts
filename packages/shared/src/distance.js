"use strict";
/**
 * packages/shared/src/distance.ts
 * Great-circle distance using Haversine formula in meters.
 * NOTE: Per specification, packages/shared contains message types and distance function only.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.calculateDistanceMeters = calculateDistanceMeters;
const EARTH_RADIUS_METERS = 6371000;
function toRadians(degrees) {
    return (degrees * Math.PI) / 180;
}
/**
 * Calculates straight-line surface distance in meters between two lat/lon coordinates.
 */
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);
    const radLat1 = toRadians(lat1);
    const radLat2 = toRadians(lat2);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(radLat1) * Math.cos(radLat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return EARTH_RADIUS_METERS * c;
}
// To Do : Can convert to Vincenty's or Karney's method if you need more precision
//# sourceMappingURL=distance.js.map