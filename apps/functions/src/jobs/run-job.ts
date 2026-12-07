/**
 * Cloud Run Jobs 用の入口（イベント無しで起動する。SPR-415 / 設計は SPR-358）
 *
 * DLsite の取り込みと整合性チェックを、引数のモードで呼び分ける。開始・完了のログは `*WithReport` が出す。
 * 監視は Jobs のログ（`cloud_run_job` / `job_name`）を見る（terraform/monitoring_dlsite.tf ほか）。
 *
 * - 実行の重なりは「実行中」の印で防ぐ（`runUnifiedDataCollectionWithReport`・SPR-417）。
 * - DLsite のモードは `JOB_RUN_BUDGET`（55 分・レート制限を待って続ける）で走る。
 * - YouTube のモードは無い。YouTube は Functions に残す（SPR-358）。
 */

import * as logger from "../shared/logger";
import { logRuntimeMemoryLimits } from "../shared/memory-diagnostics";
import { runIntegrityCheckWithReport } from "./data-integrity/run-integrity-check-with-report";
import {
	runUnifiedDataCollectionWithReport,
	WEEKLY_FULL_SWEEP_MODE,
} from "./dlsite/run-unified-data-collection-with-report";

/** ジョブの引数に渡すモード。ジョブの定義（Terraform）がこの値を渡す */
const JOB_MODES = ["dlsite", "dlsite-full-sweep", "integrity"] as const;
export type JobMode = (typeof JOB_MODES)[number];

/** 通常の取り込みの mode 値（開始ログの `mode` に載る。Functions の頃のペイロードと同じ文字列のまま） */
const DLSITE_NORMAL_MODE = "individual_info_api_unified";

function isJobMode(value: string | undefined): value is JobMode {
	return JOB_MODES.includes(value as JobMode);
}

/**
 * Jobs が入れる環境変数から、起動元の情報を作る（開始ログに載る）
 *
 * ローカルで起動したときは `execution` / `job` が undefined になる。
 */
function jobTrigger(mode: JobMode): Record<string, unknown> {
	return {
		jobMode: mode,
		job: process.env.CLOUD_RUN_JOB,
		execution: process.env.CLOUD_RUN_EXECUTION,
	};
}

/**
 * モードに対応する処理を 1 回走らせる
 *
 * @returns 成功したら true。Jobs の終了コードに使う
 */
export async function runJob(mode: JobMode): Promise<boolean> {
	const trigger = jobTrigger(mode);
	// ローカルで起動したときは実行名が無いので、起動ごとに違う値を作る
	const dlsiteRun = {
		trigger,
		runId: process.env.CLOUD_RUN_EXECUTION ?? `local-${process.pid}-${Date.now()}`,
	};

	switch (mode) {
		case "dlsite":
			return runUnifiedDataCollectionWithReport({ mode: DLSITE_NORMAL_MODE, ...dlsiteRun });
		case "dlsite-full-sweep":
			return runUnifiedDataCollectionWithReport({ mode: WEEKLY_FULL_SWEEP_MODE, ...dlsiteRun });
		case "integrity":
			return runIntegrityCheckForJob(trigger);
	}
}

/**
 * 整合性チェックを走らせ、成否を返す（例外は投げない）
 *
 * `runIntegrityCheckWithReport` は、失敗を ERROR（「データ整合性チェックエラー」）で出してから投げ直す。
 * ここで受けずに `main` まで届かせると、同じ失敗が「ジョブが失敗しました」で
 * もう 1 回 ERROR になり、エラーの件数を数えるメトリクス（data_integrity_function_errors）が 2 と数える（SPR-416）。
 */
async function runIntegrityCheckForJob(trigger: Record<string, unknown>): Promise<boolean> {
	try {
		await runIntegrityCheckWithReport(trigger);
		return true;
	} catch {
		return false;
	}
}

/**
 * 引数（`process.argv.slice(2)`）からモードを読み、走らせて、終了コードを返す
 *
 * - 0: 成功
 * - 1: 処理が失敗した（Jobs は終了コードで実行の成否を決める）
 * - 2: モードの指定が不正（設定の誤り。走らせない）
 */
export async function main(args: readonly string[]): Promise<number> {
	const [mode] = args;
	if (!isJobMode(mode)) {
		logger.error("ジョブのモードが不正です", { mode, validModes: JOB_MODES });
		return 2;
	}

	logRuntimeMemoryLimits();

	try {
		return (await runJob(mode)) ? 0 : 1;
	} catch (error) {
		logger.error("ジョブが失敗しました", { jobMode: mode, error });
		return 1;
	}
}
