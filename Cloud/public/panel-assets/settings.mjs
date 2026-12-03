import * as UI from './ui.mjs';

let settings,
	active = 'tunnel';

function parameters(el_parent, label = 'panel_parameters', open = false) {
	let el_details = UI.element('details', undefined, 'parameters');

	el_details.open = open;
	el_details.append(UI.element('summary', UI.text(label)));
	el_parent.append(el_details);
	return el_details;
}

function values(el_form) {
	let body = {};

	for (let el_input of el_form.elements) {
		if (el_input.name && !['chat', 'chat_search'].includes(el_input.name)) {
			body[el_input.name] = el_input.type === 'checkbox' ? el_input.checked : el_input.type === 'number' ? Number(el_input.value) : el_input.value;
		}
	}
	return body;
}

function form(name, el_parent, prepare = body => body) {
	let el_form = UI.element('form', undefined, 'settings-form'),
		el_save = UI.element('button', UI.text('save'), 'primary'),
		el_actions = UI.element('div', undefined, 'actions');

	el_form.addEventListener('submit', async event => {
		event.preventDefault();
		await UI.run(async () => {
			let body = prepare(values(el_form));

			await UI.request('/api/settings/' + name, body, 'PUT');
			settings[name] = {...settings[name], ...body};
			UI.notice(UI.text(name === 'tunnel' ? 'panel_tunnel_saved' : 'config_saved'));
		}, el_save);
	});
	el_actions.append(el_save);
	el_parent.append(el_form);
	return {el_form, el_actions};
}

function fields(el_parent, name, names) {
	let el_fields = UI.element('div', undefined, 'fields');

	for (let field of names) {
		UI.field(el_fields, field, settings[name]?.[field], /token|secret|password|API_KEY/.test(field) ? 'password' : field === 'port' ? 'number' : field === 'enabled' ? 'checkbox' : 'text');
	}
	el_parent.append(el_fields);
}

async function telegram(el_card) {
	let catalog = await UI.request('/api/telegram/chats'),
		{el_form, el_actions} = form('telegram', el_card, body => ({
			...body,
			chats: catalog.available.filter(chat => el_form.querySelector('input[name=chat][value="' + chat.id + '"]').checked).map(chat => ({
				id: chat.id,
				name: chat.name
			}))
		})),
		options = [{id: '', name: UI.text('panel_none')}, ...catalog.available],
		el_fields = UI.element('div', undefined, 'fields');

	UI.field(el_form, 'enabled', settings.telegram?.enabled, 'checkbox', 'panel_receive_enabled');
	UI.select(el_fields, 'personal_chat_id', settings.telegram?.personal_chat_id, options);
	UI.select(el_fields, 'system_chat_id', settings.telegram?.system_chat_id, options);
	el_form.append(el_fields, UI.element('h3', UI.text('panel_selected_chats')));
	let el_search = UI.field(el_form, 'chat_search', '', 'search', 'search'),
		el_chats = UI.element('div', undefined, 'chat-list');

	for (let chat of catalog.available) {
		let el_label = UI.element('label', undefined, 'check'),
			el_input = document.createElement('input'),
			el_title = UI.element('span', chat.name);

		el_input.type = 'checkbox';
		el_input.name = 'chat';
		el_input.value = chat.id;
		el_input.checked = catalog.selected.some(selected => selected.id === chat.id);
		el_title.append(UI.element('small', chat.id));
		el_label.append(el_input, el_title);
		el_chats.append(el_label);
	}
	if (!catalog.available.length) {
		el_chats.append(UI.element('p', UI.text('panel_no_chats'), 'muted'));
	}
	el_search.addEventListener('input', () => {
		for (let el_label of el_chats.querySelectorAll('label')) {
			el_label.hidden = !el_label.textContent.toLowerCase().includes(el_search.value.toLowerCase());
		}
	});
	el_form.append(el_chats);
	fields(parameters(el_form, 'panel_bot'), 'telegram', ['token']);
	el_actions.append(UI.button('panel_reboot_telegram', () => control('telegram_listener:reboot')));
	el_form.append(el_actions);
	await stickerSets(el_card);
}

async function slack(el_card) {
	let {el_form, el_actions} = form('slack', el_card),
		el_workspace = UI.field(el_form, 'workspace_url', settings.slack?.workspace_url, 'url'),
		el_select = UI.select(el_form, 'channel_id', settings.slack?.channel_id, [{
			id: '',
			name: UI.text('panel_choose_channel')
		}]);

	el_card.insertBefore(UI.importForm('panel_slack_file', async value => {
		let body = {...values(el_form), ...value};

		await UI.request('/api/settings/slack', body, 'PUT');
		settings.slack = {...settings.slack, ...body};
		for (let key of ['xoxc_token', 'xoxd_token']) {
			el_form.elements.namedItem(key).value = body[key];
		}
		await channels();
	}), el_form);

	async function channels() {
		let available = await UI.request('/api/slack/channels'),
			previous = el_select.value;

		el_select.replaceChildren(new Option(UI.text('panel_choose_channel'), ''), ...available.map(channel => new Option(channel.name, channel.id)));
		if (previous && !available.some(channel => channel.id === previous)) {
			el_select.add(new Option(previous, previous));
		}
		el_select.value = previous;
	}

	el_form.append(UI.button('panel_refresh_channels', channels));
	fields(parameters(el_form, 'panel_manual_session'), 'slack', ['xoxc_token', 'xoxd_token']);
	el_form.append(el_actions);
	el_workspace.required = true;
	el_select.required = true;
	if (settings.slack?.xoxc_token) {
		await UI.run(channels);
	}
}

