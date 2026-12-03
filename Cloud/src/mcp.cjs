const {Server, createMcpHandler} = require('@modelcontextprotocol/server'),
	load = require('./load.cjs');

module.exports = runtime => createMcpHandler(() => {
	let server = new Server({name: 'Dots Cloud', version: load('../package.json').version}, {
		capabilities: {tools: {}}, instructions: load('./text.cjs').text('cloud_instructions')
	});

	server.setRequestHandler('tools/list', async () => {
		let context = load('./context.cjs').create(runtime);

		return context.operation('mcp', 'tools/list', {}, async () => ({tools: load('./catalog.cjs').list(context)}));
	});
	server.setRequestHandler('tools/call', async (request, context) => {
		let {name, arguments: args = {}} = request.params,
			started = performance.now();

		try {
			let signal = AbortSignal.any([context.mcpReq.signal, AbortSignal.timeout(115000)]),
				result = await load('./catalog.cjs').call(load('./context.cjs').create(runtime), name, args, signal);

			runtime.lastMcp = {
				at: new Date().toISOString(),
				tool: name,
				duration_ms: Math.round(performance.now() - started)
			};
			return result;
		} catch (error) {
			runtime.lastMcp = {
				at: new Date().toISOString(),
				tool: name,
				error: error.message,
				duration_ms: Math.round(performance.now() - started)
			};
			let operation = error.operationContext;

			runtime.report('error', operation?.source || 'mcp', operation?.operation || name, {
				params: operation?.params || args, error, duration_ms: Math.round(performance.now() - started)
			});
			return {isError: true, content: [{type: 'text', text: error.message}]};
		}
	});
	return server;
}, {maxRequestBodySize: 10 * 1024 * 1024, onerror: error => runtime.report('error', 'mcp', 'transport', {error})});
