import {EventEmitter, once} from 'node:events';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {openStream, connectChat, getEmote} from './twitch.mjs';
import {Speech} from './speech.mjs';
import {failure, text} from '../text.cjs';

/** @typedef {{id: number, kind: string, value: Object, at: number, end: number, data?: Buffer, bytes: number}} Entry */

const WINDOW_MS = 30000,
	BUFFER_LIMIT = 128 * 1024 * 1024,
	RESPONSE_LIMIT = 8 * 1024 * 1024,
	iso = at => new Date(at).toISOString();

export class Watch extends EventEmitter {
	constructor(runtime, channel, settings, report) {
		super();
		this.runtime = runtime;
		this.settings = settings;
		this.report = report;
		this.channel = channel.trim().replace(/^https?:\/\/(?:www\.)?twitch\.tv\//i, '').replace(/^#/, '').split(/[/?#]/)[0].toLowerCase();
		if (!/^[a-z0-9_]+$/.test(this.channel)) {
			throw failure('remote_channel');
		}
		this.session = randomUUID();
		this.controller = new AbortController();
		/** @type {Map<number, Entry>} */
		this.entries = new Map();
		this.parts = {};
		this.bytes = 0;
		this.replyBytes = 0;
		this.cursor = 0;
		this.sequence = 0;
		this.capturedTo = 0;
		this.audioFrom = 0;
	}

	async start(previous) {
		this.starting = (async () => {
			await previous?.close();
			this.controller.signal.throwIfAborted();
			this.started = performance.now();
			let speech = this.prepareSpeech();
			try {
				await speech.ready;
			} catch (error) {
				await speech.close();
				throw error;
			}
			this.controller.signal.throwIfAborted();
			connectChat(this.channel, value => this.record(value.kind, value), (...args) => this.part(...args), this.controller.signal);
			this.capturing = true;
			this.capture = this.captureStream().catch(error => {
				this.part('source', 'error', error);
			}).finally(() => {
				this.capturing = false;
				this.emit('change');
			});
			this.report('info', 'watch_start', {channel: this.channel, session: this.session});
		})();
		await this.starting;
		return this.status();
	}

	part(name, state, error = undefined, details = {}) {
		if (error instanceof Error) {
			this.report('error', name, {error, channel: this.channel, session: this.session, ...details});
			error = error.message;
		}
		if (state === 'connecting' && !error) {
			error = this.parts[name]?.error;
		}
		this.parts[name] = {state, started_at: iso(Date.now()), ...details, ...(error ? {error} : {})};
		this.emit('change');
	}

	record(kind, value, data) {
		let at = value.at ?? Date.now(),
			entry = {id: ++this.sequence, kind, value, at, end: value.end ?? at, data, bytes: 0};

		this.entries.set(entry.id, entry);
		if (kind === 'gap') {
			this.report('warning', 'stream_gap', {
				channel: this.channel,
				session: this.session,
				part: value.part || 'source',
				from: iso(at),
				to: iso(entry.end)
			});
		}
		this.measure(entry);
		this.emit('change');
		return entry;
	}

	measure(entry) {
		this.bytes -= entry.bytes;
		entry.bytes = 256 + Buffer.byteLength(JSON.stringify(entry.value)) + (entry.data?.length || 0);
		this.bytes += entry.bytes;
		this.trim();
	}

	remove(entry) {
		this.entries.delete(entry.id);
		this.bytes -= entry.bytes;
		if (entry === this.processing?.entry && entry.kind === 'audio') {
			entry.kind = 'gap';
			this.speech?.close().catch(error => this.part('speech', 'error', error));
		}
	}

	trim() {
		for (let entry of this.entries.values()) {
			if (this.bytes + this.replyBytes <= BUFFER_LIMIT) {
				break;
			}
			this.lost = {
				from: Math.min(this.lost?.from ?? entry.at, entry.at),
				to: Math.max(this.lost?.to ?? entry.end, entry.end)
			};
			this.remove(entry);
		}
	}

	status() {
		let parts = Object.fromEntries(Object.entries(this.parts).map(([name, value]) => [name, {
			...value, elapsed_seconds: Math.floor((Date.now() - Date.parse(value.started_at)) / 1000)
		}]));

		if (this.speech) {
			parts.speech = {...parts.speech, ...this.speech.status()};
		}
		if (this.processing) {
			let entry = this.processing.entry;

			parts.speech = {
				...parts.speech,
				from: iso(entry.at),
				to: iso(entry.end),
				threshold_db: entry.value.threshold_db
			};
		}
		return {
			running: Boolean(this.capturing) && !this.controller.signal.aborted,
			channel: this.channel,
			session: this.session,
			title: this.title,
			parts,
			settings: {...this.settings},
			loaded_threads: this.speech?.threads ?? null,
			last_frame: this.lastFrame ? iso(this.lastFrame) : null,
			buffer_bytes: this.bytes + this.replyBytes,
			buffer_limit_bytes: BUFFER_LIMIT,
			pending_audio: [...this.entries.values()].filter(entry => entry.kind === 'audio').length
		};
	}

	async captureStream() {
		let signal = this.controller.signal;

		while (!signal.aborted) {
			try {
				this.part('source', 'opening_stream');
				this.part('video', 'connecting');
				this.part('audio', 'connecting');
				let stream = await openStream(this.channel, this.runtime.twitch_client_id, signal);
				this.title = stream.title;
				await this.collect(stream.url, signal);
			} catch (error) {
				if (signal.aborted) {
					break;
				}
				this.part('source', 'error', error);
				this.part('video', 'error', error.message);
				this.part('audio', 'error', error.message);
				try {
					await delay(5000, undefined, {signal});
				} catch (waitingError) {
					if (!signal.aborted) {
						throw waitingError;
					}
				}
			}
		}
	}

	/** @returns {Promise<Buffer>} */
	decode(segment, kind, signal) {
		return new Promise((resolve, reject) => {
			let args = ['-hide_banner', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1', '-i', 'pipe:0'],
				output = [],
				stderr = '',
				error;

			if (kind === 'video') {
				args.push('-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease', '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', '-threads:v', '1', 'pipe:1');
			} else {
				args.push('-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1');
			}

			let child = spawn(this.runtime.ffmpeg, args, {
				signal,
				timeout: 20000,
				killSignal: 'SIGKILL',
				stdio: ['pipe', 'pipe', 'pipe']
			});
			child.stdout.on('data', value => output.push(value));
			child.stderr.on('data', value => stderr = (stderr + value).slice(-8192));
			for (let stream of [child.stdout, child.stderr]) {
				stream.on('error', value => {
					error = value;
					child.kill('SIGKILL');
				});
			}
			child.on('error', value => error = value);
			child.stdin.on('error', value => stderr ||= value.message);
			child.once('close', (code, stoppedBy) => {
				if (error || code !== 0) {
					reject(Object.assign(error || new Error(stderr || text('stream_decode_exit', {
						part: kind,
						reason: stoppedBy || code
					})), {exitCode: code, signal: stoppedBy, stderr}));
					return;
				}
				let data = Buffer.concat(output);

				if (data.length) {
					resolve(data);
				} else {
					reject(failure(kind === 'audio' ? 'stream_audio_missing' : 'stream_frame_missing'));
				}
			});
			child.stdin.end(segment);
		});
	}

	async collect(url, signal) {
		let sequence = -1,
			initUrl = '',
			init = Buffer.alloc(0),
			pcm = [],
			audioEnd = 0,
			frameAttemptAt = 0,
			lastSegment = Date.now();

		let flush = () => {
			if (pcm.length) {
				this.record('audio', {
					at: this.audioFrom,
					end: audioEnd,
					threshold_db: this.settings.threshold_db
				}, Buffer.concat(pcm));
				pcm = [];
				this.audioFrom = 0;
				this.drain();
			}
		};
		let get = async target => {
			let response = await fetch(target, {signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])});
			if (!response.ok) {
				throw failure('service_http', {service: 'Twitch media', status: response.status});
			}
			return response;
		};

		try {
			while (!signal.aborted) {
				this.part('source', 'reading_playlist');
				let lines = (await (await get(url)).text()).split('\n'),
					index = 0,
					at = 0,
					duration = 0,
					map = '',
					segments = [],
					exact = false;

				for (let raw of lines) {
					let line = raw.trim();
					if (line.startsWith('#EXT-X-MAP:')) {
						map = new URL(line.match(/URI="([^"]+)"/)[1], url).href;
					} else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
						index = Number(line.split(':')[1]);
					} else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
						at = Date.parse(line.slice(25));
						exact = true;
					} else if (line.startsWith('#EXTINF:')) {
						duration = parseFloat(line.slice(8)) * 1000;
					} else if (line && !line.startsWith('#') && duration) {
						segments.push({
							sequence: index++,
							at,
							end: at + duration,
							duration,
							url: new URL(line, url).href
						});
						at += duration;
						duration = 0;
					}
				}
				if (!segments.length) {
					throw failure('stream_playlist');
				}
				if (!exact) {
					let estimate = Date.now() - segments.reduce((sum, segment) => sum + segment.duration, 0);
					for (let segment of segments) {
						segment.at = estimate;
						segment.end = estimate + segment.duration;
						estimate = segment.end;
					}
				}
				if (map !== initUrl) {
					this.part('source', 'reading_header');
					init = map ? Buffer.from(await (await get(map)).arrayBuffer()) : Buffer.alloc(0);
					initUrl = map;
				}
				if (sequence === -1) {
					sequence = segments[Math.max(0, segments.length - 3)].sequence - 1;
				}

				for (let segment of segments.filter(value => value.sequence > sequence)) {
					signal.throwIfAborted();
					if (segment.end <= this.capturedTo) {
						sequence = segment.sequence;
						continue;
					}
					if (segment.sequence > sequence + 1) {
						flush();
						this.record('gap', {
							at: this.capturedTo || segment.at,
							end: segment.at,
							text: text('stream_gap')
						});
					}
					try {
						let interval = {from: iso(segment.at), to: iso(segment.end)};

						this.part('source', 'downloading_segment', undefined, interval);
						let bytes = Buffer.concat([init, Buffer.from(await (await get(segment.url)).arrayBuffer())]);
						signal.throwIfAborted();
						this.capturedTo = segment.end;
						this.part('source', 'online', undefined, interval);

						let extract = async kind => {
							this.part(kind, 'decoding', this.parts[kind]?.error, interval);
							try {
								let data = await this.decode(bytes, kind, signal);
								signal.throwIfAborted();

								if (kind === 'audio') {
									this.audioFrom ||= segment.at;
									audioEnd = segment.end;
									pcm.push(data);
									this.part('audio', 'online', undefined, interval);

									if (audioEnd - this.audioFrom >= 8000) {
										flush();
									}
								} else {
									if (!this.lastFrame) {
										this.report('info', 'first_frame', {
											channel: this.channel,
											session: this.session,
											duration_ms: Math.round(performance.now() - this.started)
										});
									}
									this.lastFrame = segment.at;
									this.record('frame', {
										at: segment.at,
										time_source: exact ? 'twitch' : 'estimated'
									}, data);
									this.part('video', 'online', undefined, interval);
								}
							} catch (error) {
								if (signal.aborted) {
									return;
								}
								if (kind === 'audio') {
									flush();
								}
								this.record('gap', {
									at: segment.at,
									end: segment.end,
									part: kind,
									error: error.message
								});
								this.part(kind, 'error', error, interval);
							}
						};
						let frameDue = segment.at - frameAttemptAt >= 6000;

						if (frameDue) {
							frameAttemptAt = segment.at;
						}
						await Promise.all((frameDue ? ['audio', 'video'] : ['audio']).map(extract));
						signal.throwIfAborted();
					} catch (error) {
						signal.throwIfAborted();
						flush();
						this.record('gap', {at: segment.at, end: segment.end, error: error.message});
						this.part('source', 'error', error);
						this.part('video', 'error', error.message);
						this.part('audio', 'error', error.message);
					}
					sequence = segment.sequence;
					lastSegment = Date.now();
				}
				if (lines.some(line => line.trim() === '#EXT-X-ENDLIST')) {
					throw failure('stream_ended');
				}
				if (Date.now() - lastSegment >= 20000) {
					throw failure('stream_stalled');
				}
				await delay(1000, undefined, {signal});
			}
		} finally {
			flush();
		}
	}

	prepareSpeech() {
		return this.speech ??= new Speech(this.runtime, this.settings.threads, (level, operation, details) => {
			this.report(level, operation, {channel: this.channel, session: this.session, ...details});
		});
	}

	drain() {
		if (this.controller.signal.aborted) {
			return;
		}
		let pending = [...this.entries.values()].filter(value => value.kind === 'audio'),
			backlog = pending.length > 1,
			entry = pending[0],
			speech;

		if (backlog !== Boolean(this.speechBacklog)) {
			this.speechBacklog = backlog;
			this.report(backlog ? 'warning' : 'info', backlog ? 'speech_backlog' : 'speech_caught_up', {
				channel: this.channel, session: this.session, pending_audio: pending.length,
				queued_ms: pending.slice(1).reduce((total, item) => total + item.end - item.at, 0)
			});
		}
		if (this.processing || !entry) {
			return;
		}
		this.processing = {
			entry,
			done: (async () => {
				if (this.speech && (this.speech.error || this.speech.threads !== this.settings.threads)) {
					await this.speech.close();
					this.speech = undefined;
				}
				if (this.controller.signal.aborted || entry.kind !== 'audio' || !this.entries.has(entry.id)) {
					return;
				}
				speech = this.prepareSpeech();
				this.part('speech', 'processing');
				await speech.ready;
				let result = await speech.transcribe(entry.data, entry.value.threshold_db);

				if (!this.controller.signal.aborted && entry.kind === 'audio' && this.entries.has(entry.id)) {
					entry.kind = 'speech';
					entry.value = {...entry.value, ...result};
					entry.data = undefined;
					this.measure(entry);
					this.part('speech', 'online');
				}
			})().catch(async error => {
				if (!this.controller.signal.aborted && entry.kind === 'audio' && this.entries.has(entry.id)) {
					entry.kind = 'gap';
					entry.value = {...entry.value, part: 'speech', error: error.message};
					entry.data = undefined;
					this.measure(entry);
					this.part('speech', 'error', error);
				}
				try {
					await speech?.close();
				} catch (closeError) {
					this.part('speech', 'error', closeError);
				}
				if (this.speech === speech) {
					this.speech = undefined;
				}
			}).finally(() => {
				this.processing = undefined;
				this.emit('change');
				this.drain();
			})
		};
	}

	async skipSpeech() {
		let work = this.processing,
			entry = work?.entry;

		if (!entry || entry.kind !== 'audio' || !this.entries.has(entry.id)) {
			return {skipped: false};
		}
		entry.kind = 'gap';
		entry.value = {...entry.value, part: 'speech', reason: text('stream_speech_skipped')};
		entry.data = undefined;
		this.measure(entry);
		this.part('speech', 'skipped', undefined, {from: iso(entry.at), to: iso(entry.end)});
		this.report('info', 'speech_skip', {from: iso(entry.at), to: iso(entry.end)});
		await this.speech?.close();
		await work.done;

		return {skipped: true, from: iso(entry.at), to: iso(entry.end)};
	}

	async next(latest, repeat, signal) {
		if (repeat) {
			if (!this.reply) {
				throw failure('remote_no_reply');
			}
			return this.reply;
		}

		let from,
			to,
			pending;

		while (true) {
			signal.throwIfAborted();
			/** @type {Entry[]} */
			let entries = [...this.entries.values()];
			let first = entries.reduce((value, entry) => Math.min(value, entry.at), this.audioFrom || Infinity),
				end = entries.reduce((value, entry) => Math.max(value, entry.end, entry.at + 1), this.capturedTo);

			from = Math.max(this.cursor, Number.isFinite(first) ? first : Date.now());
			if (latest) {
				from = Math.max(from, end - WINDOW_MS);
				for (let entry of entries.filter(value => value.end < from)) {
					this.remove(entry);
				}
				let work = this.processing;

				if (work && !this.entries.has(work.entry.id)) {
					await work.done;
					continue;
				}
			}
			to = Math.max(from, Math.min(end, from + WINDOW_MS));
			pending = [...this.entries.values()].filter(entry => entry.kind === 'audio');
			let active = this.processing?.entry,
				mediaReady = this.lastFrame && ['audio', 'video'].every(name => ['online', 'decoding'].includes(this.parts[name]?.state) && !this.parts[name].error);

			if (!latest && !this.controller.signal.aborted && mediaReady && active?.kind === 'audio' && this.entries.has(active.id) && active.at < to && active.end > from) {
				to = Math.max(from, Math.min(to, active.at));
				if (to === from && !entries.some(entry => entry.kind !== 'audio' && entry.at < from)) {
					await once(this, 'change', {signal});
					continue;
				}
			}
			break;
		}

		await this.loadEmotes(to, signal);
		signal.throwIfAborted();
		let used = 0;
		/** @type {Entry[]} */
		let selected = [];
		for (let entry of [...this.entries.values()].filter(value => value.kind !== 'audio' && value.at < to).sort((a, b) => a.at - b.at || a.id - b.id)) {
			let bytes = entry.data ? Math.ceil(entry.data.length / 3) * 4 + 512 : entry.bytes;
			if (selected.length && used + bytes > RESPONSE_LIMIT) {
				to = Math.max(from, Math.min(to, entry.at));
				break;
			}
			selected.push(entry);
			used += bytes;
		}
		if (!selected.length) {
			return {
				content: [{
					type: 'text',
					text: JSON.stringify({state: this.status(), message: text('context_empty')})
				}]
			};
		}

		let state = this.status(),
			value = entry => ({...entry.value, kind: entry.kind, at: iso(entry.at), end: iso(entry.end)});
		/** @type {Array<{type: 'text', text: string} | {type: 'image', mimeType: string, data: string}>} */
		let content = [{
			type: 'text', text: JSON.stringify({
				channel: this.channel, session: this.session, from: iso(from), to: iso(to),
				running: state.running, parts: state.parts,
				entries: selected.filter(entry => entry.kind !== 'frame' && entry.at >= from).map(value),
				late_entries: selected.filter(entry => entry.kind !== 'frame' && entry.at < from).map(value),
				pending_speech: [
					...pending.filter(entry => entry.at < to).map(entry => ({
						from: iso(entry.at), to: iso(entry.end),
						stage: entry === this.processing?.entry ? this.speech?.operation.stage || 'preparing_model' : 'waiting'
					})),
					...(this.audioFrom && this.audioFrom < to ? [{
						from: iso(this.audioFrom),
						to: iso(this.capturedTo),
						stage: 'collecting'
					}] : [])
				],
				lost_context: this.lost ? {
					from: iso(this.lost.from),
					to: iso(this.lost.to),
					reason: text('remote_buffer_full')
				} : null,
				time_resolution: 'input-interval'
			})
		}];

		for (let entry of selected.filter(entry => entry.kind === 'frame' || entry.kind === 'emote' && entry.data)) {
			content.push({
					type: 'text',
					text: JSON.stringify(value(entry))
				},
				{
					type: 'image',
					mimeType: entry.kind === 'emote' ? 'image/png' : 'image/jpeg',
					data: entry.data.toString('base64')
				});
		}
		this.reply = {content};
		this.replyBytes = Buffer.byteLength(JSON.stringify(this.reply));
		this.cursor = to;
		this.lost = undefined;
		for (let entry of selected) {
			this.remove(entry);
		}
		this.trim();
		return this.reply;
	}

	async loadEmotes(to, signal) {
		let entries = [...this.entries.values()].filter(entry => entry.at < to),
			images = new Map();

		for (let entry of entries) {
			for (let emote of entry.value.emotes || []) {
				if (!images.has(emote.id)) {
					images.set(emote.id, entry.at);
				}
			}
		}
		for (let entry of entries.filter(entry => entry.kind === 'emote')) {
			images.delete(entry.value.id);
		}
		if (!images.size) {
			return;
		}
		let requests = [...images],
			requestSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);

		for (let index = 0; index < requests.length; index += 4) {
			if (requestSignal.aborted) {
				signal.throwIfAborted();
				let error = requestSignal.reason;

				this.report('error', 'emotes', {
					error,
					channel: this.channel,
					session: this.session,
					ids: requests.slice(index).map(([id]) => id)
				});
				for (let [id, at] of requests.slice(index)) {
					this.record('emote', {id, at, error: error.message});
				}
				break;
			}
			await Promise.all(requests.slice(index, index + 4).map(async ([id, at]) => {
				try {
					let data = await getEmote(id, requestSignal);

					this.record('emote', {id, at}, data);
				} catch (error) {
					signal.throwIfAborted();
					this.report('error', 'emote', {error, id, channel: this.channel, session: this.session});
					this.record('emote', {id, at, error: error.message});
				}
			}));
		}
	}

	close() {
		this.controller.abort();
		this.emit('change');
		this.closing ??= (async () => {
			if (!this.capturing) {
				await this.speech?.close();
			}
			await this.starting?.catch(error => {
				if (error !== this.controller.signal.reason) {
					this.report('error', 'watch_start', {error});
				}
			});
			await this.capture;
			await this.speech?.close();
			await this.processing?.done;
			this.speech = undefined;
			for (let entry of this.entries.values()) {
				if (entry.kind === 'audio') {
					entry.kind = 'gap';
					entry.value = {...entry.value, text: text('speech_stopped')};
					entry.data = undefined;
					this.measure(entry);
				}
			}
			for (let name of ['source', 'video', 'audio', 'chat', 'speech']) {
				this.part(name, 'stopped');
			}
			this.report('info', 'watch_stop', {channel: this.channel, session: this.session});
		})();
		return this.closing;
	}
}
