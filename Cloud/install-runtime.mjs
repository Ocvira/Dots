import {constants, createReadStream, createWriteStream} from 'node:fs';
import {access, chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {dirname, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {text, failure} from './src/text.cjs';
import {createTranscriber} from './src/stream/speech-worker.mjs';
import manifest from './runtime/manifest.json' with {type: 'json'};

let runtime = join(import.meta.dirname, 'runtime'),
	previous = process.argv[2];

/** @type {Record<string, string>} */
let modelHashes = manifest.model.files;
let models = Object.entries(modelHashes).map(([name, sha256]) => ({
	path: join(manifest.model.path, name), url: new URL(name, manifest.model.source), sha256
}));

async function installed(directory, file) {
	let destination = join(directory, file.path);
	try {
		await access(destination);
		return await readFile(destination + '.sha256', 'utf8') === file.sha256;
	} catch (error) {
		if (error.code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

async function download(file, destination) {
	let response = await fetch(file.url);
	if (!response.ok) {
		await response.body?.cancel();
		throw failure('service_http', {service: file.url, status: response.status});
	}
	await pipeline(response.body, createWriteStream(destination));

	let hash = createHash('sha256');
	for await (let chunk of createReadStream(destination)) {
		hash.update(chunk);
	}
	if (hash.digest('hex') !== file.sha256) {
		throw failure('cloud_install_checksum', {file: file.path});
	}
}

async function extract(archive, member, output) {
	let child = spawn('unzip', ['-p', archive, member], {stdio: ['ignore', 'pipe', 'inherit']}),
		done = new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('close', (code, signal) => code === 0 ? resolve(undefined) :
				reject(failure('cloud_install_archive', {member, code: signal || code})));
		});

	try {
		await Promise.all([done, pipeline(child.stdout, createWriteStream(output))]);
	} catch (error) {
		child.kill();
		await Promise.allSettled([done]);
		throw error;
	}
}

let staging = await mkdtemp(join(runtime, '.download-'));
try {
	for (let file of [manifest.tunnel, ...models, manifest.vad]) {
		if (await installed(runtime, file)) {
			continue;
		}

		let destination = join(runtime, file.path),
			output = join(staging, 'output'),
			archive = join(staging, 'source.zip'),
			stamp = join(staging, 'sha256');

		await mkdir(dirname(destination), {recursive: true});
		if (previous && await installed(previous, file)) {
			await copyFile(join(previous, file.path), output, constants.COPYFILE_FICLONE);
		} else {
			console.log(text('cloud_install_download', {file: file.path}));
			if (file.member) {
				await download(file, archive);
				await extract(archive, file.member, output);
				await rm(archive);
			} else {
				await download(file, output);
			}
		}
		if (file === manifest.tunnel) {
			await chmod(output, 0o755);
		}
		await writeFile(stamp, file.sha256);
		await rename(output, destination);
		await rename(stamp, destination + '.sha256');
	}

	console.log(text('cloud_install_speech_check'));
	await createTranscriber(join(runtime, manifest.model.path), join(runtime, manifest.vad.path), 2);
} finally {
	await rm(staging, {recursive: true});
}
