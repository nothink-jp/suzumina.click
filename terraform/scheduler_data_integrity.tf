# ==============================================================================
# 整合性チェック: スケジューラ
# ==============================================================================
# 週次で実行されるデータ整合性チェック（事後修復）:
# - CircleのworkIds配列の整合性
# - 孤立したCreatorマッピングのクリーンアップ
# - Work-Circle相互参照の整合性
#
# **整合性チェックは Cloud Run Jobs で動く**（SPR-416 / 設計は SPR-358。ジョブの定義は job_data_integrity.tf）。
# このファイルにあるのは、ジョブを起動する Cloud Scheduler と、その起動の権限。実行 SA は job_data_integrity.tf にある。
#
# 旧 Functions（checkDataIntegrity）と、そのための Pub/Sub トピック（data-integrity-check-trigger）・権限は
# SPR-419 で撤去した。Functions へ戻す経路は無い。
# ==============================================================================

# データ整合性チェック用のCloud Scheduler（週次実行）→ ジョブ check-data-integrity
# 日曜 5:00 JST。DLsite の取り込み（3 時間おき＝scheduler_dlsite.tf）とは同時に走らせない
# （SPR-414）。3:03 に始まった取り込みは、アプリの予算（55 分＝process-batch.ts の JOB_RUN_BUDGET）で 3:58 までに
# 終わり、次は 6:03。整合性チェックは約 6 分なので、前後に約 1 時間ずつ空く。
# 2026-11-29 までは日曜 3:00 だった（取り込みが毎時で、3 時台だけ飛ばしていた）。SPR-418 で取り込みを
# 0・3・6…時にしたので、こちらを 5:00 に動かした。時刻を変えるときは、取り込みの時刻と合わせて見る。
resource "google_cloud_scheduler_job" "data_integrity_check_weekly" {
  project = var.gcp_project_id
  region  = var.region
  name    = "data-integrity-check-weekly"

  description = "データ整合性チェック（毎週日曜日5:00 JST）"
  schedule    = "0 5 * * 0" # 毎週日曜日の5:00
  time_zone   = "Asia/Tokyo"
  paused      = false

  # ジョブの実行 API を直接呼ぶ（Pub/Sub と Eventarc を経由しない。DLsite のスケジューラと同じ形＝
  # scheduler_dlsite.tf）。本文は空の JSON（上書きは渡さない）。API は実行を始めたらすぐ返る。
  # スケジューラのリトライは既定（0 回）のまま。起動に失敗したら「実行が始まっていない」ので、アラートは鳴らない
  # （週 1 回の実行には、不在の検知が使えない＝monitoring_data_integrity.tf の冒頭）。月曜にログで確かめる運用は
  # 変わらない。
  http_target {
    http_method = "POST"
    body        = base64encode("{}")
    headers     = { "Content-Type" = "application/json" }
    uri         = "https://run.googleapis.com/v2/projects/${var.gcp_project_id}/locations/${google_cloud_run_v2_job.data_integrity.location}/jobs/${google_cloud_run_v2_job.data_integrity.name}:run"

    oauth_token {
      service_account_email = google_service_account.data_integrity_check_sa.email
    }
  }

  depends_on = [
    google_project_service.cloudscheduler,
    google_cloud_run_v2_job_iam_member.data_integrity_scheduler_invoker,
  ]
}

# スケジューラがジョブを起動するための権限（run.jobs.run）。ジョブ単位で付ける。
# 呼ぶ主体はジョブの実行 SA。この SA が持つ run.invoker は、このジョブ単位の付与だけ
# （project 単位の付与は、旧 Functions の撤去＝SPR-419 で外した）。
resource "google_cloud_run_v2_job_iam_member" "data_integrity_scheduler_invoker" {
  project  = var.gcp_project_id
  location = google_cloud_run_v2_job.data_integrity.location
  name     = google_cloud_run_v2_job.data_integrity.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.data_integrity_check_sa.email}"
}
