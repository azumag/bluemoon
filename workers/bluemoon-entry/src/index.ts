// エントリー投稿 API worker。
// - POST /api/entries            エントリーのメタデータを D1 へ保存し、アップロード用 URL を返す
// - PUT  /api/entries/:id/file   動画ファイルを R2 へストリーミング保存する(一回限り)
// - GET  /api/health             死活監視
//
// メモリ 128MB 制約を超える大きな動画を multipart や arrayBuffer で抱え込まないよう、
// ファイルは multipart ではなく raw body のまま R2 へストリーミングする設計。
// 1GB 級の投稿は従来どおり YouTube 等の外部 URL へ誘導する(docs/entry-backend.md)。

import { entrySchema } from './validation';
import { verifyTurnstile } from './turnstile';

export interface Env {
	DB: D1Database;
	ENTRY_FILES: R2Bucket;
	ALLOWED_ORIGIN: string;
	TURNSTILE_SECRET_KEY?: string;
	TURNSTILE_HOSTNAMES?: string;
	MAX_FILE_BYTES?: string;
	ALLOWED_FILE_TYPES?: string;
}

const TURNSTILE_ACTION = 'entry';

function log(event: string, fields: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ level: 'info', msg: event, ...fields }));
}

function corsHeaders(env: Env): Record<string, string> {
	return {
		'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
		'Access-Control-Allow-Methods': 'POST, PUT, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, X-File-Name, X-Upload-Token',
		'Access-Control-Max-Age': '86400',
	};
}

function jsonResponse(env: Env, status: number, body: unknown): Response {
	return Response.json(body, { status, headers: corsHeaders(env) });
}

function maxFileBytes(env: Env): number {
	const parsed = Number.parseInt(env.MAX_FILE_BYTES ?? '', 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 104_857_600;
}

function allowedFileTypes(env: Env): Set<string> {
	return new Set(
		(env.ALLOWED_FILE_TYPES ?? 'video/mp4,video/quicktime,video/webm')
			.split(',')
			.map((type) => type.trim())
			.filter(Boolean),
	);
}

// ファイル名を R2 キーの安全な末尾要素へ落とす。パス区切りや制御文字を除去し、
// 利用者の任意入力でバケット内の他キーへ到達できないようにする。
function sanitizeFileName(raw: string): string {
	const base = raw.split(/[\\/]/).pop() ?? 'file';
	const cleaned = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
	return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned.slice(0, 200) : 'file';
}

// 能力トークンの比較は早期終了しない。長さの差だけは漏れるが、
// トークンは暗号学的乱数で長さも固定のため実害はない。
function tokenEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

async function handleCreateEntry(request: Request, env: Env): Promise<Response> {
	let payload: unknown;
	try {
		payload = await request.json();
	} catch {
		return jsonResponse(env, 400, { error: 'invalid_json' });
	}
	const parsed = entrySchema.safeParse(payload);
	if (!parsed.success) {
		return jsonResponse(env, 400, { error: 'invalid_entry', issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) });
	}
	const entry = parsed.data;
	const remoteip = request.headers.get('cf-connecting-ip');
	const human = await verifyTurnstile(env, entry.turnstile_token, remoteip, TURNSTILE_ACTION);
	if (!human) {
		log('entry_turnstile_rejected', { event_slug: entry.event_slug });
		return jsonResponse(env, 403, { error: 'turnstile_rejected' });
	}
	const id = crypto.randomUUID();
	const uploadToken = crypto.randomUUID();
	try {
		await env.DB.prepare(
			`INSERT INTO entries (id, event_slug, name, email, description, video_type, video_url, publish_consent, upload_token)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				id,
				entry.event_slug,
				entry.name,
				entry.email,
				entry.description,
				entry.video_type,
				entry.video_url ?? null,
				entry.publish_consent ? 1 : 0,
				uploadToken,
			)
			.run();
	} catch (error) {
		console.error(JSON.stringify({ level: 'error', msg: 'entry_insert_failed', error: String(error) }));
		return jsonResponse(env, 500, { error: 'internal' });
	}
	log('entry_created', { id, event_slug: entry.event_slug, video_type: entry.video_type, has_url: Boolean(entry.video_url) });
	// upload_token はこのレスポンスで一度だけ返し、D1 の値との照合でのみ使う。
	return jsonResponse(env, 201, { id, upload_url: `/api/entries/${id}/file`, upload_token: uploadToken });
}

async function handleFileUpload(request: Request, env: Env, id: string): Promise<Response> {
	const row = await env.DB.prepare('SELECT id, event_slug, upload_token, file_key FROM entries WHERE id = ?').bind(id).first<{
		id: string;
		event_slug: string;
		upload_token: string | null;
		file_key: string | null;
	}>();
	if (!row) {
		return jsonResponse(env, 404, { error: 'entry_not_found' });
	}
	const token = request.headers.get('x-upload-token') ?? '';
	if (!row.upload_token || !tokenEqual(token, row.upload_token)) {
		return jsonResponse(env, 403, { error: 'upload_token_invalid' });
	}
	const contentType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	if (!allowedFileTypes(env).has(contentType)) {
		return jsonResponse(env, 415, { error: 'file_type_not_allowed' });
	}
	// chunked 送信を偽装した無制限アップロードを防ぐため content-length を必須とする。
	// ブラウザの File/Blob アップロードは常に content-length を伴う。
	const lengthHeader = request.headers.get('content-length');
	const declaredLength = lengthHeader ? Number.parseInt(lengthHeader, 10) : Number.NaN;
	if (!Number.isFinite(declaredLength) || declaredLength <= 0) {
		return jsonResponse(env, 411, { error: 'content_length_required' });
	}
	if (declaredLength > maxFileBytes(env)) {
		return jsonResponse(env, 413, { error: 'file_too_large', max_bytes: maxFileBytes(env) });
	}
	if (!request.body) {
		return jsonResponse(env, 400, { error: 'empty_body' });
	}
	const fileName = sanitizeFileName(request.headers.get('x-file-name') ?? 'video');
	const key = `entries/${row.event_slug}/${id}/${fileName}`;
	try {
		// ボディはメモリへ抱えずそのまま R2 へストリーミングする。
		await env.ENTRY_FILES.put(key, request.body, {
			httpMetadata: { contentType },
		});
		await env.DB.prepare('UPDATE entries SET file_key = ?, file_name = ?, file_bytes = ?, file_content_type = ?, upload_token = NULL, updated_at = ? WHERE id = ?')
			.bind(key, fileName, declaredLength, contentType, new Date().toISOString(), id)
			.run();
	} catch (error) {
		console.error(JSON.stringify({ level: 'error', msg: 'file_upload_failed', error: String(error), id }));
		return jsonResponse(env, 500, { error: 'internal' });
	}
	log('entry_file_uploaded', { id, bytes: declaredLength, content_type: contentType });
	return jsonResponse(env, 201, { file_key: key, bytes: declaredLength });
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: corsHeaders(env) });
		}
		if (url.pathname === '/api/health' && request.method === 'GET') {
			return jsonResponse(env, 200, { ok: true });
		}
		if (url.pathname === '/api/entries' && request.method === 'POST') {
			return handleCreateEntry(request, env);
		}
		const fileMatch = url.pathname.match(/^\/api\/entries\/([0-9a-f-]{36})\/file$/);
		if (fileMatch && request.method === 'PUT') {
			return handleFileUpload(request, env, fileMatch[1]);
		}
		return jsonResponse(env, 404, { error: 'not_found' });
	},
} satisfies ExportedHandler<Env>;
