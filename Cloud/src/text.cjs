const fs = require('node:fs'),
	path = require('node:path');

exports.text = (key, values = {}) => {
	let language = JSON.parse(fs.readFileSync(path.join(__dirname, '../en.json'), 'utf8')),
		result = language[key];

	if (typeof result !== 'string') {
		throw new Error('Missing translation: ' + key);
	}
	for (let [name, value] of Object.entries(values)) {
		result = result.replaceAll('{' + name + '}', String(value));
	}
	return result;
};

exports.failure = (key, values = {}, status = 400) => Object.assign(new Error(exports.text(key, values)), {status});
