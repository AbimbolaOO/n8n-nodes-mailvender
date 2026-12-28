'use strict';
// Runs the built nodes (npm run build first) with a fake n8n context that records every request.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { NodeApiError } = require('n8n-workflow');

const { Mailvender } = require('../dist/nodes/Mailvender/Mailvender.node.js');
const { MailvenderTrigger, signatureIsValid } = require('../dist/nodes/MailvenderTrigger/MailvenderTrigger.node.js');
const { MailvenderApi } = require('../dist/credentials/MailvenderApi.credentials.js');
const { explain, tagList } = require('../dist/nodes/Mailvender/GenericFunctions.js');

const NODE = { name: 'Mailvender', type: 'n8n-nodes-mailvender.mailvender', typeVersion: 1, position: [0, 0], parameters: {} };

// answers: list of (options) => response | Error
function context(params, answers, { items = [{ json: {} }], continueOnFail = false, staticData = {} } = {}) {
	const calls = [];
	const ctx = {
		calls,
		getInputData: () => items,
		getNodeParameter: (name, _i, fallback) => (name in params ? params[name] : fallback),
		getNode: () => NODE,
		continueOnFail: () => continueOnFail,
		getCredentials: async () => ({ apiKey: 'mv_test', baseUrl: 'https://api.example.test/' }),
		getWorkflowStaticData: () => staticData,
		getNodeWebhookUrl: () => 'https://n8n.example.test/webhook/abc/webhook',
		getWorkflow: () => ({ name: 'Signups' }),
		helpers: {
			httpRequestWithAuthentication: async (credential, options) => {
				assert.equal(credential, 'mailvenderApi');
				calls.push(options);
				const answer = answers.shift();
				if (!answer) throw new Error(`Unexpected request ${options.method} ${options.url}`);
				const result = answer(options);
				if (result instanceof Error) throw result;
				return result;
			},
			returnJsonArray: (json) => (Array.isArray(json) ? json : [json]).map((j) => ({ json: j })),
		},
	};
	return ctx;
}

const httpError = (status, body) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, body } });

test('the credential checks the key with /v1/whoami and sends it as a Bearer token', () => {
	const credential = new MailvenderApi();
	assert.equal(credential.test.request.url, '/v1/whoami');
	assert.equal(credential.authenticate.properties.headers.Authorization, '=Bearer {{$credentials.apiKey}}');
});

test('create or update a contact sends fields and tags', async () => {
	const ctx = context(
		{
			resource: 'contact',
			operation: 'upsert',
			email: 'ada@example.org',
			additionalFields: { firstName: 'Ada', tags: 'vip, newsletter', fields: { field: [{ name: 'plan', value: 'pro' }] } },
		},
		[(o) => ({ id: 'c1', email: o.body.email, created: true })],
	);
	const [out] = await new Mailvender().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].method, 'PUT');
	assert.equal(ctx.calls[0].url, 'https://api.example.test/v1/contacts');
	assert.deepEqual(ctx.calls[0].body, {
		email: 'ada@example.org',
		fields: { plan: 'pro', first_name: 'Ada' },
		tags: ['vip', 'newsletter'],
		remove_tags: [],
	});
	assert.deepEqual(out, [{ json: { id: 'c1', email: 'ada@example.org', created: true }, pairedItem: { item: 0 } }]);
});

test('get a contact returns nothing (not an error) when the address is not a contact', async () => {
	const ctx = context({ resource: 'contact', operation: 'find', email: 'no@example.org' }, [
		() => httpError(404, { error: { code: 'not_found', message: 'No contact has this address.' } }),
	]);
	const [out] = await new Mailvender().execute.call(ctx);
	assert.equal(ctx.calls[0].url, 'https://api.example.test/v1/contacts/find');
	assert.deepEqual(out, []);
});

