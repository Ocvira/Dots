const fs = require('node:fs'),
	path = require('node:path'),
	readline = require('node:readline'),
	load = require('./load.cjs');

function serialize(key, value) {
	if (/token|secret|password|cookie|authorization|api_key|upload_url|download_url/i.test(key)) {
		return '[private]';
	}
	if (value instanceof Error) {
		return {
			name: value.name,
			message: value.message,
			stack: value.stack,
			cause: value.cause,
			errors: value.errors,
			code: value.code,
			status: value.status,
			operationContext: value.operationContext
		};
	}
	if (value?.type === 'image' && value.data) {
		return {type: value.type, mimeType: value.mimeType, bytes: Buffer.byteLength(value.data, 'base64')};
	}
	if (ArrayBuffer.isView(value)) {
		return {type: value.constructor.name, bytes: value.byteLength};
	}
	return value;
}

exports.write = (runtime, level, source, operation, details = {}) => {
	let entry = {at: new Date().toISOString(), level, source, operation, ...details};

	try {
		let directory = path.join(path.dirname(runtime.databasePath), 'logs'),
			day = entry.at.slice(0, 10),
			line = JSON.stringify(entry, serialize);

		fs.mkdirSync(directory, {recursive: true, mode: 0o700});
		fs.appendFileSync(path.join(directory, day + '.jsonl'), line + '\n', {mode: 0o600});
		if (runtime.logDay !== day) {
			let since = new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10);

			for (let file of fs.readdirSync(directory)) {
				if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) && file.slice(0, 10) < since) {
					fs.unlinkSync(path.join(directory, file));
				}
			}
			runtime.logDay = day;
		}
		if (source !== 'panel' && source !== 'mcp') {
			runtime.last[source] = {
				at: entry.at,
				operation,
				duration_ms: details.duration_ms,
				error: details.error?.message
			};
		}
		console[level === 'error' ? 'error' : 'log'](line);
	} catch (error) {
		console.error('Reports failure', error, entry);
	}
	return entry;
};

exports.file = (runtime, day) => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
		throw load('./text.cjs').failure('invalid_day');
	}
	return path.join(path.dirname(runtime.databasePath), 'logs', day + '.jsonl');
};

/**
 * @param {Object} runtime
 * @param {{day?: string, source?: string, level?: string, search?: string, offset?: number, limit?: number}} query
 */
exports.read = async (runtime, {
	day = new Date().toISOString().slice(0, 10),
	source = '',
	level = '',
	search = '',
	offset = 0,
	limit = 100
}) => {
	let file = exports.file(runtime, day),
		entries = [],
		total = 0;

	if (!fs.existsSync(file)) {
		return {day, total, entries};
	}
	let stream = fs.createReadStream(file),
		lines = readline.createInterface({input: stream, crlfDelay: Infinity});

	try {
		for await (/** @type {string} */ let line of lines) {
			let entry = JSON.parse(line);

			if ((!source || entry.source === source) && (!level || entry.level === level) && (!search || line.toLowerCase().includes(search.toLowerCase()))) {
				total++;
				entries.push(entry);
				if (entries.length > offset + limit) {
					entries.shift();
				}
			}
		}
	} finally {
		lines.close();
		stream.destroy();
	}
	return {day, total, entries: entries.reverse().slice(offset, offset + limit)};
};
