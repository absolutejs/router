/**
 * @absolutejs/router — multi-tenant connection routing primitive for Bun PaaS
 * gateways.
 *
 * Sits between an incoming request / WS upgrade and N backend processes (each
 * one a `@absolutejs/runtime` instance hosting a `@absolutejs/sync` engine
 * for a subset of tenants). Decides which shard owns the tenant, whether the
 * tenant is over its rate limit (tenant-wide + per-route), whether the tenant
 * is over its connection cap, whether the caller-supplied allow hook approves,
 * and whether the chosen shard is healthy and not draining.
 *
 * v0.1.0 is bun/elysia-agnostic — pure logic, no `Bun.serve` or proxy code.
 * The caller wires the routing decision into whichever HTTP/WS layer they
 * have. An Elysia adapter ships in a later 0.0.x as a subpath.
 */

import {
	ABS_ATTRS,
	tracerOrNoop,
	type TracerProvider
} from '@absolutejs/telemetry';

// 0.4.0: region directory (gap 5.1) + custom-domain map (gap 5.6) ship as
// sibling primitives alongside createRouter.
export * from './region';
export * from './domain';

export type Shard = {
	id: string;
	/**
	 * Connection target for the chosen backend. Format is opaque to the router
	 * — `ws://host:port`, `https://host`, a unix socket path, whatever the
	 * caller's proxy layer understands.
	 */
	url: string;
	/**
	 * Optional tenant allowlist for dedicated runtimes. When present, this
	 * shard is eligible only for the listed tenant ids. Omit for shared shard
	 * hosts that can serve any tenant.
	 */
	tenants?: readonly string[];
	/**
	 * Relative weight for hash strategies that support it (rendezvous). Jump
	 * hash ignores weights — every shard is treated as weight 1. Default 1.
	 */
	weight?: number;
	/**
	 * Region this shard serves (matches a `Region.id` in the paired
	 * `createRegionDirectory`). When `route()` is called with a `region`,
	 * only shards in that region — plus region-less shards, for
	 * back-compat — are candidates. Omit for a single-region deployment.
	 * Added in 0.4.0.
	 */
	region?: string;
};

/**
 * Pure hash-strategy function. Given the routing key + the list of currently
 * eligible shards (healthy AND not draining), return the index in `shards` of
 * the chosen shard. The router never calls a strategy with an empty `shards`
 * array — that case is handled upstream as `no-shards`.
 */
export type HashStrategyFn = (
	key: string,
	shards: ReadonlyArray<Shard>
) => number;

export type HashStrategy = 'jump' | 'rendezvous' | HashStrategyFn;

/**
 * How `route()` picks among the eligible shards. Added in 0.6.0.
 *
 * - `'sticky'` (default, and the only 0.5.x behaviour) — consistent hash of
 *   the routing key through `hashStrategy`. The same key always lands on the
 *   same shard while the eligible set is unchanged. This is what you want
 *   when a shard OWNS the key's state (a sync engine, an in-memory room) and
 *   when you want session affinity: pass a per-client `channelId` so each
 *   client sticks to one shard while different clients spread out.
 * - `'round-robin'` — successive calls for the same key cycle through the
 *   eligible shards. The counter is per routing key, so tenants rotate
 *   independently. Use when every shard is an interchangeable REPLICA of the
 *   same stateless app.
 * - `'least-connections'` — picks the eligible shard with the fewest active
 *   connections, as counted by shard-tagged `acquire()` calls. Ties break
 *   round-robin so equal-load shards still spread. Use when request cost is
 *   uneven and a slow request shouldn't keep attracting new ones.
 *
 * `'round-robin'` and `'least-connections'` deliberately ignore
 * `hashStrategy` — they are not consistent hashes and make no stability
 * promise across calls.
 */
export type BalanceStrategy = 'sticky' | 'round-robin' | 'least-connections';

/**
 * Per-tenant token-bucket rate limit. `tokens` is the bucket capacity AND the
 * starting balance; `refillPerSecond` is added continuously up to capacity.
 * Defaults: `Infinity` tokens / `0` refill = no limit.
 */
export type RateLimit = {
	tokens: number;
	refillPerSecond: number;
};

/**
 * Optional caller-supplied gate. Called per-route with the tenant id; returning
 * `false` causes the route to return `decision: 'denied'`. The intended
 * use is `meter.allow` from `@absolutejs/metering` — pass it directly to refuse
 * routes for over-quota tenants without wiring the integration manually.
 */
export type AllowHook = (tenantId: string) => boolean;

