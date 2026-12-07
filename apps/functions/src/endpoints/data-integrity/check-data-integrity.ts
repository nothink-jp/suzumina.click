/**
 * データ整合性検証の入口（オーケストレータ呼び出し → 開始・完了のログ）
 *
 * 本処理は run-integrity-check.ts の `runIntegrityCheck`。
 * 呼ぶのは Cloud Run Jobs の入口（`jobs/run-job.ts`）だけ。Functions の CloudEvent ハンドラ
 * （`checkDataIntegrity`）は SPR-419 で削除した。同じ週にやり直すときは、ジョブ `check-data-integrity` を
 * 手動で実行するか、`tools/core/run-data-integrity-check.ts` を使う。
 */

import * as logger from "../../shared/logger";
import { runIntegrityCheck } from "./run-integrity-check";

/**
 * 整合性チェックを 1 回走らせ（dryRun=false＝修正を書き込む）、開始・完了・失敗をログに残す
 *
 * 失敗したら例外を投げ直す（Jobs は 0 以外の終了コードになる）。
 * **投げるのは、ERROR（「データ整合性チェックエラー」）を出したあとだけ。** `jobs/run-job.ts` の
 * `runIntegrityCheckForJob` は、これを前提に、受けた例外をログに出し直さない（出すと ERROR が 2 件になる＝SPR-416）。
 * この関数の `try` の外に、投げうる処理を足さない。足すなら、そこでも ERROR を出してから投げる。
 *
 * @param trigger 起動元を識別するための情報（開始ログにそのまま載る）
 */
export async function runIntegrityCheckWithReport(trigger: Record<string, unknown>): Promise<void> {
	logger.info("データ整合性チェックを開始", trigger);

	try {
		const result = await runIntegrityCheck();

		logger.info("データ整合性チェック完了", {
			// totalChecked は「走査した doc 数」をコレクション単位で数える（circles + creators + works）。
			// 4つ目の検査 creatorWorkRestore.checked を足さないのは意図的:
			// `creatorWorkRestore.checked` と `workCircleConsistency.checked` は
			// **どちらも works 全件の件数で常に同値**（両者とも collection("works") を走査する）。
			// したがって加算すると works が必ず二重計上になる（件数の多寡によらず成立する）。
			// creatorWorkRestore の「成果」は totalFixed 側に restored/creatorsCreated として
			// 計上済みなので、この検査がサマリから漏れているわけではない（SPR-270）。
			totalChecked:
				result.checks.circleWorkCounts.checked +
				result.checks.orphanedCreators.checked +
				result.checks.workCircleConsistency.checked,
			totalIssues: result.totalIssues,
			totalFixed: result.totalFixed,
			executionTimeMs: result.executionTimeMs,
		});
	} catch (error) {
		logger.error("データ整合性チェックエラー", { error });
		throw error;
	}
}
