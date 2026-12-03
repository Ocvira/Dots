import {join} from 'node:path';

const SAMPLE_RATE = 16000;

export async function createTranscriber(model, vadModel, threads) {
	let {default: sherpa} = await import('sherpa-onnx-node'),
		recognizer = new sherpa.OfflineRecognizer({
			featConfig: {sampleRate: SAMPLE_RATE, featureDim: 80},
			modelConfig: {
				transducer: {
					encoder: join(model, 'encoder.int8.onnx'),
					decoder: join(model, 'decoder.int8.onnx'),
					joiner: join(model, 'joiner.int8.onnx')
				},
				tokens: join(model, 'tokens.txt'), numThreads: threads, provider: 'cpu'
			},
			decodingMethod: 'greedy_search'
		}),
		vad = new sherpa.Vad({
			sileroVad: {
				model: vadModel,
				threshold: 0.5,
				windowSize: 512,
				minSpeechDuration: 0.1,
				minSilenceDuration: 0.5
			},
			sampleRate: SAMPLE_RATE, numThreads: 1
		}, 60);

	return (pcm, threshold_db) => {
		let audio = new Float32Array(pcm.length / 2),
			step = SAMPLE_RATE / 10,
			count = Math.ceil(audio.length / step),
			loud = new Uint8Array(count),
			threshold = 10 ** (threshold_db / 20);

		for (let index = 0; index < audio.length; index++) {
			audio[index] = pcm.readInt16LE(index * 2) / 32768;
		}
		for (let index = 0; index < count; index++) {
			let end = Math.min(audio.length, (index + 1) * step),
				sum = 0;

			for (let sample = index * step; sample < end; sample++) {
				sum += audio[sample] * audio[sample];
			}
			loud[index] = Number(Math.sqrt(sum / (end - index * step)) >= threshold);
		}
		for (let index = 0; index < count; index++) {
			if (!loud.subarray(Math.max(0, index - 2), Math.min(count, index + 2)).some(Boolean)) {
				audio.fill(0, index * step, Math.min(audio.length, (index + 1) * step));
			}
		}

		vad.reset();
		vad.acceptWaveform(audio);
		vad.flush();
		let text = '';
		if (!vad.isEmpty()) {
			let stream = recognizer.createStream();

			stream.acceptWaveform({samples: audio, sampleRate: SAMPLE_RATE});
			recognizer.decode(stream);
			text = recognizer.getResult(stream).text.trim();
		}
		return {text, time_resolution: 'input-interval'};
	};
}

if (process.send) {
	try {
		let transcribe = await createTranscriber(process.argv[2], process.argv[3], Number(process.argv[4]));

		process.on('message', ({pcm, threshold_db}) => {
			try {
				process.send(transcribe(pcm, threshold_db));
			} catch (error) {
				process.send({error});
			}
		});
		process.send({ready: true});
	} catch (error) {
		process.send({error}, () => process.disconnect());
		process.exitCode = 1;
	}
}
