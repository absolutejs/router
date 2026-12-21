import { test, expect } from 'bun:test';
import { createRouter } from '../src';
import { createBunGateway } from '../src/bun';
const shards = [{ id: 'a', url: 'http://localhost' }];
const request = { tenantId: 'tenant' };
test('admission charges once and reserves before returning', () => {
	const r = createRouter({
		shards,
		perTenantConnectionCap: 1,
		perTenantRateLimit: { tokens: 2, refillPerSecond: 0 }
	});
	const a = r.admit(request);
	if (a.decision !== 'allow') throw Error();
	expect(r.admit(request).decision).toBe('capped');
	expect(() => r.acquire('tenant', 'a')).toThrow();
	expect(r.snapshot().tenants[0]?.tokens).toBe(1);
	a.handle.release();
	a.handle.release();
	expect(r.admit(request).decision).toBe('allow');
});
test('legacy acquire rechecks dynamic cap, tenant and membership', () => {
	let cap = 1;
	const r = createRouter({
		shards: [{ ...shards[0]!, tenants: ['tenant'] }],
		perTenantConnectionCap: () => cap
	});
	expect(r.route(request).decision).toBe('allow');
	cap = 0;
	expect(() => r.acquire('tenant', 'a')).toThrow();
	cap = 1;
	expect(() => r.acquire('other', 'a')).toThrow();
	r.drainShard('a');
	expect(() => r.acquire('tenant', 'a')).toThrow();
	r.markUnhealthy('a');
	expect(() => r.acquire('tenant', 'a')).toThrow();
	r.removeShard('a');
	expect(() => r.acquire('tenant', 'a')).toThrow();
	r.dispose();
	expect(() => r.acquire('tenant')).toThrow();
});
test('old release cannot debit a replacement shard', () => {
	const r = createRouter({ shards });
	const old = r.acquire('old', 'a');
	r.removeShard('a');
	r.addShard(shards[0]!);
	r.acquire('new', 'a');
	old.release();
	expect(r.metrics().shardActiveConnections.a).toBe(1);
});
test('tenant budget preserves live connections and partially depleted route and tenant buckets', () => {
	let t = 0;
	const r = createRouter({
		shards,
		maxTenants: 1,
		clock: () => t,
		perTenantRateLimit: { tokens: 1, refillPerSecond: 1 },
		perRouteRateLimits: { chat: { tokens: 1, refillPerSecond: 0.5 } }
	});
	const a = r.admit({ ...request, route: 'chat' });
	if (a.decision !== 'allow') throw Error();
	const other = { tenantId: 'other' };
	expect(r.admit(other).decision).toBe('capped');
	a.handle.release();
	t = 1000;
	expect(r.admit(other).decision).toBe('capped');
	t = 2000;
	expect(r.admit(other).decision).toBe('allow');
	expect(r.snapshot().tenants).toHaveLength(1);
	expect(r.snapshot().routeBuckets).toHaveLength(0);
	expect(r.admit(request).decision).toBe('capped');
});
test('route names and tenant ids survive JSON without delimiter collisions', () => {
	const rule = { tokens: 1, refillPerSecond: 0 };
	const options = { shards, perRouteRateLimits: { 'b|c': rule, c: rule } };
	const r = createRouter(options);
	for (const q of [
		{ tenantId: 'a|b', route: 'c' },
		{ tenantId: 'a', route: 'b|c' }
	])
		expect(r.route(q).decision).toBe('allow');
	const snapshot = JSON.parse(JSON.stringify(r.snapshot()));
	const next = createRouter(options);
	next.restore(snapshot);
	expect(next.route({ tenantId: 'a|b', route: 'c' }).decision).toBe(
		'rate-limited'
	);
	expect(next.route({ tenantId: 'a', route: 'constructor' }).decision).toBe(
		'allow'
	);
});
test('bad snapshot leaves state untouched and live state cannot be overwritten', () => {
	const source = createRouter({ shards });
	source.acquire('test', 'a');
	const snap = source.snapshot();
	const r = createRouter({ shards });
	expect(() =>
		r.restore({ ...snap, tenants: [...snap.tenants, ...snap.tenants] })
	).toThrow();
	expect(r.snapshot().tenants).toHaveLength(0);
	r.acquire('a');
	expect(() => r.restore(snap, { resetConnections: true })).toThrow();
	expect(r.snapshot().tenants[0]?.tenant).toBe('a');
});
test('invalid controls and reentrant callbacks fail closed', () => {
	expect(() => createRouter({ shards, maxTenants: 0 })).toThrow();
	expect(() => createRouter({ shards: [...shards, ...shards] })).toThrow();
	expect(() =>
		createRouter({
			shards,
			perTenantRateLimit: { tokens: 1, refillPerSecond: -1 }
		})
	).toThrow();
	const r = createRouter({
		shards,
		allow: () => {
			r.acquire('tenant');
			return true;
		}
	});
	expect(() => r.admit(request)).toThrow();
	expect(r.metrics().acquires).toBe(0);
});
for (const end of ['cancel', 'abort', 'eof'])
	test('stream counts through ' + end, async () => {
		let stream!: ReadableStreamDefaultController<Uint8Array>;
		const upstream = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(c) {
							stream = c;
							c.enqueue(new Uint8Array([1]));
						}
					})
				)
		});
		const router = createRouter({
			shards: [{ id: 'a', url: upstream.url.href }],
			perTenantConnectionCap: 1
		});
		const edge = createBunGateway({ router, resolve: () => request });
		const controller = new AbortController();
		const fetch = () =>
			edge.fetch(
				new Request('http://example.test', {
					signal: controller.signal
				}),
				{ requestIP: () => null } as unknown as Parameters<
					typeof edge.fetch
				>[1]
			);
		try {
			const res = await fetch();
			const reader = res!.body!.getReader();
			expect((await reader.read()).done).toBe(false);
			expect((await fetch())?.status).toBe(429);
			if (end === 'cancel') await reader.cancel();
			else if (end === 'abort') controller.abort();
			else {
				stream.close();
				expect((await reader.read()).done).toBe(true);
			}
			expect(router.metrics().shardActiveConnections.a).toBe(0);
		} finally {
			upstream.stop(true);
		}
	});
test('gateway rejects missing atomic admission and invalid deadlines', () => {
	const router = createRouter({ shards }),
		resolve = () => request;
	expect(() =>
		createBunGateway({ router, resolve, upstreamHeadersTimeoutMs: -1 })
	).toThrow();
	expect(() =>
		createBunGateway({ router, resolve, retry: { attempts: 1.5 } })
	).toThrow();
	expect(() =>
		createBunGateway({ router: {} as typeof router, resolve })
	).toThrow();
});
