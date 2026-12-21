/**
 * `@absolutejs/router/health` — health checks of the router and its Bun
 * gateway, for `@absolutejs/health`.
 *
 *   const checker = createHealthChecker({
 *     checks: createRouterHealthChecks({ router }),
 *   });
 *
 * Nothing to wire for the gateway: `createBunGateway` records each upstream
 * request and WebSocket by shard id, each tenant resolution, and each route
 * that found no shard. Rate limits, caps and denials are the router doing
 * its job and don't count. Pass the router to also read its shards.
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription,
	HealthStatus
} from '@absolutejs/health';
import {
	routerCounts,
	routerHealthEvents,
	type RouterFailureKind,
	type RouterHealthEvent,
	type RouterHealthSeries
} from './healthLog';
import type { Router } from './index';

export { clearRouterHealthLog, type RouterHealthEvent } from './healthLog';

export type RouterHealthCheckName =
	| 'router_upstreams'
	| 'router_resolve'
	| 'router_routing'
	| 'router_shards';

export type RouterHealthOptions = {
	/** The router, to read which shards are healthy and draining. */
	router?: Pick<Router, 'snapshot'>;
	/** Suggested status page heading, for checks you make public. */
	group?: string;
	/** The window failures are counted over. Default 15 min. */
	windowMs?: number;
	/** Failures in a row, with no success between, that fail a check. Default 3. */
	failAfter?: number;
	/** After the checks are created, how long a failing check passes (with
	 *  `observed.wouldBe`). Default 2 min. */
	graceMs?: number;
	/** Leave out checks for parts the app doesn't use. */
	exclude?: readonly RouterHealthCheckName[];
	/** Per check: change its title, impact, audience, group or summary. */
	describe?: Partial<
		Record<RouterHealthCheckName, Partial<HealthDescription>>
	>;
	/** Clock, for tests. */
	now?: () => number;
};

const SOURCE = '@absolutejs/router';
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly RouterHealthEvent['kind'][] = ['credentials', 'schema'];
const REASONS: Partial<Record<RouterFailureKind, string>> = {
	invalid: ": it returns values it can't use",
	busy: ': it is rate limiting or out of capacity',
	conflict: ': writes keep colliding',
	credentials: ": it refuses the app's credentials",
	down: ": it can't be reached",
	full: ': it is out of space',
	permission: ": it refuses the app's role",
	readonly: ': it only accepts reads',
	rejected: ': it refuses the request',
	schema: ': its tables are missing or out of date',
	timeout: ": it doesn't answer in time"
};

const verdict = (
	status: HealthStatus,
	message: string,
	observed?: Record<string, unknown>
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly RouterHealthEvent[]) =>
	events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, 'time', 'times');

const reason = (events: readonly RouterHealthEvent[]) => {
	const [first] = events;
	return first &&
		first.kind !== 'success' &&
		events.every((event) => event.kind === first.kind)
		? (REASONS[first.kind] ?? '')
		: '';
};

