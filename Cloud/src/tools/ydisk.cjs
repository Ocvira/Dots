const {z} = require('zod');

module.exports = context => {
	let path = z.string().min(1),
		file = z.object({
			download_url: z.url(),
			file_id: z.string().optional(),
			file_name: z.string().optional(),
			mime_type: z.string().optional()
		}),
		tool = (name, description, schema, run, annotations = {}, fileParams) => ({
			name, source: 'ydisk', description, schema: z.object(schema), run, annotations, fileParams
		});

	return [
		tool('ydisk_list', 'cloud_disk_list_tool', {
				path: z.string().default(''),
				offset: z.number().int().min(0).default(0),
				limit: z.number().int().min(1).max(100).default(100)
			},
			(args, signal) => context.disk.list(args, signal), {readOnlyHint: true}),
		tool('ydisk_fetch', 'cloud_disk_fetch_tool', {path, download_raw_file: z.boolean().default(false)},
			(args, signal) => context.disk.fetch(args, signal, 10 * 1024 * 1024 - 65536)),
		tool('ydisk_write', 'cloud_disk_write_tool', {path, text: z.string(), overwrite: z.boolean().default(false)},
			(args, signal) => context.disk.upload(args, signal), {destructiveHint: true}),
		tool('ydisk_upload', 'cloud_disk_upload_tool', {path, file, overwrite: z.boolean().default(false)},
			(args, signal) => context.disk.upload(args, signal), {destructiveHint: true}, ['file']),
		tool('ydisk_create_folder', 'cloud_disk_folder_tool', {path}, (args, signal) => context.disk.change('folder', args, signal)),
		tool('ydisk_move', 'cloud_disk_move_tool', {from: path, path, overwrite: z.boolean().default(false)},
			(args, signal) => context.disk.change('move', args, signal), {destructiveHint: true}),
		tool('ydisk_trash', 'cloud_disk_trash_tool', {path}, (args, signal) => context.disk.change('trash', args, signal), {destructiveHint: true})
	];
};