function oauth(name, el_card) {
	let {el_form, el_actions} = form(name, el_card),
		el_actions_connect = UI.element('div', undefined, 'actions'),
		el_code = UI.element('code'),
		el_link = UI.element('a', UI.text('panel_open_login'), 'button'),
		el_complete = UI.button('panel_finish_login', async () => {
			let result = await UI.request('/api/yandex/complete', {});

			UI.notice(UI.text(result.pending ? 'cloud_device_pending' : 'config_saved'));
			if (!result.pending) {
				el_code.textContent = '';
				el_link.hidden = true;
				el_complete.hidden = true;
			}
		}),
		el_connect = name === 'twitch' ? UI.element('a', UI.text('connect'), 'button primary') : UI.button('connect', async () => {
			let result = await UI.request('/api/yandex/connect', {});

			el_code.textContent = result.user_code;
			el_link.href = result.verification_url;
			el_link.hidden = false;
			el_complete.hidden = false;
		});

	el_link.hidden = true;
	el_complete.hidden = true;
	el_link.target = '_blank';
	el_link.rel = 'noopener noreferrer';
	if (name === 'twitch') {
		el_connect.href = '/auth/twitch';
		el_actions_connect.append(el_connect, UI.element('span', settings.twitch?.account?.login || '', 'muted'));
	} else {
		el_actions_connect.append(el_connect, el_code, el_link, el_complete);
	}
	el_form.append(el_actions_connect);
	let names = name === 'twitch' ? ['client_id', 'client_secret', 'playback_client_id'] : ['client_id', 'client_secret'];

	fields(parameters(el_form, 'panel_application', !settings[name]?.client_id), name, names);
	el_form.append(el_actions);
}

async function stickerSets(el_parent) {
	let sets = await UI.request('/api/telegram/sticker-sets'),
		el_section = parameters(el_parent, 'panel_sticker_sets'),
		el_form = document.createElement('form'),
		el_input = UI.field(el_form, 'name', '', 'text', 'panel_sticker_set_name'),
		el_add = UI.element('button', UI.text('panel_add'));

	for (let set of sets) {
		let el_row = UI.element('div', undefined, 'bar set-row');

		el_row.append(UI.element('span', set.title), UI.button('panel_remove', async () => {
			await UI.request('/api/telegram/sticker-sets/' + encodeURIComponent(set.id), {}, 'DELETE');
			el_row.remove();
		}));
		el_section.append(el_row);
	}
	el_input.required = true;
	el_form.append(el_add);
	el_form.addEventListener('submit', async event => {
		event.preventDefault();
		await UI.run(async () => {
			await UI.request('/api/telegram/sticker-sets', {name: el_input.value});
			el_section.remove();
			await stickerSets(el_parent);
		}, el_add);
	});
	el_section.append(el_form);
}

async function control(command) {
	await UI.request('/api/tasks/' + command, {});
	UI.notice(UI.text('task_control', {command}));
}

async function show(name) {
	active = name;
	for (let el_tab of document.querySelectorAll('#settings-tabs button')) {
		el_tab.setAttribute('aria-selected', String(el_tab.dataset.service === name));
	}
	let el_card = UI.element('section', undefined, 'card settings-card');

	el_card.append(UI.element('h2', UI.text(name === 'system' ? 'panel_advanced' : name === 'backup' ? 'panel_configuration' : 'service_' + name)));
	document.querySelector('#settings-content').replaceChildren(el_card);
	if (name === 'telegram') {
		await telegram(el_card);
	} else if (name === 'slack') {
		await slack(el_card);
	} else if (name === 'twitch' || name === 'yandex') {
		oauth(name, el_card);
	} else if (name === 'files') {
		let el_login = UI.element('a', UI.text('panel_chatgpt_login'), 'button');

		el_login.href = '/assets/ChatGPT.cmd';
		el_login.download = 'ChatGPT.cmd';
		el_card.append(el_login, UI.importForm('panel_chatgpt_file', value => UI.request('/api/chatgpt', value)));
	} else if (name === 'tunnel') {
		let {el_form, el_actions} = form(name, el_card);

		UI.field(el_form, 'enabled', settings.tunnel.enabled, 'checkbox');
		fields(el_form, name, ['CONTROL_PLANE_TUNNEL_ID', 'CONTROL_PLANE_API_KEY']);
		fields(parameters(el_form), name, ['binary', 'MCP_SERVER_URL', 'HEALTH_LISTEN_ADDR']);
		el_actions.append(UI.button('panel_reboot_tunnel', () => control('tunnel:reboot')));
		el_form.append(el_actions);
	} else if (name === 'system') {
		for (let [service, names] of Object.entries({
			google: ['client_id', 'client_secret', 'admin_email'],
			server: ['origin', 'port']
		})) {
			let el_details = parameters(el_card, 'service_' + service),
				{el_form, el_actions} = form(service, el_details);

			fields(el_form, service, names);
			el_form.append(el_actions);
		}
	} else if (name === 'backup') {
		let el_download = UI.element('a', UI.text('config_download'), 'button');

		el_download.href = '/api/config/download';
		el_card.append(el_download, UI.importForm('panel_restore_config', async value => {
			await UI.request('/api/config/import', value);
			await render();
			UI.notice(UI.text('panel_config_restored'));
		}));
	}
}

export async function render() {
	settings = await UI.request('/api/settings');
	let el_tabs = document.querySelector('#settings-tabs');

	el_tabs.replaceChildren();
	for (let name of ['tunnel', 'telegram', 'slack', 'yandex', 'twitch', 'files', 'system', 'backup']) {
		let label = ['system', 'files', 'backup'].includes(name) ? 'tab_' + name : 'service_' + name,
			el_button = UI.button(label, () => show(name));

		el_button.dataset.service = name;
		el_button.setAttribute('role', 'tab');
		el_tabs.append(el_button);
	}
	await show(active);
}
