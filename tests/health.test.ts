import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRouter } from '../src';
import { createBunGateway } from '../src/bun';
import {
	clearRouterHealthLog,
	createRouterHealthChecks,
	type RouterHealthCheckName,
	type RouterHealthOptions
} from '../src/health';

beforeEach(() => clearRouterHealthLog());
afterEach(() => clearRouterHealthLog());

const run = async (
	name: RouterHealthCheckName,
	options: RouterHealthOptions = {}
) => {
	const check = createRouterHealthChecks({ graceMs: 0, ...options }).find(
		(entry) => entry.name === name
	);
	if (!check) throw new Error(`no check ${name}`);

	return check.check();
};

const deadPort = async () => {
	const probe = Bun.serve({ fetch: () => new Response('x'), port: 0 });
	const { port } = probe;
	await probe.stop(true);

	return port;
};

describe('router health', () => {
	test('names its checks; shards only with a router', () => {
		expect(createRouterHealthChecks().map((check) => check.name)).toEqual([
			'router_upstreams',
			'router_resolve',
			'router_routing'
		]);
		const router = createRouter({
			shards: [{ id: 'a', url: 'http://127.0.0.1:1' }]
		});
		expect(
			createRouterHealthChecks({ router }).map((check) => check.name)
		).toContain('router_shards');
	});

	test('an unreachable upstream fails; a serving one passes', async () => {
		const upstream = Bun.serve({
			fetch: () => new Response('ok'),
			port: 0
		});
		const port = await deadPort();
		const router = createRouter({
			shards: [
				{
					id: 'live',
					tenants: ['live'],
					url: `http://127.0.0.1:${upstream.port}`
				},
				{
					id: 'dead',
					tenants: ['dead'],
					url: `http://127.0.0.1:${port}`
				}
			]
		});
		const gateway = createBunGateway({
			resolve: (request) => ({
				tenantId: new URL(request.url).pathname.slice(1)
			}),
			retry: false,
			router
		});
		const edge = Bun.serve({ ...gateway, port: 0 });
		try {
			expect(
				(await fetch(`http://127.0.0.1:${edge.port}/live`)).status
			).toBe(200);
			expect(await run('router_upstreams')).toMatchObject({
				status: 'pass'
			});
			for (let index = 0; index < 3; index += 1)
				expect(
					(await fetch(`http://127.0.0.1:${edge.port}/dead`)).status
				).toBe(502);
			expect(await run('router_upstreams')).toMatchObject({
				observed: { failing: ['dead'] },
				status: 'fail'
			});
		} finally {
			await edge.stop(true);
			await upstream.stop(true);
		}
	});

	test('a throwing resolver and a router with no shard fail; rate limits do not', async () => {
		let throwing = true;
		const router = createRouter({ shards: [] });
		const gateway = createBunGateway({
			resolve: () => {
				if (throwing) throw new Error('tenant lookup: ECONNREFUSED');

				return { tenantId: 't' };
			},
			router
		});
		const edge = Bun.serve({
			...gateway,
			error: () => new Response('resolver failed', { status: 500 }),
			port: 0
		});
		try {
			for (let index = 0; index < 3; index += 1)
				await fetch(`http://127.0.0.1:${edge.port}/`);
			expect((await run('router_resolve')).status).toBe('fail');
			throwing = false;
			for (let index = 0; index < 3; index += 1)
				expect(
					(await fetch(`http://127.0.0.1:${edge.port}/`)).status
				).toBe(503);
			expect((await run('router_routing')).status).toBe('fail');
		} finally {
			await edge.stop(true);
		}
	});

	test('shards: none serving fails, draining warns', async () => {
		const router = createRouter({
			shards: [
				{ id: 'a', url: 'http://127.0.0.1:1' },
				{ id: 'b', url: 'http://127.0.0.1:2' }
			]
		});
		expect(await run('router_shards', { router })).toMatchObject({
			observed: { serving: 2 },
			status: 'pass'
		});
		router.drainShard('b');
		expect(await run('router_shards', { router })).toMatchObject({
			observed: { draining: ['b'] },
			status: 'warn'
		});
		router.markUnhealthy('a');
		expect(await run('router_shards', { router })).toMatchObject({
			status: 'fail'
		});
	});
});
