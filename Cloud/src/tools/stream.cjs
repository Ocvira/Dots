const {z} = require('zod'),
	stream = require('../stream.cjs');

module.exports = context => {
	let tool = (name, description, schema, run, annotations = {}) => ({
		name,
		description,
		source: 'stream',
		schema,
		run,
		annotations
	});

	return [
		tool('stream_status', 'remote_stream_status_tool', z.object({}), () => stream.status(context), {readOnlyHint: true}),
		tool('stream_start', 'remote_start_tool', z.object({channel: z.string()}), ({channel}) => stream.start(context, channel)),
		tool('stream_stop', 'remote_stop_tool', z.object({}), () => stream.stop(context)),
		tool('stream_next', 'remote_next_tool', z.object({repeat: z.boolean().default(false)}), ({repeat}, signal) => stream.next(context, false, repeat, signal)),
		tool('stream_live', 'remote_live_tool', z.object({}), (_, signal) => stream.next(context, true, false, signal)),
		tool('stream_skip_speech', 'remote_skip_speech_tool', z.object({}), () => stream.skipSpeech(context)),
		tool('stream_settings', 'remote_settings_tool', stream.settingsSchema, args => stream.settings(context, args))
	];
};
