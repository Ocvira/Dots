const {spawn} = require('node:child_process'),
	{Worker} = require('node:worker_threads'),
	path = require('node:path'),
	ffmpeg = require('ffmpeg-static'),
	load = require('./load.cjs');

async function video(bytes, signal) {
	let child = spawn(ffmpeg, [
			'-v', 'error', '-c:v', 'libvpx-vp9', '-i', 'pipe:0', '-an',
			'-vf', 'scale=256:256:force_original_aspect_ratio=decrease,pad=256:256:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba',
			'-fps_mode', 'passthrough',
			'-f', 'rawvideo', 'pipe:1'
		], {signal, windowsHide: true}),
		chunks = [],
		stderr = '';

	try {
		await new Promise((resolve, reject) => {
			child.once('error', reject);
			child.stdin.on('error', reject);
			child.stdout.on('error', reject);
			child.stderr.on('error', reject);
			child.stdout.on('data', chunk => chunks.push(chunk));
			child.stderr.on('data', chunk => stderr += chunk.toString());
			child.once('close', code => {
				if (code !== 0) {
					reject(load('./text.cjs').failure('sticker_render_failed', {reason: stderr.trim() || String(code)}));
				} else {
					resolve();
				}
			});
			child.stdin.end(bytes);
		});
		return Buffer.concat(chunks);
	} finally {
		if (child.exitCode === null) {
			child.kill();
		}
	}
}

exports.render = async (bytes, format, signal) => {
	signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);

	if (format === 'static') {
		return {bytes, mimeType: 'image/webp'};
	}
	if (format === 'video') {
		bytes = await video(bytes, signal);
	}
	signal.throwIfAborted();
	let worker = new Worker(path.join(__dirname, 'sticker-worker.mjs'), {
			workerData: {
				bytes,
				video: format === 'video'
			}
		}),
		onAbort;

	try {
		/** @type {Promise<Uint8Array>} */
		let rendering = new Promise((resolve, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener('abort', onAbort, {once: true});
			worker.once('message', resolve);
			worker.once('error', reject);
			worker.once('exit', code => reject(load('./text.cjs').failure('sticker_render_exit', {code})));
		});
		let result = await rendering;

		return {bytes: Buffer.from(result), mimeType: 'image/png'};
	} finally {
		signal.removeEventListener('abort', onAbort);
		await worker.terminate();
	}
};