export const createRouterHealthChecks = (
	options: RouterHealthOptions = {}
): HealthCheckDefinition[] => {
	const now = options.now ?? Date.now;
	const createdAt = now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const excluded = new Set(options.exclude ?? []);
	const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

	const graced = (result: CheckResult): CheckResult =>
		result.status !== 'pass' && now() - createdAt < graceMs
			? verdict('pass', `Starting: ${result.message}`, {
					...result.observed,
					wouldBe: result.status
				})
			: result;

	const checks: HealthCheckDefinition[] = [];
	const add = (
		name: RouterHealthCheckName,
		description: Omit<HealthDescription, 'impact'> &
			Partial<Pick<HealthDescription, 'impact'>>,
		check: () => CheckResult | Promise<CheckResult>
	) => {
		if (excluded.has(name)) return;
		const audience =
			options.describe?.[name]?.audience ??
			description.audience ??
			'team';
		checks.push({
			check: async () => graced(await check()),
			describe: {
				impact: 'degraded',
				...(options.group &&
					audience === 'public' && { group: options.group }),
				...description,
				...options.describe?.[name],
				audience,
				source: SOURCE
			},
			kind: 'readiness',
			name
		});
	};

	/* Each part is judged by itself, so one that always fails can't hide behind
	 * the others. */
	const judge = (
		series: RouterHealthSeries,
		words: { failed: string; working: string },
		settings: { quiet?: RouterFailureKind; share?: number } = {}
	) => {
		const since = now() - windowMs;
		const tolerated = settings.share ?? 0;
		const events = routerHealthEvents(series).filter(
			(event) => event.at >= since
		);
		const byPart = Map.groupBy(events, (event) => event.key);
		const parts = [...byPart].map(([key, own]) => {
			const counts = routerCounts(series, key, since);
			return {
				counts,
				failures: own.filter((event) => !event.ok),
				key,
				row: failuresInRow(own),
				share: counts.failed / Math.max(1, counts.failed + counts.ok)
			};
		});
		const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
		const observed = {
			failing: parts
				.filter((part) => part.failures.length > 0)
				.map((part) => part.key),
			failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
			failuresInRow: worst[0]?.row.length ?? 0,
			successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
			windowMs
		};
		const stays = worst.find(({ row }) => {
			const last = row.at(-1);
			return last !== undefined && LASTING.includes(last.kind);
		});
		if (stays)
			return verdict(
				'fail',
				`${words.failed}${reason(stays.row.slice(-1))}`,
				observed
			);
		const [longest] = worst;
		if (longest && longest.row.length >= failAfter)
			return verdict(
				'fail',
				`${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
				observed
			);
		const message = (part: (typeof parts)[number]) =>
			`${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
		const broken = parts.find(
			({ counts, share }) =>
				counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE &&
				share >= BROKEN_SHARE
		);
		if (broken) return verdict('fail', message(broken), observed);
		// A quiet kind only counts in a row or as a broken share: anyone can
		// send one forged request.
		const some = parts.find(
			({ failures, share }) =>
				failures.some((event) => event.kind !== settings.quiet) &&
				share >= tolerated
		);
		if (some) return verdict('warn', message(some), observed);
		return verdict('pass', words.working, observed);
	};

	const part = (
		name: RouterHealthCheckName,
		series: RouterHealthSeries,
		description: Omit<HealthDescription, 'impact'> &
			Partial<Pick<HealthDescription, 'impact'>>,
		words: { failed: string; working: string },
		settings?: { quiet?: RouterFailureKind }
	) =>
		add(name, { impact: 'partial_outage', ...description }, () =>
			judge(series, words, settings)
		);

	part(
		'router_upstreams',
		'upstreams',
		{
			summary:
				'Upstream shards keep failing to answer (unreachable, or no response headers in time), so requests routed to them fail.',
			title: 'Router upstreams'
		},
		{
			failed: 'An upstream shard failed',
			working: 'Upstream shards answer'
		}
	);

	part(
		'router_resolve',
		'resolve',
		{
			summary:
				"Resolving which tenant a request belongs to keeps failing, so the gateway can't route requests at all.",
			title: 'Router tenant resolution'
		},
		{
			failed: "Resolving a request's tenant failed",
			working: 'Requests resolve to tenants'
		}
	);

	part(
		'router_routing',
		'routing',
		{
			summary:
				'The router keeps finding no shard to send requests to (none healthy, none for the tenant or region), so they are refused.',
			title: 'Router capacity'
		},
		{
			failed: 'Requests found no shard',
			working: 'Requests find a shard'
		}
	);

	const router = options.router;
	if (router)
		add(
			'router_shards',
			{
				summary:
					'No shard is healthy and accepting work, so every request is refused. Some unhealthy or draining shards warn.',
				title: 'Router shards'
			},
			() => {
				const { shards } = router.snapshot();
				const serving = shards.filter(
					(shard) => shard.healthy && !shard.draining
				);
				const unhealthy = shards
					.filter((shard) => !shard.healthy)
					.map((shard) => shard.id)
					.toSorted();
				const draining = shards
					.filter((shard) => shard.draining)
					.map((shard) => shard.id)
					.toSorted();
				const observed = {
					draining,
					serving: serving.length,
					shards: shards.length,
					unhealthy
				};
				if (shards.length === 0)
					return verdict(
						'fail',
						'The router has no shards',
						observed
					);
				if (serving.length === 0)
					return verdict(
						'fail',
						`None of the ${plural(shards.length, 'shard is', 'shards are')} healthy and accepting work`,
						observed
					);
				if (unhealthy.length > 0)
					return verdict(
						'warn',
						`${plural(unhealthy.length, 'shard is', 'shards are')} unhealthy: ${unhealthy.join(', ')}`,
						observed
					);
				if (draining.length > 0)
					return verdict(
						'warn',
						`${plural(draining.length, 'shard is', 'shards are')} draining: ${draining.join(', ')}`,
						observed
					);
				return verdict(
					'pass',
					`${plural(serving.length, 'shard is', 'shards are')} serving`,
					observed
				);
			}
		);

	return checks;
};
