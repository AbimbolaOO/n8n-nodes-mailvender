import { createHmac, timingSafeEqual } from 'crypto';
import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { asNodeError, mailvenderRequest, statusOf } from '../Mailvender/GenericFunctions';

// A webhook in the workspace (POST /v1/webhooks) made when the workflow is activated and removed when it's turned off.
// Its secret is kept in the workflow's static data to check each request's Mailvender-Signature.

export const EVENTS = [
	{ name: 'Bounced', value: 'message.bounced', description: 'An email couldn’t be delivered' },
	{ name: 'Campaign Paused', value: 'campaign.paused', description: 'A campaign paused itself after bounces or spam reports' },
	{ name: 'Campaign Results', value: 'campaign.results', description: 'A campaign’s first numbers, a day after it went out' },
	{ name: 'Campaign Sent', value: 'campaign.sent', description: 'A campaign finished going out' },
	{ name: 'Contact Added', value: 'contact.added', description: 'Someone became a contact (confirmed a form, or was added)' },
	{ name: 'Contact Tagged', value: 'contact.tagged', description: 'A contact got a tag' },
	{ name: 'Delivered', value: 'message.delivered', description: 'The receiving server accepted an email' },
	{ name: 'Failed', value: 'message.failed', description: 'An email couldn’t be sent (rejected, suppressed, or gave up)' },
	{ name: 'Link Clicked', value: 'message.clicked', description: 'Someone clicked a link (only with tracking on)' },
	{ name: 'Marked as Spam', value: 'message.complained', description: 'Someone reported an email as spam' },
	{ name: 'Opened', value: 'message.opened', description: 'Someone opened an email (only with tracking on)' },
	{ name: 'Sent', value: 'message.sent', description: 'Our mail server accepted an email and is delivering it' },
	{ name: 'Unsubscribed', value: 'recipient.unsubscribed', description: 'Someone unsubscribed' },
];

/** Mailvender-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, within five minutes. */
export function signatureIsValid(header: string, rawBody: Buffer, secret: string, now = Date.now()): boolean {
	const parts = Object.fromEntries(
		header.split(',').map((part) => {
			const at = part.indexOf('=');
			return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
		}),
	);
	const timestamp = Number(parts.t);
	if (!parts.v1 || !Number.isFinite(timestamp) || Math.abs(now / 1000 - timestamp) > 300) return false;
	const expected = createHmac('sha256', secret)
		.update(Buffer.concat([Buffer.from(`${parts.t}.`), rawBody]))
		.digest('hex');
	const given = Buffer.from(String(parts.v1));
	return given.length === expected.length && timingSafeEqual(given, Buffer.from(expected));
}

export class MailvenderTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Mailvender Trigger',
		name: 'mailvenderTrigger',
		icon: { light: 'file:mailvender.svg', dark: 'file:mailvender.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["events"].join(", ")}}',
		description: 'Starts the workflow when something happens in Mailvender',
		defaults: { name: 'Mailvender Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'mailvenderApi', required: true }],
		webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
		properties: [
			{
				displayName:
					'Mailvender only sends to public addresses: a self-hosted n8n must be reachable from the internet (WEBHOOK_URL)',
				name: 'publicNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				default: ['contact.added'],
				options: EVENTS,
				description: 'What starts the workflow',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Tag',
						name: 'tag',
						type: 'string',
						default: '',
						description: 'With Contact Tagged: only this tag',
					},
					{
						displayName: 'Simplify',
						name: 'simplify',
						type: 'boolean',
						default: true,
						description: 'Whether to return the event’s data with its type, instead of the whole signed event',
					},
				],
			},
		],
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const data = this.getWorkflowStaticData('node');
				if (!data.webhookId) return false;
				try {
					const endpoint = await mailvenderRequest.call(this, 'GET', `/v1/webhooks/${data.webhookId}`);
					if (endpoint.url === this.getNodeWebhookUrl('default') && endpoint.enabled) return true;
				} catch (error) {
					if (statusOf(error) !== 404) throw asNodeError(this.getNode(), error);
				}
				delete data.webhookId;
				delete data.secret;
				return false;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				const answer = (await mailvenderRequest.call(this, 'POST', '/v1/webhooks', {
					url: this.getNodeWebhookUrl('default'),
					events: this.getNodeParameter('events') as string[],
					description: `n8n: ${this.getWorkflow().name ?? 'workflow'}`.slice(0, 200),
					format: 'json',
				})) as unknown as { endpoint: IDataObject; secret: string };
				const data = this.getWorkflowStaticData('node');
				data.webhookId = answer.endpoint.id;
				data.secret = answer.secret;
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				const data = this.getWorkflowStaticData('node');
				if (data.webhookId) {
					try {
						await mailvenderRequest.call(this, 'DELETE', `/v1/webhooks/${data.webhookId}`);
					} catch (error) {
						if (statusOf(error) !== 404) return false;
					}
				}
				delete data.webhookId;
				delete data.secret;
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const request = this.getRequestObject();
		const secret = this.getWorkflowStaticData('node').secret as string | undefined;
		const header = String(this.getHeaderData()['mailvender-signature'] ?? '');
		if (!secret || !signatureIsValid(header, request.rawBody, secret)) {
			this.getResponseObject().status(401).send('Signature doesn’t match.');
			return { noWebhookResponse: true };
		}
		const event = this.getBodyData() as IDataObject;
		const events = this.getNodeParameter('events') as string[];
		const options = this.getNodeParameter('options', {}) as IDataObject;
		const data = (event.data ?? {}) as IDataObject;
		// webhook.test (Send test in Mailvender) is let through so people can see an event arrive.
		if (event.type !== 'webhook.test' && !events.includes(String(event.type))) return {};
		const tag = String(options.tag ?? '').trim().toLowerCase();
		if (event.type === 'contact.tagged' && tag && String(data.tag ?? '').toLowerCase() !== tag) return {};
		const json = options.simplify === false ? event : { event_type: event.type, event_id: event.id, ...data };
		return { workflowData: [this.helpers.returnJsonArray(json)] };
	}
}
