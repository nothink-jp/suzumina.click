/**
 * DLsite 統合データ収集の入口（「実行中」の印 → オーケストレータ呼び出し → 開始・完了のログ）
 *
 * 本処理は run-unified-data-collection.ts の `runUnifiedDataCollection`。
 * 呼ぶのは Cloud Run Jobs の入口（`jobs/run-job.ts`）だけ。Functions の CloudEvent ハンドラ
 * （`fetchDLsiteUnifiedData`）は SPR-419 で削除した。
 */

import { Timestamp } from "../../infrastructure/database/firestore";
import * as logger from "../../shared/logger";
import { acquireRunLockFailOpen, releaseRunLock } from "../../shared/run-metadata";
import { unifiedRunLock, updateUnifiedMetadata } from "./collection-metadata";
import { JOB_RUN_BUDGET } from "./process-batch";
import { runUnifiedDataCollection } from "./run-unified-data-collection";

/** 週次フルスイープの mode 値（`jobs/run-job.ts` が渡す） */
export const WEEKLY_FULL_SWEEP_MODE = "weekly_full_sweep";

/**
 * 統合データ収集を 1 回走らせ、開始・完了・失敗をログに残す
 *
 * 例外は投げない（予期しないエラーはログとメタデータに記録する）。**戻り値が「この run が成功したか」**
 * （Jobs の終了コードに使う）。
 *
 * ほかの実行が進行中（「実行中」の印が期限内）なら、何もせずに true を返す（SPR-417）。開始ログも出さない。
 * 週次フルスイープがこれで飛ばされたときは `pendingFullSweep` を立て、次の新規サイクルが拾い直す
 * （継続中のサイクルと重なったときと同じ扱い＝`resolveCycleInfo`）。
 *
 * 「統合データ収集開始」はログベースメトリクス `dlsite_run_started` が数える。文言とキーを変えない。
 *
 * @param params.mode `WEEKLY_FULL_SWEEP_MODE` なら週次フルスイープ。それ以外・undefined は通常 run
 * @param params.trigger 起動元を識別するための情報（開始ログにそのまま載る）
 * @param params.runId この実行の識別子（印の持ち主）。Jobs の実行名
 */
export async function runUnifiedDataCollectionWithReport(params: {
	mode: string | undefined;
	trigger: Record<string, unknown>;
	runId: string;
}): Promise<boolean> {
	const { mode, trigger, runId } = params;
	const isWeeklyFullSweep = mode === WEEKLY_FULL_SWEEP_MODE;

	if (!(await acquireRunLockFailOpen(runId, JOB_RUN_BUDGET.lockTtlMs, unifiedRunLock))) {
		logger.warn("別の実行が進行中のため統合データ収集をスキップ", { ...trigger, mode });
		return deferFullSweepIfNeeded(isWeeklyFullSweep);
	}

	try {
		logger.info("統合データ収集開始", {
			...trigger,
			mode,
			週次フルスイープ: isWeeklyFullSweep,
			timestamp: new Date().toISOString(),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		});

		const result = await runUnifiedDataCollection(isWeeklyFullSweep);

		if (result.error) {
			logger.error(`統合データ収集エラー: ${result.error}`);
			return false;
		}
		logger.info("統合データ収集完了", {
			更新作品数: result.basicDataUpdated,
			API呼び出し数: result.apiCallCount,
			統合完了: result.unificationComplete,
		});
		return true;
	} catch (error) {
		await recordUnexpectedError(error);
		return false;
	} finally {
		await releaseRunLock(runId, unifiedRunLock);
	}
}

/**
 * 印が取れずに飛ばした run が週次フルスイープなら、`pendingFullSweep` を立てる
 *
 * @returns 飛ばした run の成否。立てられなかったら false（その週のフルスイープが消えるので、失敗として残す）
 */
async function deferFullSweepIfNeeded(isWeeklyFullSweep: boolean): Promise<boolean> {
	if (!isWeeklyFullSweep) {
		return true;
	}
	try {
		await updateUnifiedMetadata({ pendingFullSweep: true });
		return true;
	} catch (error) {
		logger.error("pendingFullSweep を記録できませんでした（今週のフルスイープは実行されません）", {
			error,
		});
		return false;
	}
}

async function recordUnexpectedError(error: unknown): Promise<void> {
	logger.error("予期しないエラー:", error);

	await updateUnifiedMetadata({
		isInProgress: false,
		lastError: error instanceof Error ? error.message : "不明なエラー",
		lastFetchedAt: Timestamp.now(),
	});
}
