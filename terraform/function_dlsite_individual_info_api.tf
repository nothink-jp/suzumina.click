# ==============================================================================
# DLsite の取り込み: スケジューラ
# ==============================================================================
# **取り込みは Cloud Run Jobs で動く**（SPR-417 / 設計は SPR-358。ジョブの定義は job_dlsite.tf）。
# このファイルにあるのは、ジョブを起動する Cloud Scheduler 2 本と、その起動の権限。
#
# 旧 Functions（fetchDLsiteUnifiedData）と、そのための Pub/Sub トピック（dlsite-individual-api-trigger）・
# publisher の権限は SPR-419 で撤去した。Functions へ戻す経路は無い。
# ファイル名に function が残っているのは、改名の差分を増やさないため（中身はスケジューラ）。
# ==============================================================================

locals {
  # スケジューラがジョブを起動するときに呼ぶ、Cloud Run Admin API の実行エンドポイント
  dlsite_job_run_uris = {
    for key, job in google_cloud_run_v2_job.dlsite :
    key => "https://run.googleapis.com/v2/projects/${var.gcp_project_id}/locations/${job.location}/jobs/${job.name}:run"
  }
}

# 通常の取り込みの Cloud Scheduler（3 時間おき＝0・3・6・9・12・15・18・21 時の 3 分・1 日 8 回）→ ジョブ fetch-dlsite-unified-data
#
# 何を取るか（SPR-418）: 毎 run、検索結果（約 24 リクエスト）で全作品の価格と割引率を見て、変わった作品だけを
# 個別に取り直す。リリースから 30 日以内の作品は毎 run、それ以外は 1 日 1 回（services/dlsite/work-tiering.ts）。
# - 0:03 に走らせる理由: DLsite では多くの作品の価格が 0:00 に切り替わる。その数分後に 1 回目を走らせる。
#   日付（JST）が変わった最初の run なので、1 日 1 回の全件の取得（約 2,400 件・約 36 分）もこの run が受け持つ。
# - 3 時間おきの理由: 価格・セールの変化と新作の検知は、3 時間以内で足りる（ユーザーの判断）。
#   1 時間おきのときは、セール中の作品（約 1,900 件）を毎回取り直していて、更新があるのは約 2% だった。
#
# 1 回の実行は 55 分以内に終わる（アプリの予算＝process-batch.ts の JOB_RUN_BUDGET）ので、起動どうしは
# 重ならない。レート制限（429 / Retry-After つきの 404）を受けたら、ジョブが解除を待って同じ実行の中で続ける。
# 待つ時間が残らなければ正常終了し、次の実行が継続カーソルから続きを取る。
#
# 整合性チェック（checkDataIntegrity・日曜 5:00・約 6 分。works / circles / creators を読んで事後修復する）とは、
# 同時に走らせない（SPR-414）。3:03 の実行は遅くとも 3:58 に終わり、次は 6:03。前後に約 1 時間ずつ空く。
# 起動の時刻を変えるときは、整合性チェックの時刻（function_data_integrity_check.tf）と合わせて見る。
#
# 経緯:
# - 2026-11-15: 2 時間おき → 1 時間おき・3 時台を除く（SPR-412）。540 秒の Functions で 1 run 450 件までだったため。
# - 2026-11-18: 10 分おきにした時期がある（SPR-423 のつなぎ・#1145。同日に毎時へ戻した＝#1157）。
#   ブロックが再発しても、起動を増やして当てにいく方法には戻さない。
# - 2026-11-29: 1 時間おき → 3 時間おき（SPR-418）。
#
# リソース名とスケジューラの名前に hourly が残っているのは、改名すると作り直しになるため（中身は 3 時間おき）。
resource "google_cloud_scheduler_job" "fetch_dlsite_individual_api_hourly" {
  project = var.gcp_project_id
  region  = var.region
  name    = "fetch-dlsite-individual-api-hourly" # 名前は互換性のため変更しない

  description = "DLsite の取り込み（3時間おき・0時3分から）"
  schedule    = "3 */3 * * *" # 0:03, 3:03, 6:03 ... 21:03
  time_zone   = "Asia/Tokyo"
  paused      = false

  # ジョブの実行 API を直接呼ぶ（Pub/Sub と Eventarc を経由しない＝SPR-358）。モードはジョブの引数が持つので、
  # 本文は空の JSON（上書きは渡さない）。API は実行を始めたらすぐ返る（実行の完了は待たない）。
  # スケジューラのリトライは既定（0 回）のまま。起動に失敗した回の続きは、次の定期の実行が取る。
  http_target {
    http_method = "POST"
    body        = base64encode("{}")
    headers     = { "Content-Type" = "application/json" }
    uri         = local.dlsite_job_run_uris["hourly"]

    oauth_token {
      service_account_email = google_service_account.fetch_dlsite_individual_api_sa.email
    }
  }

  depends_on = [
    google_project_service.cloudscheduler,
    google_cloud_run_v2_job_iam_member.dlsite_scheduler_invoker,
  ]
}

