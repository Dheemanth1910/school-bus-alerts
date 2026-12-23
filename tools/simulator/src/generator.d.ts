import { RouteConfig, ParentInfo } from '@school-bus/shared';
export interface WorldConfig {
    seed: number | string;
    busCount?: number;
    stopsPerBus?: number;
    parentsPerStop?: number;
}
export interface GeneratedWorld {
    routes: RouteConfig[];
    allParents: ParentInfo[];
    smsParents: ParentInfo[];
    appParents: ParentInfo[];
    closedAppParents: ParentInfo[];
}
/**
 * Generates deterministic world: 50 buses, 4 stops/bus, 10 parents/stop (2,000 total).
 * 1,000 SMS parents, 1,000 App parents (50 closed app).
 */
export declare function generateWorld(config: WorldConfig): GeneratedWorld;
//# sourceMappingURL=generator.d.ts.map