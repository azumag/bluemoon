# エントリー投稿バックエンド(workers/bluemoon-entry)

ログイン不要のエントリー投稿フォーム(`/entry/`)のバックエンド。
Workers + D1 + R2 + Turnstile で構成する。

## 構成

- `POST /api/entries` … エントリーのメタデータ(名前/メール/説明/動画種別/動画URL/公開同意)を
  Turnstile 検証のうえで D1 `entries` テーブルへ保存し、アップロード用 URL と一回限りのトークンを返す
- `PUT /api/entries/:id/file` … 動画ファイルを R2 バケットへストリーミング保存する。
  成功するとトークンは無効化され、再アップロードはできない
- `GET /api/health` … 死活監視

設計上の注意:

- ファイルは multipart ではなく raw body をそのまま R2 へストリーミングする。
  Workers のメモリ上限(128MB)を超えるサイズでも worker が抱え込まない構造にするため。
  上限は 100MB(`MAX_FILE_BYTES`)で、それ以上は YouTube 等の外部 URL へ誘導する
- Turnstile は fail-closed。siteverify の応答について `success`・`action=entry`・
  `hostname` の照合をすべて行い、ネットワーク失敗・5xx・不正 JSON もすべて拒否する
- アップロードトークンは `crypto.randomUUID()` で発行し、D1 の値と早期終了しない比較を行う

## 初回プロビジョニング(オーナー向け・1回だけ)

以下は課金・公開設定の変更を伴うため、リポジトリ側の PR では実行していない。
ダッシュボードまたは wrangler CLI で行う。

### 1. D1 データベースの作成

```sh
npx wrangler d1 create bluemoon-entry
```

出力された `database_id` を `workers/bluemoon-entry/wrangler.toml` の
`database_id = "00000000-0000-0000-0000-000000000000"` に上書きで入れる。

### 2. マイグレーション適用

```sh
npx wrangler d1 migrations apply bluemoon-entry --remote --config workers/bluemoon-entry/wrangler.toml
```

### 3. R2 バケットの作成

```sh
npx wrangler r2 bucket create bluemoon-entry-files
```

### 4. Turnstile ウィジェットの作成

1. ダッシュボードの Turnstile で widget を作成する
   - hostname: `www.bluemoon.works`(必要ならプレビュー用ホストも)
   - mode: managed
2. 発行された sitekey / secret key を控える
3. secret key を worker の secret へ登録:

```sh
npx wrangler secret put TURNSTILE_SECRET_KEY --config workers/bluemoon-entry/wrangler.toml
```

4. sitekey は公開値なので secret にしない。GitHub リポジトリの Variables に
   `PUBLIC_TURNSTILE_SITEKEY` として登録する(ビルド時にサイトへ埋め込む)。
   未設定のままだと「常に合格」のテスト用キーで描画されるため、本番では必ず設定する。

### 5. API のオリジンを決める

既定ではフォームは `https://entry.bluemoon.works` に向く。
いずれか一方を行う:

- worker にカスタムドメイン `entry.bluemoon.works` を割り当てる(ダッシュボードの
  worker 設定 → Domains & Routes。同一ゾーンなので追加料金なし)
- または GitHub リポジトリ Variables の `PUBLIC_ENTRY_API_BASE` に
  `https://bluemoon-entry.tsubasa-azumagakito.workers.dev` を設定する(PR プレビューの URL と同じアカウントのサブドメイン)

### 6. デプロイの有効化

`.github/workflows/entry-worker.yml` の deploy ジョブはリポジトリ変数
`ENTRY_WORKER_DEPLOY_ENABLED = true` がないとスキップされる。
1〜5 が終わったら変数を登録する。以降は main への push で自動デプロイされる。

初回だけ手動デプロイしてもよい:

```sh
npx wrangler deploy --config workers/bluemoon-entry/wrangler.toml
```

## ローカル開発・テスト

```sh
cd workers/bluemoon-entry
npm install
cp .dev.vars.example .dev.vars   # 初回のみ。合成のテスト値のみで秘密情報は入れない
npx vitest run   # miniflare 上で D1/R2/siteverify まで模倣した24件のテスト
npx tsc --noEmit
```

- テストでは outbound fetch を miniflare の `outboundService` で模倣 worker へ通し、
  siteverify の応答をトークン文字列(`pass` / `fail` / `error-500` 等)で決定的に制御する。
  本番コードにテスト用の経路はない
- `.dev.vars` は gitignore 済み。`.dev.vars.example` は合成のテスト値だけを持つ
  コピー元で、実際の secret は絶対にコミットしない

## 運用メモ

- D1 の `entries` を直接見る場合: `npx wrangler d1 execute bluemoon-entry --remote --command "SELECT id, event_slug, name, video_type, file_bytes, created_at FROM entries ORDER BY created_at DESC LIMIT 20"`
- R2 のファイル: `entries/<event_slug>/<entry_id>/<ファイル名>` に保存される。
  メタデータは D1 の `file_key` / `file_bytes` / `file_content_type` に入る
- 管理画面(#274)は Cloudflare Access で保護する設計が親 Issue にある。
  この worker には管理系エンドポイントをまだ置いていない
