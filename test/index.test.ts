/**
 * Copyright 2018 Google Inc. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it, mock, spyOn } from 'bun:test';
import axios, { type Method, type RedaxiosError } from '../src/index';

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const path = url.pathname;

			const delay = path.match(/^\/delay\/(\d+)$/);
			if (delay) {
				const ms = Number(delay[1]);
				// Stop waiting as soon as the client aborts, so canceled requests leave no pending timers.
				await new Promise<void>((resolve) => {
					// The abort event doesn't replay, so a client that is already gone must be handled up front.
					if (req.signal.aborted) {
						resolve();
						return;
					}
					const timer = setTimeout(resolve, ms);
					req.signal.addEventListener(
						'abort',
						() => {
							clearTimeout(timer);
							resolve();
						},
						{ once: true }
					);
				});
				return Response.json({ delayed: ms });
			}

			const status = path.match(/^\/status\/(\d+)$/);
			if (status) return new Response(`status ${status[1]}`, { status: Number(status[1]) });

			if (path === '/redirect') return Response.redirect(new URL('/example.txt', url));

			// Reflects the received request back as JSON.
			if (path === '/echo') {
				const contentType = req.headers.get('content-type') ?? '';
				const body = contentType.startsWith('multipart/form-data')
					? Object.fromEntries(await req.formData())
					: await req.text();
				return Response.json({
					method: req.method,
					search: url.search,
					headers: Object.fromEntries(req.headers),
					body
				});
			}

			if (path === '/form') {
				return new Response('foo=bar&baz=qux', {
					headers: { 'content-type': 'application/x-www-form-urlencoded' }
				});
			}

			const file = Bun.file(`${import.meta.dir}/fixtures${path}`);
			if (await file.exists()) return new Response(file);
			return new Response('Not Found', { status: 404 });
		}
	});
	baseUrl = `http://localhost:${server.port}`;
});

afterAll(async () => {
	await server.stop(true);
});

afterEach(() => {
	mock.restore();
});

/** Replaces the global fetch with `impl`; restored by `mock.restore()` after each test. */
function stubGlobalFetch(impl: () => Promise<Response>) {
	// Bun's `typeof fetch` carries extra statics (e.g. `preconnect`) that a plain function lacks.
	return spyOn(globalThis, 'fetch').mockImplementation(impl as unknown as typeof fetch);
}

/** Replaces the global fetch with a mock that resolves to a fresh `new Response(body, init)` on every call. */
function mockFetch(body: BodyInit | null = 'yep', init?: ResponseInit) {
	return stubGlobalFetch(async () => new Response(body, init));
}

/** Replaces the global fetch with a mock that always rejects with `error`. */
function mockFetchError(error: unknown) {
	return stubGlobalFetch(() => Promise.reject(error));
}

/** Returns the `[url, init]` arguments of the most recent call to a fetch mock. */
function lastCall(fetchMock: { mock: { calls: unknown[][] } }): [string, any] {
	return fetchMock.mock.calls.at(-1) as [string, any];
}

/** Awaits `promise` and returns its rejection reason; fails if it resolves instead. */
async function catchError(promise: Promise<unknown>): Promise<RedaxiosError> {
	try {
		await promise;
	} catch (err) {
		return err as RedaxiosError;
	}
	throw new Error('Expected the request to be rejected, but it resolved');
}