test('remove tags looks the contact up, then changes it', async () => {
	const ctx = context({ resource: 'contact', operation: 'removeTags', email: 'ada@example.org', removeTags: 'vip' }, [
		() => ({ id: 'c1' }),
		(o) => ({ id: 'c1', tags: [], sent: o.body }),
	]);
	const [out] = await new Mailvender().execute.call(ctx);
	assert.equal(ctx.calls[1].method, 'PATCH');
	assert.equal(ctx.calls[1].url, 'https://api.example.test/v1/contacts/c1');
	assert.deepEqual(out[0].json.sent, { remove_tags: ['vip'] });
});

test('remove tags from someone who is not a contact says so', async () => {
	const ctx = context({ resource: 'contact', operation: 'removeTags', email: 'no@example.org', removeTags: 'vip' }, [
		() => httpError(404, { error: { message: 'No contact has this address.' } }),
	]);
	await assert.rejects(new Mailvender().execute.call(ctx), /no@example.org isn’t one of your contacts/);
});

test('get many contacts follows cursors up to the limit, with filters', async () => {
	const ctx = context(
		{ resource: 'contact', operation: 'getAll', returnAll: false, limit: 3, filters: { tag: 'vip', q: '' } },
		[() => ({ items: [{ id: 1 }, { id: 2 }], next_cursor: 'n1' }), () => ({ items: [{ id: 3 }, { id: 4 }], next_cursor: 'n2' })],
	);
	const [out] = await new Mailvender().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].qs, { tag: 'vip', limit: 3 });
	assert.deepEqual(ctx.calls[1].qs, { tag: 'vip', limit: 1, cursor: 'n1' });
	assert.deepEqual(out.map((o) => o.json.id), [1, 2, 3]);
});

test('return all suppressions reads every page', async () => {
	const ctx = context({ resource: 'suppression', operation: 'getAll', returnAll: true }, [
		() => ({ items: [{ id: 1 }], next_cursor: 'n1' }),
		() => ({ items: [{ id: 2 }], next_cursor: null }),
	]);
	const [out] = await new Mailvender().execute.call(ctx);
	assert.equal(ctx.calls[0].url, 'https://api.example.test/v1/suppressions');
	assert.deepEqual(ctx.calls[0].qs, { limit: 100 });
	assert.equal(out.length, 2);
});

test('form signup, suppression and automation call their routes', async () => {
	const run = async (params, answer) => {
		const ctx = context(params, [answer]);
		const [out] = await new Mailvender().execute.call(ctx);
		return { call: ctx.calls[0], json: out[0].json };
	};
	let r = await run({ resource: 'form', operation: 'signup', formId: 'f1', email: 'a@example.org', firstName: 'Ada' }, () => ({ status: 'pending' }));
	assert.equal(r.call.url, 'https://api.example.test/v1/forms/f1/signups');
	assert.deepEqual(r.call.body, { email: 'a@example.org', first_name: 'Ada' });
	assert.deepEqual(r.json, { status: 'pending', email: 'a@example.org' });
	r = await run({ resource: 'suppression', operation: 'create', email: 'a@example.org' }, () => ({ email: 'a@example.org' }));
	assert.equal(r.call.method, 'POST');
	assert.equal(r.call.url, 'https://api.example.test/v1/suppressions');
	r = await run({ resource: 'automation', operation: 'addContact', automationId: 'a1', email: 'a@example.org' }, () => ({ started: true }));
	assert.equal(r.call.url, 'https://api.example.test/v1/automations/a1/people');
});

test('send email makes a fresh idempotency key each time', async () => {
	const params = {
		resource: 'email',
		operation: 'send',
		from: 'hi@shop.example',
		to: 'a@example.org, b@example.org',
		subject: 'Hello',
		html: '<p>Hi</p>',
		emailFields: { reply_to: 'help@shop.example', text: '' },
	};
	const ctx = context(params, [() => ({ id: 'm1' }), () => ({ id: 'm2' })], { items: [{ json: {} }, { json: {} }] });
	await new Mailvender().execute.call(ctx);
	assert.deepEqual(ctx.calls[0].body, {
		from: 'hi@shop.example',
		to: ['a@example.org', 'b@example.org'],
		subject: 'Hello',
		html: '<p>Hi</p>',
		category: 'transactional',
		reply_to: 'help@shop.example',
	});
	const keys = ctx.calls.map((c) => c.headers['Idempotency-Key']);
	assert.match(keys[0], /^n8n-[0-9a-f-]{36}$/);
	assert.notEqual(keys[0], keys[1]);
});