/**
 * Optional caller-supplied load metric. Called per `route()` with a shard id;
 * returning a value > 1 makes the rendezvous strategy bias AWAY from this shard
 * (effective weight = `shard.weight / load`). Used to avoid hot-spotting when
 * a stickiness-locked shard is overloaded — the router can't move existing
 * tenants, but it can avoid sending NEW tenants there.
 *
 * Jump-hash ignores this — it has no per-call weight bias by design.
 */
export type ShardLoadFn = (shardId: string) => number;

export type RouterOptions = {
	/** Maximum resident tenant buckets. Default 10000. */ maxTenants?: number;
	/** Initial shard set. Can be empty (every `route()` returns `no-shards`). */
	shards: Shard[];
	/** Hash strategy. Default `'jump'`. Only consulted for `'sticky'` balancing. */
	hashStrategy?: HashStrategy;
	/**
	 * Default shard-selection strategy for every `route()` call that does not
	 * override it. Default `'sticky'` — the 0.5.x behaviour. See
	 * {@link BalanceStrategy}. Added in 0.6.0.
	 */
	balance?: BalanceStrategy;
	/**
	 * Max concurrent connections per tenant (counted via `acquire()` /
	 * `release()`). Default `Infinity` (no cap). When reached, `route()`
	 * returns `'capped'`. A function gives each tenant its own cap (a
	 * dev-mode site that loads dozens of modules at once next to an app that
	 * should never hold more than a few), read on every `route()`.
	 */
	perTenantConnectionCap?: number | ((tenantId: string) => number);
	/**
	 * Per-tenant token bucket. Default `{ tokens: Infinity, refillPerSecond: 0 }`
	 * (no limit). When the tenant's bucket is empty, `route()` returns
	 * `'rate-limited'`. One `route()` call costs one token.
	 */
	perTenantRateLimit?: RateLimit;
	/**
	 * Per-route token buckets layered on top of the tenant-wide bucket.
	 * Keyed by route name; supplied by the caller via
	 * `route({ route: 'someRoute' })`. The tenant bucket AND the route bucket
	 * must both have a token available. When the route bucket is empty,
	 * `route()` returns `'rate-limited'` with `routeId` set.
	 */
	perRouteRateLimits?: Record<string, RateLimit>;
	/** Optional load hook biasing the rendezvous strategy. */
	load?: ShardLoadFn;
	/** Optional caller-supplied allow gate. */
	allow?: AllowHook;
	/** Override `Date.now` for tests. */
	clock?: () => number;
	/**
	 * Optional OpenTelemetry tracer provider. When set, `route()` and
	 * `acquire()` are wrapped in `router.route` / `router.acquire`
	 * spans with `abs.tenant`, `abs.route.decision`, and (on allow)
	 * `abs.route.shard` attributes. When omitted, all tracing is a
	 * zero-allocation noop. Added in 0.3.0.
	 *
	 * Structural type via `@absolutejs/telemetry`; no peer-dep on
	 * `@opentelemetry/api`.
	 */
	tracerProvider?: TracerProvider;
};

export type RouteDecision =
	| 'allow'
	| 'rate-limited'
	| 'capped'
	| 'no-shards'
	| 'no-tenant-shards'
	| 'no-region-shards'
	| 'denied';

/**
 * Returned by {@link Router.metrics}. Combines point-in-time state with
 * cumulative counters since `createRouter()`. Survives `dispose()` so
 * post-shutdown introspection still reads totals. Added in 0.2.0.
 *
 * - `routes` — total `route()` calls (any decision).
 * - `acquires` — total `acquire()` calls.
 * - `rejectsByDecision` — counts per non-allow `RouteDecision`. The
 *   operator's "where am I shedding load?" answer.
 * - `shardLoadDistribution` — cumulative routes assigned per shard
 *   since `createRouter()`. With `markHealthy`/`drainShard` this is
 *   the "is rebalancing actually rebalancing?" signal.
 * - `shardActiveConnections` — point-in-time active connections per
 *   shard, from shard-tagged `acquire()` calls. Shards acquired
 *   without a shard id are not counted. The direct "is my balancing
 *   actually balancing?" signal. Added in 0.6.0.
 * - `lastRouteMs` — wall-clock of the most recent `route()` call (a
 *   climb means the hot path is getting slower — usually a sign that
 *   `load:` is doing too much work, or the shard count exploded).
 */
export type RouterMetrics = {
	routes: number;
	acquires: number;
	rejectsByDecision: Record<Exclude<RouteDecision, 'allow'>, number>;
	shardLoadDistribution: Record<string, number>;
	shardActiveConnections: Record<string, number>;
	lastRouteMs: number;
};

