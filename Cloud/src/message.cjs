const MEDIA_METHODS = ['sendPhoto', 'sendVideo', 'sendAudio', 'sendAnimation', 'sendDocument', 'sendMediaGroup'];

function messagePlan({chat_id, text: body = '', reply_to_message_id, message_thread_id}, files, text) {
	let reason = !body && !files.length ? 'message_empty' : files.length > 10 ? 'album_size' : undefined;

	if (reason) {
		throw Object.assign(new Error(text(reason)), {status: 400});
	}
	let args = {
			chat_id,
			message_thread_id, ...(reply_to_message_id ? {reply_parameters: {message_id: reply_to_message_id}} : {})
		},
		commands = [];

	if (body && (!files.length || body.length > 1024)) {
		commands.push({method: 'sendMessage', args: {...args, text: body}});
		body = '';
	}
	if (files.length) {
		let kinds = files.map(file => ['image/jpeg', 'image/png'].includes(file.type) && file.size != null && file.size <= 10000000 ? 'photo' :
			file.type === 'image/gif' ? 'animation' : file.type === 'video/mp4' ? 'video' :
				['audio/mpeg', 'audio/mp4'].includes(file.type) ? 'audio' : 'document');

		if (files.length === 1) {
			commands.push({
				method: 'send' + kinds[0][0].toUpperCase() + kinds[0].slice(1),
				args: {...args, caption: body}, files: [{field: kinds[0], file: files[0]}]
			});
		} else {
			let native = kinds.every(kind => ['photo', 'video'].includes(kind)) || kinds.every(kind => kind === 'audio');

			commands.push({
				method: 'sendMediaGroup',
				args: {
					...args, media: JSON.stringify(files.map((_file, index) => ({
						type: native ? kinds[index] : 'document', media: 'attach://file' + index,
						...(index === 0 ? {caption: body} : {})
					})))
				},
				files: files.map((file, index) => ({field: 'file' + index, file}))
			});
		}
	}
	return commands;
}

module.exports = {MEDIA_METHODS, messagePlan};
