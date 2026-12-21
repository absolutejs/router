import { afterEach, expect, test } from 'bun:test';
import {
	clearRouterHealthLog,
	routerHealthEvents,
	recordRouterFailure
} from '../src/healthLog';

afterEach(() => clearRouterHealthLog());

test('an unparseable response is classified invalid', () => {
	recordRouterFailure(
		'resolve',
		'api',
		new Error('invalid JSON response from server')
	);
	expect(routerHealthEvents('resolve').at(-1)?.kind).toBe('invalid');
});
