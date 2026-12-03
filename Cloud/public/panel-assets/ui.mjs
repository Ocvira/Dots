let language = await (await fetch('/lang/en.json')).json();

export function text(key, values = {}) {
	let value = language[key];

	for (let [name, replacement] of Object.entries(values)) {
		value = value.replaceAll('{' + name + '}', String(replacement));
	}
	return value;
}

export function element(tag, value, className) {
	let el_node = document.createElement(tag);

	if (value !== undefined) {
		el_node.textContent = value;
	}
	if (className) {
		el_node.className = className;
	}
	return el_node;
}

export async function request(url, body = undefined, method = 'POST') {
	let response = await fetch(url, body === undefined ? undefined : {
		method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
	}), value = await response.json();

	if (!response.ok) {
		throw new Error(value.error || String(response.status));
	}
	return value;
}

export function notice(value, error = false) {
	let el_notice = document.querySelector('#notice');

	el_notice.textContent = value;
	el_notice.className = error ? 'error' : '';
	el_notice.hidden = false;
}

export async function run(action, el_button) {
	if (el_button) {
		el_button.disabled = true;
	}
	try {
		await action();
	} catch (error) {
		notice(error.message, true);
		console.error(error);
	} finally {
		if (el_button) {
			el_button.disabled = false;
		}
	}
}

export function button(label, action, className) {
	let el_button = element('button', text(label), className);

	el_button.type = 'button';
	el_button.addEventListener('click', () => run(() => action(el_button), el_button));
	return el_button;
}

export function field(el_form, name, value, type = 'text', label = 'field_' + name) {
	let el_label = element('label', undefined, type === 'checkbox' ? 'check' : ''),
		el_input = document.createElement('input');

	el_input.name = name;
	el_input.type = type;
	if (type === 'checkbox') {
		el_input.checked = value !== false;
		el_label.append(el_input, element('span', text(label)));
	} else {
		el_input.value = value ?? '';
		el_label.append(element('span', text(label)), el_input);
	}
	el_form.append(el_label);
	return el_input;
}

export function select(el_form, name, value, options, label = 'field_' + name) {
	let el_label = element('label'),
		el_select = document.createElement('select');

	el_select.name = name;
	for (let option of options) {
		el_select.add(new Option(option.name, option.id));
	}
	if (value && !options.some(option => option.id === value)) {
		el_select.add(new Option(value, value));
	}
	el_select.value = value || '';
	el_label.append(element('span', text(label)), el_select);
	el_form.append(el_label);
	return el_select;
}

export function time(value) {
	return value ? new Date(value).toLocaleString('en-GB') : text('panel_not_checked');
}

export function importForm(label, action) {
	let el_form = element('form', undefined, 'import-form'),
		el_input = field(el_form, 'file', '', 'file', label),
		el_button = element('button', text('panel_import'));

	el_input.accept = '.json,application/json';
	el_input.required = true;
	el_form.append(el_button);
	el_form.addEventListener('submit', async event => {
		event.preventDefault();
		await run(async () => {
			await action(JSON.parse(await el_input.files[0].text()));
			notice(text('config_saved'));
		}, el_button);
	});
	return el_form;
}
