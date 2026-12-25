import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import migrationSql from '../migrations/0001_create_entries.sql?raw';

// D1 のマイグレーションは miniflare が自動適用しないため SQL を直接流し込む。
// ストレージはテスト間で持ち越されるので、マイグレーション自体は冪等にしている。
beforeEach(async () => {
	const migration = migrationSql;
	const statements = migration
		.split(';')
		.map((statement) => statement.replace(/--[^\n]*/g, '').trim())
		.filter(Boolean);
	for (const statement of statements) {
		await env.DB.prepare(statement).run();
	}
	// ストレージはテスト間でリセットされず持ち越されるため、行だけは毎回空にする。
	await env.DB.prepare('DELETE FROM entries').run();
});

const VALID_ENTRY = {
	event_slug: 'vol8',
	name: 'テストバンド',
	email: 'entry@example.com',
	description: 'テスト用の説明文です。',
	video_type: 'online',
	video_url: 'https://youtu.be/example',
	publish_consent: true,
	turnstile_token: 'pass',
};

async function createEntry(body: unknown = VALID_ENTRY) {
	return SELF.fetch('https://worker.test/api/entries', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

describe('POST /api/entries', () => {
	it('valid な投稿を D1 へ保存し upload URL と token を返す', async () => {
		const response = await createEntry();
		expect(response.status).toBe(201);
		const body = await response.json<{ id: string; upload_url: string; upload_token: string }>();
		expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(body.upload_url).toBe(`/api/entries/${body.id}/file`);
		expect(body.upload_token).toMatch(/^[0-9a-f-]{36}$/);
		const row = await env.DB.prepare('SELECT * FROM entries WHERE id = ?').bind(body.id).first();
		expect(row).toMatchObject({
			event_slug: 'vol8',
			name: 'テストバンド',
			email: 'entry@example.com',
			video_type: 'online',
			video_url: 'https://youtu.be/example',
			publish_consent: 1,
			file_key: null,
		});
	});

	it('CORS ヘッダを許可オリジンで返す', async () => {
		const response = await createEntry();
		expect(response.headers.get('access-control-allow-origin')).toBe('https://www.bluemoon.works');
	});

	it('JSON でない body は 400', async () => {
		const response = await SELF.fetch('https://worker.test/api/entries', { method: 'POST', body: 'not json' });
		expect(response.status).toBe(400);
		expect((await response.json<{ error: string }>()).error).toBe('invalid_json');
	});

	it.each([
		['name 欠損', { ...VALID_ENTRY, name: undefined }],
		['email 不正', { ...VALID_ENTRY, email: 'not-an-email' }],
		['video_type 不正', { ...VALID_ENTRY, video_type: 'unknown-type' }],
		['event_slug 不正文字', { ...VALID_ENTRY, event_slug: 'Vol_8!' }],
		['video_url 非URL', { ...VALID_ENTRY, video_url: 'not a url' }],
	])('%s は 400', async (_label, body) => {
		const response = await createEntry(body);
		expect(response.status).toBe(400);
		expect((await response.json<{ error: string }>()).error).toBe('invalid_entry');
	});

	it('video_url なしでも登録できる(ファイルのみの投稿)', async () => {
		const { video_url: _omit, ...withoutUrl } = VALID_ENTRY;
		const response = await createEntry(withoutUrl);
		expect(response.status).toBe(201);
	});

	it('Turnstile 失敗は 403 で D1 に保存しない', async () => {
		const response = await createEntry({ ...VALID_ENTRY, turnstile_token: 'fail' });
		expect(response.status).toBe(403);
		const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries').first<{ n: number }>();
		expect(count?.n).toBe(0);
	});

	it('action 不一致は 403', async () => {
		const response = await createEntry({ ...VALID_ENTRY, turnstile_token: 'pass:action=login' });
		expect(response.status).toBe(403);
	});

	it('hostname 不一致は 403', async () => {
		const response = await createEntry({ ...VALID_ENTRY, turnstile_token: 'pass:host=localhost' });
		expect(response.status).toBe(403);
	});

	it('siteverify の 5xx は fail-closed で 403', async () => {
		const response = await createEntry({ ...VALID_ENTRY, turnstile_token: 'error-500' });
		expect(response.status).toBe(403);
	});

	it('siteverify の不正な JSON 応答も fail-closed で 403', async () => {
		const response = await createEntry({ ...VALID_ENTRY, turnstile_token: 'error-invalid-json' });
		expect(response.status).toBe(403);
	});
});

describe('PUT /api/entries/:id/file', () => {
	async function createEntryAndToken() {
		const response = await createEntry();
		return response.json<{ id: string; upload_url: string; upload_token: string }>();
	}

	function uploadFile(id: string, options: { token?: string; contentType?: string; fileName?: string; body?: BodyInit; contentLength?: string } = {}) {
		const payload = options.body ?? new Uint8Array(1024);
		const headers: Record<string, string> = {
			'content-type': options.contentType ?? 'video/mp4',
			'x-file-name': options.fileName ?? 'live.mp4',
			'x-upload-token': options.token ?? '',
		};
		if (options.contentLength !== undefined) headers['content-length'] = options.contentLength;
		return SELF.fetch(`https://worker.test/api/entries/${id}/file`, { method: 'PUT', headers, body: payload });
	}

	it('ファイルを R2 へ保存し D1 のメタデータを更新する', async () => {
		const { id, upload_token } = await createEntryAndToken();
		const response = await uploadFile(id, { token: upload_token, fileName: 'my video!.mp4' });
		expect(response.status).toBe(201);
		const body = await response.json<{ file_key: string }>();
		expect(body.file_key).toBe(`entries/vol8/${id}/my video!.mp4`);
		const object = await env.ENTRY_FILES.get(body.file_key);
		expect(object).not.toBeNull();
		expect(object?.size).toBe(1024);
		expect(object?.httpMetadata?.contentType).toBe('video/mp4');
		const row = await env.DB.prepare('SELECT file_key, file_bytes, upload_token FROM entries WHERE id = ?').bind(id).first();
		expect(row).toMatchObject({ file_key: body.file_key, file_bytes: 1024, upload_token: null });
	});

	it('利用後の token は無効化され再アップロードできない', async () => {
		const { id, upload_token } = await createEntryAndToken();
		expect((await uploadFile(id, { token: upload_token })).status).toBe(201);
		expect((await uploadFile(id, { token: upload_token })).status).toBe(403);
	});

	it('token 不正は 403 で R2 に保存しない', async () => {
		const { id } = await createEntryAndToken();
		const response = await uploadFile(id, { token: 'wrong-token' });
		expect(response.status).toBe(403);
		const keys = await env.ENTRY_FILES.list();
		expect(keys.objects.filter((object) => object.key.includes(id))).toHaveLength(0);
	});

	it('存在しない entry は 404', async () => {
		const response = await uploadFile('00000000-0000-0000-0000-000000000000', { token: 'x' });
		expect(response.status).toBe(404);
	});

	it('許可外の content-type は 415', async () => {
		const { id, upload_token } = await createEntryAndToken();
		const response = await uploadFile(id, { token: upload_token, contentType: 'application/x-msdownload' });
		expect(response.status).toBe(415);
	});

	it('上限超過の content-length は 413', async () => {
		const { id, upload_token } = await createEntryAndToken();
		const response = await uploadFile(id, { token: upload_token, contentLength: String(200 * 1024 * 1024) });
		expect(response.status).toBe(413);
	});

	it('ファイル名のパス要素を除去する', async () => {
		const { id, upload_token } = await createEntryAndToken();
		const response = await uploadFile(id, { token: upload_token, fileName: '../../etc/passwd' });
		expect(response.status).toBe(201);
		const body = await response.json<{ file_key: string }>();
		expect(body.file_key).toBe(`entries/vol8/${id}/passwd`);
	});
});

describe('その他のルート', () => {
	it('GET /api/health', async () => {
		const response = await SELF.fetch('https://worker.test/api/health');
		expect(response.status).toBe(200);
	});

	it('OPTIONS プリフライト', async () => {
		const response = await SELF.fetch('https://worker.test/api/entries', { method: 'OPTIONS' });
		expect(response.status).toBe(204);
		expect(response.headers.get('access-control-allow-methods')).toContain('POST');
	});

	it('未知のパスは 404', async () => {
		const response = await SELF.fetch('https://worker.test/unknown');
		expect(response.status).toBe(404);
	});
});
