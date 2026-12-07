# Terraform管理ガイド

suzumina.clickプロジェクトのTerraformインフラ管理ガイド。

## 🚀 基本操作

### 通常の運用フロー

```bash
cd terraform

# 1. 設定確認とフォーマット
terraform validate
terraform fmt

# 2. 変更プランの確認
terraform plan

# 3. 変更適用
terraform apply
```

### ロック問題が発生した場合

```bash
# ロック状況確認
gsutil ls gs://suzumina-click-tfstate/terraform/state/production.tflock

# 手動ロック解除（ロックIDはエラーメッセージから取得）
terraform force-unlock <LOCK_ID>

# または直接ロックファイルを削除
gsutil rm gs://suzumina-click-tfstate/terraform/state/production.tflock
```

## 📋 ベストプラクティス

### 1. 日常運用
```bash
# 毎回この順序で実行
terraform validate   # 設定確認
terraform fmt       # フォーマット
terraform plan      # 変更内容確認
terraform apply     # 変更適用
```

### 2. チーム開発時の注意点
- **同時実行を避ける**: 複数人で同時にterraform applyしない
- **作業予告**: 事前に作業開始を通知
- **短時間で完了**: 長時間のロックを避ける

### 3. ロック予防策
- **定期的なapply**: 変更を溜め込まない
- **プラン確認**: 想定外の変更がないか事前チェック

## 🚨 トラブルシューティング

### よくある問題と解決法

#### 1. "Error acquiring the state lock"
```bash
# 解決法1: 手動ロック解除
terraform force-unlock <LOCK_ID>

# 解決法2: 直接ロックファイル削除
gsutil rm gs://suzumina-click-tfstate/terraform/state/production.tflock
```

#### 2. "googleapi: Error 412: conditionNotMet"
```bash
# ロックファイルの競合状態
# 少し待ってから再実行
sleep 30 && terraform apply
```

#### 3. "Revision ... is not ready" / "Image '...web:<sha>' not found" (SPR-67)

Cloud Run の image は **GitHub Actions（`deploy-web.yml`）が `gcloud run deploy` でデプロイ**し、
Terraform は `data.google_cloud_run_v2_service.current` 経由で稼働中サービスの image を
読み取って追従する（`terraform/cloud_run.tf`）。これにより state に古い image SHA は残らず、
通常運用でこのエラーは発生しない。

万一発生した場合（例: `-refresh=false` で apply した／state が長期間古いまま）の復旧:

```bash
# 1. state を実体に同期（最優先。これだけで解消することが多い）
terraform apply -refresh-only

# 2. 差分を確認してから適用
terraform plan
terraform apply
```

> ⚠️ `terraform apply -refresh=false` は state を古いままにし image 乖離を再発させるため使用しない。

#### 4. log-based メトリクスを変えた apply で、アラートポリシーだけ失敗する (SPR-409)

log-based メトリクス（`google_logging_metric`）の変更が Cloud Monitoring に反映されるまで、時間がかかる
（エラー本文では最大 10 分）。Terraform は `depends_on` でメトリクスの作成・更新の完了は待つが、反映は待たない。
同じ apply でそのメトリクスを見るアラートポリシーを作る・変えると、次のどちらかで失敗する。

| 同じ apply でやったこと | エラー |
|---|---|
| メトリクスの新規作成 + それを見るアラートの新規作成 | `Error 404: Cannot find metric(s) that match type = "logging.googleapis.com/user/..."` |
| メトリクスのフィルタの書き換え + それを見るアラートの `resource.type` の変更 | `Error 400: ... not a valid combination of metric and monitored resource descriptors` |

失敗すると、メトリクスだけ変わってアラートが古い（または無い）状態で止まる。その間、その監視は通知されない。

**復旧**（数分待ってから）:

1. GitHub Actions の Terraform ワークフローを、`main` で `workflow_dispatch` して plan を取り直す。
   **失敗したジョブの再実行では直らない**（保存済みの plan が古くなっているため）。
2. 取り直した plan を確かめて、もう一度承認する。

**先に避ける**: メトリクスの変更と、それを見るアラートの変更を、別の PR（別の apply）に分ける。
フィルタを書き換える場合は、新旧両方のリソースに一致するフィルタ（`A OR B`）を先に入れてから、アラートを切り替える。