export type RouteRequest = {
	tenantId: string;
	/**
	 * Optional sub-key within a tenant for shardable channels. When set, the
	 * hash key is `${tenantId}:${channelId}`. Use this when a single tenant is
	 * too hot for one engine and its work can be partitioned (e.g. per-doc,
	 * per-room) across multiple engines. Different channels of the same
	 * tenant may land on different shards.
	 */
	channelId?: string;
	/**
	 * Optional per-route rate-limit key. Looked up in `perRouteRateLimits`.
	 * Unknown routes pass without per-route gating (only the tenant-wide
	 * bucket applies).
	 */
	route?: string;
	/**
	 * Optional region filter. When set, only shards whose `region` matches
	 * — plus region-less shards, for back-compat — are candidates. When
	 * the region has eligible shards registered but none are candidates,
	 * `route()` returns `'no-region-shards'` (distinguishable from the
	 * cluster-wide `'no-shards'`). The intended source is the paired
	 * directory: `route({ tenantId, region: directory.regionFor(tenantId) })`.
	 * Added in 0.4.0.
	 */
	region?: string;
	/**
	 * Per-call override of the router's default {@link BalanceStrategy}. Lets
	 * one router serve sticky sync tenants and round-robin stateless replicas
	 * side by side. Added in 0.6.0.
	 */
	balance?: BalanceStrategy;
	/**
	 * Shards this request must not be routed to, such as one that just failed
	 * to answer it. When every eligible shard is excluded, `route()` returns
	 * `'no-shards'`. Added in 0.8.0.
	 */
	excludeShards?: readonly string[];
};

export type RouteResult = {
	decision: RouteDecision;
	/** The chosen shard. `null` when `decision !== 'allow'`. */
	shard: Shard | null;
	/**
	 * Set on a `'rate-limited'` result to tell the caller which bucket emptied:
	 * `'tenant'` for the tenant-wide bucket, the route id for a per-route bucket.
	 */
	emptiedBucket?: 'tenant' | string;
};

export type AcquireHandle = {
	/** Number of active connections for this tenant after acquire (>=1). */
	active: number;
	/** Releases one connection for this tenant. Idempotent — safe to call once. */
	release: () => void;
};

export type RouterSnapshot = {
	version: 1;
	at: number;
	shards: Array<
		Shard & { healthy: boolean; draining: boolean; active: number }
	>;
	tenants: Array<{
		tenant: string;
		active: number;
		tokens: number;
		lastRefillAt: number;
	}>;
	routeBuckets: Array<{
		tenant: string;
		route: string;
		tokens: number;
		lastRefillAt: number;
	}>;
};

export type Admission =
	| { decision: 'allow'; shard: Shard; handle: AcquireHandle }
	| {
			decision: Exclude<RouteDecision, 'allow'>;
			shard: null;
			emptiedBucket?: string;
	  };
export type Router = {
	admit: (request: RouteRequest) => Admission;
	route: (request: RouteRequest) => RouteResult;
	/**
	 * Count one active connection against the tenant's cap. Pass the id of the
	 * shard the connection was routed to (0.6.0) so the router can maintain
	 * per-shard active counts — `'least-connections'` balancing and
	 * `metrics().shardActiveConnections` both read from them. Omitting it
	 * keeps the 0.5.x behaviour: the tenant cap is enforced, but the
	 * connection is invisible to per-shard accounting.
	 */
	acquire: (tenantId: string, shardId?: string) => AcquireHandle;
	markHealthy: (shardId: string) => void;
	markUnhealthy: (shardId: string) => void;
	/**
	 * Begin draining a shard — exclude it from new routing decisions while
	 * leaving existing acquires alone. Semantically distinct from
	 * `markUnhealthy` (an operator-intentional state, not a failure).
	 * `markHealthy` cancels both states. Use this before a planned shard
	 * shutdown — tenants on the shard rehash to healthy non-draining shards
	 * on their next route, but in-flight requests are NOT torn down.
	 */
	drainShard: (shardId: string) => void;
	isHealthy: (shardId: string) => boolean;
	isDraining: (shardId: string) => boolean;
	addShard: (shard: Shard) => void;
	removeShard: (shardId: string) => void;
	shards: () => Shard[];
	snapshot: () => RouterSnapshot;
	restore: (
		snapshot: RouterSnapshot,
		options?: { resetConnections?: boolean }
	) => void;
	/**
	 * Operator-shaped point-in-time + cumulative metrics since
	 * `createRouter()`. Use for tier dashboards and "where am I
	 * shedding load" alerts. Distinct from `snapshot()`, which is the
	 * persistence shape (preserves tenant + bucket state across a
	 * shard reboot). Added in 0.2.0.
	 */
	metrics: () => RouterMetrics;
	dispose: () => void;
};

