// Turnstile の canonical siteverify。ブラウザ -> この Worker -> siteverify の順で、
// ブラウザから直接 siteverify を呼ばない。失敗時はすべて fail-closed (403)。
//
// 検証は success だけでなく action と hostname も照合する。hostname の許可リストは
// デプロイメント固有で、本番値に localhost / 127.0.0.1 を含めない
// (テスト用ウィジェットのトークンを本番へ持ち込めないようにするため)。

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstileEnv {
	TURNSTILE_SECRET_KEY?: string;
	TURNSTILE_HOSTNAMES?: string;
}

export function expectedHostnames(env: TurnstileEnv): Set<string> {
	return new Set(
		(env.TURNSTILE_HOSTNAMES ?? '')
			.split(',')
			.map((hostname) => hostname.trim())
			.filter(Boolean),
	);
}

export async function verifyTurnstile(
	env: TurnstileEnv,
	token: string,
	remoteip: string | null,
	action: string,
): Promise<boolean> {
	const hostnames = expectedHostnames(env);
	if (!env.TURNSTILE_SECRET_KEY || hostnames.size === 0) {
		// 未配備(秘密鍵やホスト名リストなし)では誰も通さない。
		console.error(JSON.stringify({ level: 'error', msg: 'turnstile_not_configured' }));
		return false;
	}
	if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
		return false;
	}
	let result: { success?: boolean; action?: string; hostname?: string };
	try {
		const response = await fetch(SITEVERIFY_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			signal: AbortSignal.timeout(10_000),
			body: new URLSearchParams({
				secret: env.TURNSTILE_SECRET_KEY,
				response: token,
				...(remoteip ? { remoteip } : {}),
			}),
		});
		if (!response.ok) throw new Error(`siteverify ${response.status}`);
		result = await response.json();
	} catch (error) {
		console.error(JSON.stringify({ level: 'error', msg: 'turnstile_siteverify_failed', error: String(error) }));
		return false;
	}
	return result.success === true && result.action === action && hostnames.has(result.hostname ?? '');
}
