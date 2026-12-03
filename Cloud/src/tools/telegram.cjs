const {z} = require('zod');

module.exports = context => {
	let {telegram, store} = context,
		address = {
			chat_id: z.string(),
			reply_to_message_id: z.number().int().optional(),
			message_thread_id: z.number().int().optional()
		},
		file = z.object({
			download_url: z.url(),
			file_id: z.string().optional(),
			file_name: z.string().optional(),
			mime_type: z.string().optional()
		}),
		tool = (name, description, schema, run, annotations = {}, fileParams) => ({
			name, source: 'telegram', description, schema: z.object(schema), run, annotations, fileParams
		});

	return [
		tool('telegram_chats', 'cloud_chats_tool', {}, async () => (await telegram.catalog()).selected, {readOnlyHint: true}),
		tool('telegram_send', 'tool_message', {
				...address,
				text: z.string().optional(),
				attachments: z.array(file).max(10).optional()
			},
			(args, signal) => telegram.post(args, signal), {}, ['attachments']),
		tool('telegram_typing', 'cloud_typing_tool', {
			chat_id: z.string(),
			enabled: z.boolean().default(true)
		}, args => telegram.setTyping(args)),
		tool('telegram_reaction', 'tool_reaction', {
			chat_id: z.string(),
			message_id: z.number().int(),
			emoji: z.string()
		}, args => telegram.reaction(args)),
		tool('telegram_sticker_sets', 'tool_sets', {}, () => store.list('telegram-sticker-set'), {readOnlyHint: true}),
		tool('telegram_stickers', 'cloud_stickers_tool', {
				name: z.string(),
				offset: z.number().int().min(0).default(0),
				limit: z.number().int().min(1).max(20).default(20)
			},
			(args, signal) => telegram.stickers(args, signal), {readOnlyHint: true}),
		tool('telegram_sticker', 'tool_sticker', {...address, file_id: z.string()}, args => telegram.sendSticker(args))
	];
};
