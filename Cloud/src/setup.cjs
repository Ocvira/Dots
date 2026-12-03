const fs = require('node:fs'),
	path = require('node:path'),
	{randomBytes, timingSafeEqual} = require('node:crypto'),
	{Store} = require('./store.cjs'),
	{failure} = require('./text.cjs');

exports.httpsOrigin = value => {
	let url = typeof value === 'string' ? URL.parse(value) : null;
	if (url?.protocol !== 'https:') {
		throw failure('setup_origin_required');
	}
	return url.origin;
};

exports.ensureDatabase = (destination, origin) => {
	if (fs.existsSync(destination)) {
		return;
	}
	let parent = path.dirname(destination),
		config = {
			server: {port: 3291, ...(origin ? {origin: exports.httpsOrigin(origin)} : {})},
			tunnel: {
				enabled: false,
				CONTROL_PLANE_TUNNEL_ID: '',
				CONTROL_PLANE_API_KEY: '',
				CONTROL_PLANE_POLL_CHANNELS: 'main',
				MCP_SERVER_URL: 'http://127.0.0.1:3292/mcp',
				HEALTH_LISTEN_ADDR: '127.0.0.1:3293'
			}
		};

	fs.mkdirSync(parent, {recursive: true, mode: 0o700});
	let temporary = path.join(parent, '.' + path.basename(destination) + '.' + randomBytes(8).toString('hex'));

	fs.closeSync(fs.openSync(temporary, 'wx', 0o600));
	try {
		let store = new Store(temporary);
		try {
			store.transaction(() => {
				store.db.exec('CREATE TABLE state (category TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (category, id))');
				store.write('cloud', 'config', config);
				store.write('cloud', 'cli', randomBytes(32).toString('base64url'));
				store.write('cloud', 'setup', randomBytes(24).toString('base64url'));
			});
		} finally {
			store.close();
		}
		fs.linkSync(temporary, destination);
	} finally {
		fs.unlinkSync(temporary);
	}
};

exports.printCode = (database, origin) => {
	exports.ensureDatabase(database, origin);
	let store = new Store(database, true);

	try {
		let code = store.record('cloud', 'setup');
		if (!code || store.config().google) {
			throw failure('setup_complete');
		}
		console.log(code);
	} finally {
		store.close();
	}
};

exports.matchesCode = (store, value) => {
	let code = store.record('cloud', 'setup');
	if (typeof code !== 'string') {
		return false;
	}
	let received = Buffer.from(value),
		expected = Buffer.from(code);

	return received.length === expected.length && timingSafeEqual(received, expected);
};
