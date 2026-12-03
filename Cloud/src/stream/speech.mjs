import {fork} from 'node:child_process';
import {failure} from '../text.cjs';

export class Speech {
	constructor(runtime, threads, report) {
		let started = performance.now(),
			initialize = Promise.withResolvers(),
			stderr = '';

		this.operation = {stage: 'loading_model', started_at: Date.now()};
		this.worker = fork(new URL('./speech-worker.mjs', import.meta.url), [runtime.model, runtime.vad, String(threads)], {
			serialization: 'advanced',
			stdio: ['ignore', 'ignore', 'pipe', 'ipc']
		});
		this.ready = initialize.promise;
		let timeout = setTimeout(() => {
			this.error = failure('speech_timeout');
			initialize.reject(this.error);
			this.worker.kill('SIGKILL');
		}, 90000);
		this.ready.then(() => clearTimeout(timeout), () => clearTimeout(timeout));
		this.worker.stderr?.on('data', chunk => stderr = (stderr + chunk).slice(-8192));
		this.done = new Promise(resolve => this.worker.once('close', () => {
			this.threads = undefined;
			resolve(undefined);
		}));

		this.worker.on('error', error => {
			report('error', 'speech_process', {error});
			this.error = error;
			this.operation = {stage: 'error', started_at: Date.now()};
			initialize.reject(error);
			this.waiting?.reject(error);
		});
		this.worker.on('exit', (code, signal) => {
			let expected = this.operation.stage === 'stopping';

			this.operation = {stage: expected ? 'stopped' : 'error', started_at: Date.now()};
			this.error ??= failure('speech_exit', {reason: signal || code});
			initialize.reject(this.error);
			report(expected ? 'info' : 'error', 'speech_exit', {
				code,
				signal, ...(expected ? {} : {error: this.error, stderr})
			});
			this.waiting?.reject(this.error);
		});
		this.worker.on('message', /** @param {{ready?: boolean, error?: Error, text?: string, time_resolution?: string}} value */value => {
			if (this.error) {
				return;
			}
			if (value.ready) {
				report('info', 'speech_ready', {threads, duration_ms: Math.round(performance.now() - started)});
				this.threads = threads;
				this.operation = {stage: this.waiting ? 'recognizing' : 'ready', started_at: Date.now()};
				initialize.resolve(undefined);
				return;
			}
			if (value.error) {
				this.error = value.error;
				this.operation = {stage: 'error', started_at: Date.now()};
				initialize.reject(this.error);
				this.waiting?.reject(this.error);
			} else {
				this.operation = {stage: 'ready', started_at: Date.now()};
				this.waiting?.resolve(value);
			}
		});
	}

	status() {
		return {
			stage: this.operation.stage,
			started_at: new Date(this.operation.started_at).toISOString(),
			elapsed_seconds: Math.floor((Date.now() - this.operation.started_at) / 1000),
			loaded_threads: this.threads ?? null,
			...(this.error && this.operation.stage === 'error' ? {error: this.error.message} : {})
		};
	}

	async transcribe(pcm, threshold_db) {
		if (this.error) {
			throw this.error;
		}
		let timer;
		if (this.operation.stage === 'ready') {
			this.operation = {stage: 'recognizing', started_at: Date.now()};
		}

		try {
			return await new Promise((resolve, reject) => {
				this.waiting = {resolve, reject};
				timer = setTimeout(() => {
					this.error = failure('speech_timeout');
					this.operation = {stage: 'error', started_at: Date.now()};
					reject(this.error);
					this.worker.kill('SIGKILL');
				}, 90000);
				this.worker.send({pcm, threshold_db}, error => {
					if (error) {
						reject(error);
					}
				});
			});
		} finally {
			clearTimeout(timer);
			this.waiting = undefined;
		}
	}

	async close() {
		this.error ??= failure('speech_stopped');
		this.waiting?.reject(this.error);

		if (this.worker.exitCode === null && this.worker.signalCode === null) {
			this.operation = {stage: 'stopping', started_at: Date.now()};
			this.worker.kill('SIGKILL');
		} else {
			this.operation = {stage: 'stopped', started_at: Date.now()};
		}
		await this.done;
	}
}
