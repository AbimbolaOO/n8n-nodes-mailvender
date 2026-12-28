import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INode,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

type Context = IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions;

/** One call to the Mailvender API with the node's API key. Errors carry Mailvender's own sentence. */
export async function mailvenderRequest(
	this: Context,
	method: IHttpRequestMethods,
	path: string,
	body?: IDataObject,
	qs?: IDataObject,
	headers?: IDataObject,
): Promise<IDataObject> {
	const credentials = await this.getCredentials('mailvenderApi');
	const baseUrl = String(credentials.baseUrl || 'https://api.mailvender.com').replace(/\/+$/, '');
	const options: IHttpRequestOptions = {
		method,
		url: `${baseUrl}${path}`,
		json: true,
		headers: { 'User-Agent': 'Mailvender-n8n/0.1', ...(headers ?? {}) },
	};
	if (body !== undefined) options.body = body;
	if (qs !== undefined) options.qs = qs;
	try {
		return (await this.helpers.httpRequestWithAuthentication.call(this, 'mailvenderApi', options)) as IDataObject;
	} catch (error) {
		throw new NodeApiError(this.getNode(), error as JsonObject, { message: explain(error) });
	}
}

/** An error as n8n shows it: Mailvender's own errors pass through unchanged, anything else is wrapped. */
export function asNodeError(node: INode, error: unknown, itemIndex?: number): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error;
	return new NodeOperationError(node, error as Error, itemIndex === undefined ? {} : { itemIndex });
}

/** Mailvender answers {"error": {code, message, fields?}}; this turns it into one readable sentence. */
export function explain(error: unknown): string {
	type Answer = { response?: { body?: unknown; data?: unknown } };
	const e = error as Answer & { cause?: Answer; message?: string };
	const raw = e?.response?.data ?? e?.response?.body ?? e?.cause?.response?.data ?? e?.cause?.response?.body;
	let body = raw as { error?: { message?: string; fields?: Array<{ message?: string }> } } | undefined;
	if (typeof raw === 'string') {
		try {
			body = JSON.parse(raw);
		} catch {
			body = undefined;
		}
	}
	const found = body?.error;
	if (!found?.message) return e?.message ?? 'Mailvender didn’t answer as expected.';
	const fields = (found.fields ?? []).map((f) => f.message).filter(Boolean);
	return [found.message, ...fields].join(' ');
}

/** The HTTP status of a failed request, whichever way n8n wrapped it. */
export function statusOf(error: unknown): number | undefined {
	const e = error as { httpCode?: string; response?: { status?: number }; cause?: { response?: { status?: number } } };
	const code = e?.httpCode ? Number(e.httpCode) : e?.response?.status ?? e?.cause?.response?.status;
	return Number.isFinite(code) ? code : undefined;
}

/** Tags typed as a list or one comma-separated line. */
export function tagList(value: unknown): string[] {
	const values = Array.isArray(value) ? value : value ? [value] : [];
	return values
		.flatMap((v) => String(v).split(','))
		.map((t) => t.trim())
		.filter(Boolean);
}

/** Pages of a cursor list (contacts, suppressions) until `limit` items, or all of them. */
export async function allPages(
	this: IExecuteFunctions,
	path: string,
	qs: IDataObject,
	limit: number | undefined,
): Promise<IDataObject[]> {
	const items: IDataObject[] = [];
	let cursor: string | undefined;
	do {
		const pageSize = limit === undefined ? 100 : Math.min(100, limit - items.length);
		const page = (await mailvenderRequest.call(this, 'GET', path, undefined, {
			...qs,
			limit: pageSize,
			...(cursor ? { cursor } : {}),
		})) as { items?: IDataObject[]; next_cursor?: string | null };
		items.push(...(page.items ?? []));
		cursor = page.next_cursor ?? undefined;
	} while (cursor && (limit === undefined || items.length < limit));
	return limit === undefined ? items : items.slice(0, limit);
}
