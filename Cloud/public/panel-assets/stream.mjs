import * as UI from './ui.mjs';

let el_form = document.querySelector('#stream-form'),
	el_channel = el_form.elements.namedItem('channel'),
	el_start = el_form.querySelector('[type=submit]'),
	el_restart = document.querySelector('#stream-restart'),
	el_stop = document.querySelector('#stream-stop'),
	el_state = document.querySelector('#stream-state'),
	el_note = document.querySelector('#stream-note'),
	el_error = document.querySelector('#stream-error'),
	el_details = document.querySelector('#stream-details'),
	el_parts = document.querySelector('#stream-parts'),
	value, changing = false;

export function render(status) {
	value = status;
	let pending = changing || Boolean(value?.operation),
		source = value?.parts?.source?.state,
		error = value?.error ?? value?.parts?.speech?.error,
		phase = value?.operation ?? (!value ? 'unavailable' : value.error ? 'failed' : !value.running ? 'stopped' :
			source === 'error' ? 'reconnecting' : value.last_frame ? 'watching' : 'connecting');

	el_state.textContent = UI.text('panel_stream_' + phase);
	if (!el_channel.value && value?.channel) {
		el_channel.value = value.channel;
	}
	let ready = value?.configured && value?.installed;
	el_start.disabled = pending || !ready;
	el_restart.disabled = pending || !ready || !value?.channel;
	el_stop.disabled = pending || !value?.running;
	el_note.textContent = !value || value.configured === undefined ? '' : !value.configured ? UI.text('panel_stream_configure') :
		!value.installed ? UI.text('panel_stream_install') : value.running ? UI.text('panel_stream_watching_channel', {channel: value.channel}) : '';
	el_note.hidden = !el_note.textContent;
	el_error.textContent = error ?? '';
	el_error.hidden = !el_error.textContent;
	el_parts.replaceChildren();
	for (let [name, part] of Object.entries(value?.parts ?? {})) {
		let phase = part.stage ?? part.state,
			state = UI.text('panel_stream_part_' + phase) ?? phase;

		el_parts.append(UI.element('dt', UI.text('panel_stream_part_' + name)),
			UI.element('dd', part.error ? state + ' · ' + part.error : state));
	}
	if (value?.last_frame) {
		el_parts.append(UI.element('dt', UI.text('panel_stream_frame')), UI.element('dd', UI.time(value.last_frame)));
	}
	if (value?.pending_audio !== undefined && value?.channel) {
		el_parts.append(UI.element('dt', UI.text('panel_stream_pending_audio')), UI.element('dd', String(value.pending_audio)));
	}
	el_details.hidden = !el_parts.children.length;
}

async function change(url, args) {
	changing = true;
	render(value);
	await UI.run(async () => {
		await UI.request(url, args);
	});
	try {
		value = (await UI.request('/api/status')).stream;
	} catch (error) {
		UI.notice(error.message, true);
		console.error(error);
	} finally {
		changing = false;
		render(value);
	}
}

el_form.addEventListener('submit', event => {
	event.preventDefault();
	void change('/api/stream/start', {channel: el_channel.value});
});
el_restart.addEventListener('click', () => change('/api/tasks/stream:reboot', {}));
el_stop.addEventListener('click', () => change('/api/tasks/stream:stop', {}));
render();
