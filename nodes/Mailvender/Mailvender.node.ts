import { randomUUID } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { allPages, asNodeError, mailvenderRequest, statusOf, tagList } from './GenericFunctions';

// Programmatic rather than declarative: "Remove tag" looks the contact up by address and then changes it (two calls),
// "Find" turns a 404 into "no result" instead of an error, and "Send" makes a fresh Idempotency-Key per email.

const show = (resource: string, operation: string[]) => ({ show: { resource: [resource], operation } });

export class Mailvender implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Mailvender',
		name: 'mailvender',
		icon: { light: 'file:mailvender.svg', dark: 'file:mailvender.dark.svg' },
		group: ['output'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Add and tag contacts, sign people up, stop emailing someone, start automations and send email',
		defaults: { name: 'Mailvender' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'mailvenderApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Automation', value: 'automation' },
					{ name: 'Contact', value: 'contact' },
					{ name: 'Email', value: 'email' },
					{ name: 'Signup Form', value: 'form' },
					{ name: 'Suppression', value: 'suppression' },
				],
				default: 'contact',
			},

			// ---- Contact ----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['contact'] } },
				options: [
					{
						name: 'Create or Update',
						value: 'upsert',
						description: 'Create a new record, or update the current one if it already exists (upsert)',
						action: 'Create or update a contact',
					},
					{
						name: 'Get',
						value: 'find',
						description: 'Find a contact by email address',
						action: 'Get a contact',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						description: 'List contacts, newest first',
						action: 'Get many contacts',
					},
					{
						name: 'Remove Tags',
						value: 'removeTags',
						description: 'Take tags off a contact (nobody new is added)',
						action: 'Remove tags from a contact',
					},
				],
				default: 'upsert',
			},
			{
				displayName: 'Email',
				name: 'email',
				type: 'string',
				placeholder: 'name@email.com',
				required: true,
				default: '',
				displayOptions: show('contact', ['upsert', 'find', 'removeTags']),
				description: 'The person’s email address',
			},
			{
				displayName:
					'Only add people who agreed to get your email: they are added as confirmed. To have them confirm by email first, use Signup Form → Sign Up.',
				name: 'consentNotice',
				type: 'notice',
				default: '',
				displayOptions: show('contact', ['upsert']),
			},
			{
				displayName: 'Tags to Remove',
				name: 'removeTags',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('contact', ['removeTags']),
				description: 'One or more tags, separated by commas',
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('contact', ['upsert']),
				options: [
					{
						displayName: 'First Name',
						name: 'firstName',
						type: 'string',
						default: '',
						description: 'Shown in your emails as @first_name',
					},
					{
						displayName: 'Last Name',
						name: 'lastName',
						type: 'string',
						default: '',
						description: 'Shown in your emails as @last_name',
					},
					{
						displayName: 'Other Fields',
						name: 'fields',
						type: 'fixedCollection',
						typeOptions: { multipleValues: true },
						default: {},
						description:
							'Values for your emails, like plan → pro (then @plan in an email). Names use lowercase letters, digits and _.',
						options: [
							{
								displayName: 'Field',
								name: 'field',
								values: [
									{ displayName: 'Name', name: 'name', type: 'string', default: '' },
									{ displayName: 'Value', name: 'value', type: 'string', default: '' },
								],
							},
						],
					},
					{
						displayName: 'Tags to Add',
						name: 'tags',
						type: 'string',
						default: '',
						description: 'Separated by commas. Each new tag can start an automation in Mailvender.',
					},
					{
						displayName: 'Tags to Remove',
						name: 'removeTags',
						type: 'string',
						default: '',
						description: 'Separated by commas',
					},
				],
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				displayOptions: show('contact', ['getAll']),
				description: 'Whether to return all results or only up to a given limit',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 50,
				displayOptions: { show: { resource: ['contact', 'suppression'], operation: ['getAll'], returnAll: [false] } },
				description: 'Max number of results to return',
			},
			{
				displayName: 'Filters',
				name: 'filters',
				type: 'collection',
				placeholder: 'Add Filter',
				default: {},
				displayOptions: show('contact', ['getAll']),
				options: [
					{
						displayName: 'Status',
						name: 'status',
						type: 'options',
						default: 'all',
						options: [
							{ name: 'All', value: 'all' },
							{ name: 'Bounced', value: 'bounced' },
							{ name: 'Marked as Spam', value: 'complained' },
							{ name: 'Subscribed', value: 'subscribed' },
							{ name: 'Unsubscribed', value: 'unsubscribed' },
							{ name: 'Waiting to Confirm', value: 'pending' },
						],
					},
					{ displayName: 'Tag', name: 'tag', type: 'string', default: '', description: 'Only contacts with this tag' },
					{
						displayName: 'Search',
						name: 'q',
						type: 'string',
						default: '',
						description: 'Part of an email address',
					},
				],
			},

			// ---- Signup form ----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['form'] } },
				options: [
					{
						name: 'Sign Up',
						value: 'signup',
						description: 'Sign someone up through a form; Mailvender emails them a link to confirm',
						action: 'Sign someone up through a form',
					},
				],
				default: 'signup',
			},
			{
				displayName: 'Form Name or ID',
				name: 'formId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getForms' },
				required: true,
				default: '',
				displayOptions: show('form', ['signup']),
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName: 'Email',
				name: 'email',
				type: 'string',
				placeholder: 'name@email.com',
				required: true,
				default: '',
				displayOptions: show('form', ['signup']),
			},
			{
				displayName: 'First Name',
				name: 'firstName',
				type: 'string',
				default: '',
				displayOptions: show('form', ['signup']),
			},

			// ---- Suppression ----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['suppression'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						description: 'Stop emailing an address, for example when they opt out in another app',
						action: 'Stop emailing an address',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						description: 'List your do-not-send list: unsubscribes, bounces, spam reports and blocks',
						action: 'Get many suppressions',
					},
				],
				default: 'create',
			},
			{
				displayName: 'Email',
				name: 'email',
				type: 'string',
				placeholder: 'name@email.com',
				required: true,
				default: '',
				displayOptions: show('suppression', ['create']),
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				displayOptions: show('suppression', ['getAll']),
				description: 'Whether to return all results or only up to a given limit',
			},

			// ---- Automation ----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['automation'] } },
				options: [
					{
						name: 'Add Contact',
						value: 'addContact',
						description: 'Start an automation that begins with “Is added to it” for a contact',
						action: 'Add a contact to an automation',
					},
				],
				default: 'addContact',
			},
			{
				displayName: 'Automation Name or ID',
				hint: 'Only automations that start with “Is added to it” are listed',
				name: 'automationId',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getAutomations' },
				required: true,
				default: '',
				displayOptions: show('automation', ['addContact']),
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
			},
			{
				displayName: 'Email',
				name: 'email',
				type: 'string',
				placeholder: 'name@email.com',
				required: true,
				default: '',
				displayOptions: show('automation', ['addContact']),
				description: 'They must already be a contact',
			},

			// ---- Email ----
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['email'] } },
				options: [
					{
						name: 'Send',
						value: 'send',
						description: 'Send one email from one of your senders',
						action: 'Send an email',
					},
				],
				default: 'send',
			},
			{
				displayName: 'From Name or ID',
				name: 'from',
				type: 'options',
				typeOptions: { loadOptionsMethod: 'getSenders' },
				required: true,
				default: '',
				displayOptions: show('email', ['send']),
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				hint: 'Senders switched on in Mailvender. With an expression, give the sender’s email address.',
			},
			{
				displayName: 'To',
				name: 'to',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('email', ['send']),
				description: 'One address, or several separated by commas (up to 50; each gets their own copy)',
			},
			{
				displayName: 'Subject',
				name: 'subject',
				type: 'string',
				required: true,
				default: '',
				displayOptions: show('email', ['send']),
			},
			{
				displayName: 'HTML',
				name: 'html',
				type: 'string',
				typeOptions: { rows: 6 },
				required: true,
				default: '',
				displayOptions: show('email', ['send']),
				description: 'The email’s body as HTML',
			},
			{
				displayName: 'Additional Fields',
				name: 'emailFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: show('email', ['send']),
				options: [
					{ displayName: 'From Name', name: 'from_name', type: 'string', default: '' },
					{ displayName: 'Reply-To', name: 'reply_to', type: 'string', default: '' },
					{
						displayName: 'Plain Text',
						name: 'text',
						type: 'string',
						typeOptions: { rows: 4 },
						default: '',
						description: 'Made from the HTML when empty',
					},
				],
			},
		],
	};

	methods = {
		loadOptions: {
			async getForms(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const forms = (await mailvenderRequest.call(this, 'GET', '/v1/forms')) as unknown as IDataObject[];
				return forms.map((f) => ({ name: f.enabled ? String(f.name) : `${f.name} (closed)`, value: String(f.id) }));
			},
			async getAutomations(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const all = (await mailvenderRequest.call(this, 'GET', '/v1/automations')) as unknown as IDataObject[];
				return all
					.filter((a) => a.trigger_kind === 'added')
					.map((a) => ({ name: a.status === 'on' ? String(a.name) : `${a.name} (off)`, value: String(a.id) }));
			},
			async getSenders(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const page = (await mailvenderRequest.call(this, 'GET', '/v1/sender-identities', undefined, {
					limit: 100,
				})) as { items?: IDataObject[] };
				return (page.items ?? [])
					.filter((s) => s.status === 'verified')
					.map((s) => ({
						name: s.display_name ? `${s.display_name} <${s.email}>` : String(s.email),
						value: String(s.email),
					}));
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const results = await run.call(this, resource, operation, i);
				for (const json of results) returnData.push({ json, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				throw asNodeError(this.getNode(), error, i);
			}
		}
		return [returnData];
	}
}

async function findContact(this: IExecuteFunctions, email: string): Promise<IDataObject | null> {
	try {
		return await mailvenderRequest.call(this, 'POST', '/v1/contacts/find', { email });
	} catch (error) {
		if (statusOf(error) === 404) return null;
		throw asNodeError(this.getNode(), error);
	}
}

async function run(this: IExecuteFunctions, resource: string, operation: string, i: number): Promise<IDataObject[]> {
	const param = <T>(name: string, fallback?: T) => this.getNodeParameter(name, i, fallback) as T;

	if (resource === 'contact' && operation === 'upsert') {
		const extra = param<IDataObject>('additionalFields', {});
		const fields: IDataObject = {};
		for (const f of ((extra.fields as IDataObject)?.field as IDataObject[]) ?? []) {
			if (f.name) fields[String(f.name)] = String(f.value ?? '');
		}
		if (extra.firstName) fields.first_name = extra.firstName;
		if (extra.lastName) fields.last_name = extra.lastName;
		return [
			await mailvenderRequest.call(this, 'PUT', '/v1/contacts', {
				email: param<string>('email'),
				fields,
				tags: tagList(extra.tags),
				remove_tags: tagList(extra.removeTags),
			}),
		];
	}
	if (resource === 'contact' && operation === 'find') {
		const contact = await findContact.call(this, param<string>('email'));
		return contact ? [contact] : [];
	}
	if (resource === 'contact' && operation === 'removeTags') {
		const email = param<string>('email');
		const contact = await findContact.call(this, email);
		if (!contact) throw new NodeOperationError(this.getNode(), `${email} isn’t one of your contacts.`, { itemIndex: i });
		return [
			await mailvenderRequest.call(this, 'PATCH', `/v1/contacts/${contact.id}`, {
				remove_tags: tagList(param<string>('removeTags')),
			}),
		];
	}
	if ((resource === 'contact' || resource === 'suppression') && operation === 'getAll') {
		const limit = param<boolean>('returnAll') ? undefined : param<number>('limit');
		const qs: IDataObject = {};
		if (resource === 'contact') {
			for (const [key, value] of Object.entries(param<IDataObject>('filters', {}))) {
				if (value !== '' && value !== undefined) qs[key] = value;
			}
		}
		return await allPages.call(this, resource === 'contact' ? '/v1/contacts' : '/v1/suppressions', qs, limit);
	}
	if (resource === 'form') {
		const body: IDataObject = { email: param<string>('email') };
		const firstName = param<string>('firstName', '');
		if (firstName) body.first_name = firstName;
		const answer = (await mailvenderRequest.call(this, 'POST', `/v1/forms/${param<string>('formId')}/signups`, body)) as IDataObject;
		return [{ ...answer, email: body.email }];
	}
	if (resource === 'suppression') {
		return [await mailvenderRequest.call(this, 'POST', '/v1/suppressions', { email: param<string>('email') })];
	}
	if (resource === 'automation') {
		const email = param<string>('email');
		const answer = (await mailvenderRequest.call(this, 'POST', `/v1/automations/${param<string>('automationId')}/people`, {
			email,
		})) as IDataObject;
		return [{ ...answer, email }];
	}
	// email → send
	const extra = param<IDataObject>('emailFields', {});
	const body: IDataObject = {
		from: param<string>('from'),
		to: tagList(param<string>('to')),
		subject: param<string>('subject'),
		html: param<string>('html'),
		category: 'transactional',
	};
	for (const key of ['from_name', 'reply_to', 'text']) if (extra[key]) body[key] = extra[key];
	return [
		await mailvenderRequest.call(this, 'POST', '/v1/messages', body, undefined, {
			'Idempotency-Key': `n8n-${randomUUID()}`,
		}),
	];
}