describe('redaxios', () => {
	describe('basic functionality', () => {
		it('should return text and a 200 status for a simple GET request', async () => {
			const req = axios(`${baseUrl}/example.txt`);
			expect(req).toBeInstanceOf(Promise);
			const res = await req;
			expect(res.status).toBe(200);
			expect(res.data).toBe('some example content');
		});

		it('should return a rejected promise for 404 responses', async () => {
			const req = axios(`${baseUrl}/foo.txt`);
			expect(req).toBeInstanceOf(Promise);
			const err = await catchError(req);
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toBe('Request failed with status code 404');
			expect(err.status).toBe(404);
			expect(err.isAxiosError).toBe(true);
			expect(err.code).toBe('ERR_BAD_REQUEST');
			expect(err.config).toBeDefined();
			expect(err.response?.status).toBe(404);
			expect(err.response?.data).toBe('Not Found');
			expect(axios.isAxiosError(err)).toBe(true);
		});

		it('should use the global fetch by default', async () => {
			const fetchMock = mockFetch();
			await axios('/foo');
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(lastCall(fetchMock)[0]).toBe('/foo');
		});
	});

	describe('call signatures', () => {
		it('should accept a single config object', async () => {
			const fetchMock = mockFetch();
			await axios({ url: '/foo', method: 'post', data: 'hello' });
			const [url, init] = lastCall(fetchMock);
			expect(url).toBe('/foo');
			expect(init.method).toBe('POST');
			expect(init.body).toBe('hello');
		});

		it('should accept a url and a config object', async () => {
			const fetchMock = mockFetch();
			await axios('/foo', { method: 'put', data: 'hello' });
			const [url, init] = lastCall(fetchMock);
			expect(url).toBe('/foo');
			expect(init.method).toBe('PUT');
			expect(init.body).toBe('hello');
		});

		it('should default to GET', async () => {
			const fetchMock = mockFetch();
			await axios('/foo');
			expect(lastCall(fetchMock)[1].method).toBe('GET');
		});

		it.each([
			['get', 'GET'],
			['DELETE', 'DELETE'],
			['patch', 'PATCH'],
			['Options', 'OPTIONS']
		])('should normalize method "%s" to "%s"', async (method, expected) => {
			const fetchMock = mockFetch();
			await axios('/foo', { method: method as Method });
			expect(lastCall(fetchMock)[1].method).toBe(expected);
		});

		it('should expose axios.request as an alias of axios()', async () => {
			expect(axios.request).toBe(axios);
			const fetchMock = mockFetch();
			const res = await axios.request({ url: '/foo', method: 'delete' });
			expect(lastCall(fetchMock)[1].method).toBe('DELETE');
			expect(res.data).toBe('yep');
		});
	});

	describe('method aliases', () => {
		it.each(['get', 'delete', 'head', 'options'] as const)(
			'axios.%s(url, config) should send no body',
			async (method) => {
				const fetchMock = mockFetch();
				const res = await axios[method]('/foo', { headers: { 'x-foo': 'bar' } });
				const [url, init] = lastCall(fetchMock);
				expect(url).toBe('/foo');
				expect(init.method).toBe(method.toUpperCase());
				expect(init.body).toBeUndefined();
				expect(init.headers).toEqual({ 'x-foo': 'bar' });
				expect(res.status).toBe(200);
			}
		);

		it.each(['post', 'put', 'patch'] as const)(
			'axios.%s(url, data, config) should send a JSON body',
			async (method) => {
				const fetchMock = mockFetch();
				const res = await axios[method]('/foo', { hello: 'world' }, { headers: { 'x-foo': 'bar' } });
				const [url, init] = lastCall(fetchMock);
				expect(url).toBe('/foo');
				expect(init.method).toBe(method.toUpperCase());
				expect(init.body).toBe('{"hello":"world"}');
				expect(init.headers).toEqual({ 'x-foo': 'bar', 'content-type': 'application/json' });
				expect(res.status).toBe(200);
				expect(res.data).toBe('yep');
			}
		);

		it('should let the alias method take precedence over config.method', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { method: 'post' });
			expect(lastCall(fetchMock)[1].method).toBe('GET');
		});

		it('should send HEAD requests to a real server and resolve with empty data', async () => {
			const res = await axios.head(`${baseUrl}/example.txt`);
			expect(res.status).toBe(200);
			expect(res.data).toBe('');
		});
	});

	describe('response', () => {
		it('should expose status, statusText, headers and config', async () => {
			mockFetch('{"a":1}', { status: 201, statusText: 'Created', headers: { 'x-custom': 'value' } });
			const res = await axios.get('/foo', { headers: { 'x-req': '1' } });
			expect(res.status).toBe(201);
			expect(res.statusText).toBe('Created');
			expect(res.headers).toBeInstanceOf(Headers);
			expect(res.headers.get('x-custom')).toBe('value');
			expect(res.config.headers).toEqual({ 'x-req': '1' });
			expect(res.data).toEqual({ a: 1 });
		});

		it('should expose the response url, headers and flags from a real server', async () => {
			const res = await axios.get(`${baseUrl}/example.txt`);
			expectTypeOf(res.ok).toEqualTypeOf<boolean>();
			expectTypeOf(res.redirected).toEqualTypeOf<boolean>();
			expectTypeOf(res).not.toHaveProperty('redirect');
			expect(res.ok).toBe(true);
			expect(res.redirected).toBe(false);
			expect(res.url).toBe(`${baseUrl}/example.txt`);
			expect(res.headers.get('content-type')).toStartWith('text/plain');
		});

		it('should set redirected when fetch follows a redirect', async () => {
			const res = await axios.get(`${baseUrl}/redirect`);
			expect(res.redirected).toBe(true);
			expect(res.url).toBe(`${baseUrl}/example.txt`);
		});

		it('should resolve 204 No Content with an empty string', async () => {
			mockFetch(null, { status: 204 });
			const res = await axios.delete('/foo');
			expect(res.status).toBe(204);
			expect(res.data).toBe('');
		});
	});

	describe('options.responseType', () => {
		it('should parse responses as JSON by default', async () => {
			const res = await axios.get(`${baseUrl}/example.json.txt`);
			expect(res.data).toEqual({ hello: 'world' });
		});

		it('should fall back to text for non-JSON by default', async () => {
			const res = await axios.get(`${baseUrl}/example.txt`);
			expect(res.data).toBe('some example content');
		});

		it('should force JSON for responseType:json', async () => {
			const res = await axios.get(`${baseUrl}/example.json.txt`, { responseType: 'json' });
			expect(res.data).toEqual({ hello: 'world' });
		});

		// Inherited from upstream redaxios. Differs from axios, which keeps the raw text when parsing fails.
		// This is also the case that shows responseType:json is honored: the default mode would return the text.
		it('should fall back to undefined for failed JSON parse', async () => {
			const res = await axios.get(`${baseUrl}/example.txt`, { responseType: 'json' });
			expect(res.data).toBeUndefined();
		});

		// Inherited from upstream redaxios. Differs from axios, which returns the raw string for responseType:text.
		it('should still parse JSON when responseType:text', async () => {
			const res = await axios.get(`${baseUrl}/example.json.txt`, { responseType: 'text' });
			expect(res.data).toEqual({ hello: 'world' });
		});

		it('should return a Blob for responseType:blob', async () => {
			const res = await axios.get<Blob>(`${baseUrl}/example.txt`, { responseType: 'blob' });
			expect(res.data).toBeInstanceOf(Blob);
			expect(await res.data.text()).toBe('some example content');
		});

		it('should return an ArrayBuffer for responseType:arrayBuffer', async () => {
			const res = await axios.get<ArrayBuffer>(`${baseUrl}/example.txt`, { responseType: 'arrayBuffer' });
			expect(res.data).toBeInstanceOf(ArrayBuffer);
			expect(new TextDecoder().decode(res.data)).toBe('some example content');
		});

		it('should return FormData for responseType:formData', async () => {
			const res = await axios.get<FormData>(`${baseUrl}/form`, { responseType: 'formData' });
			expect(res.data).toBeInstanceOf(FormData);
			expect(res.data.get('foo')).toBe('bar');
			expect(res.data.get('baz')).toBe('qux');
		});

		it('should return the unread body stream for responseType:stream', async () => {
			const res = await axios.get<ReadableStream<Uint8Array>>(`${baseUrl}/example.txt`, { responseType: 'stream' });
			expect(res.status).toBe(200);
			expect(res.data).toBeInstanceOf(ReadableStream);
			expect(await new Response(res.data).text()).toBe('some example content');
		});

		it.each([
			[404, 'ERR_BAD_REQUEST'],
			[500, 'ERR_BAD_RESPONSE']
		] as const)('should reject stream status %d with %s and an unread body', async (status, code) => {
			const err = await catchError(axios.get(`${baseUrl}/status/${status}`, { responseType: 'stream' }));
			expect(err.code).toBe(code);
			expect(err.status).toBe(status);
			expect(err.message).toBe(`Request failed with status code ${status}`);
			expect(err.response?.status).toBe(status);
			expect(err.response?.data).toBeInstanceOf(ReadableStream);
			expect(err.response?.data).toBe(err.response?.body);
			expect(await new Response(err.response?.data).text()).toBe(`status ${status}`);
		});

		it('should resolve a stream when validateStatus accepts a 404', async () => {
			const validateStatus = mock((status: number) => status === 404);
			const res = await axios.get(`${baseUrl}/status/404`, { responseType: 'stream', validateStatus });
			expect(validateStatus).toHaveBeenCalledWith(404);
			expect(res.status).toBe(404);
			expect(await new Response(res.data).text()).toBe('status 404');
		});

		it('should reject a stream when validateStatus refuses a 2xx status', async () => {
			const err = await catchError(
				axios.get(`${baseUrl}/status/202`, { responseType: 'stream', validateStatus: (s) => s === 200 })
			);
			expect(err.status).toBe(202);
			expect(err.code).toBe('ERR_BAD_REQUEST');
			expect(await new Response(err.response?.data).text()).toBe('status 202');
		});
	});

	describe('options.baseURL', () => {
		it('should resolve URLs relative to baseURL if provided', async () => {
			const fetchMock = mockFetch('');
			const res = await axios.get('/bar', { baseURL: 'http://foo' });
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(fetchMock).toHaveBeenCalledWith(
				'http://foo/bar',
				expect.objectContaining({ method: 'GET', headers: {}, body: undefined })
			);
			expect(res.status).toBe(200);
		});

		it.each([
			['/foo', '/bar', '/foo/bar'],
			['/', '/users', '/users'],
			['http://foo', 'bar', 'http://foo/bar'],
			['https://api.example.com/', '/users', 'https://api.example.com/users'],
			['https://api.example.com/v1///', 'users', 'https://api.example.com/v1/users'],
			['/foo', 'a//b', '/foo/a//b'],
			['/foo', '', '/foo'],
			['/foo/', '', '/foo/']
		])('should join baseURL "%s" and "%s" as "%s"', async (baseURL, url, expected) => {
			const fetchMock = mockFetch();
			await axios.get(url, { baseURL });
			expect(lastCall(fetchMock)[0]).toBe(expected);
		});

		it('should apply baseURL when the query contains an absolute URL', async () => {
			const fetchMock = mockFetch();
			await axios.get('/redirect?to=https://example.com', { baseURL: 'https://api.example.com' });
			expect(lastCall(fetchMock)[0]).toBe('https://api.example.com/redirect?to=https://example.com');
		});

		it.each(['https://example.com/bar', 'ftp://example.com/bar', '//example.com/bar', '///users'])(
			'should ignore baseURL for "%s"',
			async (url) => {
				const fetchMock = mockFetch();
				await axios.get(url, { baseURL: 'http://foo' });
				expect(lastCall(fetchMock)[0]).toBe(url);
			}
		);

		it('should combine baseURL with params', async () => {
			const fetchMock = mockFetch('');
			await axios.get('/bar', { baseURL: 'http://foo', params: { a: 1 } });
			expect(lastCall(fetchMock)[0]).toBe('http://foo/bar?a=1');
		});

		it('should resolve against an instance baseURL end-to-end', async () => {
			const api = axios.create({ baseURL: baseUrl });
			const res = await api.get('/example.txt');
			expect(res.data).toBe('some example content');
		});
	});

	describe('options.params & options.paramsSerializer', () => {
		it('should not serialize missing params', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo');
			expect(lastCall(fetchMock)[0]).toBe('/foo');
		});

		it('should serialize numeric and boolean params', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { params: { a: 1, b: true } });
			expect(lastCall(fetchMock)[0]).toBe('/foo?a=1&b=true');
		});

		it('should URL-encode param values', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { params: { q: 'a b&c=d' } });
			expect(lastCall(fetchMock)[0]).toBe('/foo?q=a+b%26c%3Dd');
		});

		it('should merge params into existing url querystring', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo?c=42', { params: { a: 1, b: true } });
			expect(lastCall(fetchMock)[0]).toBe('/foo?c=42&a=1&b=true');
		});

		it('should accept a URLSearchParams instance', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { params: new URLSearchParams({ d: 'test' }) });
			expect(lastCall(fetchMock)[0]).toBe('/foo?d=test');
		});

		it('should accept a custom paramsSerializer function', async () => {
			const fetchMock = mockFetch();
			const params = { a: 1, b: true };
			const paramsSerializer = mock(() => 'e=iamthelaw');
			await axios.get('/foo', { params, paramsSerializer });
			expect(paramsSerializer).toHaveBeenCalledWith(params);
			expect(lastCall(fetchMock)[0]).toBe('/foo?e=iamthelaw');
		});

		it('should merge instance params with request params', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ params: { a: 1 } });
			await api.get('/foo', { params: { b: 2 } });
			expect(lastCall(fetchMock)[0]).toBe('/foo?a=1&b=2');
		});

		it('should replace instance params with URLSearchParams and preserve repeated keys', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ params: { a: 1 } });
			await api.get('/foo', { params: new URLSearchParams('b=2&b=3') });
			expect(lastCall(fetchMock)[0]).toBe('/foo?b=2&b=3');
		});

		it('should replace instance URLSearchParams with plain params', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ params: new URLSearchParams('a=1') });
			await api.get('/foo', { params: { b: 2 } });
			expect(lastCall(fetchMock)[0]).toBe('/foo?b=2');
		});

		it('should deliver params to the server', async () => {
			const res = await axios.get(`${baseUrl}/echo?x=0`, { params: { a: 1, q: 'a b' } });
			expect(res.data.search).toBe('?x=0&a=1&q=a+b');
		});
	});

	describe('options.headers', () => {
		it('should send only the entries of a Headers instance', async () => {
			const fetchMock = mockFetch();
			await axios('/', { headers: new Headers({ 'X-Token': 'abc' }) });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-token': 'abc' });
		});

		it('should merge request Headers with plain defaults case-insensitively', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: { 'X-Token': 'old', 'X-Default': 'a' } });
			await api('/', { headers: new Headers({ 'X-Token': 'abc' }) });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-token': 'abc', 'x-default': 'a' });
		});

		it('should merge default Headers with request Headers and generated headers', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: new Headers({ 'X-Default': 'a' }) });
			await api('/', { headers: new Headers({ 'X-Token': 'abc' }), auth: 'Bearer token' });
			expect(lastCall(fetchMock)[1].headers).toEqual({
				'x-default': 'a',
				'x-token': 'abc',
				authorization: 'Bearer token'
			});
		});

		it('should let plain request headers override default Headers case-insensitively', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: new Headers({ 'X-Token': 'old', 'X-Default': 'a' }) });
			await api('/', { headers: { 'X-Token': 'abc' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-token': 'abc', 'x-default': 'a' });
			await api('/');
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-token': 'old', 'x-default': 'a' });
		});

		it('should send request headers', async () => {
			const fetchMock = mockFetch();
			await axios('/', { headers: { 'x-foo': '2' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-foo': '2' });
		});

		it('should collapse header names differing only in case, last one winning', async () => {
			const fetchMock = mockFetch();
			await axios('/', { headers: { 'x-foo': '2', 'X-Foo': '4' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-foo': '4' });
		});

		it('should lowercase instance default header names', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: { 'Base-Upper': 'base', 'base-lower': 'base' } });
			await api('/');
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'base-upper': 'base', 'base-lower': 'base' });
		});

		it('should let request headers override instance defaults case-insensitively', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: { 'Base-Upper': 'base', 'base-lower': 'base' } });
			const res = await api('/', { headers: { 'base-upper': 'replaced', 'BASE-LOWER': 'replaced' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'base-upper': 'replaced', 'base-lower': 'replaced' });
			// The merged config exposed on the response is normalized the same way.
			expect(res.config.headers).toEqual({ 'base-upper': 'replaced', 'base-lower': 'replaced' });
		});

		it('should merge instance default headers with request headers', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: { 'x-default': 'a' } });
			await api.get('/', { headers: { 'x-request': 'b' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-default': 'a', 'x-request': 'b' });
		});

		it('should not leak request headers into instance defaults', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ headers: { 'x-default': 'a' } });
			await api.get('/', { headers: { 'x-request': 'b' } });
			await api.get('/');
			expect(lastCall(fetchMock)[1].headers).toEqual({ 'x-default': 'a' });
			expect(api.defaults.headers).toEqual({ 'x-default': 'a' });
		});

		it('should deliver headers to the server', async () => {
			const res = await axios.get(`${baseUrl}/echo`, { headers: { 'X-Custom-Header': 'hello' } });
			expect(res.data.headers['x-custom-header']).toBe('hello');
		});
	});

	describe('request body', () => {
		it('should preserve a mixed-case request Content-Type when serializing an object', async () => {
			const res = await axios.post(
				`${baseUrl}/echo`,
				{ a: 1 },
				{ headers: { 'CoNtEnT-TyPe': 'application/vnd.api+json' } }
			);
			expect(res.data.headers['content-type']).toBe('application/vnd.api+json');
			expect(res.data.body).toBe('{"a":1}');
		});

		it('should preserve the instance Content-Type when serializing an array', async () => {
			const api = axios.create({ headers: { 'Content-Type': 'application/json; charset=utf-8' } });
			const res = await api.post(`${baseUrl}/echo`, [1, 2]);
			expect(res.data.headers['content-type']).toBe('application/json; charset=utf-8');
			expect(res.data.body).toBe('[1,2]');
		});

		it('should merge nested plain objects and let null replace a default object', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ data: { nested: { a: 1 }, clear: { b: 2 } } });
			await api('/foo', { method: 'post', data: { nested: { c: 3 }, clear: null } });
			expect(JSON.parse(lastCall(fetchMock)[1].body)).toEqual({ nested: { a: 1, c: 3 }, clear: null });
		});

		it('should serialize arrays as JSON', async () => {
			const fetchMock = mockFetch();
			await axios.post('/foo', [1, 2, 3]);
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe('[1,2,3]');
			expect(init.headers).toEqual({ 'content-type': 'application/json' });
		});

		it('should send string bodies as-is without a content-type', async () => {
			const fetchMock = mockFetch();
			await axios.post('/foo', 'raw text');
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe('raw text');
			expect(init.headers).toEqual({});
		});

		it('should use config.data as the body', async () => {
			const fetchMock = mockFetch();
			await axios({ url: '/foo', method: 'post', data: { hello: 'world' } });
			expect(lastCall(fetchMock)[1].body).toBe('{"hello":"world"}');
		});

		it('should send config.data as the body of a DELETE request', async () => {
			const fetchMock = mockFetch();
			await axios.delete('/foo', { data: { id: 1 } });
			const [, init] = lastCall(fetchMock);
			expect(init.method).toBe('DELETE');
			expect(init.body).toBe('{"id":1}');
			expect(init.headers).toEqual({ 'content-type': 'application/json' });
		});

		it('should prefer the data argument over config.data', async () => {
			const fetchMock = mockFetch();
			await axios.post('/foo', { from: 'argument' }, { data: { from: 'config' } });
			expect(lastCall(fetchMock)[1].body).toBe('{"from":"argument"}');
		});

		it('should pass URLSearchParams bodies through unchanged', async () => {
			const fetchMock = mockFetch();
			const body = new URLSearchParams({ a: '1' });
			await axios.post('/foo', body);
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe(body);
			expect(init.headers).toEqual({});
		});

		it('should pass Blob bodies through unchanged', async () => {
			const fetchMock = mockFetch();
			const body = new Blob(['binary']);
			await axios.put('/foo', body);
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe(body);
			expect(init.headers).toEqual({});
		});

		it('should deliver a JSON body to the server', async () => {
			const res = await axios.post(`${baseUrl}/echo`, { hello: 'world' });
			expect(res.data.method).toBe('POST');
			expect(res.data.headers['content-type']).toBe('application/json');
			expect(JSON.parse(res.data.body)).toEqual({ hello: 'world' });
		});

		describe('FormData support', () => {
			it('should not send JSON content-type when data contains FormData', async () => {
				const fetchMock = mockFetch();
				const formData = new FormData();
				await axios.post('/foo', formData);
				expect(fetchMock).toHaveBeenCalledWith('/foo', expect.objectContaining({ body: formData, headers: {} }));
			});

			it('should preserve a custom content-type header when using FormData', async () => {
				const fetchMock = mockFetch();
				const data = new FormData();
				data.append('hello', 'world');
				const res = await axios.post('/foo', data, { headers: { 'content-type': 'multipart/form-data' } });
				expect(fetchMock).toHaveBeenCalledTimes(1);
				expect(fetchMock).toHaveBeenCalledWith(
					'/foo',
					expect.objectContaining({
						method: 'POST',
						headers: { 'content-type': 'multipart/form-data' },
						body: data
					})
				);
				expect(res.status).toBe(200);
				expect(res.data).toBe('yep');
			});

			it('should deliver FormData to the server as multipart/form-data', async () => {
				const data = new FormData();
				data.append('hello', 'world');
				const res = await axios.post(`${baseUrl}/echo`, data);
				expect(res.data.headers['content-type']).toStartWith('multipart/form-data; boundary=');
				expect(res.data.body).toEqual({ hello: 'world' });
			});
		});
	});

	describe('options.transformRequest', () => {
		let fetchMock: ReturnType<typeof mockFetch>;
		beforeEach(() => {
			fetchMock = mockFetch();
		});

		it('should transform the data before it is serialized', async () => {
			await axios.post('/foo', { a: 1 }, { transformRequest: [(data) => ({ ...data, b: 2 })] });
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe('{"a":1,"b":2}');
			expect(init.headers).toEqual({ 'content-type': 'application/json' });
		});

		it('should pass the data and request headers to each transform', async () => {
			const transform = mock((data: any) => data);
			await axios.post('/foo', { a: 1 }, { headers: { 'x-foo': 'bar' }, transformRequest: [transform] });
			expect(transform).toHaveBeenCalledWith({ a: 1 }, { 'x-foo': 'bar' });
		});

		// Inherited from upstream redaxios: a transform that returns nothing keeps the current data, so it can be used
		// only for side effects such as adding headers. Differs from axios, where the return value always replaces data.
		it('should keep the data when a transform only adds headers and returns nothing', async () => {
			await axios.post(
				'/foo',
				{ a: 1 },
				{
					headers: { 'x-foo': 'bar' },
					transformRequest: [
						(_data, headers) => {
							(headers as Record<string, string>)['x-signature'] = 'signed';
						}
					]
				}
			);
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe('{"a":1}');
			expect(init.headers).toEqual({ 'x-foo': 'bar', 'x-signature': 'signed', 'content-type': 'application/json' });
		});

		it('should preserve a Content-Type set by a transform', async () => {
			await axios.patch(
				'/foo',
				{ a: 1 },
				{
					headers: {},
					transformRequest: [
						(_data, headers) => {
							(headers as Record<string, string>)['Content-Type'] = 'application/merge-patch+json';
						}
					]
				}
			);
			const [, init] = lastCall(fetchMock);
			expect(init.headers).toEqual({ 'content-type': 'application/merge-patch+json' });
			expect(init.body).toBe('{"a":1}');
		});

		it('should apply multiple transforms in order', async () => {
			await axios.post('/foo', 'a', {
				transformRequest: [(data) => `${data}b`, (data) => `${data}c`]
			});
			expect(lastCall(fetchMock)[1].body).toBe('abc');
		});

		it('should send a string returned by a transform without a JSON content-type', async () => {
			await axios.post('/foo', { a: 1 }, { transformRequest: [(data) => new URLSearchParams(data).toString()] });
			const [, init] = lastCall(fetchMock);
			expect(init.body).toBe('a=1');
			expect(init.headers).toEqual({});
		});

		it('should apply instance transforms', async () => {
			const api = axios.create({ transformRequest: [(data) => `${data}-instance`] });
			await api.post('/foo', 'data');
			expect(lastCall(fetchMock)[1].body).toBe('data-instance');
		});

		// Inherited from upstream redaxios: array options are concatenated when merged, so request transforms run
		// after the instance ones. Differs from axios, where a request's transformRequest replaces the instance's.
		it('should run instance transforms before request transforms', async () => {
			const api = axios.create({ transformRequest: [(data) => `${data}-instance`] });
			await api.post('/foo', 'data', { transformRequest: [(data) => `${data}-request`] });
			expect(lastCall(fetchMock)[1].body).toBe('data-instance-request');
		});
	});

	describe('options.auth', () => {
		it('should send auth as the authorization header', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { auth: 'Bearer token' });
			expect(lastCall(fetchMock)[1].headers).toEqual({ authorization: 'Bearer token' });
		});

		it('should take precedence over an Authorization header', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { auth: 'Bearer new', headers: { Authorization: 'Bearer old' } });
			expect(lastCall(fetchMock)[1].headers).toEqual({ authorization: 'Bearer new' });
		});
	});

	describe('options.withCredentials', () => {
		it('should set credentials to "include" when true', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo', { withCredentials: true });
			expect(lastCall(fetchMock)[1].credentials).toBe('include');
		});

		it('should leave credentials unset by default', async () => {
			const fetchMock = mockFetch();
			await axios.get('/foo');
			expect(lastCall(fetchMock)[1].credentials).toBeUndefined();
		});
	});

	describe('options.fetch', () => {
		it('should invoke custom fetch immediately and reject with its synchronous error', async () => {
			const error = new Error('invalid request');
			const customFetch = mock(() => {
				throw error;
			});
			const req = axios('/foo', { fetch: customFetch as unknown as typeof fetch });
			expect(customFetch).toHaveBeenCalledTimes(1);
			expect(await req.catch((err) => err)).toBe(error);
		});

		it('should accept a custom fetch implementation', async () => {
			const customFetch = mock((...args: Parameters<typeof fetch>) => fetch(...args));
			const res = await axios.get(`${baseUrl}/example.json.txt`, { fetch: customFetch as unknown as typeof fetch });
			expect(customFetch).toHaveBeenCalledTimes(1);
			expect(res.status).toBe(200);
			expect(res.data).toEqual({ hello: 'world' });
		});

		it('should use the custom fetch instead of the global one', async () => {
			const globalFetch = mockFetch();
			const customFetch = mock(async () => new Response('custom'));
			const res = await axios.get('/foo', { fetch: customFetch as unknown as typeof fetch });
			expect(globalFetch).not.toHaveBeenCalled();
			expect(customFetch).toHaveBeenCalledWith('/foo', expect.objectContaining({ method: 'GET' }));
			expect(res.data).toBe('custom');
		});

		it('should use a custom fetch from instance defaults', async () => {
			const customFetch = mock(async () => new Response('custom'));
			const api = axios.create({ fetch: customFetch as unknown as typeof fetch });
			const res = await api.get('/foo');
			expect(customFetch).toHaveBeenCalledTimes(1);
			expect(res.data).toBe('custom');
		});
	});

	describe('options.validateStatus', () => {
		it('should reject statuses refused by validateStatus', async () => {
			mockFetch('accepted', { status: 202 });
			const err = await catchError(axios.get('/foo', { validateStatus: (s) => s === 200 }));
			expect(err.status).toBe(202);
			expect(err.code).toBe('ERR_BAD_REQUEST');
			expect(err.isAxiosError).toBe(true);
		});

		it('should resolve error statuses accepted by validateStatus', async () => {
			const res = await axios.get(`${baseUrl}/status/404`, { validateStatus: () => true });
			expect(res.status).toBe(404);
			expect(res.ok).toBe(false);
			expect(res.data).toBe('status 404');
		});

		it('should call validateStatus with the response status', async () => {
			mockFetch('', { status: 418 });
			const validateStatus = mock(() => true);
			await axios.get('/foo', { validateStatus });
			expect(validateStatus).toHaveBeenCalledWith(418);
		});

		it('should apply an instance-level validateStatus', async () => {
			const api = axios.create({ validateStatus: (s) => s < 500 });
			const res = await api.get(`${baseUrl}/status/404`);
			expect(res.status).toBe(404);
			const err = await catchError(api.get(`${baseUrl}/status/500`));
			expect(err.status).toBe(500);
		});
	});

	describe('axios.create', () => {
		it('should return an instance exposing the full API', () => {
			const api = axios.create();
			expect(api).toBeInstanceOf(Function);
			expect(api.request).toBe(api);
			for (const method of ['get', 'delete', 'head', 'options', 'post', 'put', 'patch', 'create'] as const) {
				expect(api[method]).toBeInstanceOf(Function);
			}
			expect(api.isAxiosError).toBeInstanceOf(Function);
			expect(api.isCancel).toBeInstanceOf(Function);
		});

		it('should expose the given defaults', () => {
			const defaults = { baseURL: 'http://foo' };
			expect(axios.create(defaults).defaults).toEqual(defaults);
			expect(axios.create().defaults).toEqual({});
		});

		it('should apply instance defaults to every request', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ baseURL: 'http://foo', headers: { 'x-foo': 'bar' }, withCredentials: true });
			await api.get('/a');
			await api.post('/b', { c: 1 });
			expect(fetchMock.mock.calls[0]).toEqual([
				'http://foo/a',
				expect.objectContaining({ method: 'GET', headers: { 'x-foo': 'bar' }, credentials: 'include' })
			]);
			expect(fetchMock.mock.calls[1]).toEqual([
				'http://foo/b',
				expect.objectContaining({
					method: 'POST',
					headers: { 'x-foo': 'bar', 'content-type': 'application/json' },
					credentials: 'include',
					body: '{"c":1}'
				})
			]);
		});

		it('should let request config override instance defaults', async () => {
			const fetchMock = mockFetch();
			const api = axios.create({ baseURL: 'http://foo', withCredentials: true });
			await api.get('/a', { baseURL: 'http://bar', withCredentials: false });
			const [url, init] = lastCall(fetchMock);
			expect(url).toBe('http://bar/a');
			expect(init.credentials).toBeUndefined();
		});

		it('should keep instances independent of each other', async () => {
			const fetchMock = mockFetch();
			const a = axios.create({ baseURL: 'http://a', headers: { 'x-instance': 'a' } });
			const b = axios.create({ baseURL: 'http://b' });
			await a.get('/');
			await b.get('/');
			await axios.get('/');
			expect(fetchMock.mock.calls.map(([url, init]: any) => [url, init.headers])).toEqual([
				['http://a/', { 'x-instance': 'a' }],
				['http://b/', {}],
				['/', {}]
			]);
		});
	});

	describe('request preparation errors', () => {
		it('should reject with the original transformRequest error', async () => {
			const error = new Error('invalid body');
			const transform = () => {
				throw error;
			};
			const err = await axios.post('/foo', 'data', { transformRequest: [transform] }).catch((err) => err);
			expect(err).toBe(error);
		});

		it('should reject with the original paramsSerializer error', async () => {
			const error = new Error('invalid params');
			const paramsSerializer = () => {
				throw error;
			};
			const err = await axios.get('/foo', { params: { a: 1 }, paramsSerializer }).catch((err) => err);
			expect(err).toBe(error);
		});

		it('should reject with a TypeError for a circular body', async () => {
			const body: { self?: object } = {};
			body.self = body;
			expect(await axios.post('/foo', body).catch((err) => err)).toBeInstanceOf(TypeError);
		});

		it('should reject with a TypeError for config.data containing a BigInt', async () => {
			const err = await axios({ url: '/foo', method: 'post', data: { id: 1n } }).catch((err) => err);
			expect(err).toBeInstanceOf(TypeError);
		});
	});

	describe('error handling', () => {
		it.each([
			[400, 'ERR_BAD_REQUEST'],
			[401, 'ERR_BAD_REQUEST'],
			[404, 'ERR_BAD_REQUEST'],
			[499, 'ERR_BAD_REQUEST'],
			[500, 'ERR_BAD_RESPONSE'],
			[502, 'ERR_BAD_RESPONSE'],
			[503, 'ERR_BAD_RESPONSE']
		])('should reject status %d with %s', async (status, code) => {
			const err = await catchError(axios.get(`${baseUrl}/status/${status}`));
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toBe(`Request failed with status code ${status}`);
			expect(err.code).toBe(code as RedaxiosError['code']);
			expect(err.status).toBe(status);
			expect(err.isAxiosError).toBe(true);
			expect(err.response?.status).toBe(status);
			expect(err.response?.data).toBe(`status ${status}`);
		});

		it('should produce ERR_NETWORK for network failures', async () => {
			mockFetchError(new TypeError('Failed to fetch'));
			const err = await catchError(axios.get('/foo', { headers: { 'x-foo': 'bar' } }));
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toBe('Failed to fetch');
			expect(err.code).toBe('ERR_NETWORK');
			expect(err.status).toBe(0);
			expect(err.isAxiosError).toBe(true);
			expect(err.response).toBeUndefined();
			expect(err.config.headers).toEqual({ 'x-foo': 'bar' });
		});

		it('should preserve the fetch error and serialize its underlying network failure', async () => {
			const cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
			const failure = new TypeError('fetch failed', { cause });
			mockFetchError(failure);
			const err = await catchError(axios.get('/foo'));
			expect(err.code).toBe('ERR_NETWORK');
			expect(err.message).toBe('fetch failed');
			expect(err.cause).toBe(failure);
			expect(JSON.parse(JSON.stringify(err)).cause).toEqual({
				name: 'TypeError',
				message: 'fetch failed',
				cause: { name: 'Error', message: 'Connect Timeout Error', code: 'UND_ERR_CONNECT_TIMEOUT' }
			});
		});

		it('should serialize a self-referential cause only once', async () => {
			const failure = new Error('loop');
			failure.cause = failure;
			mockFetchError(failure);
			const err = await catchError(axios.get('/foo'));
			expect(JSON.parse(JSON.stringify(err)).cause).toEqual({ name: 'Error', message: 'loop' });
		});

		it('should limit longer cycles to two levels in JSON', async () => {
			const inner = new Error('inner');
			const outer = new Error('outer', { cause: inner });
			inner.cause = outer;
			mockFetchError(outer);
			const err = await catchError(axios.get('/foo'));
			expect(JSON.parse(JSON.stringify(err)).cause).toEqual({
				name: 'Error',
				message: 'outer',
				cause: { name: 'Error', message: 'inner' }
			});
		});

		it('should fall back to "Network Error" when the failure has no message', async () => {
			mockFetchError(new TypeError(''));
			const err = await catchError(axios.get('/foo'));
			expect(err.message).toBe('Network Error');
			expect(err.code).toBe('ERR_NETWORK');
		});

		it('should produce ERR_NETWORK when the server is unreachable', async () => {
			const closed = Bun.serve({ port: 0, fetch: () => new Response() });
			const url = `http://localhost:${closed.port}/`;
			await closed.stop(true);
			const err = await catchError(axios.get(url));
			expect(err.code).toBe('ERR_NETWORK');
			expect(err.status).toBe(0);
			expect(axios.isCancel(err)).toBe(false);
		});

		it('should include response data, headers and statusText in error.response', async () => {
			mockFetch('{"errors":["invalid"]}', {
				status: 422,
				statusText: 'Unprocessable Entity',
				headers: { 'x-request-id': 'abc' }
			});
			const err = await catchError(axios.post('/foo', { bad: 'data' }));
			expect(err.response?.status).toBe(422);
			expect(err.response?.statusText).toBe('Unprocessable Entity');
			expect(err.response?.headers.get('x-request-id')).toBe('abc');
			expect(err.response?.data).toEqual({ errors: ['invalid'] });
		});

		it('should include config in error', async () => {
			mockFetch('', { status: 403 });
			const err = await catchError(axios.get('/secret', { headers: { 'x-token': 'abc' } }));
			expect(err.config.headers).toEqual({ 'x-token': 'abc' });
			expect(err.response?.config).toBe(err.config);
		});

		it('should support error toJSON()', async () => {
			mockFetch('', { status: 404 });
			const err = await catchError(axios.get('/missing'));
			const json = (err as RedaxiosError & { toJSON(): any }).toJSON();
			expect(err).not.toHaveProperty('cause');
			expect(json).not.toHaveProperty('cause');
			expect(json.message).toBe('Request failed with status code 404');
			expect(json.status).toBe(404);
			expect(json.code).toBe('ERR_BAD_REQUEST');
			expect(json.config).toBe(err.config);
		});

		it('should be serializable with JSON.stringify()', async () => {
			mockFetch('', { status: 500 });
			const err = await catchError(axios.get('/boom', { headers: { 'x-foo': 'bar' } }));
			expect(JSON.parse(JSON.stringify(err))).toEqual({
				message: 'Request failed with status code 500',
				code: 'ERR_BAD_RESPONSE',
				status: 500,
				config: { headers: { 'x-foo': 'bar' } }
			});
		});
	});

	describe('axios.isAxiosError', () => {
		it('should identify redaxios errors', async () => {
			mockFetch('', { status: 400 });
			expect(axios.isAxiosError(await catchError(axios.get('/foo')))).toBe(true);
		});

		it('should identify objects flagged with isAxiosError', () => {
			expect(axios.isAxiosError({ isAxiosError: true })).toBe(true);
			expect(axios.isAxiosError({ isAxiosError: false })).toBe(false);
		});

		it('should reject non-redaxios values', () => {
			expect(axios.isAxiosError(new Error('nope'))).toBe(false);
			expect(axios.isAxiosError({})).toBe(false);
			expect(axios.isAxiosError('error')).toBe(false);
			expect(axios.isAxiosError(null)).toBe(false);
			expect(axios.isAxiosError(undefined)).toBe(false);
		});
	});

	describe('options.signal (request cancellation)', () => {
		it('should cancel with the request signal when an instance signal is set', async () => {
			const api = axios.create({ signal: new AbortController().signal });
			const controller = new AbortController();
			const promise = api.get(`${baseUrl}/delay/200`, { signal: controller.signal });
			controller.abort();
			const err = await catchError(promise);
			expect(err.config.signal).toBe(controller.signal);
			expect(err.code).toBe('ERR_CANCELED');
		});

		it('should pass signal directly to fetch when no timeout is set', async () => {
			const controller = new AbortController();
			const fetchMock = mockFetch('');
			await axios.get('/foo', { signal: controller.signal });
			expect(lastCall(fetchMock)[1].signal).toBe(controller.signal);
		});

		it('should not pass a signal when neither signal nor timeout is set', async () => {
			const fetchMock = mockFetch('');
			await axios.get('/foo');
			expect(lastCall(fetchMock)[1].signal).toBeUndefined();
		});

		it('should reject with ERR_CANCELED when signal is already aborted', async () => {
			const controller = new AbortController();
			controller.abort();
			const err = await catchError(axios.get(`${baseUrl}/delay/200`, { signal: controller.signal }));
			expect(err.isAxiosError).toBe(true);
			expect(err.code).toBe('ERR_CANCELED');
			expect(err.message).toBe('canceled');
			expect(err.status).toBe(0);
			expect(err.response).toBeUndefined();
			expect(err.config.signal).toBe(controller.signal);
			expect(axios.isCancel(err)).toBe(true);
		});

		it('should abort an in-flight request when signal is triggered', async () => {
			const controller = new AbortController();
			const promise = axios.get(`${baseUrl}/delay/5000`, { signal: controller.signal });
			setTimeout(() => controller.abort(), 10);
			const err = await catchError(promise);
			expect(err.isAxiosError).toBe(true);
			expect(err.code).toBe('ERR_CANCELED');
			expect(err.message).toBe('canceled');
			expect(axios.isCancel(err)).toBe(true);
		});

		it.each([
			['a string', 'custom reason'],
			['null', null],
			['an Error', new Error('custom reason')]
		])('should reject with ERR_CANCELED when aborted with %s as the reason', async (_, reason) => {
			const controller = new AbortController();
			const promise = axios.get(`${baseUrl}/delay/5000`, { signal: controller.signal });
			setTimeout(() => controller.abort(reason), 10);
			const err = await catchError(promise);
			expect(err.code).toBe('ERR_CANCELED');
			expect(err.message).toBe('canceled');
			expect(err.cause).toBe(reason);
			expect(JSON.parse(JSON.stringify(err)).cause).toEqual(
				reason instanceof Error ? { name: 'Error', message: reason.message } : reason
			);
		});

		it('should not affect successful requests when signal is not aborted', async () => {
			const controller = new AbortController();
			const res = await axios.get(`${baseUrl}/example.txt`, { signal: controller.signal });
			expect(res.status).toBe(200);
			expect(res.data).toBe('some example content');
		});
	});

	describe('options.timeout', () => {
		it('should reject with ECONNABORTED when request exceeds timeout', async () => {
			const err = await catchError(axios.get(`${baseUrl}/delay/5000`, { timeout: 50 }));
			expect(err.isAxiosError).toBe(true);
			expect(err.code).toBe('ECONNABORTED');
			expect(err.message).toBe('timeout of 50ms exceeded');
			expect(err.cause).toBeInstanceOf(DOMException);
			expect(JSON.parse(JSON.stringify(err)).cause.name).toBe('TimeoutError');
			expect(err.status).toBe(0);
			expect(err.response).toBeUndefined();
			expect(err.config.timeout).toBe(50);
			expect(axios.isCancel(err)).toBe(false);
		});

		it('should not timeout if request completes within the limit', async () => {
			const res = await axios.get(`${baseUrl}/delay/10`, { timeout: 5000 });
			expect(res.status).toBe(200);
			expect(res.data).toEqual({ delayed: 10 });
		});

		it('should ignore timeout when set to 0', async () => {
			const fetchMock = mockFetch('');
			await axios.get('/foo', { timeout: 0 });
			expect(lastCall(fetchMock)[1].signal).toBeUndefined();
		});

		it('should apply an instance-level timeout', async () => {
			const api = axios.create({ timeout: 50 });
			const err = await catchError(api.get(`${baseUrl}/delay/5000`));
			expect(err.code).toBe('ECONNABORTED');
			expect(err.message).toBe('timeout of 50ms exceeded');
		});

		it('should let a request disable an instance-level timeout with 0', async () => {
			const fetchMock = mockFetch('');
			const api = axios.create({ timeout: 50 });
			await api.get('/foo', { timeout: 0 });
			expect(lastCall(fetchMock)[1].signal).toBeUndefined();
		});

		it('should reject with ERR_CANCELED when combined with an already-aborted signal', async () => {
			const controller = new AbortController();
			controller.abort();
			const err = await catchError(axios.get(`${baseUrl}/delay/200`, { timeout: 5000, signal: controller.signal }));
			expect(err.code).toBe('ERR_CANCELED');
			expect(axios.isCancel(err)).toBe(true);
		});

		it('should work together with signal (timeout fires first)', async () => {
			const controller = new AbortController();
			const err = await catchError(axios.get(`${baseUrl}/delay/5000`, { timeout: 50, signal: controller.signal }));
			expect(err.code).toBe('ECONNABORTED');
			expect(axios.isCancel(err)).toBe(false);
		});

		it('should work together with signal (cancel fires first)', async () => {
			const controller = new AbortController();
			const promise = axios.get(`${baseUrl}/delay/5000`, { timeout: 5000, signal: controller.signal });
			setTimeout(() => controller.abort(), 10);
			const err = await catchError(promise);
			expect(err.code).toBe('ERR_CANCELED');
			expect(axios.isCancel(err)).toBe(true);
		});
	});

	describe('axios.isCancel', () => {
		it('should return true for cancel errors', () => {
			expect(axios.isCancel({ code: 'ERR_CANCELED' })).toBe(true);
		});

		it('should return false for non-cancel errors', () => {
			expect(axios.isCancel({ code: 'ERR_NETWORK' })).toBe(false);
			expect(axios.isCancel({ code: 'ERR_BAD_REQUEST' })).toBe(false);
			expect(axios.isCancel({ code: 'ECONNABORTED' })).toBe(false);
			expect(axios.isCancel(new Error('nope'))).toBe(false);
			expect(axios.isCancel(null)).toBe(false);
			expect(axios.isCancel(undefined)).toBe(false);
		});
	});
});
