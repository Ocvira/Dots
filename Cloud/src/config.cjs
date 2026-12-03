const {z} = require('zod'),
	{failure} = require('./text.cjs');

exports.schemas = {
	telegram: z.object({
		token: z.string(),
		enabled: z.boolean().optional(),
		chats: z.array(z.object({id: z.string(), name: z.string()})),
		personal_chat_id: z.string().optional(),
		system_chat_id: z.string().optional()
	}),
	slack: z.object({workspace_url: z.url(), channel_id: z.string(), xoxc_token: z.string(), xoxd_token: z.string()}),
	twitch: z.object({
		client_id: z.string(),
		client_secret: z.string(),
		playback_client_id: z.string().trim().optional()
	}),
	yandex: z.object({client_id: z.string(), client_secret: z.string()}),
	chatgpt: z.looseObject({
		tokens: z.looseObject({
			access_token: z.string().min(1), refresh_token: z.string().min(1), account_id: z.string().min(1)
		})
	}),
	google: z.object({client_id: z.string().min(1), client_secret: z.string().min(1), admin_email: z.email()}),
	server: z.object({origin: z.url().optional(), port: z.number().int().min(1).max(65535)}),
	tunnel: z.looseObject({
		binary: z.string().optional(),
		enabled: z.boolean().optional(),
		CONTROL_PLANE_TUNNEL_ID: z.string(),
		CONTROL_PLANE_API_KEY: z.string(),
		MCP_SERVER_URL: z.url(),
		HEALTH_LISTEN_ADDR: z.string()
	})
};

exports.prepare = (value, {allowUnconfigured = false} = {}) => {
	if (!value || typeof value !== 'object') {
		throw failure('settings_needed');
	}
	let {database, ...config} = value;
	for (let name of ['server', 'tunnel']) {
		exports.schemas[name].parse(config[name]);
	}
	if (!allowUnconfigured || config.google !== undefined) {
		if (!config.server.origin) {
			throw failure('setup_origin_required');
		}
		exports.schemas.google.parse(config.google);
	}
	let mcp = new URL(config.tunnel.MCP_SERVER_URL);
	if (mcp.protocol !== 'http:' || mcp.hostname !== '127.0.0.1' || !mcp.port || Number(mcp.port) === config.server.port) {
		throw failure('cloud_mcp_address');
	}
	if (config.tunnel.enabled !== false && (!config.tunnel.CONTROL_PLANE_TUNNEL_ID || !config.tunnel.CONTROL_PLANE_API_KEY)) {
		throw failure('settings_needed');
	}
	return config;
};
