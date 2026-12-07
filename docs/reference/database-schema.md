# Firestore データベース構造

> **この doc の約束（SPR-205）**: ここはコレクションの**台帳**——「在処・用途・ドキュメント ID・アクセス制御・運用」を記す。
> **フィールド shape / 型定義は転記しない**（正本は `packages/shared-types` のコード、または書き込み元の Cloud Function / Cloud Run ジョブ）。
> **複合インデックスの正本は `terraform/firestore_indexes*.tf` + live（`gcloud … list`）**。
> **Firestore セキュリティルールは管理していない**（web・functions とも Admin SDK のみでクライアント SDK を使わないため。下記「権限境界」）。
> 型・インデックスの実体はリンク先を直接読むこと。

## コレクション一覧

型 shape はリンク先が正本。ここはコレクションの台帳。

| コレクション | 用途 | ドキュメント ID | 型の正本 | 書き込み |
|---|---|---|---|---|
| `videos` | YouTube 動画メタデータ | 動画 ID（例 `dQw4w9WgXcQ`） | [video.ts](../../packages/shared-types/src/types/firestore/video.ts) `FirestoreServerVideoData` | Cloud Functions |
| `works` | DLsite 作品 | 商品 ID（例 `RJ236867`） | [work-document-schema.ts](../../packages/shared-types/src/entities/work/work-document-schema.ts) `WorkDocument` | Cloud Run Jobs |
| `audioButtons` | 音声ボタン（動画区間参照） | 自動生成 ID | [audio-button.ts](../../packages/shared-types/src/types/audio-button.ts) `AudioButtonDocument` | Server Actions |
| `users` | ユーザープロファイル | Discord ユーザー ID | [user.ts](../../packages/shared-types/src/entities/user.ts) `FirestoreUserData` | Server Actions / 認証 |
| `evaluations` | 作品評価（top10 / star / ng は排他） | `{userId}_{workId}` | [work-evaluation.ts](../../packages/shared-types/src/entities/work-evaluation.ts) `FirestoreWorkEvaluation` | Server Actions |
| `circles` | DLsite サークル | サークル ID（例 `RG23954`） | [circle.ts](../../packages/shared-types/src/types/firestore/circle.ts) `CircleDocument` | Cloud Run Jobs |
| `creators` | DLsite クリエイター（`workCount`/`types` は非正規化統計） | クリエイター ID（Individual Info API の `creater.id`） | [creator.ts](../../packages/shared-types/src/types/firestore/creator.ts) `CreatorDocument` | Cloud Run Jobs |
| `contacts` | お問い合わせ（通知の正は Resend メール = [email.ts](../../apps/web/src/lib/email.ts)。Firestore は送信記録のアーカイブで読み手なし） | 自動生成 ID | [contact.ts](../../packages/shared-types/src/entities/contact.ts) `FirestoreContactData` | Server Actions |
| `ba_user` / `ba_session` / `ba_account` | better-auth の認証データ（認証の正本） | better-auth 採番 | 書き込み元 [firestore-adapter.ts](../../apps/web/src/lib/better-auth/firestore-adapter.ts)（better-auth 標準モデル・prefix `ba_`） | better-auth |
| `playCountDedup` | 再生数の重複計上抑止（同じ IP × ボタンは窓 `PLAY_COUNT_DEDUP_WINDOW_MS` の間 1 回。`expiresAt` で TTL 削除） | HMAC(IP, ボタン ID)（生の IP は保存しない） | 書き込み元 [play-count-dedup.ts](../../apps/web/src/lib/play-count-dedup.ts) | Server Actions（匿名可） |
| `youtubeMetadata` | YouTube 取得処理のメタデータ | `fetch_metadata` | 書き込み元 [fetch-metadata.ts](../../apps/functions/src/endpoints/youtube/fetch-metadata.ts)（`FetchMetadata`） | Cloud Functions |
| `dlsiteMetadata` | DLsite 収集・整合性チェックのメタデータ | `unified_data_collection_metadata` / `dataIntegrityCheck` | 書き込み元 Cloud Run ジョブ（[dlsite](../../apps/functions/src/jobs/dlsite/collection-metadata.ts) / [integrity](../../apps/functions/src/jobs/data-integrity/run-integrity-check.ts)） | Cloud Run Jobs |
| `dlsite_failed_works` | Individual Info API で取得に失敗した作品の追跡（失敗回数・理由） | 作品 ID | 書き込み元 [failure-tracker.ts](../../apps/functions/src/services/dlsite/failure-tracker.ts) | Cloud Run Jobs |

