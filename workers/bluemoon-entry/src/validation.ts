import { z } from 'zod';

// 旧システム(Firebase 時代の legacy entries.json)で実測された部門値。
export const VIDEO_TYPES = ['online', 'offline', 'short', 'mixed', 'crafted', 'live'] as const;

export const entrySchema = z.object({
	event_slug: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, 'event_slug は小文字英数字とハイフンのみ'),
	name: z.string().min(1).max(200),
	email: z.string().email().max(320),
	description: z.string().min(1).max(5000),
	video_type: z.enum(VIDEO_TYPES),
	// YouTube 等の外部URL。ファイル投稿のみの場合は省略できる。
	video_url: z.string().url().max(2048).optional(),
	publish_consent: z.boolean(),
	turnstile_token: z.string().min(1).max(2048),
});

export type EntryInput = z.infer<typeof entrySchema>;
