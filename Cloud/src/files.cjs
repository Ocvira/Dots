const load = require('./load.cjs');
const {setTimeout: delay} = require('node:timers/promises');
const {failure} = load('./text.cjs');

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann',
	BASE = 'https://chatgpt.com/backend-api/files';

exports.Files = class Files {
	constructor(store, runtime) {
		this.runtime = runtime;
		this.store = store;
	}

	async refresh(auth) {
		let current = await this.store.get('setting', 'chatgpt');

		if (current.tokens.access_token !== auth.tokens.access_token) {
			return current;
		}
		let response = await fetch('https://auth.openai.com/oauth/token', {
			method: 'POST', headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({
				client_id: CLIENT_ID,
				grant_type: 'refresh_token',
				refresh_token: auth.tokens.refresh_token
			}),
			signal: AbortSignal.timeout(20000)
		});

		if (!response.ok) {
			throw failure('cloud_file_login', {status: response.status}, response.status === 400 ? 401 : response.status);
		}
		let tokens = await response.json();

		let latest = await this.store.get('setting', 'chatgpt');

		return this.store.put('setting', 'chatgpt', {...latest, tokens: {...latest.tokens, ...tokens}});
	}

	async request(url, body, signal) {
		let auth = await this.store.get('setting', 'chatgpt');

		if (!auth) {
			throw failure('not_configured', {service: 'ChatGPT files'});
		}
		let send = () => fetch(url, {
				method: body === undefined ? 'GET' : 'POST',
				headers: {
					Authorization: 'Bearer ' + auth.tokens.access_token,
					'ChatGPT-Account-ID': auth.tokens.account_id,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify(body), signal
			}),
			response = await send();

		if (response.status === 401) {
			await response.body.cancel();
			this.runtime.refreshing ??= this.refresh(auth).finally(() => {
				this.runtime.refreshing = undefined;
			});
			auth = await this.runtime.refreshing;
			response = await send();
		}
		if (!response.ok) {
			throw failure('service_http', {service: 'ChatGPT files', status: response.status}, response.status);
		}

		return response.json();
	}

	async upload(metadata, sourceUrl, signal) {
		let body = {file_name: metadata.name, file_size: metadata.size, use_case: 'codex'},
			created = await this.request(BASE, body, signal),
			source = await fetch(sourceUrl, {signal});

		if (!source.ok) {
			throw failure('service_http', {service: 'Yandex download', status: source.status});
		}
		let options = {
			method: 'PUT',
			headers: {'x-ms-blob-type': 'BlockBlob', 'Content-Length': String(metadata.size)},
			body: source.body, duplex: 'half', signal
		};
		let upload = await fetch(created.upload_url, options);

		if (!upload.ok) {
			throw failure('service_http', {service: 'ChatGPT upload', status: upload.status});
		}
		await upload.body?.cancel();

		let ready;

		do {
			ready = await this.request(BASE + '/' + created.file_id + '/uploaded', created.pdf_c2pa_reservation ? {pdf_c2pa_create_request: body} : {}, signal);

			if (ready.status === 'retry') {
				await delay(250, undefined, {signal});
			}
		} while (ready.status === 'retry');

		if (ready.status !== 'success') {
			throw failure('cloud_file_finalize', {id: created.file_id, status: ready.status});
		}
		return {
			file_uri: {
				file_id: 'sediment://' + created.file_id,
				download_url: ready.download_url,
				file_name: ready.file_name ?? metadata.name,
				mime_type: ready.mime_type ?? metadata.mime_type
			},
			file_size_bytes: ready.file_size_bytes ?? metadata.size
		};
	}
};