# SPR-229 Stage②: ティア差分の取りこぼし検知を兼ねた週次フルスイープ
# 土曜 4:15 JST。ジョブ fetch-dlsite-unified-data-full-sweep（引数 dlsite-full-sweep）を起動する。
# 定期の実行（3:03 と 6:03）とも、整合性チェック（日曜 5:00）とも重ならない（フルスイープは約 35 分＝4:50 ごろ終わる）。
# 3:03 の実行がレート制限の待ちで走り続けていても、3:58 には終わる。万一重なったときは、「実行中」の印で
# 飛ばされて pendingFullSweep が立ち、次に新しいサイクルを始める定期の実行がフルスイープを行う
# （継続中のサイクルと重なったときも同じ＝resolveCycleInfo）。
resource "google_cloud_scheduler_job" "fetch_dlsite_individual_api_weekly_full_sweep" {
  project = var.gcp_project_id
  region  = var.region
  name    = "fetch-dlsite-individual-api-weekly-full-sweep"

  description = "ティア差分の週次フルスイープ（取りこぼし検知・全件強制取得）"
  schedule    = "15 4 * * 6" # 毎週土曜4:15 JST
  time_zone   = "Asia/Tokyo"
  paused      = false

  # ジョブの実行 API を直接呼ぶ（Pub/Sub と Eventarc を経由しない＝SPR-358）。モードはジョブの引数が持つので、
  # 本文は空の JSON（上書きは渡さない）。API は実行を始めたらすぐ返る（実行の完了は待たない）。
  # スケジューラのリトライは既定（0 回）のまま。起動に失敗した回の続きは、次の定期の実行が取る。
  http_target {
    http_method = "POST"
    body        = base64encode("{}")
    headers     = { "Content-Type" = "application/json" }
    uri         = local.dlsite_job_run_uris["weekly_full_sweep"]

    oauth_token {
      service_account_email = google_service_account.fetch_dlsite_individual_api_sa.email
    }
  }

  depends_on = [
    google_project_service.cloudscheduler,
    google_cloud_run_v2_job_iam_member.dlsite_scheduler_invoker,
  ]
}

# スケジューラがジョブを起動するための権限（run.jobs.run）。ジョブ単位で付ける。
# スケジューラは、ジョブの実行 SA（fetch-dlsite-individual-api-sa）の OAuth トークンで実行 API を呼ぶ。
# この SA が持つ run.invoker は、このジョブ単位の付与だけ（project 単位の付与は、旧 Functions の撤去＝SPR-419 で外した）。
# トークンの発行は、Cloud Scheduler のサービスエージェントのロール（iam.serviceAccounts.getAccessToken を含む）が担う。
resource "google_cloud_run_v2_job_iam_member" "dlsite_scheduler_invoker" {
  for_each = google_cloud_run_v2_job.dlsite

  project  = var.gcp_project_id
  location = each.value.location
  name     = each.value.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.fetch_dlsite_individual_api_sa.email}"
}
