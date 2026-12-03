const load = require('./load.cjs');

exports.create = runtime => {
	let {store} = runtime,
		config = store.config(),
		context = {runtime, config, store},
		part = name => runtime.parts[name] ??= {},
		notifications = load('./notifications.cjs'),
		report = (source, error) => notifications.report(context, source, error);

	context.telegram = new (load('./telegram.cjs').Telegram)(store, value => {
		let current = load('./context.cjs').create(runtime);

		return current.operation('slack', 'forward', value, () => current.slack.send(value));
	}, report, part('telegram'), runtime.report);
	context.slack = new (load('./slack.cjs').Slack)(store, (id, signal, file) => file?.source || file?.sticker ? context.telegram.attachment(file, signal) : context.telegram.download(id, signal), runtime.report);
	context.twitch = new (load('./twitch.cjs').Twitch)(store, config.server.origin, part('twitch'));
	context.files = new (load('./files.cjs').Files)(store, part('files'));
	context.disk = new (load('./disk.cjs').Disk)(store, context.files, part('ydisk'));
	context.operation = async (source, operation, params, action) => {
		let started = performance.now(),
			loggedParams = source === 'ydisk' && typeof params.text === 'string' ? {
				...params,
				text: {characters: params.text.length}
			} : params;

		try {
			let result = await action(),
				loggedResult = ['ydisk', 'stream'].includes(source) && result.content ? {
					content: result.content.map(item => ({
						type: item.type,
						mimeType: item.mimeType,
						characters: item.text?.length,
						bytes: item.data ? Buffer.byteLength(item.data, 'base64') : undefined
					}))
				} : result;

			runtime.report(result?.isError ? 'warning' : 'info', source, operation, {
				params: loggedParams,
				result: loggedResult,
				duration_ms: Math.round(performance.now() - started)
			});
			return result;
		} catch (error) {
			error.operationContext ??= {
				source,
				operation,
				params: loggedParams,
				duration_ms: Math.round(performance.now() - started)
			};
			throw error;
		}
	};
	return context;
};