**反映されたかの確認**（アラート側の PR を出す前に）: Monitoring API のメトリクス記述子の `monitoredResourceTypes` に、
アラートが使う `resource.type` が入っているかを見る。

```bash
curl -s -H "Authorization: Bearer $(gcloud auth print-access-token)" \
  "https://monitoring.googleapis.com/v3/projects/suzumina-click/metricDescriptors/logging.googleapis.com/user/<メトリクス名>"
```

apply の結果は、スケジューラやメトリクスなど一部のリソースだけを見て判断しない。**ワークフローの run の結論（成功・失敗）を先に見る**
（一部だけ反映されて止まっていることがある）。

### 初回 apply / 災害復旧（サービス未作成）

Cloud Run サービスがまだ存在しない状態では上記 data source が読めず `plan` が失敗する。
その場合は **一度だけ** bootstrap モードで `:latest` 起動する:

```bash
# 1. サービスを :latest で新規作成
terraform apply -var="cloud_run_bootstrap=true"

# 2. GitHub Actions（Deploy Web）でアプリ image を本デプロイ

# 3. 以降は通常運用（bootstrap=false がデフォルト）に戻す
terraform plan
```

### ログ確認方法
```bash
# Cloud Storageのロックファイル確認
gsutil ls gs://suzumina-click-tfstate/terraform/state/
gsutil cat gs://suzumina-click-tfstate/terraform/state/production.tflock
```

## 🗂️ ファイルの役割（索引）

GCP 構成の正本は各 `.tf`（旧 `docs/reference/infrastructure-architecture.md` は実態と乖離したため廃止）。
CI での plan / apply は `.github/workflows/terraform.yml`、Deploy と IaC の分担は [ADR-009](../docs/decisions/infrastructure/ADR-009-deploy-iac-responsibility-split.md)。

| 領域 | ファイル |
|---|---|
| 基盤・プロジェクト | `providers.tf` / `backend.tf` / `variables.tf` / `locals.tf`（Cloud Run の sizing 等）/ `api_services.tf` |
| 権限・秘密 | `iam.tf`（CI 用 SA・WIF）/ `secrets.tf`（Secret Manager。値は TF 管理外） |
| Web（Cloud Run） | `cloud_run.tf` / `artifact_registry.tf`（GC の例外は冒頭コメント） |
| Functions（YouTube） | `function_youtube_videos.tf`（本体の spec は deploy-functions.yml が正本）/ `pubsub.tf` / `scheduler.tf` |
| Cloud Run Jobs（DLsite・整合性チェック） | `job_*.tf`（ジョブの設定の正本）/ `function_dlsite_individual_info_api.tf`・`function_data_integrity_check.tf`（名前は function だが、中身はジョブを起動するスケジューラと実行 SA） |
| Firestore | `firestore_database.tf` / `firestore_indexes*.tf`（複合 index の正本。セキュリティルールは Admin SDK のみのため管理しない） |
| ストレージ | `gcs.tf`（tfstate）/ `storage.tf`（Functions デプロイ用） |
| CDN・DNS | `cloudflare.tf` / `cloudflare_dns.tf` |
| 監視・ログ | `monitoring*.tf`（アラートと閾値の正本）/ `logging.tf` |
| 分析 | `analytics_ga4.tf`（GA4 用 SA。プロパティ権限は GA4 管理画面）/ `analytics_search_console.tf` |

> Secret 名の経緯: SPR-158 で NextAuth → better-auth に移行（当初は `NEXTAUTH_SECRET` を値ごと流用）。SPR-159 で
> Secret Manager・terraform 変数・Cloud Run の env 名を `BETTER_AUTH_SECRET` / `better_auth_secret` に統一した。

## 📚 関連ドキュメント

- **[プロジェクト概要](../README.md)** - メインプロジェクト情報
- **[デプロイガイド](../docs/guides/deployment.md)** - デプロイ・運用方針
- **[Terraform公式ドキュメント](https://www.terraform.io/docs)** - Terraformの基本情報
- **[Google Cloud Provider](https://registry.terraform.io/providers/hashicorp/google/latest/docs)** - GCPプロバイダー情報

---

**🔴 重要**: 本番環境での操作は必ず事前にプランを確認してから実行してください。