// -----------------------------------------------------------------------------
// Hash strategies
// -----------------------------------------------------------------------------

/**
 * FNV-1a 32-bit. Cheap, no deps, good enough as a seed for the consistent
 * hash strategies below. Not cryptographic — do NOT use as a security hash.
 */
const fnv1a32 = (input: string): number => {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
};

/**
 * Jump-consistent-hash, Lamping & Veach 2014. Maps a 64-bit key to a bucket
 * in `[0, numBuckets)`. Properties: O(log n), no memory, exactly 1/N keys
 * move when buckets are added at the tail.
 */
const jumpHash = (key: string, numBuckets: number): number => {
	if (numBuckets <= 0) return -1;
	let k = BigInt(fnv1a32(key)) | (BigInt(fnv1a32(key + '#hi')) << 32n);
	let b = -1n;
	let j = 0n;
	while (j < BigInt(numBuckets)) {
		b = j;
		k = (k * 2862933555777941757n + 1n) & 0xffffffffffffffffn;
		const shifted = (k >> 33n) + 1n;
		j = ((b + 1n) * (1n << 31n)) / shifted;
	}
	return Number(b);
};

const jumpStrategy: HashStrategyFn = (key, shards) =>
	jumpHash(key, shards.length);

const makeRendezvousStrategy =
	(load?: ShardLoadFn): HashStrategyFn =>
	(key, shards) => {
		let bestIndex = 0;
		let bestScore = -Infinity;
		for (let i = 0; i < shards.length; i++) {
			const shard = shards[i]!;
			const baseWeight = shard.weight ?? 1;
			if (baseWeight <= 0) continue;
			const value = load ? load(shard.id) : 1;
			if (!Number.isFinite(value) || value < 0)
				throw Error('Invalid shard load');
			const loadValue = Math.max(value, 0.0001);
			const effectiveWeight = baseWeight / loadValue;
			const seed = fnv1a32(`${key}|${shard.id}`);
			const u = (seed + 1) / 0x1_0000_0000;
			const score = effectiveWeight * -Math.log(u);
			if (score > bestScore) {
				bestScore = score;
				bestIndex = i;
			}
		}
		return bestIndex;
	};

const resolveStrategy = (
	strategy: HashStrategy,
	load?: ShardLoadFn
): HashStrategyFn => {
	if (strategy === 'jump') return jumpStrategy;
	if (strategy === 'rendezvous') return makeRendezvousStrategy(load);
	return strategy;
};

// -----------------------------------------------------------------------------
// Router
// -----------------------------------------------------------------------------

type Bucket = {
	tokens: number;
	lastRefillAt: number;
};

type TenantState = {
	routes: Map<string, Bucket>;
	active: number;
	bucket: Bucket;
};

