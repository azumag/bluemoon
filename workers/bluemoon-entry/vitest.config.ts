import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// テスト用の siteverify 模倣 worker。本番コードは一切変更せず、miniflare の
// outboundService ですべての外向き fetch をここへ通し、トークン文字列で
// 応答を決定性に制御する:
//   pass*                -> success: true, action/hostname はトークンで上書き可
//   pass:action=login    -> action を login として返す
//   pass:host=localhost  -> hostname を localhost として返す
//   fail*                -> success: false
//   error-500            -> HTTP 500
//   error-invalid-json   -> 200 だが JSON でない body
const TURNSTILE_MOCK_SCRIPT = `
export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (!url.hostname.endsWith('challenges.cloudflare.com')) {
			return new Response('unexpected outbound host: ' + url.hostname, { status: 500 });
		}
		const body = await request.text();
		const token = new URLSearchParams(body).get('response') ?? '';
		if (token === 'error-500') return new Response('upstream error', { status: 500 });
		if (token === 'error-invalid-json') return new Response('not json', { status: 200 });
		if (!token.startsWith('pass')) {
			return Response.json({ success: false, 'error-codes': ['invalid-input-response'] });
		}
		let action = 'entry';
		let hostname = 'www.bluemoon.works';
		for (const part of token.split(':').slice(1)) {
			const [key, value] = part.split('=');
			if (key === 'action') action = value;
			if (key === 'host') hostname = value;
		}
		return Response.json({ success: true, action, hostname, challenge_ts: '2026-12-25T00:00:00Z', cdata: 'test' });
	},
};
`;

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.toml' },
			miniflare: {
				// 本番では secret だが、テストでは固定値を miniflare 側から注入する。
				vars: { TURNSTILE_SECRET_KEY: 'test-only-secret' },
				outboundService: 'turnstile-mock',
				workers: [
					{
						name: 'turnstile-mock',
						modules: true,
						compatibilityDate: '2026-12-01',
						script: TURNSTILE_MOCK_SCRIPT,
					},
				],
			},
		}),
	],
});
