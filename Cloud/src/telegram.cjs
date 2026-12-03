const load = require('./load.cjs');
const {setTimeout: delay} = require('node:timers/promises');
const {Readable} = require('node:stream');
const {randomUUID} = require('node:crypto');
const {text, failure} = load('./text.cjs');
const {messagePlan} = load('./message.cjs');

const name = value => value.title || [value.first_name, value.last_name].filter(Boolean).join(' ') || value.username || String(value.id),
	authorName = value => name(value) + (value.username ? ' (@' + value.username + ')' : ''),
	emojiName = value => value.type === 'paid' ? '⭐' : value.emoji || 'custom_emoji:' + value.custom_emoji_id,
	mediaKinds = ['document', 'animation', 'video', 'audio', 'voice', 'video_note', 'sticker'],
	messageIds = messages => messages.map(message => ({
		chat_id: String(message.chat.id), message_id: message.message_id, message_thread_id: message.message_thread_id
	}));

function multipart(command, upload) {
	let boundary = 'nora-' + randomUUID(),
		quote = value => value.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A'),
		chunk = bytes => {
			upload.body_bytes += bytes.byteLength;
			return bytes;
		};

	upload.method = command.method;
	upload.content_type = 'multipart/form-data; boundary=' + boundary;
	upload.media = command.args.media ? JSON.parse(command.args.media).map(({type, media}) => ({
		type,
		media
	})) : undefined;
	for (let {field, file} of command.files) {
		file.transfer.field = field;
	}

	async function* parts() {
		for (let [key, value] of Object.entries(command.args)) {
			if (value !== undefined) {
				yield chunk(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + (typeof value === 'object' ? JSON.stringify(value) : String(value)) + '\r\n'));
			}
		}
		for (let {field, file} of command.files) {
			yield chunk(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + field + '"; filename="' + quote(file.name) + '"\r\nContent-Type: ' + file.type + '\r\n\r\n'));
			for await (let bytes of file.response.body) {
				file.transfer.read_bytes += bytes.byteLength;
				yield chunk(bytes);
			}
			file.transfer.read_complete = true;
			yield chunk(Buffer.from('\r\n'));
		}
		yield chunk(Buffer.from('--' + boundary + '--\r\n'));
		upload.body_complete = true;
	}

	return {
		body: Readable.toWeb(Readable.from(parts(), {objectMode: false})),
		contentType: upload.content_type
	};
}

function messageText(message) {
	/** @type {{question: string, options: Array<{text: string}>} | undefined} */
	let poll = message.poll;
	let body = message.text || message.caption ||
			(message.contact ? [message.contact.first_name, message.contact.last_name, message.contact.phone_number].filter(Boolean).join(' ') : '') ||
			(message.location ? 'https://maps.google.com/?q=' + message.location.latitude + ',' + message.location.longitude : '') ||
			(poll ? [poll.question, ...poll.options.map((value, index) => (index + 1) + '. ' + value.text)].join('\n') : ''),
		links = (message.entities || message.caption_entities || [])
			.filter(entity => entity.type === 'text_link')
			.map(entity => body.slice(entity.offset, entity.offset + entity.length) + ': ' + entity.url);

	return [body, ...links].join('\n');
}