export const createRouter = (options: RouterOptions): Router => {
	const readClock = options.clock ?? Date.now;
	const clock = () => {
		const t = readClock();
		if (!Number.isFinite(t) || t < 0) throw Error('Invalid router time');
		return t;
	};
	const maxTenants = options.maxTenants ?? 10000;
	if (!Number.isSafeInteger(maxTenants) || maxTenants < 1)
		throw Error('Invalid tenant budget');
	const valid = (v: string) => typeof v === 'string' && v.trim().length > 0;
	const copy = (shard: Shard): Shard => {
		if (
			!valid(shard.id) ||
			!valid(shard.url) ||
			(shard.weight !== undefined &&
				(!Number.isFinite(shard.weight) || shard.weight <= 0)) ||
			(shard.tenants !== undefined &&
				(!Array.isArray(shard.tenants) || !shard.tenants.every(valid)))
		)
			throw Error('Invalid shard');
		return Object.freeze({
			...shard,
			...(shard.tenants
				? { tenants: Object.freeze([...shard.tenants]) }
				: {})
		});
	};
	const cap = (n: number) => {
		if (n !== Infinity && (!Number.isSafeInteger(n) || n < 0))
			throw Error('Invalid connection cap');
		return n;
	};
	const bucket = (r: RateLimit) => {
		if (!Number.isFinite(r.refillPerSecond) || r.refillPerSecond < 0)
			throw Error('Invalid refill');
		return { tokens: cap(r.tokens), refillPerSecond: r.refillPerSecond };
	};
	let busy = false;
	const exclusive = <T>(f: () => T) => {
		if (busy) throw Error('Reentrant router mutation');
		busy = true;
		try {
			return f();
		} finally {
			busy = false;
		}
	};
	const writable = () => {
		if (busy || disposed) throw Error('Router unavailable');
	};

	const strategy = resolveStrategy(
		options.hashStrategy ?? 'jump',
		options.load
	);
	const defaultBalance: BalanceStrategy = options.balance ?? 'sticky';
	if (
		!['sticky', 'round-robin', 'least-connections'].includes(
			defaultBalance
		) ||
		typeof strategy !== 'function'
	)
		throw Error('Invalid balancing strategy');
	const configuredCap = options.perTenantConnectionCap ?? Infinity;
	if (typeof configuredCap !== 'function') cap(configuredCap);
	const capFor = (tenantId: string) =>
		cap(
			typeof configuredCap === 'function'
				? configuredCap(tenantId)
				: configuredCap
		);
	const rate = bucket(
		options.perTenantRateLimit ?? { tokens: Infinity, refillPerSecond: 0 }
	);
	const perRouteRateLimits = new Map(
		Object.entries(options.perRouteRateLimits ?? {}).map(([k, v]) => [
			k,
			bucket(v)
		])
	);
	const allowHook = options.allow;

	const shardList = options.shards.map(copy);
	if (new Set(shardList.map((s) => s.id)).size !== shardList.length)
		throw Error('Duplicate shard');
	const healthy = new Map<string, boolean>();
	const draining = new Set<string>();
	for (const shard of shardList) healthy.set(shard.id, true);

	const tenants = new Map<string, TenantState>();
	let disposed = false;
	// 0.3.0: OTel tracer (noop when options.tracerProvider unset).
	const tracer = tracerOrNoop(options.tracerProvider, '@absolutejs/router');
	let totalRoutes = 0;
	let totalAcquires = 0;
	let lastRouteMs = 0;
	const rejectsByDecision: Record<Exclude<RouteDecision, 'allow'>, number> = {
		'rate-limited': 0,
		capped: 0,
		'no-shards': 0,
		'no-tenant-shards': 0,
		'no-region-shards': 0,
		denied: 0
	};
	const shardLoadByShard = new Map<string, number>();
	// 0.6.0: rotating cursor per routing key for 'round-robin' (and for
	// breaking 'least-connections' ties), plus live per-shard active counts
	// fed by shard-tagged acquire()/release().
	const rotation = new Map<string, number>();
	const shardActive = new Map<string, number>();

	const freshTenant = (now: number): TenantState => ({
		active: 0,
		routes: new Map(),
		bucket: { lastRefillAt: now, tokens: rate.tokens }
	});

	const ensureTenant = (id: string, now: number): TenantState | undefined => {
		if (!valid(id)) throw Error('Invalid tenant');
		const found = tenants.get(id);
		if (found) return found;
		if (tenants.size >= maxTenants) {
			for (const [key, state] of tenants) {
				if (state.active) continue;
				refillBucket(state.bucket, rate, now);
				if (state.bucket.tokens < rate.tokens) continue;
				let full = true;
				for (const [route, b] of state.routes) {
					const rule = perRouteRateLimits.get(route)!;
					refillBucket(b, rule, now);
					if (b.tokens < rule.tokens) {
						full = false;
						break;
					}
				}
				if (full) {
					tenants.delete(key);
					break;
				}
			}
			if (tenants.size >= maxTenants) return;
		}
		const fresh = freshTenant(now);
		tenants.set(id, fresh);
		return fresh;
	};

	const refillBucket = (bucket: Bucket, rule: RateLimit, now: number) => {
		if (rule.refillPerSecond <= 0) return;
		const elapsedMs = now - bucket.lastRefillAt;
		if (elapsedMs <= 0) return;
		const added = (elapsedMs / 1000) * rule.refillPerSecond;
		bucket.tokens = Math.min(rule.tokens, bucket.tokens + added);
		bucket.lastRefillAt = now;
	};

	const ensureRouteBucket = (
		tenant: string,
		route: string,
		rule: RateLimit,
		now: number
	): Bucket => {
		const routes = tenants.get(tenant)!.routes;
		const found = routes.get(route);
		if (found) return found;
		const fresh = { lastRefillAt: now, tokens: rule.tokens };
		routes.set(route, fresh);
		return fresh;
	};
	const eligibleShards = (): Shard[] =>
		shardList.filter(
			(shard) => healthy.get(shard.id) === true && !draining.has(shard.id)
		);

	/**
	 * Advance and return this key's rotation cursor. Kept per routing key so
	 * one busy tenant can't skew another tenant's spread.
	 */
	const nextRotation = (key: string) => {
		const next = (rotation.get(key) ?? 0) + 1;
		// Wrap well below MAX_SAFE_INTEGER so a long-lived process never
		// reaches a float-precision plateau where `% length` stops moving.
		if (!rotation.has(key) && rotation.size >= maxTenants)
			rotation.delete(rotation.keys().next().value!);
		rotation.set(key, next % 0x7fffffff);

		return next;
	};

	/**
	 * Pick a shard from `candidates` (already filtered to eligible + tenant +
	 * region) under the effective balance strategy. Never called with an empty
	 * `candidates` array.
	 */
	const selectShard = (
		key: string,
		candidates: ReadonlyArray<Shard>,
		balance: BalanceStrategy
	): Shard => {
		if (balance === 'round-robin')
			return candidates[nextRotation(key) % candidates.length]!;
		if (balance === 'least-connections') {
			// Start the scan at the rotation cursor so a field of equally
			// loaded shards (the common case at low traffic) still spreads
			// instead of always resolving to index 0.
			const offset = nextRotation(key);
			let best = candidates[offset % candidates.length]!;
			let bestActive = shardActive.get(best.id) ?? 0;
			for (let step = 1; step < candidates.length; step++) {
				const shard = candidates[(offset + step) % candidates.length]!;
				const active = shardActive.get(shard.id) ?? 0;
				if (active < bestActive) {
					best = shard;
					bestActive = active;
				}
			}

			return best;
		}
		const index = strategy(key, Object.freeze(candidates));
		if (
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= candidates.length
		)
			throw Error('Invalid shard selection');

		return candidates[Math.max(0, Math.min(index, candidates.length - 1))]!;
	};

	const route: Router['route'] = (request) => {
		// 0.3.0: span the routing decision. Hot-path safe — when no
		// tracerProvider is set, the noop tracer's startSpan returns
		// the singleton noop span (zero allocation).
		const span = tracer.startSpan('router.route', {
			attributes: {
				[ABS_ATTRS.tenant]: request.tenantId,
				...(request.route !== undefined
					? { 'abs.route.name': request.route }
					: {}),
				...(request.region !== undefined
					? { 'abs.region': request.region }
					: {})
			}
		});
		const routeStart = clock();
		totalRoutes += 1;
		const finishSpan = (result: RouteResult): RouteResult => {
			span.setAttribute(ABS_ATTRS.routeDecision, result.decision);
			if (result.shard !== null) {
				span.setAttribute(ABS_ATTRS.routeShard, result.shard.id);
			}
			span.setStatus({
				code: result.decision === 'allow' ? 1 /* OK */ : 2 /* ERROR */
			});
			span.end();
			return result;
		};
		const recordRejection = (
			decision: Exclude<RouteDecision, 'allow'>
		): RouteResult => {
			rejectsByDecision[decision] += 1;
			lastRouteMs = clock() - routeStart;
			return finishSpan({ decision, shard: null });
		};
		if (disposed) return recordRejection('no-shards');

		const excluded = request.excludeShards ?? [];
		const live = eligibleShards().filter(
			(shard) => !excluded.includes(shard.id)
		);
		if (live.length === 0) return recordRejection('no-shards');
		const tenantShards = live.filter(
			(shard) =>
				shard.tenants === undefined ||
				shard.tenants.includes(request.tenantId)
		);
		if (tenantShards.length === 0)
			return recordRejection('no-tenant-shards');

		// 0.4.0: region filter. Region-less shards are region-agnostic
		// (back-compat) and remain candidates for any requested region.
		const candidates =
			request.region === undefined
				? tenantShards
				: tenantShards.filter(
						(shard) =>
							shard.region === undefined ||
							shard.region === request.region
					);
		if (candidates.length === 0) {
			return recordRejection('no-region-shards');
		}

		if (allowHook && allowHook(request.tenantId) !== true) {
			return recordRejection('denied');
		}

		const now = routeStart;
		const state = ensureTenant(request.tenantId, now);

		if (!state || state.active >= capFor(request.tenantId)) {
			return recordRejection('capped');
		}

		refillBucket(state.bucket, rate, now);
		if (state.bucket.tokens < 1) {
			rejectsByDecision['rate-limited'] += 1;
			lastRouteMs = clock() - routeStart;
			return finishSpan({
				decision: 'rate-limited',
				emptiedBucket: 'tenant',
				shard: null
			});
		}

		let routeBucket: Bucket | null = null;
		let routeRule: RateLimit | null = null;
		if (
			request.route !== undefined &&
			perRouteRateLimits.has(request.route)
		) {
			routeRule = perRouteRateLimits.get(request.route)!;
			routeBucket = ensureRouteBucket(
				request.tenantId,
				request.route,
				routeRule,
				now
			);
			refillBucket(routeBucket, routeRule, now);
			if (routeBucket.tokens < 1) {
				rejectsByDecision['rate-limited'] += 1;
				lastRouteMs = clock() - routeStart;
				return finishSpan({
					decision: 'rate-limited',
					emptiedBucket: request.route,
					shard: null
				});
			}
		}

		const key =
			request.channelId === undefined
				? request.tenantId
				: `${request.tenantId}:${request.channelId}`;
		const chosen = selectShard(
			key,
			candidates,
			request.balance ?? defaultBalance
		);
		state.bucket.tokens -= 1;
		if (routeBucket) routeBucket.tokens -= 1;
		shardLoadByShard.set(
			chosen.id,
			(shardLoadByShard.get(chosen.id) ?? 0) + 1
		);
		lastRouteMs = clock() - routeStart;
		return finishSpan({ decision: 'allow', shard: chosen });
	};

	const acquire = (
		tenantId: string,
		shardId?: string,
		checked = false
	): AcquireHandle => {
		if (disposed || !valid(tenantId)) throw Error('Router unavailable');
		const target = shardList.find((s) => s.id === shardId);
		if (!checked) {
			if (allowHook && allowHook(tenantId) !== true)
				throw Error('Tenant denied');
			if (
				shardId !== undefined &&
				(!target ||
					!healthy.get(shardId) ||
					draining.has(shardId) ||
					(target.tenants && !target.tenants.includes(tenantId)))
			)
				throw Error('Shard unavailable');
		}
		const state = checked
			? tenants.get(tenantId)
			: ensureTenant(tenantId, clock());
		if (!state || (!checked && state.active >= capFor(tenantId)))
			throw Error('Tenant capped');

		// 0.3.0: span the acquire. It's instantaneous bookkeeping, but
		// the per-tenant active count is one of the most operationally
		// interesting metrics — a sustained climb signals tenants
		// holding more connections than expected.
		const span = tracer.startSpan('router.acquire', {
			attributes: {
				[ABS_ATTRS.tenant]: tenantId,
				...(shardId === undefined
					? {}
					: { [ABS_ATTRS.routeShard]: shardId })
			}
		});

		state.active += 1;
		totalAcquires += 1;
		// 0.6.0: per-shard accounting. Only shard-tagged acquires
		// participate, so a 0.5.x caller keeps its old semantics.
		if (shardId !== undefined)
			shardActive.set(shardId, (shardActive.get(shardId) ?? 0) + 1);
		try {
			span.setAttribute('abs.tenant.active', state.active);
			span.setStatus({ code: 1 /* OK */ });
			span.end();
		} catch {
			/* telemetry cannot strand an accepted connection */
		}
		let released = false;
		return {
			active: state.active,
			release: () => {
				if (released) return;
				released = true;
				const current = tenants.get(tenantId);
				if (current === state && current.active > 0)
					current.active -= 1;
				if (shardId === undefined || !shardList.includes(target!))
					return;
				const active = shardActive.get(shardId);
				if (active !== undefined && active > 0)
					shardActive.set(shardId, active - 1);
			}
		};
	};

	return {
		acquire: (tenant, shard) => exclusive(() => acquire(tenant, shard)),
		admit: (request) =>
			exclusive(() => {
				const input = { ...request };
				const result = route(input);
				if (result.decision !== 'allow')
					return {
						...result,
						decision: result.decision,
						shard: null
					};
				const shard = result.shard!;
				return {
					decision: 'allow',
					shard,
					handle: acquire(input.tenantId, shard.id, true)
				};
			}),
		addShard: (shard) => {
			writable();
			if (shardList.some((existing) => existing.id === shard.id)) return;
			shardList.push(copy(shard));
			healthy.set(shard.id, true);
		},
		dispose: () => {
			if (disposed) return;
			writable();
			disposed = true;
			shardList.length = 0;
			healthy.clear();
			draining.clear();
			tenants.clear();

			rotation.clear();
			shardActive.clear();
		},
		drainShard: (id) => {
			writable();
			if (healthy.has(id)) draining.add(id);
		},
		isDraining: (id) => draining.has(id),
		isHealthy: (id) => healthy.get(id) === true,
		metrics: () => ({
			acquires: totalAcquires,
			lastRouteMs,
			rejectsByDecision: { ...rejectsByDecision },
			routes: totalRoutes,
			shardActiveConnections: Object.fromEntries(shardActive),
			shardLoadDistribution: Object.fromEntries(shardLoadByShard)
		}),
		markHealthy: (id) => {
			writable();
			if (healthy.has(id)) {
				healthy.set(id, true);
				draining.delete(id);
			}
		},
		markUnhealthy: (id) => {
			writable();
			if (healthy.has(id)) healthy.set(id, false);
		},
		removeShard: (id) => {
			writable();
			const at = shardList.findIndex((shard) => shard.id === id);
			if (at >= 0) shardList.splice(at, 1);
			healthy.delete(id);
			draining.delete(id);
			shardActive.delete(id);
			shardLoadByShard.delete(id);
		},
		route: (req) => exclusive(() => route({ ...req })),
		shards: () => shardList.map((shard) => ({ ...shard })),
		snapshot: () => {
			const now = clock();
			const tenantsOut: RouterSnapshot['tenants'] = [];
			for (const [tenant, state] of tenants) {
				tenantsOut.push({
					active: state.active,
					lastRefillAt: state.bucket.lastRefillAt,
					tenant,
					tokens: state.bucket.tokens
				});
			}
			const routesOut: RouterSnapshot['routeBuckets'] = [];
			for (const [tenant, state] of tenants)
				for (const [route, bucket] of state.routes)
					routesOut.push({ tenant, route, ...bucket });
			return {
				at: now,
				routeBuckets: routesOut,
				// 0.6.0: `active` is now this shard's own connection count
				// from shard-tagged acquires. Before 0.6.0 every shard
				// reported the cluster-wide tenant total, which made the
				// field useless for spotting a hot replica.
				shards: shardList.map((shard) => ({
					...shard,
					active: shardActive.get(shard.id) ?? 0,
					draining: draining.has(shard.id),
					healthy: healthy.get(shard.id) === true
				})),
				tenants: tenantsOut,
				version: 1
			};
		},
		restore: (snap, opts) =>
			exclusive(() => {
				const invalid = () => {
					throw Error('Invalid or incompatible router snapshot');
				};
				if (
					disposed ||
					tenants.size ||
					snap.version !== 1 ||
					snap.tenants.length > maxTenants ||
					snap.shards.length !== shardList.length ||
					!Number.isFinite(snap.at) ||
					snap.at < 0 ||
					snap.at > clock()
				)
					invalid();
				const pending = new Map<string, TenantState>(),
					seen = new Set<string>();
				const amount = (n: number) => {
					if (!Number.isSafeInteger(n) || n < 0) invalid();
					return opts?.resetConnections ? 0 : n;
				};
				const read = (b: Bucket, rule: RateLimit) => {
					const tokens =
						b.tokens === null && rule.tokens === Infinity
							? Infinity
							: b.tokens;
					if (
						!Number.isFinite(b.lastRefillAt) ||
						b.lastRefillAt < 0 ||
						b.lastRefillAt > snap.at ||
						(tokens !== Infinity && !Number.isFinite(tokens)) ||
						tokens < 0 ||
						tokens > rule.tokens
					)
						invalid();
					return { tokens, lastRefillAt: b.lastRefillAt };
				};
				for (const t of snap.tenants) {
					if (!valid(t.tenant) || pending.has(t.tenant)) invalid();
					pending.set(t.tenant, {
						active: amount(t.active),
						bucket: read(t, rate),
						routes: new Map()
					});
				}
				for (const r of snap.routeBuckets) {
					const state = pending.get(r.tenant),
						rule = perRouteRateLimits.get(r.route);
					if (!state || !rule || state.routes.has(r.route))
						return invalid();
					state.routes.set(r.route, read(r, rule));
				}
				const counts = new Map<string, number>();
				for (const shard of snap.shards) {
					const prior = shardList.find((s) => s.id === shard.id);
					if (
						!prior ||
						prior.weight !== shard.weight ||
						prior.url !== shard.url ||
						prior.region !== shard.region ||
						JSON.stringify(prior.tenants) !==
							JSON.stringify(shard.tenants) ||
						seen.has(shard.id) ||
						typeof shard.healthy !== 'boolean' ||
						typeof shard.draining !== 'boolean'
					)
						invalid();
					seen.add(shard.id);
					counts.set(shard.id, amount(shard.active));
				}
				if (
					[...counts.values()].reduce((a, b) => a + b, 0) >
					[...pending.values()].reduce((a, b) => a + b.active, 0)
				)
					invalid();
				for (const [tenant, state] of pending)
					tenants.set(tenant, state);
				draining.clear();
				shardActive.clear();
				for (const shard of snap.shards) {
					healthy.set(shard.id, shard.healthy);
					if (shard.draining) draining.add(shard.id);
					const count = counts.get(shard.id)!;
					if (count) shardActive.set(shard.id, count);
				}
			})
	};
};
