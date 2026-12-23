/**
 * Seeded Pseudo-Random Number Generator (Mulberry32)
 * Produces deterministic 32-bit floats in [0, 1) given a 32-bit integer seed.
 */
export declare class SeededRandom {
    private state;
    constructor(seed: number | string);
    /**
     * Returns a float in [0, 1)
     */
    next(): number;
    /**
     * Returns an integer in [min, max]
     */
    nextInt(min: number, max: number): number;
    /**
     * Returns a float in [min, max)
     */
    nextFloat(min: number, max: number): number;
    /**
     * Shuffle an array deterministically in place
     */
    shuffle<T>(array: T[]): T[];
}
//# sourceMappingURL=prng.d.ts.map