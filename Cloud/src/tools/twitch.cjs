const {z} = require('zod');

module.exports = context => [{
	name: 'twitch_send', source: 'twitch', description: 'tool_twitch_send',
	schema: z.object({channel: z.string(), text: z.string(), reply_to_message_id: z.string().optional()}),
	run: args => context.twitch.post(args)
}];
