import * as UI from './ui.mjs';

let el_form = document.querySelector('#setup-form'),
	el_callback = document.querySelector('#setup-callback'),
	el_notice = document.querySelector('#setup-notice'),
	el_copy = document.querySelector('#setup-copy'),
	el_submit = el_form.querySelector('[type=submit]');

for (let el_node of document.querySelectorAll('[data-key]')) {
	el_node.textContent = UI.text(el_node.dataset.key);
}

function showError(message) {
	el_notice.textContent = message;
	el_notice.hidden = false;
}

if (new URLSearchParams(location.search).has('setup_error')) {
	showError(UI.text('setup_sign_in_failed'));
	history.replaceState(null, '', '/panel');
}

el_copy.addEventListener('click', async () => {
	el_callback.select();
	try {
		await navigator.clipboard.writeText(el_callback.value);
		el_copy.textContent = UI.text('setup_copied');
	} catch (error) {
		showError(error.message);
	}
});

el_form.addEventListener('submit', async event => {
	event.preventDefault();
	el_notice.hidden = true;
	el_submit.disabled = true;
	try {
		let result = await UI.request('/auth/google/setup', Object.fromEntries(new FormData(el_form)));

		location.assign(result.authorization_url);
	} catch (error) {
		showError(error.message);
		el_submit.disabled = false;
	}
});

if (location.protocol !== 'https:') {
	showError(UI.text('setup_origin_required'));
} else {
	try {
		let options = await UI.request('/api/setup');

		el_callback.value = options.callback_url ?? new URL('/auth/google/callback', location.origin).href;
		el_copy.disabled = false;
		el_submit.disabled = false;
	} catch (error) {
		showError(error.message);
	}
}
