const path = require('node:path'),
	http = require('node:http'),
	{execFile} = require('node:child_process'),
	{promisify} = require('node:util'),
	express = require('express'),
	{ZodError} = require('zod'),
	{toNodeHandler} = require('@modelcontextprotocol/node'),
	{Store} = require('./store.cjs'),
	{prepare} = require('./config.cjs'),
	{failure} = require('./text.cjs'),
	load = require('./load.cjs');

let runtime;

async function main() {
	let [command, supplied, origin] = process.argv.slice(2),
		database = supplied || process.env.DOTS_CLOUD_DB;

	if (!command || !database) {
		throw failure('cloud_usage');
	}
	let databasePath = path.resolve(database);
	if (command === 'setup-code') {
		return load('./setup.cjs').printCode(databasePath, origin);
	}
	if (command !== 'start') {
		return load('./command.cjs').run(command, databasePath);
	}
	load('./setup.cjs').ensureDatabase(databasePath, origin);
	await start(databasePath);
}

async function start(databasePath) {
	let app = express();

	runtime = {
		root: path.resolve(__dirname, '..'),
		databasePath,
		startedAt: new Date().toISOString(),
		parts: {},
		last: {},
		errors: {}
	};

	runtime.report = (level, source, operation, details) => load('./reports.cjs').write(runtime, level, source, operation, details);
	runtime.store = new Store(databasePath);
	runtime.control = command => load('./tasks.cjs').control(runtime, command);
	let config = prepare(runtime.store.config(), {allowUnconfigured: true});
	app.disable('x-powered-by');
	app.use(express.json({limit: '10mb'}));
	app.use((req, res, next) => {
		load('./router.cjs')(load('./context.cjs').create(runtime), req, res).catch(next);
	});
	/** @type {import('express').ErrorRequestHandler} */
	let errorHandler = (error, req, res, next) => {
		let operation = error.operationContext;

		runtime.report('error', operation?.source || 'panel', operation?.operation || req.method + ' ' + req.path, {
			params: operation?.params, error, duration_ms: operation?.duration_ms
		});
		if (res.headersSent) {
			return next(error);
		}
		res.status(error instanceof ZodError ? 400 : error.status || 500).json({error: error.message});
	};

	app.use(errorHandler);
	let handler = load('./mcp.cjs')(runtime),
		forward = toNodeHandler(handler, {maxRequestBodySize: 10 * 1024 * 1024}),
		mcpUrl = new URL(config.tunnel.MCP_SERVER_URL),
		web = http.createServer(app),
		mcp = http.createServer(/**
		 * @param {import('node:http').IncomingMessage} req
		 * @param {import('node:http').ServerResponse} res
		 */(req, res) => {
			if (new URL(req.url, mcpUrl).pathname !== mcpUrl.pathname) {
				res.writeHead(404).end();
				return;
			}
			forward(req, res).catch(error => {
				runtime.report('error', 'mcp', 'http', {error});
				res.destroy(error);
			});
		});

	await listen(web, config.server.port, '127.0.0.1');
	await listen(mcp, Number(mcpUrl.port), '127.0.0.1');
	await runtime.control('telegram_listener:start');
	await runtime.control('tunnel:start').catch(error => runtime.report('error', 'tunnel', 'start', {error}));
	runtime.report('info', 'cloud', 'start', {pid: process.pid});
	if (process.env.NOTIFY_SOCKET) {
		await promisify(execFile)('systemd-notify', ['--ready']);
	}

	async function stop() {
		runtime.closing = true;
		let tasks = ['telegram_listener', 'stream', 'tunnel'],
			results = await Promise.allSettled(tasks.map(name => runtime.control(name + ':stop')));

		for (let [index, result] of results.entries()) {
			if (result.status === 'rejected') {
				runtime.report('error', tasks[index], 'shutdown', {error: result.reason});
				process.exitCode = 1;
			}
		}
		await handler.close();
		await Promise.all([web, mcp].filter(server => server.listening).map(server => new Promise((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
		})));
		runtime.store.close();
		runtime.report('info', 'cloud', 'stop');
	}

	for (let signal of ['SIGINT', 'SIGTERM']) {
		process.once(signal, () => {
			stop().catch(error => {
				runtime.report('error', 'cloud', 'stop', {error});
				process.exitCode = 1;
			});
		});
	}
}

function listen(server, ...args) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(...args, () => {
			server.off('error', reject);
			resolve();
		});
	});
}

main().catch(error => {
	if (runtime?.report) {
		runtime.report('error', 'cloud', 'start', {error});
	} else {
		console.error(error);
	}
	if (runtime) {
		process.exit(1);
	}
	process.exitCode = 1;
});
