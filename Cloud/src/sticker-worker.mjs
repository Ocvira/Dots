import * as Canvas from '@napi-rs/canvas';
import {DotLottie} from '@lottiefiles/dotlottie-web';
import {parentPort, workerData} from 'node:worker_threads';
import {gunzipSync} from 'node:zlib';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import load from './load.cjs';

const SIZE = 256,
	FRAMES = 6;

let frame = Canvas.createCanvas(SIZE, SIZE),
	context = frame.getContext('2d'),
	sheet = Canvas.createCanvas(SIZE * 3, SIZE * 2),
	output = sheet.getContext('2d'),
	animation,
	bytes = new Uint8Array(workerData.bytes),
	count;

if (workerData.video) {
	count = Math.floor(bytes.length / (SIZE * SIZE * 4));
	if (!count) {
		throw load('./text.cjs').failure('sticker_empty');
	}
} else {
	let require = createRequire(import.meta.url),
		wasm = readFileSync(path.join(path.dirname(require.resolve('@lottiefiles/dotlottie-web')), 'dotlottie-player.wasm'));

	DotLottie.setWasmUrl('data:application/wasm;base64,' + wasm.toString('base64'));
	animation = new DotLottie({
		canvas: frame,
		data: gunzipSync(bytes).toString('utf8'),
		autoplay: false,
		useFrameInterpolation: false
	});
	await new Promise((resolve, reject) => {
		animation.addEventListener('load', resolve);
		animation.addEventListener('loadError', event => reject(event.error));
	});
	count = animation.totalFrames;
}

try {
	for (let index = 0; index < FRAMES; index++) {
		let selected = Math.round(index * (count - 1) / (FRAMES - 1)),
			x = index % 3 * SIZE,
			y = Math.floor(index / 3) * SIZE;

		if (animation) {
			animation.setFrame(selected);
		} else {
			let start = selected * SIZE * SIZE * 4,
				pixels = new Uint8ClampedArray(bytes.slice(start, start + SIZE * SIZE * 4));

			context.putImageData(new Canvas.ImageData(pixels, SIZE, SIZE), 0, 0);
		}
		output.fillStyle = '#eef1f5';
		output.fillRect(x, y, SIZE, SIZE);
		output.drawImage(frame, x, y, SIZE, SIZE);
		output.strokeStyle = '#dce2ea';
		output.strokeRect(x + .5, y + .5, SIZE - 1, SIZE - 1);
	}
	parentPort.postMessage(await sheet.encode('png'));
} finally {
	animation?.destroy();
}
