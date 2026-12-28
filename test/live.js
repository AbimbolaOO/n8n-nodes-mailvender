'use strict';
// Runs the built nodes against a real Mailvender API (local by default) with real HTTP, and receives real signed
// webhook deliveries from its worker. Not part of `npm test`: needs the API, a key, and the worker able to reach
// this machine.
//   MAILVENDER_KEY=mv_… [MAILVENDER_API=http://localhost:8000] [HOOK_HOST=host.docker.internal] node test/live.js
const assert = require('node:assert/strict');
const http = require('node:http');

const { Mailvender } = require('../dist/nodes/Mailvender/Mailvender.node.js');
const { MailvenderTrigger } = require('../dist/nodes/MailvenderTrigger/MailvenderTrigger.node.js');

const API = process.env.MAILVENDER_API || 'http://localhost:8000';
const KEY = process.env.MAILVENDER_KEY;
const HOOK_HOST = process.env.HOOK_HOST || 'host.docker.internal';
if (!KEY) throw new Error('Set MAILVENDER_KEY');

// Behaves like n8n's httpRequestWithAuthentication: the credential's header, JSON, qs, and an axios-shaped error.
async function httpRequestWithAuthentication(_credential, options) {
	const url = new URL(options.url);
	for (const [k, v] of Object.entries(options.qs || {})) url.searchParams.set(k, String(v));
	const response = await fetch(url, {
		method: options.method,
		headers: { ...options.headers, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	const text = await response.text();
	const data = text ? JSON.parse(text) : null;
	if (!response.ok) {
		throw Object.assign(new Error(`Request failed with status code ${response.status}`), {
			response: { status: response.status, data },
		});
	}
	return data;
}

function ctx(params, extra = {}) {
	return {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name, _i, fallback) => (name in params ? params[name] : fallback),
		getNode: () => ({ name: 'Mailvender', type: 'mailvender', typeVersion: 1, position: [0, 0], parameters: {} }),
		continueOnFail: () => false,
		getCredentials: async () => ({ apiKey: KEY, baseUrl: API }),
		helpers: { httpRequestWithAuthentication, returnJsonArray: (j) => [{ json: j }] },
		...extra,
	};
}

const node = new Mailvender();
const run = async (params) => (await node.execute.call(ctx(params)))[0].map((o) => o.json);

(async () => {
	const email = `ada-${Date.now()}@example.org`;

	// Trigger first, so the contact events below are delivered to it.
	const received = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			received.push({ headers: req.headers, rawBody: Buffer.concat(chunks) });
			res.end('ok');
		});
	});
	await new Promise((r) => server.listen(0, r));
	const hookUrl = `http://${HOOK_HOST}:${server.address().port}/webhook`;
	const staticData = {};
	const trigger = new MailvenderTrigger();
	const hookCtx = (params) =>
		ctx(params, {
			getWorkflowStaticData: () => staticData,
			getNodeWebhookUrl: () => hookUrl,
			getWorkflow: () => ({ name: 'Live test' }),
		});
	const triggerParams = { events: ['contact.added', 'contact.tagged'], options: {} };
	assert.equal(await trigger.webhookMethods.default.checkExists.call(hookCtx(triggerParams)), false);
	assert.equal(await trigger.webhookMethods.default.create.call(hookCtx(triggerParams)), true);
	assert.equal(await trigger.webhookMethods.default.checkExists.call(hookCtx(triggerParams)), true);
	console.log('✓ trigger: webhook made', staticData.webhookId);

	let [c] = await run({
		resource: 'contact',
		operation: 'upsert',
		email,
		additionalFields: { firstName: 'Ada', tags: 'vip, newsletter', fields: { field: [{ name: 'plan', value: 'pro' }] } },
	});
	assert.equal(c.created, true);
	assert.equal(c.fields.first_name, 'Ada');
	assert.equal(c.fields.plan, 'pro');
	assert.deepEqual([...c.tags].sort(), ['newsletter', 'vip']);
	console.log('✓ create or update: created', c.status);

	[c] = await run({ resource: 'contact', operation: 'upsert', email, additionalFields: { lastName: 'Lovelace', removeTags: 'newsletter' } });
	assert.equal(c.created, false);
	assert.equal(c.fields.last_name, 'Lovelace');
	assert.deepEqual(c.tags, ['vip']);
	console.log('✓ create or update: updated');

	[c] = await run({ resource: 'contact', operation: 'find', email: email.toUpperCase() });
	assert.equal(c.email, email);
	assert.deepEqual(await run({ resource: 'contact', operation: 'find', email: 'nobody-here@example.org' }), []);
	console.log('✓ get: found, and nothing for an unknown address');

	[c] = await run({ resource: 'contact', operation: 'removeTags', email, removeTags: 'vip' });
	assert.deepEqual(c.tags, []);
	await assert.rejects(run({ resource: 'contact', operation: 'removeTags', email: 'nobody-here@example.org', removeTags: 'x' }), /isn’t one of your contacts/);
	console.log('✓ remove tags');

	const many = await run({ resource: 'contact', operation: 'getAll', returnAll: false, limit: 5, filters: { q: email } });
	assert.equal(many.length, 1);
	console.log('✓ get many with a filter');

	const [s] = await run({ resource: 'suppression', operation: 'create', email: `stop-${Date.now()}@example.org` });
	assert.ok(s.email);
	const sups = await run({ resource: 'suppression', operation: 'getAll', returnAll: true });
	assert.ok(sups.some((x) => x.email === s.email));
	console.log('✓ suppressions: create, get many');

	await assert.rejects(run({ resource: 'suppression', operation: 'create', email: 'not an address' }), (e) => {
		console.log('  (refused as expected:', JSON.stringify(e.message) + ')');
		return e.constructor.name === 'NodeApiError';
	});

	const { loadOptions } = node.methods;
	for (const name of ['getSenders', 'getForms', 'getAutomations']) {
		const options = await loadOptions[name].call(ctx({}));
		assert.ok(Array.isArray(options));
	}
	console.log('✓ dropdowns answer (senders, forms, automations)');

	// Real deliveries: contact.added + contact.tagged ×2 from the first upsert (worker posts them).
	const deadline = Date.now() + 60000;
	while (received.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1000));
	assert.ok(received.length >= 1, 'no webhook delivery arrived');
	const types = [];
	for (const delivery of received) {
		const event = JSON.parse(delivery.rawBody.toString());
		let status;
		const answer = await trigger.webhook.call(
			ctx(triggerParams, {
				getWorkflowStaticData: () => staticData,
				getRequestObject: () => ({ rawBody: delivery.rawBody }),
				getHeaderData: () => delivery.headers,
				getBodyData: () => event,
				getResponseObject: () => ({ status: (x) => ({ send: () => (status = x) }) }),
			}),
		);
		assert.equal(status, undefined, 'a real delivery failed the signature check');
		types.push(answer.workflowData[0][0].json.event_type);
	}
	console.log('✓ trigger: real signed deliveries accepted:', types.join(', '));

	assert.equal(await trigger.webhookMethods.default.delete.call(hookCtx(triggerParams)), true);
	assert.deepEqual(staticData, {});
	console.log('✓ trigger: webhook removed');
	server.close();
})().catch((error) => {
	console.error('✗', error);
	process.exit(1);
});
