const crypto = require('node:crypto'),
	{OAuth2Client, CodeChallengeMethod} = require('google-auth-library'),
	{schemas} = require('./config.cjs'),
	{httpsOrigin, matchesCode} = require('./setup.cjs'),
	load = require('./load.cjs');

const COOKIE = '__Host-nora-cloud',
	cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(item => item.trim().split('='))),
	hash = value => crypto.createHash('sha256').update(value).digest('base64url'),
	cookie = (res, name, value, maxAge) => res.cookie(name, value, {
		secure: true,
		httpOnly: true,
		sameSite: 'lax',
		path: '/',
		maxAge
	});

exports.random = () => crypto.randomBytes(32).toString('base64url');
exports.callbackUrl = origin => origin + '/auth/google/callback';

/**
 * @param {{store: import('./store.cjs').Store}} context
 * @param {import('express').Request} req
 */
exports.session = async (context, req) => {
	let value = await context.store.get('session', hash(cookies(req)[COOKIE] || ''));

	return value?.expires > Date.now() ? value : undefined;
};

function googleClient(origin, settings) {
	return new OAuth2Client(settings.client_id, settings.client_secret, exports.callbackUrl(origin));
}

function begin(runtime, res, origin, settings, setupCode = undefined) {
	let logins = runtime.parts.auth ??= new Map();
	for (let [id, value] of logins) {
		if (value.expires <= Date.now()) {
			logins.delete(id);
		}
	}
	let state = exports.random(),
		binder = exports.random(),
		verifier = exports.random(),
		nonce = exports.random(),
		google = googleClient(origin, settings);

	logins.set(state, {
		binder: hash(binder), verifier, nonce, origin, expires: Date.now() + 600000,
		...(setupCode ? {setupCode, settings} : {})
	});
	cookie(res, COOKIE + '-login', binder, 600000);
	return google.generateAuthUrl({
		scope: ['openid', 'email', 'profile'], state, nonce,
		code_challenge: hash(verifier), code_challenge_method: CodeChallengeMethod.S256
	});
}

async function verifyLogin(config, login, code) {
	let settings = login.settings || config.google;
	if (!settings || login.expires <= Date.now()) {
		throw load('./text.cjs').failure('login_expired');
	}
	let google = googleClient(login.origin, settings),
		{tokens} = await google.getToken({code, codeVerifier: login.verifier}),
		ticket = await google.verifyIdToken({idToken: tokens.id_token, audience: settings.client_id}),
		identity = ticket.getPayload();

	if (!identity || identity.nonce !== login.nonce || !identity.email_verified || identity.email?.toLowerCase() !== settings.admin_email.toLowerCase()) {
		throw load('./text.cjs').failure('login_denied', {}, 403);
	}
	return identity;
}

function setupFailed(runtime, res, error) {
	runtime.report('error', 'panel', 'setup:sign-in', {error});
	return res.redirect(runtime.store.config().google ? '/panel' : '/panel?setup_error=1');
}

async function complete({store, config, runtime}, req, res) {
	let logins = runtime.parts.auth,
		login = logins?.get(req.query.state);

	if (!login || login.binder !== hash(cookies(req)[COOKIE + '-login'] || '')) {
		let error = load('./text.cjs').failure('login_expired');
		if (!config.google) {
			return setupFailed(runtime, res, error);
		}
		throw error;
	}
	logins.delete(req.query.state);
	cookie(res, COOKIE + '-login', '', 0);
	try {
		let identity = await verifyLogin(config, login, req.query.code),
			secret = exports.random();

		store.transaction(() => {
			let current = store.config();
			if (login.setupCode) {
				if (current.google || !matchesCode(store, login.setupCode)) {
					throw load('./text.cjs').failure('setup_complete', {}, 409);
				}
				store.write('cloud', 'config', {
					...current, server: {...current.server, origin: login.origin}, google: login.settings
				});
				store.remove('cloud', 'setup');
			} else if (current.google?.admin_email.toLowerCase() !== identity.email.toLowerCase()) {
				throw load('./text.cjs').failure('login_denied', {}, 403);
			}
			store.deleteExpiredSessions();
			store.write('session', hash(secret), {
				sub: identity.sub, email: identity.email, name: identity.name, picture: identity.picture,
				expires: Date.now() + 86400000
			});
		});
		if (login.setupCode) {
			runtime.report('info', 'panel', 'setup:complete');
		}
		cookie(res, COOKIE, secret, 86400000);
		return res.redirect('/panel');
	} catch (error) {
		if (!login.setupCode) {
			throw error;
		}
		return setupFailed(runtime, res, error);
	}
}

exports.handle = async (context, req, res) => {
	let {store, config, runtime} = context;

	if (req.path === '/auth/google/setup' && req.method === 'POST' && !config.google) {
		let code = typeof req.body?.setup_code === 'string' ? req.body.setup_code.trim() : '';
		if (!matchesCode(store, code)) {
			throw load('./text.cjs').failure('setup_denied', {}, 403);
		}
		let settings = schemas.google.parse(req.body),
			origin = httpsOrigin(req.headers.origin);

		return res.json({authorization_url: begin(runtime, res, origin, settings, code)});
	}
	if (req.path === '/auth/google' && req.method === 'GET') {
		return res.redirect(config.google ? begin(runtime, res, config.server.origin, config.google) : '/panel');
	}
	if (req.path === '/auth/google/callback' && req.method === 'GET') {
		return complete(context, req, res);
	}
	if (req.path === '/auth/logout' && req.method === 'POST') {
		await store.remove('session', hash(cookies(req)[COOKIE] || ''));
		cookie(res, COOKIE, '', 0);
		return res.redirect('/');
	}
	throw load('./text.cjs').failure('operation_unknown', {operation: req.path}, 404);
};