test('API errors carry Mailvender’s sentence; continue on fail keeps going', async () => {
	const refused = () =>
		httpError(422, { error: { code: 'validation_failed', message: 'Some fields need fixing.', fields: [{ field: 'email', message: 'Not a valid address.' }] } });
	const ctx = context({ resource: 'suppression', operation: 'create', email: 'x' }, [refused]);
	await assert.rejects(new Mailvender().execute.call(ctx), (error) => {
		assert.ok(error instanceof NodeApiError);
		assert.equal(error.message, 'Some fields need fixing. Not a valid address.');
		return true;
	});
	const lenient = context({ resource: 'suppression', operation: 'create', email: 'x' }, [refused], { continueOnFail: true });
	const [out] = await new Mailvender().execute.call(lenient);
	assert.equal(out[0].json.error, 'Some fields need fixing. Not a valid address.');
});

test('explain and tagList', () => {
	assert.equal(explain({ response: { body: '{"error":{"message":"Nope."}}' } }), 'Nope.');
	assert.equal(explain({ response: { data: { error: { message: 'From axios.' } } } }), 'From axios.');
	assert.equal(explain({ cause: { response: { data: { error: { message: 'Wrapped.' } } } } }), 'Wrapped.');
	assert.equal(explain({ response: { body: 'not json' }, message: 'raw' }), 'raw');
	assert.equal(explain({}), 'Mailvender didn’t answer as expected.');
	assert.deepEqual(tagList(['a, b', ' c ']), ['a', 'b', 'c']);
	assert.deepEqual(tagList(''), []);
});

test('dropdowns list switched-on senders, forms and “added” automations', async () => {
	const { loadOptions } = new Mailvender().methods;
	let ctx = context({}, [() => ({ items: [{ email: 'a@x.example', display_name: 'Shop', status: 'verified' }, { email: 'b@x.example', status: 'pending' }] })]);
	assert.deepEqual(await loadOptions.getSenders.call(ctx), [{ name: 'Shop <a@x.example>', value: 'a@x.example' }]);
	ctx = context({}, [() => [{ id: 'f1', name: 'News', enabled: false }]]);
	assert.deepEqual(await loadOptions.getForms.call(ctx), [{ name: 'News (closed)', value: 'f1' }]);
	ctx = context({}, [() => [{ id: 'a1', name: 'Welcome', trigger_kind: 'added', status: 'on' }, { id: 'a2', name: 'Tag', trigger_kind: 'tag', status: 'on' }]]);
	assert.deepEqual(await loadOptions.getAutomations.call(ctx), [{ name: 'Welcome', value: 'a1' }]);
});

// ---- Trigger ----

// The backend's signing (app/services/webhooks.py `signature`): HMAC-SHA256 of "<t>.<raw body>".
const sign = (secret, t, body) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

test('signatures: right secret passes; wrong secret, changed body or old time fail', () => {
	const now = Date.now();
	const t = Math.floor(now / 1000);
	const body = '{"type":"contact.added"}';
	assert.equal(signatureIsValid(sign('whsec', t, body), Buffer.from(body), 'whsec', now), true);
	assert.equal(signatureIsValid(sign('other', t, body), Buffer.from(body), 'whsec', now), false);
	assert.equal(signatureIsValid(sign('whsec', t, body), Buffer.from(body + ' '), 'whsec', now), false);
	assert.equal(signatureIsValid(sign('whsec', t - 600, body), Buffer.from(body), 'whsec', now), false);
	assert.equal(signatureIsValid('garbage', Buffer.from(body), 'whsec', now), false);
});

