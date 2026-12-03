const load = require('./load.cjs');

module.exports = async (context, check = false) => {
	let {config, runtime} = context,
		tunnel = {running: Boolean(runtime.tunnel), ready: false},
		configured = {
			telegram: Boolean(config.telegram?.token),
			slack: Boolean(config.slack?.xoxc_token && config.slack?.xoxd_token),
			twitch: Boolean(config.twitch?.account),
			ydisk: Boolean(config.yandex?.access_token),
			files: Boolean(config.chatgpt?.tokens)
		};

	runtime.checks ??= {};
	if (check) {
		let actions = {
			telegram: async signal => (await context.telegram.request('getMe', {}, signal)).username,
			slack: async signal => (await context.slack.request('auth.test', {}, config.slack, signal)).user,
			twitch: async () => (await context.twitch.authorized('https://id.twitch.tv/oauth2/validate')).login,
			ydisk: async signal => {
				/** @type {{user?: {display_name: string}}} */
				let account = await context.disk.request('', {fields: 'user.display_name'}, 'GET', signal);

				return account.user?.display_name;
			},
			files: async signal => {
				/** @type {{plan_type: string}} */
				let usage = await context.files.request('https://chatgpt.com/backend-api/wham/usage', undefined, signal);

				return usage.plan_type;
			}
		};

		await Promise.all(Object.entries(actions).map(async ([name, action]) => {
			if (!configured[name]) {
				delete runtime.checks[name];
				return;
			}
			let started = performance.now();

			try {
				let account = await action(AbortSignal.timeout(20000));

				runtime.checks[name] = {state: 'ready', checked_at: new Date().toISOString(), account};
				runtime.report('info', name, 'check', {
					result: {account},
					duration_ms: Math.round(performance.now() - started)
				});
			} catch (error) {
				runtime.checks[name] = {
					state: error.status === 401 ? 'login' : error.status === 403 ? 'denied' : 'unavailable',
					checked_at: new Date().toISOString(), error: error.message
				};
				runtime.report('error', name, 'check', {error, duration_ms: Math.round(performance.now() - started)});
			}
		}));
	}
	if (runtime.tunnel) {
		try {
			let address = new URL('http://localhost/readyz');

			address.host = config.tunnel.HEALTH_LISTEN_ADDR;
			let response = await fetch(address, {signal: AbortSignal.timeout(1500)});

			tunnel.ready = response.ok;
			tunnel.http_status = response.status;
			await response.body?.cancel();
		} catch (error) {
			tunnel.error = error.message;
			runtime.report('error', 'tunnel', 'check', {error});
		}
	}
	let stream;
	try {
		stream = load('./stream.cjs').panelStatus(context);
	} catch (error) {
		runtime.report('error', 'stream', 'status', {error});
		stream = {error: error.message};
	}
	return {
		cloud: {version: load('../package.json').version, started_at: runtime.startedAt, pid: process.pid},
		tunnel,
		stream,
		listener: {
			running: Boolean(runtime.parts.telegram?.controller && !runtime.parts.telegram.controller.signal.aborted),
			...runtime.parts.telegram?.state,
			error: runtime.errors.Telegram || runtime.parts.telegram?.state?.error
		},
		services: Object.fromEntries(Object.entries(configured).map(([name, connected]) => {
			let value = runtime.checks[name],
				fresh = value && Date.now() - Date.parse(value.checked_at) < 120000;

			return [name, {
				configured: connected, ...value,
				state: !connected ? 'not_configured' : fresh ? value.state : 'unknown'
			}];
		})),
		last_mcp: runtime.lastMcp,
		tools: load('./catalog.cjs').list(context).length
	};
};
