# Routing and calculation lifetime

## Point and stop queries

`routing/walking.js` owns graph snapping, Dijkstra and path reconstruction.
An arbitrary map coordinate snaps to a drawable street segment, not directly
to a stop attachment. The maximum snap distance is 100 m; above 35 m the
connection is approximate. The off-network distance consumes walking budget.
A snap does not prove obstacle-free passage. The spatial grid caches integer
cell coordinates during construction; long diagonal segments use a conservative
linear cover rather than disappearing. Temporary cell arrays are released after
construction. A point inside a directed edge
must use only reachable endpoints, including the correct fractional length.

For origin access use forward CSR. For a coordinate destination, search from
the destination using the transposed CSR and reversed fractional-edge seeds.
The resulting labels describe stop-to-destination distance, not the opposite.
Forward and reverse walking caches must have different keys. The transposed
CSR is built lazily on the first reverse query; it is not transmitted and
uses additional memory. The origin calculation does not build it.

An explicitly selected stop is a different destination type: the requested
stop index is used for alighting and final walking distance is zero. Its
stable OSM ID is saved as `to_stop` in the shared URL; if no such stop exists
in the current graph, restore the coordinate target instead. Walking-only
alternatives use the selected stop's actual graph attachment. For displayed
boarding, alighting and transfer walks, pass explicit graph node IDs rather
than re-snapping station coordinates.

Follow the terminal rules in [graph-model.md](graph-model.md). Pure walking and
transport reachability must not depend on viewport or theme.

## Transport search

The client uses a bounded RAPTOR-style model of three boarding rounds (zero,
one, two transfers). The user controls active modes, pedestrian time, maximum
transfers and total estimated travel time. Respect stop boarding/alighting
roles and direction continuity. The model uses fixed mode speeds, estimated boarding
waits and stop delays; no timetable is consulted. Labels are bounded, so the
model does not guarantee exhaustive optimal alternatives. Label dominance and
pruning live in `routing/raptor-labels.js`; round traversal and transfer expansion
live in `routing/raptor.js`. `routing/reachability.js` owns the round loop and complete-round cache; the app
provides the selection key, generation check, cooperative yield and UI callbacks.
A freshly boarded state cannot dominate a ridden state at the same position:
only the latter can alight. Within a path, keep distinct Pareto labels in
elapsed time and walking distance; a walking preference score is not a
valid substitute for dominance. Search dominance uses numerical tolerance
only; presentation ordering can still use preference and display tolerances.
The finite per-bucket caps can discard useful labels on highly branching
networks, so exact global optimality remains outside the contract.

The final boarding round (index 2) may cache immutable completed-leg path
keys and bypass empty label/evidence bucket work. Preserve queue order, exact
path keys, dominance, finite caps, evidence and ride-edge callbacks; do not
collapse alternative paths solely because no subsequent boarding is needed.
The first two rounds retain their existing behavior.

Do not merge reachable route intervals across an uncovered edge. Two intervals
may merge when they overlap or share an endpoint. The route list and drawn
segments must represent reached legs, not all stops of a named route.

## Caches and cancellation

The search key includes origin (6 decimals), sorted modes, walking limit and
travel time (1 decimal or inf). Transfer count is not part of the key. Complete
RAPTOR rounds are reusable; next-round transfer sources are computed lazily.
Publish completed rounds atomically; cancelled work must not mutate cache state.
The LRU limits are 4 reachability searches, 16 itinerary entries, 12 walking
point contexts. Target identity distinguishes explicit stop and coordinate.
The generation token prevents obsolete work painting or committing results.

Maintain responsive execution by yielding between bounded batches. Do not
insert decorative sleeps in real routing. A complete calculation should not
wait for invisible layers. The browser profile reports CPU intervals and wall
time separately. The profile is diagnostic, not a complete browser CPU trace.

## Known gaps

The Python distance matcher owns the projection anchors used for trusted ride
geometry; the client reconstructs those anchors from the deferred resource.
Rejected distances use explicit stop-chain display fallback. Graph contraction and a routing worker are optional, not planned without
measured need.

## Numeric policy and continuation

Observed constants: `web/routes.js` (application initialization),
`web/routing/metrics.js#createTravelMetrics`, `#MODE_DISTANCE_FACTORS`.

| Mode | Speed (m/min) | Boarding wait (min) | Fallback chord multiplier |
| --- | ---: | ---: | ---: |
| bus | 320 | 4 | 1.25 |
| tram | 300 | 4 | 1.18 |
| trolleybus | 280 | 4 | 1.25 |
| metro | 630 | 2.5 | 1.10 |
| mcc | 780 | 4 | 1.08 |
| mcd | 900 | 5 | 1.08 |
| train | 850 | 8 | 1.08 |

