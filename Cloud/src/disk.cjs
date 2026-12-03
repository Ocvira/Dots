const load = require('./load.cjs');
const {setTimeout: delay} = require('node:timers/promises');
const {Worker} = require('node:worker_threads');
const {failure} = load('./text.cjs');

const BASE = 'https://cloud-api.yandex.net/v1/disk',
	READ_LIMIT = 200000000;

exports.Disk = class Disk {
	constructor(store, files, runtime) {
		this.runtime = runtime;
		this.store = store;
		this.files = files;
	}

	async token(params, signal) {
		let config = await this.store.get('setting', 'yandex') || {},
			response = await fetch('https://oauth.yandex.com/token', {
				method: 'POST',
				body: new URLSearchParams({
					client_id: config.client_id || '',
					client_secret: config.client_secret || '', ...params
				}),
				signal: signal || AbortSignal.timeout(20000)
			}),
			body = await response.json();

		if (body.error === 'authorization_pending') {
			return {pending: true};
		}
		if (!response.ok) {
			throw Object.assign(new Error('Yandex OAuth: ' + (body.error_description || body.error)), {status: response.status === 400 ? 401 : response.status});
		}
		await this.store.put('setting', 'yandex', {...await this.store.get('setting', 'yandex'), ...body});

		return {connected: true};
	}

	async begin() {
		let config = await this.store.get('setting', 'yandex');

		if (!config?.client_id) {
			throw failure('not_configured', {service: 'Yandex OAuth'});
		}
		let response = await fetch('https://oauth.yandex.com/device/code', {
				method: 'POST',
				body: new URLSearchParams({client_id: config.client_id}),
				signal: AbortSignal.timeout(20000)
			}),
			body = await response.json();

		if (!response.ok) {
			throw new Error('Yandex OAuth: ' + body.error);
		}
		this.runtime.device = {code: body.device_code, expires: Date.now() + body.expires_in * 1000};

		return {user_code: body.user_code, verification_url: body.verification_url, interval: body.interval};
	}

	async complete() {
		if (!this.runtime.device || this.runtime.device.expires <= Date.now()) {
			throw failure('login_expired');
		}
		let result = await this.token({grant_type: 'device_code', code: this.runtime.device.code});

		if (result.connected) {
			this.runtime.device = undefined;
		}
		return result;
	}

	async request(path, params = {}, method = 'GET', signal) {
		let config = await this.store.get('setting', 'yandex');

		if (!config?.access_token) {
			throw failure('not_configured', {service: 'Яндекс Диск'});
		}
		let url = new URL(BASE + path);

		for (let [key, value] of Object.entries(params)) {
			url.searchParams.set(key, key === 'path' || key === 'from' ? 'disk:/' + value : String(value));
		}
		let send = () => fetch(url, {
				method,
				headers: {Authorization: 'OAuth ' + config.access_token},
				signal: signal || AbortSignal.timeout(20000)
			}),
			response = await send();

		if (response.status === 401 && config.refresh_token) {
			await response.body.cancel();
			this.runtime.refreshing ??= this.token({
				grant_type: 'refresh_token',
				refresh_token: config.refresh_token
			}).finally(() => {
				this.runtime.refreshing = undefined;
			});
			await this.runtime.refreshing;
			config = await this.store.get('setting', 'yandex');
			response = await send();
		}
		if (!response.ok) {
			let error = await response.json();

			throw Object.assign(new Error('Yandex Disk: ' + (error.description || error.message || response.status)), {status: response.status});
		}
		if (response.status === 204) {
			return {};
		}
		let body = await response.json();

		if (response.status === 202) {
			let operation = new URL(body.href);

			await this.wait(operation.pathname.replace('/v1/disk', '') + operation.search, signal);
		}
		return body;
	}

	async wait(operation, signal) {
		let result;

		do {
			await delay(500, undefined, {signal});
			result = await this.request(operation, {}, 'GET', signal);
		} while (result.status === 'in-progress');

		if (result.status !== 'success') {
			throw failure('cloud_disk_operation', {status: result.status});
		}
	}

	async list({path = '', offset = 0, limit = 100}, signal) {
		/** @type {{type: 'file'} | {type: 'dir', _embedded: {total: number, items: {path: string, name: string, type: 'file' | 'dir', size?: number, modified: string}[]}}} */
		let result = await this.request('/resources', {
			path, offset, limit,
			fields: 'type,_embedded.total,_embedded.items.name,_embedded.items.path,_embedded.items.type,_embedded.items.size,_embedded.items.modified'
		}, 'GET', signal);

		if (result.type !== 'dir') {
			throw failure('cloud_disk_folder');
		}
		return {
			path, offset, limit, total: result._embedded.total,
			files: result._embedded.items.map(item => ({
				path: item.path.slice('disk:/'.length), name: item.name,
				directory: item.type === 'dir', size: item.size, modified_at: item.modified
			}))
		};
	}

	async fetch({path, download_raw_file = false}, signal, resultLimit) {
		let metadata = await this.request('/resources', {path, fields: 'name,size,mime_type,type'}, 'GET', signal);

		if (metadata.type !== 'file') {
			throw failure('cloud_disk_file');
		}
		if (download_raw_file) {
			let {href} = await this.request('/resources/download', {path}, 'GET', signal);

			return this.files.upload(metadata, href, signal);
		}
		let mime = metadata.mime_type || 'application/octet-stream',
			pdf = mime === 'application/pdf',
			image = ['image/png', 'image/jpeg', 'image/webp'].includes(mime),
			plain = mime.startsWith('text/') || /\.(txt|md|srt|vtt|json|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1|xml|csv|log|yaml|yml|ini|conf|html|css)$/i.test(metadata.name);

		if (!pdf && !image && !plain) {
			throw failure('cloud_disk_format', {mime});
		}
		if (metadata.size > READ_LIMIT) {
			throw failure('cloud_disk_read_limit', {limit: READ_LIMIT});
		}
		if (!pdf && (image ? Math.ceil(metadata.size / 3) * 4 : metadata.size) > resultLimit) {
			throw failure('cloud_result_limit');
		}
		let {href} = await this.request('/resources/download', {path}, 'GET', signal),
			response = await fetch(href, {signal});

		if (!response.ok) {
			throw failure('service_http', {service: 'Yandex download', status: response.status});
		}
		let bytes = new Uint8Array(await response.arrayBuffer());

		if (image) {
			return {content: [{type: 'image', mimeType: mime, data: Buffer.from(bytes).toString('base64')}]};
		}
		if (!pdf) {
			return {content: [{type: 'text', text: new TextDecoder('utf-8', {fatal: true}).decode(bytes)}]};
		}
		signal.throwIfAborted();
		let worker = new Worker(require('node:path').join(__dirname, 'pdf-worker.mjs'), {
				workerData: bytes,
				transferList: [bytes.buffer]
			}),
			abort;

		try {
			let result = await new Promise((resolve, reject) => {
				abort = () => reject(signal.reason);
				signal.addEventListener('abort', abort, {once: true});
				worker.once('message', resolve);
				worker.once('error', reject);
				worker.once('exit', code => reject(failure('cloud_pdf_exit', {code})));
			});

			return {content: [{type: 'text', text: JSON.stringify({file_name: metadata.name, ...result})}]};
		} finally {
			signal.removeEventListener('abort', abort);
			await worker.terminate();
		}
	}

	async upload({path, text, file, overwrite = false}, signal) {
		let {href, operation_id} = await this.request('/resources/upload', {path, overwrite}, 'GET', signal),
			body = text;

		if (file) {
			let response = await fetch(file.download_url, {signal});

			if (!response.ok) {
				throw failure('service_http', {service: 'File download', status: response.status});
			}
			body = response.body;
		}
		let options = {method: 'PUT', body, duplex: 'half', signal},
			response = await fetch(href, options);

		if (!response.ok) {
			throw failure('service_http', {service: 'Yandex upload', status: response.status});
		}
		await response.body?.cancel();

		if (operation_id) {
			await this.wait('/operations/' + encodeURIComponent(operation_id), signal);
		} else if (response.status === 202) {
			throw failure('cloud_disk_pending', {path});
		}

		return {path};
	}

	async change(operation, args, signal) {
		let path = operation === 'folder' ? '/resources' : operation === 'trash' ? '/resources' : '/resources/' + operation,
			method = operation === 'folder' ? 'PUT' : operation === 'trash' ? 'DELETE' : 'POST';

		await this.request(path, args, method, signal);

		return {path: args.path};
	}
};
