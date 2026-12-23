"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SeededRandom = void 0;
/**
 * Seeded Pseudo-Random Number Generator (Mulberry32)
 * Produces deterministic 32-bit floats in [0, 1) given a 32-bit integer seed.
 */
class SeededRandom {
    state;
    constructor(seed) {
        if (typeof seed === 'string') {
            let hash = 0;
            for (let i = 0; i < seed.length; i++) {
                hash = (Math.imul(31, hash) + seed.charCodeAt(i)) | 0;
            }
            this.state = hash >>> 0;
        }
        else {
            this.state = seed >>> 0;
        }
        if (this.state === 0) {
            this.state = 1;
        }
    }
    /**
     * Returns a float in [0, 1)
     */
    next() {
        let t = (this.state += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    /**
     * Returns an integer in [min, max]
     */
    nextInt(min, max) {
        return Math.floor(this.next() * (max - min + 1)) + min;
    }
    /**
     * Returns a float in [min, max)
     */
    nextFloat(min, max) {
        return min + this.next() * (max - min);
    }
    /**
     * Shuffle an array deterministically in place
     */
    shuffle(array) {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(this.next() * (i + 1));
            [array[i], array[j]] = [array[j], array[i]];
        }
        return array;
    }
}
exports.SeededRandom = SeededRandom;
//# sourceMappingURL=prng.js.map