// HEADER

export type RouterHealthSeries = 'resolve' | 'routing' | 'upstreams';

export type RouterFailureKind =
	| 'busy'
	| 'conflict'
	| 'credentials'
	| 'down'
	| 'error'
	| 'full'
	| 'invalid'
	| 'permission'
	| 'readonly'
	| 'rejected'
	| 'schema'
	| 'timeout';

export type RouterHealthEvent = {
	at: number;
	key: string;
	kind: RouterFailureKind | 'success';
	ok: boolean;
};

export type RouterHealthCounts = { failed: number; ok: number };

type RouterHealthLog = {
	counts: Map<string, Map<number, RouterHealthCounts>>;
	lastSuccess: Map<string, number>;
	series: Map<RouterHealthSeries, RouterHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for('@absolutejs/router/health-log');

const isLog = (value: unknown): value is RouterHealthLog =>
	value instanceof Object &&
	Reflect.get(value, 'series') instanceof Map &&
	Reflect.get(value, 'lastSuccess') instanceof Map;

const sharedLog = () => {
	const existing: unknown = Reflect.get(globalThis, STATE);
	if (isLog(existing)) return existing;
	const fresh: RouterHealthLog = {
		counts: new Map(),
		lastSuccess: new Map(),
		series: new Map()
	};
	Reflect.set(globalThis, STATE, fresh);
	return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
	size: number;
	delete: (key: Key) => boolean;
	keys: () => Iterable<Key>;
}) => {
	for (const key of entries.keys()) {
		if (entries.size <= MAX_KEYS) return;
		entries.delete(key);
	}
};

const count = (
	name: string,
	added: Partial<RouterHealthCounts>,
	when: number
) => {
	let minutes = log.counts.get(name);
	if (!minutes) {
		minutes = new Map();
		log.counts.set(name, minutes);
		capped(log.counts);
	}
	const minute = Math.floor(when / MINUTE) * MINUTE;
	let counts = minutes.get(minute);
	if (!counts) {
		counts = { failed: 0, ok: 0 };
		minutes.set(minute, counts);
		for (const at of minutes.keys())
			if (at < when - RETENTION_MS) minutes.delete(at);
	}
	counts.failed += added.failed ?? 0;
	counts.ok += added.ok ?? 0;
};

const append = (series: RouterHealthSeries, event: RouterHealthEvent) => {
	const events = log.series.get(series) ?? [];
	events.push(event);
	if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
	log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordRouterSuccess = (
	series: RouterHealthSeries,
	key: string,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { ok: 1 }, when);
	const last = log.lastSuccess.get(name);
	if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
	log.lastSuccess.set(name, when);
	capped(log.lastSuccess);
	append(series, { at: when, key, kind: 'success', ok: true });
};

export const recordRouterProblem = (
	series: RouterHealthSeries,
	key: string,
	kind: RouterFailureKind,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { failed: 1 }, when);
	log.lastSuccess.delete(name);
	append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
	value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
	const chain: unknown[] = [];
	for (
		let link = error;
		link instanceof Object &&
		chain.length < MAX_CAUSES &&
		!chain.includes(link);
		link = read(link, 'cause')
	)
		chain.push(link);
	return chain;
};

const statusOf = (error: unknown) => {
	for (const name of ['status', 'statusCode', 'httpStatus']) {
		const value = Number(read(error, name));
		if (Number.isInteger(value) && value >= 100 && value < 600)
			return value;
	}
	const nested = Number(read(read(error, 'response'), 'status'));
	return Number.isInteger(nested) ? nested : Number.NaN;
};

/* Postgres reports a five-character SQLSTATE: in `code` (node-postgres,
 * postgres.js) or `errno` (Bun's SQL). */
const sqlStateOf = (error: unknown) =>
	[read(error, 'code'), read(error, 'errno')].find(
		(value): value is string =>
			typeof value === 'string' && /^[0-9A-Z]{5}$/u.test(value)
	);

const SQL_STATES: ReadonlyArray<[RegExp, RouterFailureKind]> = [
	[/^42P01$|^42703$|^42883$/u, 'schema'],
	// Class 28: the database refused the login (wrong password, no such role).
	[/^28/u, 'credentials'],
	[/^42501$/u, 'permission'],
	[/^25006$/u, 'readonly'],
	[/^57014$/u, 'timeout'],
	[/^53100$/u, 'full'],
	[/^53/u, 'busy'],
	[/^08|^57P0[123]$/u, 'down'],
	[/^40001$|^40P01$/u, 'conflict']
];

const kindOf = (error: unknown): RouterFailureKind => {
	const state = sqlStateOf(error);
	const known = state && SQL_STATES.find(([pattern]) => pattern.test(state));
	if (known) return known[1];
	const text = [
		read(error, 'name'),
		read(error, 'code'),
		read(error, 'message')
	]
		.filter((part) => typeof part === 'string')
		.join(' ');
	const status = statusOf(error);
	if (
		/TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
		status === 408 ||
		status === 504
	)
		return 'timeout';
	if (
		(status >= 500 && status < 600) ||
		/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|Connection terminated|connection closed/iu.test(
			text
		)
	)
		return 'down';
	if (
		status === 401 ||
		status === 403 ||
		/unauthori[sz]ed|forbidden|invalid api key|password authentication failed|AUTHENTICATIONFAILED/iu.test(
			text
		)
	)
		return 'credentials';
	if (status === 429) return 'busy';
	if (status >= 400 && status < 500) return 'rejected';
	if (/SyntaxError|\binvalid\b[^.]*\bresponse\b/iu.test(text)) return 'invalid';
	return 'error';
};

