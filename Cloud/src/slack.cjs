const load = require('./load.cjs'),
	{failure, text: translate} = load('./text.cjs');

exports.Slack = class Slack {
	constructor(store, download, report) {
		this.store = store;
		this.download = download;
		this.report = report;
	}

	async request(method, params, config, signal = AbortSignal.timeout(30000)) {
		let response = await fetch(config.workspace_url + '/api/' + method, {
			method: 'POST',
			headers: {
				Cookie: 'd=' + encodeURIComponent(config.xoxd_token),
				'Content-Type': 'application/x-www-form-urlencoded',
				Origin: 'https://app.slack.com'
			},
			body: new URLSearchParams({token: config.xoxc_token, ...params}), signal
		});

		if (!response.ok) {
			throw failure('service_http', {service: 'Slack ' + method, status: response.status}, response.status);
		}
		let body = await response.json();

		if (!body.ok) {
			if (['invalid_auth', 'token_revoked', 'token_expired', 'not_authed'].includes(body.error)) {
				throw failure('slack_session', {reason: body.error}, 401);
			}
			throw new Error('Slack ' + method + ': ' + body.error);
		}
		return body;
	}

	async channels() {
		let config = await this.store.get('setting', 'slack'),
			channels = [],
			cursor = '';

		do {
			let page = await this.request('conversations.list', {
				cursor, limit: 200, exclude_archived: true, types: 'public_channel,private_channel,im,mpim'
			}, config);

			channels.push(...page.channels);
			cursor = page.response_metadata?.next_cursor || '';
		} while (cursor);

		let users = new Map();

		if (channels.some(channel => channel.is_im)) {
			do {
				/** @type {{members: Array<{id: string, name: string, real_name?: string, profile?: {display_name?: string}}>, response_metadata?: {next_cursor?: string}}} */
				let page = await this.request('users.list', {cursor, limit: 200}, config);

				for (let user of page.members) {
					users.set(user.id, user.profile?.display_name || user.real_name || user.name);
				}
				cursor = page.response_metadata?.next_cursor || '';
			} while (cursor);
		}
		return channels.map(channel => ({id: channel.id, name: channel.name || users.get(channel.user) || channel.id}));
	}

	async send({text, files = []}) {
		let config = await this.store.get('setting', 'slack');

		if (!config?.xoxc_token) {
			throw failure('not_configured', {service: 'Slack'});
		}
		let uploaded = [],
			signal = AbortSignal.timeout(120000);

		for (let file of files) {
			let source;

			try {
				source = await this.download(file.file_id, signal, file);
			} catch (error) {
				signal.throwIfAborted();
				this.report('error', file.source ? 'files' : 'telegram', 'download', {
					params: {
						file_id: file.file_id,
						name: file.name,
						original_file_id: file.source?.file_id,
						size: file.source?.file_size
					}, error
				});
				text += '\n' + translate('attachment_unavailable', {name: file.name, reason: error.message});
				continue;
			}
			if (source.size == null) {
				await source.response.body?.cancel();
				throw failure('cloud_file_size');
			}
			/** @type {{upload_url: string, file_id: string}} */
			let ticket = await this.request('files.getUploadURLExternal', {
				filename: file.name,
				length: source.size
			}, config, signal);
			/** @satisfies {import('undici-types').RequestInit} */
			let options = {
				method: 'POST',
				headers: {'Content-Type': 'application/octet-stream'},
				body: source.response.body,
				duplex: 'half',
				signal
			};
			let response = await fetch(ticket.upload_url, options);

			if (!response.ok) {
				await response.body?.cancel();
				throw failure('service_http', {service: 'Slack upload', status: response.status});
			}
			await response.body?.cancel();
			uploaded.push({id: ticket.file_id, title: file.name});
		}
		return uploaded.length ? this.request('files.completeUploadExternal', {
			files: JSON.stringify(uploaded), channel_id: config.channel_id, initial_comment: text
		}, config, signal) : this.request('chat.postMessage', {channel: config.channel_id, text}, config, signal);
	}
};
