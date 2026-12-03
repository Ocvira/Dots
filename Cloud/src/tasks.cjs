const {spawn} = require('node:child_process'),
	{once} = require('node:events'),
	readline = require('node:readline'),
	path = require('node:path'),
	manifest = require('../runtime/manifest.json'),
	load = require('./load.cjs');

function restartListener(runtime, task, error) {
	if (!task.wanted || task.timer) {
		return;
	}
	error ??= load('./text.cjs').failure('cloud_listener_exit', {}, 500);
	if (task.startedAt && Date.now() - task.startedAt >= 60000) {
		task.attempt = 0;
	}
	task.startedAt = 0;
	task.attempt++;
	let retryDelay = Math.min(30000, 3000 * 2 ** Math.min(task.attempt - 1, 4)),
		retryAt = new Date(Date.now() + retryDelay).toISOString(),
		part = runtime.parts.telegram ??= {};

	part.state = {phase: 'error', at: new Date().toISOString(), error: error.message, retry_at: retryAt};
	runtime.errors.Telegram = error.message;
	runtime.report('error', 'telegram', 'listener', {
		error,
		attempt: task.attempt,
		retry_delay_ms: retryDelay,
		retry_at: retryAt
	});
	task.timer = setTimeout(() => {
		task.timer = undefined;
		if (!task.wanted) {
			return;
		}
		runtime.report('info', 'telegram', 'listener:restart', {attempt: task.attempt});
		startListener(runtime, task).catch(error => runtime.report('error', 'telegram', 'listener:restart', {error}));
	}, retryDelay);
}

async function startListener(runtime, task) {
	if (task.starting) {
		return task.starting;
	}
	if (task.polling) {
		return;
	}
	task.starting = (async () => {
		if (!task.wanted) {
			return;
		}
		let context = load('./context.cjs').create(runtime);

		if (context.config.telegram?.enabled === false || !context.config.telegram?.token) {
			task.wanted = false;
			return;
		}
		task.telegram = context.telegram;
		await task.telegram.start();
		if (!task.wanted) {
			return;
		}
		let polling = task.telegram.runtime.polling;

		if (!polling) {
			task.wanted = false;
			return;
		}
		if (task.polling === polling) {
			return;
		}
		task.polling = polling;
		task.startedAt = Date.now();
		let ended = (error = undefined) => {
			if (task.polling === polling && task.wanted) {
				task.polling = undefined;
				restartListener(runtime, task, error);
			}
		};

		polling.then(() => ended(), ended).catch(error => runtime.report('error', 'telegram', 'listener', {error}));
		runtime.report('info', 'telegram', 'listener:started', {attempt: task.attempt});
	})().catch(error => restartListener(runtime, task, error)).finally(() => task.starting = undefined);
	return task.starting;
}

exports.parse = command => {
	let parts = command.split(':'),
		[name, action] = parts;

	if (['start', 'stop', 'restart'].includes(name)) {
		action = name === 'restart' ? 'reboot' : name;
		name = parts.slice(1).join('_');
	} else if (parts.length !== 2) {
		throw load('./text.cjs').failure('task_unknown', {name: command});
	}
	if (!['telegram_listener', 'tunnel', 'stream'].includes(name) || !['start', 'stop', 'reboot'].includes(action)) {
		throw load('./text.cjs').failure('task_unknown', {name: command});
	}
	return {name, action};
};

exports.control = async (runtime, command) => {
	let {name, action} = exports.parse(command),
		commands = runtime.commands ??= new Map(),
		previous = commands.get(name);

	if (runtime.closing && action !== 'stop') {
		throw load('./text.cjs').failure('cloud_stopping', {}, 409);
	}
	let operation = (async () => {
		await Promise.allSettled([previous]);
		return control(runtime, name, action);
	})();
	commands.set(name, operation);
	try {
		return await operation;
	} catch (error) {
		error.operationContext ??= {source: name === 'telegram_listener' ? 'telegram' : name, operation: command};
		throw error;
	} finally {
		if (commands.get(name) === operation) {
			commands.delete(name);
		}
	}
};

async function control(runtime, name, action) {
	let command = name + ':' + action;
	if (name === 'telegram_listener') {
		let task = runtime.telegramListener ??= {wanted: false, attempt: 0};

		if (action !== 'start') {
			task.wanted = false;
			clearTimeout(task.timer);
			task.timer = undefined;
			task.polling = undefined;
			await task.starting;
			runtime.parts.telegram?.controller?.abort();
			await runtime.parts.telegram?.polling?.catch(error => runtime.report('error', 'telegram', 'listener:stop', {error}));
			let telegram = task.telegram || load('./context.cjs').create(runtime).telegram;

			await telegram.stop();
		}
		if (action !== 'stop') {
			clearTimeout(task.timer);
			task.timer = undefined;
			task.wanted = true;
			task.attempt = 0;
			await startListener(runtime, task);
		}
		let running = Boolean(runtime.parts.telegram?.controller && !runtime.parts.telegram.controller.signal.aborted);

		runtime.report('info', 'telegram', command, {running});
		return {command, running, completed: true};
	}
	let context = load('./context.cjs').create(runtime);
	if (name === 'stream') {
		return load('./stream.cjs').control(context, action);
	}

	if (action !== 'start') {
		if (runtime.tunnel) {
			let child = runtime.tunnel,
				exited = once(child, 'exit');

			runtime.tunnel = undefined;
			child.kill('SIGTERM');
			await exited;
		}
	}
	if (action !== 'stop') {
		if (!runtime.tunnel && context.config.tunnel.enabled !== false) {
			let {binary, enabled, ...environment} = context.config.tunnel,
				child = spawn(binary ? path.resolve(runtime.root, binary) : path.join(runtime.root, 'runtime', manifest.tunnel.path), ['run'], {
					cwd: runtime.root,
					env: {...process.env, ...environment},
					stdio: ['ignore', 'pipe', 'pipe']
				});

			runtime.tunnel = child;
			for (let [stream, operation] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
				let lines = readline.createInterface({input: stream});

				lines.on('line', message => runtime.report(/\b(ERROR|FATAL)\b/.test(message) ? 'error' : /\bWARN\b/.test(message) ? 'warning' : 'info', 'tunnel', operation, {message}));
			}
			child.on('error', error => {
				if (runtime.tunnel === child && !child.pid) {
					runtime.tunnel = undefined;
				}
				runtime.report('error', 'tunnel', 'process', {error});
			});
			child.once('exit', (code, signal) => {
				if (runtime.tunnel === child) {
					runtime.tunnel = undefined;
				}
				runtime.report(code ? 'error' : 'info', 'tunnel', 'exit', {code, signal});
			});
			await once(child, 'spawn');
		}
	}
	let running = Boolean(runtime.tunnel);

	runtime.report('info', 'tunnel', command, {running});
	return {command, running, completed: true};
}