test('activating makes a webhook and keeps its secret; deactivating removes it', async () => {
	const staticData = {};
	const trigger = new MailvenderTrigger();
	let ctx = context({ events: ['contact.added', 'campaign.sent'] }, [(o) => ({ endpoint: { id: 'w1', url: o.body.url }, secret: 'whsec' })], { staticData });
	assert.equal(await trigger.webhookMethods.default.create.call(ctx), true);
	assert.deepEqual(ctx.calls[0].body, {
		url: 'https://n8n.example.test/webhook/abc/webhook',
		events: ['contact.added', 'campaign.sent'],
		description: 'n8n: Signups',
		format: 'json',
	});
	assert.deepEqual(staticData, { webhookId: 'w1', secret: 'whsec' });

	ctx = context({}, [() => ({ id: 'w1', url: 'https://n8n.example.test/webhook/abc/webhook', enabled: true })], { staticData });
	assert.equal(await trigger.webhookMethods.default.checkExists.call(ctx), true);

	ctx = context({}, [() => httpError(404, { error: { message: 'Not found.' } })], { staticData: { ...staticData } });
	assert.equal(await trigger.webhookMethods.default.checkExists.call(ctx), false);

	ctx = context({}, [() => null], { staticData });
	assert.equal(await trigger.webhookMethods.default.delete.call(ctx), true);
	assert.equal(ctx.calls[0].method, 'DELETE');
	assert.equal(ctx.calls[0].url, 'https://api.example.test/v1/webhooks/w1');
	assert.deepEqual(staticData, {});
});

function hook(params, event, { secret = 'whsec', signWith = 'whsec' } = {}) {
	const raw = JSON.stringify(event);
	const t = Math.floor(Date.now() / 1000);
	let status;
	const ctx = context(params, [], { staticData: { webhookId: 'w1', secret } });
	Object.assign(ctx, {
		getRequestObject: () => ({ rawBody: Buffer.from(raw) }),
		getHeaderData: () => ({ 'mailvender-signature': sign(signWith, t, raw) }),
		getBodyData: () => event,
		getResponseObject: () => ({ status: (s) => ({ send: () => (status = s) }) }),
	});
	return { ctx, status: () => status };
}

test('a signed event starts the workflow with its data; others are refused or skipped', async () => {
	const trigger = new MailvenderTrigger();
	const event = { id: 'e1', type: 'contact.tagged', data: { email: 'a@example.org', tag: 'vip' } };
	let h = hook({ events: ['contact.tagged'], options: {} }, event);
	let answer = await trigger.webhook.call(h.ctx);
	assert.deepEqual(answer.workflowData[0][0].json, { event_type: 'contact.tagged', event_id: 'e1', email: 'a@example.org', tag: 'vip' });

	h = hook({ events: ['contact.tagged'], options: { simplify: false } }, event);
	answer = await trigger.webhook.call(h.ctx);
	assert.deepEqual(answer.workflowData[0][0].json, event);

	h = hook({ events: ['contact.tagged'], options: { tag: 'other' } }, event);
	assert.deepEqual(await trigger.webhook.call(h.ctx), {});

	h = hook({ events: ['contact.added'], options: {} }, event);
	assert.deepEqual(await trigger.webhook.call(h.ctx), {});

	h = hook({ events: ['contact.added'], options: {} }, { id: 't', type: 'webhook.test', data: { message: 'hi' } });
	assert.equal((await trigger.webhook.call(h.ctx)).workflowData[0][0].json.event_type, 'webhook.test');

	h = hook({ events: ['contact.tagged'], options: {} }, event, { signWith: 'forged' });
	assert.deepEqual(await trigger.webhook.call(h.ctx), { noWebhookResponse: true });
	assert.equal(h.status(), 401);
});
