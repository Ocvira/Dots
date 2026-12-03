import WebSocket from 'ws';
import {HttpsProxyAgent} from 'https-proxy-agent';

export function openSocket(address, options = {}) {
	let url = new URL(address),
		host = url.hostname.toLowerCase(),
		bypass = (process.env.no_proxy || process.env.NO_PROXY || '').split(/[\s,]+/).some(entry => {
			entry = entry.toLowerCase();
			return entry === '*' || (entry.startsWith('.') ? host.endsWith(entry) : host === entry);
		}),
		proxy = bypass ? '' : process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY,
		agent = proxy ? new HttpsProxyAgent(proxy) : undefined,
		socket = new WebSocket(url, {...options, agent});

	let alive = true,
		timer;

	socket.on('pong', () => {
		alive = true;
	});
	socket.once('open', () => {
		timer = setInterval(() => {
			if (!alive) {
				socket.terminate();
			} else {
				alive = false;
				socket.ping();
			}
		}, 30000);
	});
	socket.once('close', () => {
		clearInterval(timer);
		agent?.destroy();
	});

	return socket;
}
