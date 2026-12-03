const http = require('node:http'),
	{timingSafeEqual} = require('node:crypto'),
	{Store} = require('./store.cjs'),
	{failure} = require('./text.cjs');

exports.taskRoute = /^\/api\/tasks\/([a-z_:]+)$/;

exports.authorized = (context, req) => {
	if (!(req.method === 'GET' && req.path === '/api/status' || req.method === 'POST' && exports.taskRoute.test(req.path)) || !req.headers.authorization) {
		return false;
	}
	let key = context.store.record('cloud', 'cli');
	if (typeof key !== 'string' || !key) {
		return false;
	}
	let received = Buffer.from(req.headers.authorization),
		expected = Buffer.from('Bearer ' + key);

	return received.length === expected.length && timingSafeEqual(received, expected);
};

exports.run = async (command, databasePath) => {
	let status = command === 'status',
		operation = status ? undefined : require('./tasks.cjs').parse(command),
		store = new Store(databasePath, true),
		port, key;

	try {
		port = store.config().server.port;
		key = store.record('cloud', 'cli');
	} finally {
		store.close();
	}
	let result = await new Promise((resolve, reject) => {
		let request = http.request({
			hostname: '127.0.0.1', port, agent: false, method: status ? 'GET' : 'POST',
			path: status ? '/api/status' : '/api/tasks/' + operation.name + ':' + operation.action,
			headers: {Authorization: 'Bearer ' + key}
		}, response => {
			let body = '';

			response.setEncoding('utf8');
			response.on('data', chunk => body += chunk);
			response.on('error', reject);
			response.on('end', () => {
				try {
					let value = JSON.parse(body);

					if (response.statusCode !== 200) {
						reject(new Error(value.error || String(response.statusCode)));
					} else {
						resolve(value);
					}
				} catch (error) {
					reject(error);
				}
			});
		});
		request.setTimeout(120000, () => request.destroy(failure('cloud_command_timeout')));
		request.on('error', reject);
		request.end();
	});
	console.log(JSON.stringify(result, null, 2));
};
