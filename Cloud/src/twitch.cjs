const load = require('./load.cjs');
const {random} = load('./auth.cjs');
const {failure} = load('./text.cjs');

exports.Twitch = class Twitch {
	constructor(store, origin, runtime) {
		this.runtime = runtime;
		this.store = store;
		this.redirect_uri = origin + '/auth/twitch/callback';
		this.runtime.logins ??= new Map();
	}

	async request(url, options = {}) {
		let response = await fetch(url, {...options, signal: AbortSignal.timeout(20000)}),
			body = await response.json();

		if (!response.ok) {
			throw Object.assign(new Error('Twitch: ' + (body.message || body.error || response.status)), {status: response.status});
		}
		return body;
	}

	async token(args) {
		let config = await this.store.get('setting', 'twitch') || {};

		return this.request('https://id.twitch.tv/oauth2/token', {
			method: 'POST',
			body: new URLSearchParams({
				client_id: config.client_id || '',
				client_secret: config.client_secret || '', ...args
			})
		});
	}

	async begin(owner) {
		let config = await this.store.get('setting', 'twitch');

		if (!config?.client_id) {
			throw failure('not_configured', {service: 'Twitch OAuth'});
		}
		let state = random();

		this.runtime.logins.clear();
		this.runtime.logins.set(state, {owner, expires: Date.now() + 600000});

		return 'https://id.twitch.tv/oauth2/authorize?' + new URLSearchParams({
			client_id: config.client_id,
			redirect_uri: this.redirect_uri,
			response_type: 'code',
			scope: 'user:write:chat',
			state
		});
	}

	async complete(query, owner) {
		let login = this.runtime.logins.get(query.state);
		this.runtime.logins.delete(query.state);

		if (!login || login.owner !== owner || login.expires <= Date.now()) {
			throw failure('login_expired');
		}
		let tokens = await this.token({
				grant_type: 'authorization_code',
				code: query.code,
				redirect_uri: this.redirect_uri
			}),
			identity = await this.request('https://id.twitch.tv/oauth2/validate', {headers: {Authorization: 'OAuth ' + tokens.access_token}});

		await this.store.put('twitch', 'account', {...tokens, login: identity.login, user_id: identity.user_id});
	}

	async authorized(url, options = {}) {
		let config = await this.store.get('setting', 'twitch') || {},
			account = await this.store.get('twitch', 'account');

		if (!account) {
			throw failure('not_configured', {service: 'Twitch'});
		}
		let send = () => fetch(url, {
				...options,
				headers: {
					...options.headers,
					'Client-Id': config.client_id,
					Authorization: 'Bearer ' + account.access_token
				},
				signal: AbortSignal.timeout(20000)
			}),
			response = await send();

		if (response.status === 401) {
			await response.body.cancel();
			this.runtime.refreshing ??= this.token({grant_type: 'refresh_token', refresh_token: account.refresh_token})
				.then(tokens => this.store.put('twitch', 'account', {...account, ...tokens})).finally(() => {
					this.runtime.refreshing = undefined;
				});
			account = await this.runtime.refreshing;
			response = await send();
		}
		let body = await response.json();

		if (!response.ok) {
			throw Object.assign(new Error('Twitch: ' + (body.message || response.status)), {status: response.status});
		}
		return body;
	}

	async post({channel, text, reply_to_message_id}) {
		let account = await this.store.get('twitch', 'account');

		if (!account) {
			throw failure('not_configured', {service: 'Twitch'});
		}
		let login = channel.replace(/^#/, '').toLowerCase(),
			target = login === account.login ? {id: account.user_id} : (await this.authorized('https://api.twitch.tv/helix/users?' + new URLSearchParams({login}))).data[0];

		if (!target) {
			throw failure('stream_channel', {channel: login});
		}
		/** @type {{data: {is_sent: boolean, message_id: string, drop_reason?: {message: string, code: string}}[]}} */
		let body = await this.authorized('https://api.twitch.tv/helix/chat/messages', {
			method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({
				broadcaster_id: target.id,
				sender_id: account.user_id,
				message: text, ...(reply_to_message_id ? {reply_parent_message_id: reply_to_message_id} : {})
			})
		});

		if (!body.data[0].is_sent) {
			throw new Error('Twitch: ' + (body.data[0].drop_reason?.message || body.data[0].drop_reason?.code));
		}

		return body.data[0];
	}
};