Ride time = distance/speed + 0.35 min per traversed stop edge + terminal
minutes. A boarding adds its estimated wait; walking uses configured m/min.
Presentation generalized time adds 0.8 times walking minutes to elapsed time.
Search caps: 6 onboard labels per key, 4 transfer labels per last-route bucket,
24 per transfer stop, 4 evidence per path; display at most 8 alternatives.
These are observed policy, not proof of globally optimal routing.

`continuations.js#createContinuationPolicy`: strict returns an empty map,
including for self-loops. Estimated policy applies only to surface modes and
excludes directions marked `no_inferred_continuation`. A self-loop with explicit
roundtrip=yes or same endpoint and terminals within 180 m adds zero dwell.
Otherwise require distinct relation IDs, >=4 stops per direction, reciprocal
endpoints within 180 m, three shared distinct interior corridor locations
within 130 m (distinct locations separated by >130 m), and a unique mutual
partner; inferred turnaround adds 3 min. Cache policy by route object.
This is not evidence of same-vehicle service. Change Python pairing metadata
and this consumer together; exercise `tests/model.mjs` and the independent
`tests/test_differential.py` suite (the latter does not model continuations).

Profile `raptorPruned` counts labels discarded by finite caps (not dominance)
during the current calculation. Cached round replay does not count as new
pruning. Nonzero counts show approximation, not proof of an incorrect result.

## Coverage engine boundary

Required: `routing/coverage.js` accepts the existing directed CSR, terminal set,
origin snap and remaining walking budgets. It publishes one immutable completed
tier at a time (arrays remain valid until a new generation reclaims the pool).
Origin tier 3 starts first, RAPTOR closes tiers 0..2 in round order. A single
promise chain serializes the heap traversals; no separate pending/scheduled
state machine. The current generation is checked before touching reused buffers.
No Canvas, DOM or profiler dependency. Preserve exact budgets, terminal seed
handling, partial origin edge, geographic origin bounds and atomic tier readiness.
Test direct imports, old/new equivalence, cancellation and buffer reuse.

`routing/reachability.js` shares the round generator between `sync` (trip
queries) and `run` (progressive reachability). Only the async driver warms the
walking cache and replays evidence to the UI; both drivers use identical round
commit and transfer expansion rules. The app supplies profiling hooks; the
controller does not access DOM. `tests/raptor-driver.mjs` checks complete
evidence against the original direct round loop for all differential cases.

## Linear walking chains

A walking query may relax a nonterminal, non-stop degree-two vertex directly
instead of queueing it when exactly one outgoing arc returns to the preceding
vertex and the other advances along the chain. Preserve every original vertex
label and predecessor, the original arc weights, and all bounds. Branches,
terminals and stop attachments remain heap events. This heap shortcut preserves original vertex labels. Compact topology also
removes explicit CSR rows for eligible symmetric degree-two chain interiors;
chain records reconstruct the original directed arcs and weights. Stop and
terminal nodes, cycles and unsupported directional chains remain explicit.
Coverage still labels original vertices. This is runtime topology compression,
not a smaller serialized graph or a contracted-hierarchy search.

## Persistent engine Worker

The data Worker can stay alive after loading. Interactive origin/reverse walking
queries, transit rounds, and walking coverage tiers run there. It returns
completed round evidence and batched progressive events; direction references
are resolved to the presentation's own objects before drawing. Completed
coverage buffers transfer ownership to the presentation. Generation changes
cancel older work and stale messages cannot paint. A synchronous local router
is a fallback for failed Worker setup or explicit diagnostic use; its CSR is
allocated only on demand. The renderer retains original geometry, not a
second routing CSR during the normal interactive path.

Completed evidence crosses the Worker boundary in bounded batches of path
buckets. The client reconstructs direction references incrementally; only the
final message commits the complete context. Cancelled generations discard all
partial evidence. Progressive event order and routing semantics are unchanged.

## Route interval estimates

An unconditional OSM route relation interval may refine the boarding wait.
Accept plain integer minutes or HH:MM (hours and minutes), from 1 to 180
minutes inclusive. Ignore conditional or ambiguous intervals. A route key
uses half the interval only when all its retained directions have the same
valid interval. Otherwise retain the mode default. This is a uniform-arrival
expectation, not a timetable; it does not change walking costs or ride speeds.
The Worker and main-thread fallback share one waiting-time function. Existing
resources without this optional metadata keep their previous behavior.
