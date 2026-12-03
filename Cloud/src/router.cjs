const fs = require('node:fs'),
	path = require('node:path'),
	{Readable} = require('node:stream'),
	{z} = require('zod'),
	{schemas, prepare} = require('./config.cjs'),
	commands = require('./command.cjs'),
	load = require('./load.cjs');

module.exports = async (context, req, res) => {
	let {config, runtime, store, telegram, twitch, disk} = context,
		url = req.path,
		method = req.method,
		publicRoot = path.join(runtime.root, 'public'),
		home = path.resolve(runtime.root, '../content/home'),
		cli = commands.authorized(context, req),
		auth = load('./auth.cjs'),
		firstSignIn = url === '/auth/google/setup' && method === 'POST' && !config.google && !config.server.origin;

	res.set('Cache-Control', 'no-store');
	if (!cli && !firstSignIn && !['GET', 'HEAD'].includes(method) && (!config.server.origin || req.headers.origin !== config.server.origin)) {
		throw load('./text.cjs').failure('login_denied', {}, 403);
	}
	if (url.startsWith('/auth/google') || url === '/auth/logout') {
		return auth.handle(context, req, res);
	}
	if (method === 'GET' || method === 'HEAD') {
		if (url === '/') {
			let root = fs.existsSync(path.join(home, 'index.html')) ? home : publicRoot;

			return res.sendFile('index.html', {root});
		}
		if (url.startsWith('/assets/')) {
			let file = url.slice('/assets/'.length),
				directory = path.join(publicRoot, 'assets'),
				root = fs.existsSync(path.join(directory, file)) ? directory : path.join(home, 'assets');

			return res.sendFile(file, {root});
		}
		if (url === '/lang/en.json') {
			return res.sendFile(path.join(runtime.root, 'en.json'));
		}
	}
	if (!config.google && method === 'GET') {
		if (url === '/panel') {
			return res.sendFile('setup.html', {root: publicRoot});
		}
		if (url === '/api/setup') {
			return res.json({callback_url: config.server.origin ? auth.callbackUrl(config.server.origin) : null});
		}
		if (['/panel-assets/setup.mjs', '/panel-assets/style.css', '/panel-assets/ui.mjs'].includes(url)) {
			return res.sendFile(url.slice(1), {root: publicRoot});
		}
	}
	let owner = cli ? undefined : await auth.session(context, req);

	if (!cli && !owner) {
		if (url === '/panel') {
			return res.redirect('/auth/google');
		}
		throw load('./text.cjs').failure('login', {}, 401);
	}
	if (method === 'GET') {
		if (url === '/panel') {
			return res.sendFile(path.join(publicRoot, 'panel.html'));
		}
		if (url.startsWith('/panel-assets/')) {
			return res.sendFile(url.slice(1), {root: publicRoot});
		}
		if (url === '/api/me') {
			return res.json(owner);
		}
		if (url === '/api/status') {
			return res.json(await load('./status.cjs')(context, !cli && req.query.check === 'true'));
		}
		if (url === '/api/settings') {
			return res.json(config);
		}
		if (url === '/api/config/download') {
			return res.attachment('config.json').json(config);
		}
		if (url === '/api/reports') {
			let query = z.object({
				day: z.string().optional(),
				source: z.string().optional(),
				level: z.string().optional(),
				search: z.string().optional(),
				offset: z.coerce.number().int().min(0).default(0),
				limit: z.coerce.number().int().min(1).max(200).default(100)
			}).parse(req.query);

			return res.json(await load('./reports.cjs').read(runtime, query));
		}
		if (url === '/api/reports/download') {
			let day = String(req.query.day);

			return res.download(load('./reports.cjs').file(runtime, day), day + '.jsonl');
		}
		if (url === '/api/tools') {
			let tools = load('./catalog.cjs').list({...context, config: {...config, tools: {}}});

			return res.json(tools.map(tool => ({...tool, enabled: config.tools?.[tool.name] !== false})));
		}
		if (url === '/api/telegram/chats') {
			return res.json(await telegram.catalog());
		}
		if (url === '/api/slack/channels') {
			return res.json(await context.operation('slack', 'channels', {}, () => context.slack.channels()));
		}
		if (url === '/auth/twitch') {
			return res.redirect(await twitch.begin(owner.sub));
		}
		if (url === '/auth/twitch/callback') {
			await twitch.complete(req.query, owner.sub);
			return res.redirect('/panel#settings');
		}
	}
	if (url === '/api/stream/start' && method === 'POST') {
		let args = z.object({channel: z.string().trim().min(1)}).parse(req.body);

		return res.json(await context.operation('stream', 'stream_start', args, () => load('./stream.cjs').start(context, args.channel)));
	}
	let match = url.match(/^\/api\/settings\/([a-z]+)$/);

	if (method === 'PUT' && match) {
		let name = match[1],
			definition = schemas[name];

		if (!definition) {
			throw load('./text.cjs').failure('operation_unknown', {operation: name}, 404);
		}
		let value = definition.parse(req.body),
			previous = config[name] || {};

		if (name === 'slack') {
			value.workspace_url = new URL(value.workspace_url).origin;
		}
		store.updateConfig(current => {
			current[name] = {...current[name], ...value};
			if (name === 'yandex' && previous.client_id !== value.client_id) {
				delete current.yandex.access_token;
				delete current.yandex.refresh_token;
			}
			if (name === 'twitch' && previous.client_id !== value.client_id) {
				delete current.twitch.account;
			}
			prepare(current);
		});
		runtime.report('info', 'settings', name, {fields: Object.keys(value)});
		if (runtime.checks) {
			delete runtime.checks[name === 'yandex' ? 'ydisk' : name];
		}
		if (name === 'telegram' && (value.token !== previous.token || (value.enabled !== false) !== (previous.enabled !== false))) {
			await runtime.control('telegram_listener:reboot');
		}
		return res.json({saved: true});
	}
	match = url.match(/^\/api\/tools\/([a-z_]+)$/);
	if (match && method === 'PUT') {
		let {enabled} = z.object({enabled: z.boolean()}).parse(req.body);

		if (!load('./catalog.cjs').all(context).some(tool => tool.name === match[1])) {
			throw load('./text.cjs').failure('tools_unknown', {name: match[1]}, 404);
		}
		store.updateConfig(current => {
			current.tools ??= {};
			current.tools[match[1]] = enabled;
		});
		runtime.report('info', 'settings', match[1], {enabled});
		return res.json({enabled});
	}
	if (match && method === 'POST') {
		return res.json(await load('./catalog.cjs').call(context, match[1], req.body, AbortSignal.timeout(115000)));
	}
	match = url.match(commands.taskRoute);
	if (match && method === 'POST') {
		return res.json(await runtime.control(match[1]));
	}
	if (url === '/api/yandex/connect' && method === 'POST') {
		return res.json(await context.operation('ydisk', 'connect', {}, () => disk.begin()));
	}
	if (url === '/api/yandex/complete' && method === 'POST') {
		return res.json(await context.operation('ydisk', 'complete', {}, () => disk.complete()));
	}
	if (url === '/api/chatgpt' && method === 'POST') {
		await store.put('setting', 'chatgpt', schemas.chatgpt.parse(req.body));
		if (runtime.checks) {
			delete runtime.checks.files;
		}
		runtime.report('info', 'settings', 'chatgpt', {imported: true});
		return res.json({saved: true});
	}
	if (url === '/api/telegram/sticker-sets' && method === 'GET') {
		return res.json(await store.list('telegram-sticker-set'));
	}
	if (url === '/api/telegram/sticker-sets' && method === 'POST') {
		let name = z.object({name: z.string().min(1)}).parse(req.body).name.trim()
				.replace(/^https?:\/\/(?:t\.me|telegram\.me)\/addstickers\//i, '').split(/[?#/]/)[0],
			set = await telegram.request('getStickerSet', {name});

		await store.put('telegram-sticker-set', set.name, {
			name: set.name,
			title: set.title,
			count: set.stickers.length
		});
		return res.json({saved: true});
	}
	match = url.match(/^\/api\/telegram\/sticker-sets\/([^/]+)$/);
	if (match && method === 'DELETE') {
		await store.remove('telegram-sticker-set', decodeURIComponent(match[1]));
		return res.json({removed: true});
	}
	if (url === '/api/telegram/message' && method === 'POST') {
		if (!req.is('multipart/form-data')) {
			return res.json(await context.operation('telegram', 'send', req.body, () => telegram.post(req.body)));
		}
		let command = z.enum(load('./message.cjs').MEDIA_METHODS).parse(req.query.method);

		return res.json(await context.operation('telegram', command, {}, () => telegram.relay(command, Readable.toWeb(req), req.headers['content-type'])));
	}
	if (url === '/api/config/import' && method === 'POST') {
		let value = prepare(req.body);

		for (let [name, schema] of Object.entries(schemas)) {
			if (value[name]) {
				schema.parse(value[name]);
			}
		}
		store.updateConfig(current => {
			for (let key of Object.keys(current)) {
				delete current[key];
			}
			Object.assign(current, value);
		});
		runtime.report('info', 'settings', 'import', {sections: Object.keys(value)});
		return res.json({saved: true});
	}
	throw load('./text.cjs').failure('operation_unknown', {operation: method + ' ' + url}, 404);
};
