const load = require('./load.cjs');

exports.report = (context, source, error) => {
	let runtime = context.runtime,
		previous = runtime.errors[source],
		message = error?.message || '';

	if (error) {
		let operation = error.operationContext;

		runtime.report('error', operation?.source || source.toLowerCase(), operation?.operation || 'listener', {
			params: operation?.params, error, duration_ms: operation?.duration_ms
		});
	}
	if (previous === message || previous === undefined && !message) {
		return;
	}
	runtime.errors[source] = message;
	if (!message && previous) {
		runtime.report('info', source.toLowerCase(), 'recovered', {previous_error: previous});
	}
	Promise.resolve().then(() => context.telegram.notify(load('./text.cjs').text(message ? 'cloud_notify_error' : 'cloud_notify_recovered', {
		service: source, reason: message
	}))).then(sent => {
		if (sent) {
			runtime.report('info', 'notifications', source, {result: {sent: true}});
		}
	}).catch(failure => runtime.report('error', 'notifications', source, {error: failure}));
};
