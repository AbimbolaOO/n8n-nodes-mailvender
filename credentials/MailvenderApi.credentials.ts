import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class MailvenderApi implements ICredentialType {
	name = 'mailvenderApi';

	displayName = 'Mailvender API';

	icon = 'file:../nodes/Mailvender/mailvender.svg' as const;

	documentationUrl = 'https://www.mailvender.com/docs/integrations#key';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'In Mailvender, open Settings → Developers → API keys and create a key. It starts with mv_. Only workspace owners can make keys.',
		},
		{
			displayName: 'API Address',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.mailvender.com',
			description: 'Leave as it is, unless Mailvender support gave you another address',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl}}',
			url: '/v1/whoami',
		},
	};
}
