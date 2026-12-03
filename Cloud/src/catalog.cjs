const fs = require('node:fs'),
	path = require('node:path'),
	{z} = require('zod'),
	load = require('./load.cjs');

/**
 * @typedef {Object} Tool
 * @property {string} name
 * @property {string} source
 * @property {string} description
 * @property {import('zod').ZodType} schema
 * @property {(args: Object, signal: AbortSignal) => Object | Promise<Object>} run
 * @property {Object} [annotations]
 * @property {string[]} [fileParams]
 */

/** @returns {Tool[]} */
exports.all = context => fs.readdirSync(path.join(__dirname, 'tools')).filter(file => file.endsWith('.cjs'))
	.flatMap(file => load('./tools/' + file)(context));

exports.list = context => exports.all(context).filter(tool => context.config.tools?.[tool.name] !== false).map(tool => ({
	name: tool.name,
	description: load('./text.cjs').text(tool.description),
	inputSchema: z.toJSONSchema(tool.schema, {target: 'draft-7'}),
	annotations: {readOnlyHint: false, destructiveHint: false, openWorldHint: true, ...tool.annotations},
	...(tool.fileParams ? {_meta: {'openai/fileParams': tool.fileParams}} : {})
}));

exports.call = async (context, name, args, signal) => {
	let tool = exports.all(context).find(item => item.name === name);

	if (!tool || context.config.tools?.[name] === false) {
		throw load('./text.cjs').failure('tools_unknown', {name}, 404);
	}
	let params = tool.schema.parse(args);

	return context.operation(tool.source, name, params, async () => {
		let value = await tool.run(params, signal),
			result = value.content ? value : {content: [{type: 'text', text: JSON.stringify(value)}]};

		if (Buffer.byteLength(JSON.stringify(result)) > 10 * 1024 * 1024 - 65536) {
			throw load('./text.cjs').failure('cloud_result_limit');
		}
		return result;
	});
};
