const path = require('node:path');

module.exports = function load(file) {
	let id = require.resolve(path.resolve(__dirname, file));

	delete require.cache[id];
	try {
		return require(id);
	} finally {
		delete require.cache[id];
		let index = module.children.findIndex(child => child.id === id);

		if (index !== -1) {
			module.children.splice(index, 1);
		}
	}
};