exports.Telegram = class Telegram {
	constructor(store, forward, report, runtime, writeReport) {
		this.runtime = runtime;
		this.store = store;
		this.forward = forward;
		this.report = report;
		this.writeReport = writeReport;
		this.runtime.typing ??= new Map();
		this.runtime.albums ??= new Map();
		this.runtime.sendingAlbums ??= new Set();
		this.runtime.outgoing ??= new Set();
	}

	async catalog() {
		let selected = ((await this.store.get('setting', 'telegram'))?.chats || [])
				.map(chat => ({...chat, id: String(chat.id)})),
			available = new Map(selected.map(chat => [chat.id, chat]));

		for (let chat of await this.store.list('telegram-chat')) {
			available.set(chat.id, chat);
		}

		return {
			available: [...available.values()],
			selected: selected.map(chat => available.get(chat.id))
		};
	}

	async request(method, args, signal, config, contentType, upload) {
		config ??= await this.store.get('setting', 'telegram') || {};

		let timeout = AbortSignal.timeout(contentType ? 120000 : method === 'getUpdates' ? 35000 : 20000);
		/** @satisfies {import('undici-types').RequestInit} */
		let options = {
			method: 'POST',
			headers: {'Content-Type': contentType || 'application/json'},
			body: contentType ? args : JSON.stringify(args),
			duplex: 'half',
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout
		};
		let response = await fetch('https://api.telegram.org/bot' + config.token + '/' + method, options);

		if (upload) {
			upload.response = {http_status: response.status};
		}
		if (!response.ok && !response.headers.get('content-type')?.includes('application/json')) {
			throw failure('service_http', {service: 'Telegram ' + method, status: response.status});
		}
		let body = await response.json();

		if (upload) {
			Object.assign(upload.response, {ok: body.ok, error_code: body.error_code, description: body.description});
		}
		if (!body.ok) {
			throw Object.assign(new Error('Telegram ' + method + ': ' + body.description), {
				status: body.error_code,
				retry_after: body.parameters?.retry_after
			});
		}

		return body.result;
	}

	async setTyping({chat_id, enabled = true}) {
		chat_id = String(chat_id);
		let previous = this.runtime.typing.get(chat_id);

		if (previous) {
			previous.controller.abort();
			clearTimeout(previous.timer);
		}
		this.runtime.typing.delete(chat_id);

		if (!enabled) {
			return {chat_id, enabled: false};
		}

		let state = {controller: new AbortController()};

		this.runtime.typing.set(chat_id, state);

		let tick = async () => {
			if (state.controller.signal.aborted) {
				return;
			}

			try {
				await this.request('sendChatAction', {
					chat_id,
					action: 'typing'
				}, state.controller.signal, this.runtime.config);
				state.at = new Date().toISOString();
				state.error = undefined;
			} catch (error) {
				if (state.controller.signal.aborted) {
					return;
				}
				state.error = error.message;
				this.report('Telegram', error);
			}
			if (!state.controller.signal.aborted) {
				state.timer = setTimeout(() => {
					tick().catch(error => this.report('Telegram', error));
				}, 4000);
			}
		};
		await tick();

		return {chat_id, enabled: !state.controller.signal.aborted, error: state.error};
	}

	async readAttachments(attachments, signal, upload) {
		let files = [];

		for (let file of attachments) {
			let transfer = {
				name: file.file_name || 'attachment',
				file_id: file.file_id,
				read_bytes: 0,
				read_complete: false
			};

			upload.files.push(transfer);
			let response;

			for (let attempt = 1; attempt <= 2; attempt++) {
				response = await fetch(file.download_url, {signal});
				transfer.attempt = attempt;
				transfer.http_status = response.status;
				transfer.content_type = response.headers.get('content-type');
				let length = response.headers.get('content-length');

				transfer.declared_bytes = length === null ? undefined : Number(length);
				transfer.mime_type = file.mime_type || transfer.content_type || 'application/octet-stream';
				if (response.ok) {
					break;
				}
				let error = failure('service_http', {service: transfer.name, status: response.status}, response.status),
					cause = {
						operation: 'attachment_download',
						file_name: transfer.name,
						file_id: file.file_id,
						status: response.status,
						status_text: response.statusText,
						content_type: transfer.content_type,
						retry_after: response.headers.get('retry-after')
					};

				error.cause = cause;
				try {
					cause.response_body = (await response.text()).replaceAll(file.download_url, '[private]');
				} catch (readError) {
					cause.read_error = readError;
				}
				if (response.status !== 503 || attempt === 2) {
					throw error;
				}
				let retryDelay = 1000;

				if (cause.retry_after !== null) {
					let seconds = Number(cause.retry_after),
						date = Date.parse(cause.retry_after);

					if (Number.isFinite(seconds) && seconds >= 0) {
						retryDelay = seconds * 1000;
					} else if (!Number.isNaN(date)) {
						retryDelay = Math.max(0, date - Date.now());
					}
				}
				this.writeReport('warning', 'files', 'attachment_download', {
					attempt,
					retry_delay_ms: retryDelay,
					error
				});
				await delay(retryDelay, undefined, {signal});
			}
			// Keep Response alive: Undici cancels its unread body when Response is collected.
			files.push({
				name: transfer.name,
				type: transfer.mime_type,
				size: transfer.declared_bytes, response, transfer, source: file
			});
		}
		return files;
	}

	async post(args, signal) {
		let {chat_id, attachments = []} = args,
			config = await this.store.get('setting', 'telegram') || {},
			controller = new AbortController(),
			requestSignal = AbortSignal.any([controller.signal, signal || AbortSignal.timeout(120000)]),
			upload = {files: [], body_bytes: 0, body_complete: false},
			sent = [],
			sources = new Map();

		if (attachments.length > 10) {
			throw failure('album_size');
		}

		try {
			let files = await this.readAttachments(attachments, requestSignal, upload);

			for (let command of messagePlan(args, files, text)) {
				if (!command.files) {
					for (let part of command.args.text.match(/.{1,4096}/gsu)) {
						sent.push(await this.request(command.method, {
							...command.args,
							text: part
						}, requestSignal, config));
					}
					continue;
				}
				let data = multipart(command, upload),
					result = await this.request(command.method, data.body, requestSignal, config, data.contentType, upload),
					messages = command.method === 'sendMediaGroup' ? result : [result];

				sent.push(...messages);
				for (let [index, message] of messages.entries()) {
					let file = command.files[index].file;

					sources.set(message.message_id, {
						...file.source,
						file_name: file.name,
						mime_type: file.type,
						file_size: file.transfer.read_bytes
					});
				}
			}
			await this.setTyping({chat_id, enabled: false});

			return {messages: messageIds(sent)};
		} catch (error) {
			if (sent.length) {
				error.message += '\n' + text('telegram_partial', {ids: sent.map(message => message.message_id).join(', ')});
			}
			throw error;
		} finally {
			controller.abort();
			if (sent.length) {
				this.forwardSent(sent, sources);
			}
			if (attachments.length) {
				this.writeReport('info', 'telegram', 'telegram_upload', {chat_id, ...upload});
			}
		}
	}

	async relay(method, body, contentType) {
		let result = await this.request(method, body, undefined, undefined, contentType),
			messages = method === 'sendMediaGroup' ? result : [result];

		this.forwardSent(messages);
		await this.setTyping({chat_id: messages[0].chat.id, enabled: false});
		return {messages: messageIds(messages)};
	}

	async reaction({chat_id, message_id, emoji}) {
		return this.request('setMessageReaction', {
			chat_id,
			message_id,
			reaction: emoji ? [{type: 'emoji', emoji}] : []
		});
	}

	async notify(body) {
		let config = await this.store.get('setting', 'telegram');

		if (config?.system_chat_id) {
			await this.request('sendMessage', {chat_id: config.system_chat_id, text: body}, undefined, config);
			return true;
		}
		return false;
	}

	async sendSticker({chat_id, file_id, reply_to_message_id, message_thread_id}) {
		let result = await this.request('sendSticker', {
			chat_id,
			sticker: file_id,
			message_thread_id, ...(reply_to_message_id ? {reply_parameters: {message_id: reply_to_message_id}} : {})
		});
		this.forwardSent([result]);
		await this.setTyping({chat_id, enabled: false});
		return {
			chat_id: String(result.chat.id),
			message_id: result.message_id,
			message_thread_id: result.message_thread_id
		};
	}

	async download(file_id, signal) {
		let config = await this.store.get('setting', 'telegram'),
			file = await this.request('getFile', {file_id}, signal, config),
			response = await fetch('https://api.telegram.org/file/bot' + config.token + '/' + file.file_path, {signal: signal || AbortSignal.timeout(120000)});

		if (!response.ok) {
			throw failure('service_http', {service: 'Telegram file', status: response.status});
		}

		return {response, size: file.file_size ?? response.headers.get('content-length')};
	}

	async stickers({name: setName, offset = 0, limit = 20}, signal) {
		let set = await this.request('getStickerSet', {name: setName}, signal),
			pictures = [],
			failed = 0;

		for (let sticker of set.stickers.slice(offset, offset + limit)) {
			pictures.push({
				type: 'text', text: JSON.stringify({
					file_id: sticker.file_id,
					emoji: sticker.emoji,
					format: sticker.is_video ? 'video' : sticker.is_animated ? 'animated' : 'static'
				})
			});
			try {
				let {bytes, mimeType} = await this.preview(sticker, signal);

				pictures.push({type: 'image', mimeType, data: bytes.toString('base64')});
			} catch (error) {
				signal?.throwIfAborted();
				failed++;
				this.writeReport('error', 'telegram', 'sticker_preview', {
					params: {file_id: sticker.file_id},
					error
				});
				pictures.push({type: 'text', text: text('no_thumbnail', {reason: error.message})});
			}
		}

		return {
			isError: failed > 0,
			content: [{
				type: 'text',
				text: JSON.stringify({total: set.stickers.length, offset, limit, failed_previews: failed})
			}, ...pictures]
		};
	}

	format(update, outgoing = false) {
		let message = update.message || update.channel_post || update.edited_message || update.edited_channel_post;

		if (!message) {
			let reaction = update.message_reaction || update.message_reaction_count;
			if (!reaction) {
				return;
			}
			let detail;
			if (update.message_reaction_count) {
				detail = reaction.reactions.map(value => emojiName(value.type) + ' × ' + value.total_count).join(', ') || text('telegram_no_reactions');
			} else {
				let before = reaction.old_reaction.map(emojiName),
					after = reaction.new_reaction.map(emojiName),
					removed = before.filter(value => !after.includes(value)).join(' '),
					added = after.filter(value => !before.includes(value)).join(' ');
				detail = authorName(reaction.user || reaction.actor_chat || {title: text('anonymous')}) + ': ' + [
					removed ? text('telegram_removed', {emoji: removed}) : '',
					added ? text('telegram_added', {emoji: added}) : ''
				].filter(Boolean).join('; ');
			}
			return {
				chat_id: String(reaction.chat.id),
				text: [
					'', '```',
					text('telegram_reaction_header', {chat: reaction.chat.id, message: reaction.message_id}),
					detail,
					text('telegram_reaction_route', {message: reaction.message_id}),
					'```'
				].join('\n'),
				files: []
			};
		}

		let files = [],
			photo = message.photo?.at(-1);

		if (photo) {
			files.push({file_id: photo.file_id, name: 'photo-' + message.message_id + '.jpg'});
		}

		for (let kind of mediaKinds) {
			let file = message[kind];
			if (file && !files.some(value => value.file_id === file.file_id)) {
				let animated = kind === 'sticker' && (file.is_animated || file.is_video),
					extension = kind === 'voice' ? 'ogg' : kind === 'sticker' ? animated ? 'png' : 'webp' : ['animation', 'video', 'video_note'].includes(kind) ? 'mp4' : 'bin';
				files.push({
					file_id: file.file_id,
					name: animated ? kind + '-' + message.message_id + '.png' : file.file_name || kind + '-' + message.message_id + '.' + extension,
					...(animated ? {sticker: file} : {})
				});
			}
		}

		let body = messageText(message);

		if (!body && !files.length) {
			return;
		}

		let origin = message.forward_origin,
			source = origin && (origin.sender_user_name || authorName(origin.sender_user || origin.sender_chat || origin.chat || {title: ''})),
			reply = message.reply_to_message,
			author = authorName(message.sender_chat || message.from || message.chat) + (message.author_signature ? ' (' + message.author_signature + ')' : '');

		return {
			chat_id: String(message.chat.id),
			message_id: message.message_id,
			album: message.media_group_id,
			has_body: Boolean(body),
			files,
			text: [
				'', '```',
				text(outgoing ? 'telegram_outgoing' : 'telegram_route', {
					chat: message.chat.id,
					message: message.message_id,
					topic: message.message_thread_id ? ', message_thread_id=' + message.message_thread_id : ''
				}),
				...(reply ? [text('telegram_reply', {chat: message.chat.id, message: reply.message_id})] : []),
				...(!outgoing && String(message.chat.id) === String(this.runtime.config?.personal_chat_id) ? [text('telegram_personal')] : []),
				'```', '',
				text('telegram_source', {
					author,
					chat: message.chat.type === 'private' ? text('telegram_private') : name(message.chat) + ' · Telegram',
					edited: message.edit_date ? text('telegram_edited') : ''
				}),
				...(source ? [text('telegram_forward', {source})] : []), body,
				...(reply && messageText(reply) ? ['', '> ' + messageText(reply).replaceAll('\n', '\n> ')] : [])
			].join('\n')
		};
	}

	forwardSent(messages, sources) {
		let operation = (async () => {
			let config = await this.store.get('setting', 'telegram') || {},
				groups = new Map();

			for (let message of messages) {
				if (!(config.chats || []).some(chat => String(chat.id) === String(message.chat.id))) {
					continue;
				}
				let key = message.chat.id + ':' + (message.media_group_id || message.message_id),
					group = groups.get(key) || [];

				group.push(message);
				groups.set(key, group);
			}
			for (let group of groups.values()) {
				let parts = group.map(message => {
					let part = this.format({message}, true),
						source = sources?.get(message.message_id);

					if (part && source) {
						part.files = part.files.map(file => ({...file, name: source.file_name, source}));
					}
					return part;
				}).filter(Boolean);

				if (!parts.length) {
					continue;
				}
				let main = parts.find(part => part.has_body) || parts[0],
					body = [main.text];

				for (let message of group) {
					let caption = messageText(message);

					if (caption && message.message_id !== main.message_id) {
						body.push(caption);
					}
				}
				if (group.length > 1) {
					body.push(text('telegram_album_ids', {ids: group.map(message => message.message_id).join(', ')}));
				}
				await this.deliver({
					chat_id: main.chat_id,
					text: body.join('\n\n'),
					files: parts.flatMap(part => part.files)
				});
			}
		})().catch(error => {
			this.writeReport('error', 'slack', 'forward_sent', {params: {messages: messageIds(messages)}, error});
		}).finally(() => this.runtime.outgoing.delete(operation));

		this.runtime.outgoing.add(operation);
	}

	async preview(sticker, signal) {
		let {response} = await this.download(sticker.file_id, signal),
			bytes = Buffer.from(await response.arrayBuffer());

		return load('./stickers.cjs').render(bytes, sticker.is_video ? 'video' : sticker.is_animated ? 'animated' : 'static', signal);
	}

	async attachment(file, signal) {
		if (file.source) {
			let [original] = await this.readAttachments([file.source], signal, {files: []});

			return {response: original.response, size: file.source.file_size};
		}
		if (!file.sticker) {
			return this.download(file.file_id, signal);
		}
		let {bytes, mimeType} = await this.preview(file.sticker, signal);

		return {size: bytes.length, response: new Response(bytes, {headers: {'Content-Type': mimeType}})};
	}

	async deliver(value) {
		try {
			await this.forward(value);
			this.runtime.delivery = {at: new Date().toISOString(), chat_id: value.chat_id};
			this.report('Slack');
		} catch (error) {
			this.runtime.delivery = {
				at: new Date().toISOString(),
				chat_id: value.chat_id,
				error: error.message,
				text: value.text
			};
			this.report('Slack', error);
		}
	}

	flushAlbum(key) {
		let album = this.runtime.albums.get(key);

		clearTimeout(album.timer);
		this.runtime.albums.delete(key);

		let operation = this.deliver({
			text: (album.parts.find(part => part.has_body) || album.parts[0]).text,
			files: album.parts.flatMap(part => part.files),
			chat_id: album.chat_id
		}).finally(() => this.runtime.sendingAlbums.delete(operation));

		this.runtime.sendingAlbums.add(operation);

		return operation;
	}

	async consume(update, config) {
		let message = update.message || update.channel_post || update.edited_message || update.edited_channel_post || update.message_reaction || update.message_reaction_count || update.my_chat_member;
		if (message?.chat) {
			let id = String(message.chat.id);

			await this.store.put('telegram-chat', id, {id, name: name(message.chat), type: message.chat.type});
		}
		let value = this.format(update),
			selection = (config.chats || []).find(chat => String(chat.id) === value?.chat_id);

		if (value && selection) {
			if (value.album) {
				let key = value.chat_id + ':' + value.album,
					album = this.runtime.albums.get(key);

				if (!album) {
					album = {chat_id: value.chat_id, parts: []};
					this.runtime.albums.set(key, album);
				}
				album.parts.push(value);
				clearTimeout(album.timer);
				album.timer = setTimeout(() => {
					this.flushAlbum(key).catch(error => this.report('Slack', error));
				}, 500);
			} else {
				await this.deliver(value);
			}
		}
		await this.store.put('runtime', 'telegram', {offset: update.update_id + 1});
	}

	async start() {
		let config = await this.store.get('setting', 'telegram') || {};

		if (this.runtime.controller && !this.runtime.controller.signal.aborted && this.runtime.config?.token === config.token) {
			this.runtime.config = config;
			return;
		}

		this.runtime.controller?.abort();
		let controller = this.runtime.controller = new AbortController();

		await this.runtime.polling;
		if (controller.signal.aborted) {
			return;
		}
		this.runtime.config = config;

		for (let chat_id of this.runtime.typing.keys()) {
			if (!config.token) {
				await this.setTyping({chat_id, enabled: false});
			}
		}
		if (!config.token) {
			this.runtime.controller = undefined;
			this.runtime.state = undefined;
			return;
		}
		this.runtime.polling = (async () => {
			while (!controller.signal.aborted) {
				try {
					this.runtime.state = {phase: 'polling', at: new Date().toISOString()};
					let offset = (await this.store.get('runtime', 'telegram'))?.offset || 0;

					let updates = await this.request('getUpdates', {
						offset,
						timeout: 25,
						allowed_updates: ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member', 'message_reaction', 'message_reaction_count']
					}, controller.signal, config);
					for (let update of updates) {
						if (controller.signal.aborted) {
							break;
						}
						this.runtime.config = await this.store.get('setting', 'telegram');
						this.runtime.state = {phase: 'processing', at: new Date().toISOString()};
						await this.consume(update, this.runtime.config);
					}
					this.report('Telegram');
				} catch (error) {
					if (controller.signal.aborted) {
						break;
					}
					this.runtime.state = {phase: 'error', at: new Date().toISOString(), error: error.message};
					this.report('Telegram', error);
					await delay((error.retry_after || 3) * 1000, undefined, {signal: controller.signal}).catch(failure => {
						if (!controller.signal.aborted) {
							throw failure;
						}
					});
				}
			}
		})().finally(() => {
			if (this.runtime.controller === controller) {
				this.runtime.controller = undefined;
				this.runtime.polling = undefined;
			}
		});
	}

	async stop() {
		this.runtime.controller?.abort();
		await this.runtime.polling;

		for (let chat_id of this.runtime.typing.keys()) {
			await this.setTyping({chat_id, enabled: false});
		}

		for (let album of this.runtime.albums.values()) {
			clearTimeout(album.timer);
		}
		await Promise.all([...this.runtime.albums.keys()].map(key => this.flushAlbum(key)));
		await Promise.all(this.runtime.sendingAlbums);
		await Promise.all(this.runtime.outgoing);
	}
};
