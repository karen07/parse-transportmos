export const MODE_SPEEDS = {
    bus: 320,
    tram: 300,
    trolleybus: 280,
    metro: 630,
    mcc: 780,
    mcd: 900,
    train: 850,
};
export const MODE_BOARDING_WAITS = {
    bus: 4,
    tram: 4,
    trolleybus: 4,
    metro: 2.5,
    mcc: 4,
    mcd: 5,
    train: 8,
};
export const BUS_SPEED_M_PER_MIN = MODE_SPEEDS.bus;
export const STOP_DELAY_MIN = 0.35;
export const BOARDING_WAIT_MIN = 4;
export const WALK_PREFERENCE_EXTRA = 0.8;
export const MAX_EVIDENCE_PER_PATH = 4;
export const RAPTOR_ROUNDS = 3;
export const MAX_RAPTOR_ONBOARD_LABELS = 6;
export const MAX_RAPTOR_TRANSFER_LABELS_PER_ROUTE = 4;
export const MAX_RAPTOR_TRANSFER_LABELS_PER_STOP = 24;
export const REACHABILITY_CACHE_LIMIT = 4;

// Shared by the query Worker, local fallback and itinerary summaries.
export function estimatedBoardingWait(route) {
    const interval = route?.interval_minutes;
    if (Number.isInteger(interval) && interval >= 1 && interval <= 180) {
        return interval / 2;
    }
    return MODE_BOARDING_WAITS[route?.mode || route?.route] ?? BOARDING_WAIT_MIN;
}
