const {z} = require('zod'),
	load = require('../load.cjs');

module.exports = context => [{
	name: 'get_status', source: 'mcp', description: 'cloud_status_tool', schema: z.object({}),
	annotations: {readOnlyHint: true}, run: () => load('./status.cjs')(context)
}];
