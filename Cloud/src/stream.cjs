const fs = require('node:fs'),
	path = require('node:path'),
	ffmpeg = require('ffmpeg-static'),
	{z} = require('zod'),
	{failure} = require('./text.cjs'),
	manifest = require('../runtime/manifest.json');

const DEFAULTS = {threshold_db: -35, threads: 2},
	FILES = [manifest.vad.path, ...Object.keys(manifest.model.files).map(name => path.join(manifest.model.path, name))];

exports.settingsSchema = z.object({
	threshold_db: z.number().min(-80).max(0).optional(),
	threads: z.number().int().min(1).optional()
});

function state({runtime, store}) {
	return runtime.parts.stream ??= {
		settings: {...DEFAULTS, ...exports.settingsSchema.parse(store.get('runtime', 'stream-settings') ?? {})}
	};
}

function missingDependency(directory) {
	if (!ffmpeg || !fs.existsSync(ffmpeg)) {
		return 'FFmpeg';
	}
	let missing = FILES.find(file => !fs.existsSync(path.join(directory, file)));
	if (missing) {
		return missing;
	}
	try {
		require.resolve('sherpa-onnx-node');
	} catch (error) {
		if (error.code === 'MODULE_NOT_FOUND') {
			return 'sherpa-onnx-node';
		}
		throw error;
	}
	return undefined;
}

exports.status = context => {
	let part = state(context);

	return part.watch?.status() ?? {
		running: false, channel: null, parts: {}, buffer_bytes: 0,
		settings: {...part.settings}, loaded_threads: null
	};
};

exports.panelStatus = context => {
	let part = state(context),
		status = exports.status(context),
		configured = Boolean(context.config.twitch?.playback_client_id),
		installed = !missingDependency(path.join(context.runtime.root, 'runtime'));

	return {...status, configured, installed, operation: part.operation, error: part.error?.message};
};

function change(context, operation, action) {
	let part = state(context),
		closing = context.runtime.closing;

	if (closing && operation !== 'stopping' || part.operation && !closing) {
		throw failure('stream_busy', {}, 409);
	}
	let previous = part.pending;
	part.operation = operation;
	part.error = undefined;
	part.pending = (async () => {
		await Promise.allSettled([previous]);
		return action(part);
	})().catch(error => {
		part.error = error;
		throw error;
	}).finally(() => {
		if (part.pending === pending) {
			part.operation = undefined;
			part.pending = undefined;
		}
	});
	let pending = part.pending;

	return pending;
}

exports.start = async (context, channel) => {
	let {runtime, config} = context,
		clientId = config.twitch?.playback_client_id;

	if (!clientId) {
		throw failure('stream_missing_client', {}, 409);
	}
	let directory = path.join(runtime.root, 'runtime'),
		missing = missingDependency(directory);
	if (missing) {
		throw failure('stream_missing_assets', {file: missing}, 503);
	}
	return change(context, 'starting', async part => {
		let {Watch} = await import('./stream/watch.mjs'),
			previous = part.watch,
			watch = new Watch({
				ffmpeg,
				model: path.join(directory, manifest.model.path),
				vad: path.join(directory, manifest.vad.path),
				twitch_client_id: clientId
			}, channel, part.settings, (level, operation, details) => runtime.report(level, 'stream', operation, details));

		part.watch = watch;
		return watch.start(previous);
	});
};

exports.stop = context => change(context, 'stopping', async part => {
	await part.watch?.close();
	return exports.status(context);
});

exports.control = async (context, action) => {
	if (action === 'stop') {
		return exports.stop(context);
	}
	let watch = state(context).watch;
	if (!watch?.channel) {
		throw failure('stream_pick_channel', {}, 409);
	}
	if (action === 'start' && watch.status().running) {
		return watch.status();
	}
	return exports.start(context, watch.channel);
};

exports.next = (context, latest, repeat, signal) => {
	let watch = state(context).watch;
	if (!watch) {
		throw failure('watch_missing', {}, 409);
	}
	return watch.next(latest, repeat, signal);
};

exports.skipSpeech = context => state(context).watch?.skipSpeech() ?? {skipped: false};

exports.settings = (context, args) => {
	let part = state(context);
	if (Object.keys(args).length) {
		let next = {...part.settings, ...args};

		context.store.put('runtime', 'stream-settings', next);
		Object.assign(part.settings, next);
	}
	return {...part.settings, loaded_threads: part.watch?.speech?.threads ?? null};
};