/** The first cause that says more than "it failed". */
export const routerFailureKind = (error: unknown): RouterFailureKind =>
	causesOf(error)
		.map(kindOf)
		.find((kind) => kind !== 'error') ?? 'error';

export const recordRouterFailure = (
	series: RouterHealthSeries,
	key: string,
	error: unknown
) => recordRouterProblem(series, key, routerFailureKind(error));

export const routerCounts = (
	series: RouterHealthSeries,
	key: string,
	since: number
) => {
	const total: RouterHealthCounts = { failed: 0, ok: 0 };
	for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
		if (minute + MINUTE <= since) continue;
		total.failed += counts.failed;
		total.ok += counts.ok;
	}
	return total;
};

export const routerHealthEvents = (series: RouterHealthSeries) => {
	const oldest = Date.now() - RETENTION_MS;
	return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearRouterHealthLog = () => {
	log.counts.clear();
	log.lastSuccess.clear();
	log.series.clear();
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
	value instanceof Object && typeof Reflect.get(value, 'then') === 'function';

/* Kinds that say the dependency itself is unreachable, refusing the app or
 * out of capacity, as opposed to answering "no". */
const INFRASTRUCTURE: ReadonlySet<RouterFailureKind> = new Set([
	'busy',
	'credentials',
	'down',
	'full',
	'permission',
	'readonly',
	'schema',
	'timeout'
]);

export type RouterWatchOptions = {
	/** Prefix for each method's key, such as "mandate-store.". */
	prefix?: string;
	/** Errors that are decisions or someone else's fault, not this
	 *  dependency's: neither a success nor a failure is recorded. */
	skip?: (error: unknown) => boolean;
	/** Record a failure only when it says the dependency is unreachable,
	 *  refusing the app or out of capacity. For dependencies whose ordinary
	 *  "no" is a thrown error: consent, passkey verification, a mandate's
	 *  signature check. */
	infrastructureOnly?: boolean | readonly string[];
};

const recordOutcome = (
	series: RouterHealthSeries,
	key: string,
	method: string,
	error: unknown,
	options: RouterWatchOptions
) => {
	if (options.skip?.(error)) return;
	const kind = routerFailureKind(error);
	const answersWithErrors = Array.isArray(options.infrastructureOnly)
		? options.infrastructureOnly.includes(method)
		: options.infrastructureOnly === true;
	if (answersWithErrors && !INFRASTRUCTURE.has(kind)) {
		// It answered: a refusal is the dependency working.
		recordRouterSuccess(series, key);
		return;
	}
	recordRouterProblem(series, key, kind);
};

/**
 * Record every method call on a dependency in a series, keyed by the method.
 * Methods run on the object itself; wrapping twice records once.
 */
export const watchRouterCalls = <Target extends object>(
	series: RouterHealthSeries,
	target: Target,
	options: RouterWatchOptions = {}
): Target => {
	const prefix = options.prefix ?? '';
	const marker = Symbol.for(`@absolutejs/router/watched/${series}/${prefix}`);
	if (Reflect.get(target, marker) === true) return target;
	/* The proxy stands on an empty object that inherits from the dependency,
	 * not on the dependency itself: a frozen store's methods are
	 * non-configurable, and a proxy must return those exactly as they are. */
	const stand: Target = Object.create(target);
	return new Proxy(stand, {
		get: (_stand, property) => {
			if (property === marker) return true;
			const object = target;
			const value: unknown = Reflect.get(object, property, object);
			if (typeof value !== 'function' || typeof property !== 'string')
				return value;
			const key = `${prefix}${property}`;
			return (...args: unknown[]) => {
				let result: unknown;
				try {
					result = Reflect.apply(value, object, args);
				} catch (error) {
					recordOutcome(series, key, property, error, options);
					throw error;
				}
				if (!isThenable(result)) {
					recordRouterSuccess(series, key);
					return result;
				}
				return Promise.resolve(result).then(
					(resolved) => {
						recordRouterSuccess(series, key);
						return resolved;
					},
					(error: unknown) => {
						recordOutcome(series, key, property, error, options);
						throw error;
					}
				);
			};
		}
	});
};

/** Run one call to a dependency and record it: a thrown error by its kind,
 *  a value `accept` refuses as "invalid", anything else as a success. */
export const recordRouterCall = async <Result>(
	series: RouterHealthSeries,
	key: string,
	call: () => Promise<Result> | Result,
	accept: (result: Result) => boolean = () => true,
	skip?: (error: unknown) => boolean
): Promise<Result> => {
	let result: Result;
	try {
		result = await call();
	} catch (error) {
		if (!skip?.(error)) recordRouterFailure(series, key, error);
		throw error;
	}
	if (accept(result)) recordRouterSuccess(series, key);
	else recordRouterProblem(series, key, 'invalid');
	return result;
};
