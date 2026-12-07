# ==============================================================================
# 整合性チェック: スケジューラとサービスアカウント
# ==============================================================================
# 週次で実行されるデータ整合性チェック（事後修復）:
# - CircleのworkIds配列の整合性
# - 孤立したCreatorマッピングのクリーンアップ
# - Work-Circle相互参照の整合性
#
# **整合性チェックは Cloud Run Jobs で動く**（SPR-416 / 設計は SPR-358。ジョブの定義は job_data_integrity.tf）。
# このファイルにあるのは、ジョブを起動する Cloud Scheduler と、実行 SA。
#
# 旧 Functions（checkDataIntegrity）と、そのための Pub/Sub トピック（data-integrity-check-trigger）・権限は
# SPR-419 で撤去した。Functions へ戻す経路は無い。
# ==============================================================================

# データ整合性チェック用のCloud Scheduler（週次実行）→ ジョブ check-data-integrity
# 日曜 5:00 JST。DLsite の取り込み（3 時間おき＝function_dlsite_individual_info_api.tf）とは同時に走らせない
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
  # function_dlsite_individual_info_api.tf）。本文は空の JSON（上書きは渡さない）。API は実行を始めたらすぐ返る。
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

# 整合性チェックの実行用サービスアカウント（ジョブが使う。スケジューラがジョブを起動するときの主体でもある）
resource "google_service_account" "data_integrity_check_sa" {
  project      = var.gcp_project_id
  account_id   = "data-integrity-check-sa"
  display_name = "Data Integrity Check Function Service Account"
  description  = "データ整合性チェック関数用のサービスアカウント"
}

# Firestoreへのアクセス権限
resource "google_project_iam_member" "data_integrity_check_firestore_user" {
  project = var.gcp_project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.data_integrity_check_sa.email}"
}

# ログ書き込み権限
resource "google_project_iam_member" "data_integrity_check_log_writer" {
  project = var.gcp_project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.data_integrity_check_sa.email}"
}

# Eventarc サービスエージェントへの project 単位の権限（eventReceiver / run.invoker）は、ここでも定義していた。
# 同じ付与（同じ role・同じ member）が iam.tf にもあり（eventarc_event_receiver / eventarc_run_invoker）、
# YouTube の関数（fetchYouTubeVideos）がそれで動いている。**ここの 2 つを destroy すると、本番の付与そのものが
# 外れて YouTube が止まる。** そのため、state から外すだけにする（本番の付与は iam.tf の管理で残る）。
# plan には「will no longer be managed by Terraform, but will not be destroyed」と出る。
# この 2 つの removed ブロックは、apply が済んだら次の PR で消してよい。
removed {
  from = google_project_iam_member.data_integrity_eventarc_receiver

  lifecycle {
    destroy = false
  }
}

removed {
  from = google_project_iam_member.data_integrity_eventarc_run_invoker

  lifecycle {
    destroy = false
  }
}
