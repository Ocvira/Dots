const fs = require('node:fs'),
	{DatabaseSync} = require('node:sqlite');

exports.Store = class Store {
	constructor(file, readOnly = false) {
		fs.statSync(file, {throwIfNoEntry: true});
		this.db = new DatabaseSync(file, {readOnly, timeout: 1000});
	}

	close() {
		this.db.close();
	}

	transaction(action) {
		this.db.exec('BEGIN IMMEDIATE');
		try {
			let result = action();

			this.db.exec('COMMIT');
			return result;
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
	}

	config() {
		return this.record('cloud', 'config');
	}

	updateConfig(update) {
		return this.transaction(() => {
			let config = this.config();

			update(config);
			return this.write('cloud', 'config', config);
		});
	}

	record(category, id) {
		let row = this.db.prepare('SELECT value FROM state WHERE category = ? AND id = ?').get(category, id);

		return row ? JSON.parse(row.value) : undefined;
	}

	write(category, id, value) {
		this.db.prepare(`INSERT INTO state (category, id, value)
                         VALUES (?, ?, ?) ON CONFLICT (category, id) DO
        UPDATE SET value = excluded.value`).run(category, id, JSON.stringify(value));
		return value;
	}

	get(category, id) {
		if (category === 'setting') {
			return this.config()[id];
		}
		if (category === 'twitch' && id === 'account') {
			return this.config().twitch?.account;
		}
		return this.record(category, id);
	}

	put(category, id, value) {
		if (category === 'setting' || category === 'twitch' && id === 'account') {
			this.updateConfig(config => {
				if (category === 'setting') {
					config[id] = value;
				} else {
					config.twitch.account = value;
				}
			});
			return value;
		}
		return this.write(category, id, value);
	}

	remove(category, id) {
		if (category === 'twitch' && id === 'account') {
			this.updateConfig(config => delete config.twitch.account);
			return;
		}
		this.db.prepare('DELETE FROM state WHERE category = ? AND id = ?').run(category, id);
	}

	list(category) {
		return this.db.prepare('SELECT id, value FROM state WHERE category = ?').all(category).map(row => ({id: row.id, ...JSON.parse(row.value)}));
	}

	deleteExpiredSessions() {
		this.db.prepare("DELETE FROM state WHERE category = 'session' AND json_extract(value, '$.expires') <= ?").run(Date.now());
	}
};