> **クリエイター ⇔ 作品の関連はルートコレクションではない**: 旧記載の `creatorWorkMappings` は存在せず、実体は `creators/{creatorId}/works` サブコレクション（下表）。
> **認証の正本は `ba_*`**: `users` はアプリプロファイル（Discord ID キー）。`ba_user` はログイン時に better-auth が作成するため `users` と件数は一致しない。

### サブコレクション

| パス | 用途 | ドキュメント ID | 型の正本 |
|---|---|---|---|
| `creators/{creatorId}/works` | クリエイター ⇔ 作品の非正規化関連（旧称 `creatorWorkMappings`） | 作品 ID（例 `RJ236867`） | [creator.ts](../../packages/shared-types/src/types/firestore/creator.ts) `CreatorWorkRelation` |
| `users/{userId}/favorites` | 音声ボタンのお気に入り | 音声ボタン ID | [favorite.ts](../../packages/shared-types/src/entities/favorite.ts) `FirestoreFavoriteData` |
| `users/{userId}/likes` / `…/dislikes` | 音声ボタンの高評価 / 低評価 | 音声ボタン ID | 書き込み元 [reaction-toggle.ts](../../apps/web/src/actions/reaction-toggle.ts)（`audioButtonId` + `createdAt` 最小スキーマ） |
| `users/{userId}/buttonDrafts` | 音声ボタンの下書き（配信中マーク。SPR-146） | 自動生成 ID | [audio-button-draft.ts](../../packages/shared-types/src/types/audio-button-draft.ts) `AudioButtonDraftDocument`（書き込み元 [button-drafts.ts](../../apps/web/src/actions/button-drafts.ts)） |
| `users/{userId}/top10` | 10 選ランキング | `ranking` | [work-evaluation.ts](../../packages/shared-types/src/entities/work-evaluation.ts) `UserTop10List` |
| `works/{workId}/priceHistory` | 価格履歴（全履歴・多通貨） | `YYYY-MM-DD` | [price-history.ts](../../packages/shared-types/src/utilities/price-history.ts) `PriceHistoryDocument` |
| `dlsiteMetadata/dataIntegrityCheck/history` | 整合性チェック実行履歴（最大 10 件） | 実行日時 ISO | 書き込み元 [Cloud Run ジョブ](../../apps/functions/src/jobs/data-integrity/run-integrity-check.ts) |

> **削除済み**: `dlsite_timeseries_raw` / `dlsite_timeseries_daily`（統合アーキテクチャへ移行。価格履歴の後継は
> `works/{workId}/priceHistory`）。`favorites` は最小スキーマ（`audioButtonId` + `addedAt`）で、表示時に `audioButtons` を都度 join する。
>
> **廃止（SPR-420）**: `videos/{videoId}/transcriptChunks`（作成画面の発話文字起こしのキャッシュ）。読み書きするコードは削除済み。
> 既存データはデプロイ後に `gcloud firestore bulk-delete` で消す（実行したかどうかと件数の記録は SPR-420 が正本）。

## アクセス制御・運用上の制約

コードと Terraform に散る「振る舞い」の索引。**実効値はリンク先が正本**。

**権限境界**（Firestore へのアクセスは web・functions とも **Admin SDK のみ**＝セキュリティルールを経由しない。
境界の正本はサーバー側コード: 書き込みの認可は `getCurrentUser()` の null チェック（CLAUDE.md §2）、読み取りの公開範囲は各クエリ）
- 公開読み取り: `videos` / `works` / 公開 `audioButtons` / `circles`
- Cloud Functions（`videos`）と Cloud Run Jobs（それ以外）のみ書き込み（自動収集）: `videos` / `works` / `circles` / `creators`（+ `creators/{id}/works`） / `priceHistory` / `dlsite_failed_works`
- Server Actions のみ書き込み（認証済み）: `audioButtons` / `evaluations` / `favorites` / `top10` / `likes` / `dislikes` / `buttonDrafts` / `contacts`
- Server Actions から匿名で書き込み: `audioButtons.stats.playCount` / `playCountDedup`（認可ではなく IP 単位の抑止のみ＝ `incrementPlayCount`）
- better-auth（サーバーのみ）: `ba_user` / `ba_session` / `ba_account`
- 本人のみ読み取り: `users` サブコレクション（`favorites` / `top10`）・`evaluations`

