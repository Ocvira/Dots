import {openSocket} from './socket.mjs';
import {failure} from '../text.cjs';

export async function openStream(channel, clientId, signal) {
	let requestSignal = () => AbortSignal.any([signal, AbortSignal.timeout(20000)]);
	let response = await fetch('https://gql.twitch.tv/gql', {
		method: 'POST', headers: {'Client-ID': clientId, 'Content-Type': 'application/json'},
		body: JSON.stringify({
			query: 'query ViewerStream($login:String!){user(login:$login){stream{title}} streamPlaybackAccessToken(channelName:$login,params:{platform:"web",playerBackend:"mediaplayer",playerType:"site"}){value signature}}',
			variables: {login: channel}
		}),
		signal: requestSignal()
	});
	let body = await response.json();
	if (!response.ok || body.errors) {
		throw new Error('Twitch: ' + (body.errors?.[0]?.message || response.status));
	}
	/**
	 * @type {{user: {stream: {title: string} | null} | null,
	 * streamPlaybackAccessToken: {value: string, signature: string}}}
	 */
	let data = body.data;

	if (!data.user) {
		throw failure('stream_channel', {channel});
	}
	let token = data.streamPlaybackAccessToken,
		master = new URL('https://usher.ttvnw.net/api/channel/hls/' + channel + '.m3u8');
	master.search = new URLSearchParams({
		sig: token.signature,
		token: token.value,
		allow_source: 'true',
		player: 'twitchweb',
		p: String(Math.random()).slice(2, 8)
	}).toString();
	response = await fetch(master, {signal: requestSignal()});
	if (!response.ok) {
		throw failure('service_http', {service: 'Twitch HLS', status: response.status});
	}
	let lines = (await response.text()).split('\n'),
		variants = [];

	for (let index = 0; index < lines.length; index++) {
		if (lines[index].startsWith('#EXT-X-STREAM-INF')) {
			let height = Number(lines[index].match(/RESOLUTION=\d+x(\d+)/)?.[1] || 0);
			if (height) {
				variants.push({height, url: new URL(lines[index + 1].trim(), master).href});
			}
		}
	}
	variants.sort((a, b) => Math.abs(a.height - 720) - Math.abs(b.height - 720));

	if (!variants.length) {
		throw failure('stream_empty');
	}

	return {url: variants[0].url, title: data.user.stream?.title || ''};
}

const unescape = value => value.replace(/\\([s:nr\\])/g, (_, char) => ({
	s: ' ',
	':': ';',
	n: '\n',
	r: '\r',
	'\\': '\\'
})[char]);

export function parseChat(line) {
	let match = line.match(/^(?:@([^ ]+) )?(?::([^ ]+) )?(\w+)(?: ([^:]*))?(?::(.*))?$/);

	if (!match) {
		return;
	}
	let tags = Object.fromEntries((match[1] || '').split(';').filter(Boolean).map(tag => {
		let index = tag.indexOf('=');
		return [tag.slice(0, index), unescape(tag.slice(index + 1))];
	}));
	let base = {
		at: Number(tags['tmi-sent-ts']) || Date.now(),
		author: tags['display-name'] || match[2]?.split('!')[0],
		id: tags.id,
		text: match[5] || ''
	};

	if (match[3] === 'PRIVMSG') {
		return {
			...base,
			kind: 'chat',
			emotes: (tags.emotes || '').split('/').filter(Boolean).map(value => {
				let [id, ranges] = value.split(':');

				return {id, ranges: ranges.split(',').map(range => range.split('-').map(Number))};
			}),
			reply: {
				id: tags['reply-parent-msg-id'],
				author: tags['reply-parent-display-name'],
				text: tags['reply-parent-msg-body']
			},
			badges: tags.badges,
			reward_id: tags['custom-reward-id']
		};
	}
	if (match[3] === 'USERNOTICE') {
		return {
			...base,
			kind: 'event',
			text: [tags['system-msg'], base.text].filter(Boolean).join(' · '),
			event: tags['msg-id']
		};
	}
	if (match[3] === 'CLEARMSG') {
		return {...base, kind: 'delete', id: tags['target-msg-id']};
	}
	if (['CLEARCHAT', 'NOTICE', 'ROOMSTATE'].includes(match[3])) {
		return {...base, kind: 'event', event: match[3], tags};
	}
}

export async function getEmote(id, signal) {
	let response = await fetch('https://static-cdn.jtvnw.net/emoticons/v2/' + encodeURIComponent(id) + '/static/light/3.0', {signal});

	if (!response.ok) {
		await response.body?.cancel();
		throw failure('service_http', {service: 'Twitch emote ' + id, status: response.status});
	}
	if (response.headers.get('content-type')?.split(';')[0] !== 'image/png') {
		await response.body?.cancel();
		throw failure('stream_emote_format', {id});
	}
	let chunks = [],
		size = 0;

	for await (let chunk of response.body) {
		size += chunk.byteLength;
		if (size > 256 * 1024) {
			throw failure('stream_emote_size', {id});
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export function connectChat(channel, emit, status, signal) {
	let socket,
		timer;

	function connect() {
		if (signal.aborted) {
			return;
		}
		status('chat', 'connecting');
		try {
			socket = openSocket('wss://irc-ws.chat.twitch.tv:443', {handshakeTimeout: 15000});
		} catch (error) {
			status('chat', 'error', error);
			timer = setTimeout(connect, 5000);
			return;
		}
		socket.on('open', () => {
			for (let line of ['CAP REQ :twitch.tv/tags twitch.tv/commands', 'PASS SCHMOOPIIE', 'NICK justinfan' + Math.floor(Math.random() * 100000), 'JOIN #' + channel]) {
				socket.send(line + '\r\n');
			}
		});
		socket.on('message', raw => {
			if (signal.aborted) {
				return;
			}
			for (let line of raw.toString().split('\r\n').filter(Boolean)) {
				if (line.startsWith('PING')) {
					socket.send(line.replace('PING', 'PONG') + '\r\n');
				} else if (/^(?::\S+ )?RECONNECT(?: |$)/.test(line)) {
					socket.close();
				}
				if (line.includes(' 366 ')) {
					status('chat', 'online');
				}
				let event = parseChat(line);
				if (event) {
					emit(event);
				}
			}
		});
		socket.on('error', error => {
			if (!signal.aborted) {
				status('chat', 'error', error);
			}
		});
		socket.on('close', () => {
			if (!signal.aborted) {
				status('chat', 'connecting');
				timer = setTimeout(connect, 5000);
			}
		});
	}

	signal.addEventListener('abort', () => {
		clearTimeout(timer);
		socket?.terminate();
	}, {once: true});
	connect();
}