**主な product 制約**（実装が正本）
- `audioButtons`: 参照は最大 5 分 / タイトル 1–100 字 / 説明最大 500 字 / タグ最大 10・各 30 字 / 作成の日次上限は基本値 + すずみなふぁみりー所属ボーナス（実効値は [rate-limit-utils.ts](../../apps/web/src/lib/rate-limit-utils.ts) の `calculateDailyLimit`）
- `evaluations`: 1 作品 1 ユーザー 1 評価・評価タイプ排他・10 選は最大 10
- `favorites`: ドキュメント ID = 音声ボタン ID により重複登録を構造的に防止
- `top10`: 1 ユーザー 1 リスト・最大 10・順位重複不可

## データ収集スケジュール（cron → Function / ジョブ → 書き込み先）

cron の正本は Terraform の Cloud Scheduler（[`scheduler.tf`](../../terraform/scheduler.tf) /
[`function_dlsite_individual_info_api.tf`](../../terraform/function_dlsite_individual_info_api.tf) /
[`function_data_integrity_check.tf`](../../terraform/function_data_integrity_check.tf)）。
後ろの 2 つは、名前は function だが、中身はジョブを起動するスケジューラ。

- `30 * * * *` → [`fetchYouTubeVideos`](../../apps/functions/src/endpoints/youtube/fetch-youtube-videos.ts) → `videos` / `youtubeMetadata`
- `3 */3 * * *`（3 時間おき・0:03 から）→ Cloud Run ジョブ `fetch-dlsite-unified-data`（[`jobs/run-job.ts`](../../apps/functions/src/jobs/run-job.ts) → [`runUnifiedDataCollection`](../../apps/functions/src/jobs/dlsite/run-unified-data-collection.ts)）→ `works` / `circles` / `creators`（+ `creators/{id}/works`） / `works/{workId}/priceHistory` / `dlsiteMetadata`
- `0 5 * * 0`（日曜 5:00 JST）→ Cloud Run ジョブ `check-data-integrity`（[`jobs/run-job.ts`](../../apps/functions/src/jobs/run-job.ts) → [`runIntegrityCheck`](../../apps/functions/src/jobs/data-integrity/run-integrity-check.ts)。整合性 cron＝`checkDataIntegrity`）→ `dlsiteMetadata/dataIntegrityCheck`（+ `history`）
  - Circle workIds / 孤立 Creator マッピング / Work-Circle 整合を**事後修復**。
    非正規化を増やすとこの cron の負債が増える（CLAUDE.md 軸1）。
- 書き込みは Firestore の 500 件バッチ制限に従いチャンク分割する。

## 複合インデックス

> **インデックスの正本は Terraform + live。この doc は一覧表を持たない**
> （かつてここに置いた表は live と恒常的に乖離したため SPR-205 で撤去）。

- 定義の正本: [firestore_indexes.tf](../../terraform/firestore_indexes.tf)
  （+ [firestore_indexes_audiobuttons_update.tf](../../terraform/firestore_indexes_audiobuttons_update.tf)）
- 稼働実体（live）の確認:
  ```bash
  gcloud firestore indexes composite list \
    --format="table(name.segment(-3):label=COLLECTION,fields[].fieldPath,state)"
  ```
- **新しい `where` + `orderBy` を足すとき**: Emulator は複合インデックスを強制しないため、ローカルで通っても本番で
  `FAILED_PRECONDITION` になりうる。ADC 直結か本番で確認し、必要なら上記 Terraform に追加する
  （CLAUDE.md「ADC 直結に切り替える 3 条件」）。
- `works` 一覧も複合インデックスを使う: カテゴリ絞り込み + ソートは Firestore クエリ（offset はエミュレーション）で、
  `category` + 各ソートキーの複合インデックスが Terraform にある（[works/actions.ts](../../apps/web/src/app/works/actions.ts)）。
  in-memory フィルタになるのは、匿名・年齢未確認（`showR18 === false`＝既定の経路）か、検索・ジャンル・声優・言語を指定したとき。

## 型定義の場所

- ドメインの正本マップ: [domain-model.md](domain-model.md)（各概念の PlainObject / Firestore・Zod の在処）
- 共有型: [packages/shared-types/src/](../../packages/shared-types/src/) — `entities/` `plain-objects/` `types/` / 変換 `transformers/` / 検証 `utilities/`
- Cloud Functions / Cloud Run Jobs 内部のメタ型: [apps/functions/src/](../../apps/functions/src/)（例 `endpoints/youtube/fetch-metadata.ts` の `FetchMetadata`）
