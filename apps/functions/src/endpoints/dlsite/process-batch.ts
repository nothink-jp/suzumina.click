/**
 * DLsite 統合データ収集: 1バッチ分の実行と集計/ログヘルパ
 *
 * Individual Info API のバッチ呼び出し → 統合処理 → 結果集計までを担う。
 * メタデータ/cursor には触れない（それは collection-metadata.ts / オーケストレータの責務）。
 */

import type { DLsiteApiResponse, WorkDocument } from "@suzumina.click/shared-types";
import type { Timestamp } from "../../infrastructure/database/firestore";
import {
	type BatchInterruption,
	batchFetchIndividualInfo,
} from "../../services/dlsite/individual-info-api-client";
import {
	type ProcessingResult,
	processBatchUnifiedDLsiteData,
} from "../../services/dlsite/unified-data-processor";
import * as logger from "../../shared/logger";

// バッチ処理設定
// 並列度の正本はこの定数（env では上書きしない＝SPR-340）
// 2並列・1.65秒間隔＝約67リクエスト/分（サブバッチ1回＝応答 約0.15秒 + 間隔。応答が揃ってから
// 待つので、間隔だけで割ると実際より速く見積もってしまう）。DLsite（Cloudflare）のレート制限は実測から
// 「約100リクエスト/分で 429・ブロックは300秒（Retry-After）」と推定している:
//   - 5並列・400ms（約600/分）: 約105件目で 429（2026-11-13・SPR-408）
//   - 2並列・1秒（約103/分）: 105秒・180件目で 429（2026-11-14・SPR-410）
// 窓の長さ（60秒）は未確認の推定なので、閾値の 2/3 に置いて余裕を取っている。
// 作品ID収集（AJAX 24リクエスト）が同じ枠で数えられても、最初の1分は約91で 100 を下回る。
// これより速くするときは「直近1分のリクエスト数」が 100 を超えないことを先に確かめる。
const MAX_CONCURRENT_API_REQUESTS = 2;
const API_REQUEST_DELAY = 1650;
export const BATCH_SIZE = 50; // 100 → 50に削減（エラー率低下とタイムアウト回避）
// 実行時間制限（SPR-318）。関数の timeout は 540 秒（deploy-functions.yml が正本）で、
// この 480 秒は **run 起動時点** からの経過で測る（準備処理＝作品ID収集・既存作品の読み取りで約45秒を含む）。
// 旧 270 秒は準備処理の後にタイマーを開始していたため、起動から見ると約305秒でしか
// break できず、当時の timeout 300 秒を構造的に超えていた。超過後もコンテナの JS は
// 走り続けるがリクエスト外＝CPU が絞られ、平常 0.1〜0.4 秒で返る Individual Info API が
// 15 秒のタイムアウトに掛かる（失敗率アラートの実発火要因）。
// 残り 60 秒は「判定を通過した1バッチが走り切る」ぶんの余白（平常 約45秒/バッチ＝
// 25サブバッチ × 応答 約0.15秒 + 間隔 24回 × 1.65秒 + 保存 約1秒）。
const MAX_EXECUTION_TIME = 480000;
// API 取得の締め切り（SPR-319）。run 起動時点から、この時刻を過ぎて終わりうる取得は始めない。
// MAX_EXECUTION_TIME は「バッチを始める前」にしか見ないため、始めたバッチの中でタイムアウトと
// リトライが続くと 540 秒を超えて走り続ける（1 run 225サブバッチのうち3〜4回で余白を使い切る）。
// 締め切りはサブバッチごとに見る（判定は batchFetchIndividualInfo の deadlineAt）。
// 540 秒との差の 20 秒は、取得後の処理（取れた分の保存・メタデータ更新・creator 集計）のぶん。
// 新しいサブバッチを始めるのは、起動から約 472 秒まで（520 秒 − 1サブバッチの最悪 48 秒）。
// 平常時の run（9バッチ）は約 445 秒で終わるので、この締め切りには掛からない。
// 複数 run にまたがるサイクル（週次フルスイープなど）は 10 バッチ目が約 453〜498 秒に掛かるため、
// 毎 run その途中で打ち切られ、次の run が同じバッチをやり直す（約20件の重複取得。取りこぼしは無い）。
const API_FETCH_DEADLINE = 520000;

/**
 * 1 回の実行の予算（SPR-417）。起動の経路（Functions / Cloud Run Jobs）で値が違う
 *
 * 時間はどれも **run 起動時点** からの経過（ms）。
 */
export interface RunBudget {
	/** これを過ぎたら、新しいバッチを始めない。レート制限の待ちも、これを越えるなら待たない */
	maxExecutionMs: number;
	/** API 取得の締め切り。これを過ぎて終わりうるサブバッチは始めない */
	fetchDeadlineMs: number;
	/** レート制限（429 / Retry-After つきの 404）を受けたとき、解除を待って同じ run で続けるか */
	waitOnRateLimit: boolean;
	/** 「実行中」の印（`CollectionMetadata.runLock`）の期限。実行環境の timeout に合わせる */
	lockTtlMs: number;
}

/** Functions（timeout 540 秒）の予算。待たずに打ち切り、続きは次の run が取る */
export const FUNCTION_RUN_BUDGET: RunBudget = {
	maxExecutionMs: MAX_EXECUTION_TIME,
	fetchDeadlineMs: API_FETCH_DEADLINE,
	waitOnRateLimit: false,
	lockTtlMs: 540_000,
};

/**
 * Cloud Run Jobs の予算。1 回の実行を 55 分以内で終える（定期の起動どうしを重ねない＝SPR-358）
 *
 * - 54 分: 新しいバッチを始める最後の時刻（1 バッチは平常 約 45 秒）
 * - 55 分: 取得の締め切り
 * - 58 分: 印の期限。ジョブのタスク timeout（Terraform が正本）と同じ値にする
 */
export const JOB_RUN_BUDGET: RunBudget = {
	maxExecutionMs: 54 * 60_000,
	fetchDeadlineMs: 55 * 60_000,
	waitOnRateLimit: true,
	lockTtlMs: 58 * 60_000,
};

/**
 * 統合処理結果の型定義
 */
export interface UnifiedFetchResult {
	workCount: number;
	/** API を呼んで結果が出た件数（成功 + 失敗）。レート制限・締め切りで打ち切った分は含まない */
	apiCallCount: number;
	/**
	 * API から取得できた件数（`apiCallCount` のうちの成功分）。「取得が進んでいるか」の正本（SPR-417）。
	 * `basicDataUpdated` は差分があった作品だけを数えるので、平常でも 0 になりうる。
	 * 省略時は 0（取得の前に失敗した経路と、取得できても保存で例外になった経路。保存できていない run を進捗に数えない）。
	 */
	apiSuccessCount?: number;
	basicDataUpdated: number;
	error?: string;
	unificationComplete?: boolean;
	/**
	 * バッチを途中で打ち切った場合のみ設定（429＝SPR-408 / 締め切り＝SPR-319）。
	 * このバッチは未完了＝オーケストレータは cursor を進めずに run を中断し、次の run が
	 * 同じバッチからやり直す。`skippedWorkIds` はこのバッチでまだ取れていない作品（待って続けるときは
	 * これだけを取り直す＝SPR-417）。
	 */
	interruption?:
		| { reason: "rate_limit"; retryAfterSeconds?: number; skippedWorkIds: string[] }
		| { reason: "deadline" };
}

/**
 * バッチ処理情報の型定義
 */
export interface BatchProcessingInfo {
	batchNumber: number;
	totalBatches: number;
	workIds: string[];
	startTime: Timestamp;
	existingWorksMap?: Map<string, WorkDocument>;
	/** API 取得の締め切り（epoch ms）。run 起動時刻 + `API_FETCH_DEADLINE`。省略時は時間で打ち切らない */
	fetchDeadlineAt?: number;
	/** SPR-229: 週次フルスイープ時、通常runならstableとしてスキップされていたはずの作品ID（取りこぼし検知用） */
	wouldSkipStableIds?: Set<string>;
	/**
	 * `workIds` がバッチの一部（レート制限の待ちのあとに取り直す、取れていない作品だけ）なら true（SPR-417）。
	 * このときは 1 件も取れなくても「APIレスポンスなし」を出さない。数件の取り直しが全部 削除済みの作品（素の 404）
	 * でも、バッチが全滅したわけではないため。全面停止の判定は、バッチ全体を試した回だけが担う。
	 */
	isPartialRetry?: boolean;
}

/**
 * APIレスポンスがない場合のエラーレスポンスを作成
 */
function createNoResponseResult(workIdsLength: number): UnifiedFetchResult {
	return {
		workCount: 0,
		apiCallCount: workIdsLength,
		basicDataUpdated: 0,
		error: "APIレスポンスなし",
	};
}

/**
 * 成功した処理結果をカウント
 */
function countSuccessfulUpdates(result: ProcessingResult) {
	if (!result.success || !result.updates) {
		return { work: 0, circle: 0, creator: 0, priceHistory: 0 };
	}

	return {
		work: result.updates.work ? 1 : 0,
		circle: result.updates.circle ? 1 : 0,
		creator: result.updates.creators ? 1 : 0,
		priceHistory: result.updates.priceHistory ? 1 : 0,
	};
}

/**
 * 処理結果を集計
 */
function aggregateProcessingResults(processingResults: ProcessingResult[]): {
	workUpdated: number;
	circleUpdated: number;
	creatorUpdated: number;
	priceHistoryUpdated: number;
	errors: string[];
} {
	let workUpdated = 0;
	let circleUpdated = 0;
	let creatorUpdated = 0;
	let priceHistoryUpdated = 0;
	const errors: string[] = [];

	for (const result of processingResults) {
		const counts = countSuccessfulUpdates(result);
		workUpdated += counts.work;
		circleUpdated += counts.circle;
		creatorUpdated += counts.creator;
		priceHistoryUpdated += counts.priceHistory;

		if (result.errors?.length > 0) {
			errors.push(...result.errors);
		}
	}

	return {
		workUpdated,
		circleUpdated,
		creatorUpdated,
		priceHistoryUpdated,
		errors,
	};
}

/**
 * バッチ処理結果をUnifiedFetchResult形式に変換
 */
function createBatchResult(
	aggregatedResults: {
		workUpdated: number;
		circleUpdated: number;
		creatorUpdated: number;
		errors: string[];
	},
	workIdsLength: number,
): UnifiedFetchResult {
	return {
		workCount: aggregatedResults.workUpdated,
		apiCallCount: workIdsLength,
		basicDataUpdated: aggregatedResults.workUpdated,
		unificationComplete: aggregatedResults.errors.length === 0,
	};
}

/**
 * API呼び出しの失敗をログ出力
 */
function logApiFailures(batchNumber: number, failedWorkIds: string[]): void {
	if (failedWorkIds.length > 0) {
		logger.warn(`バッチ ${batchNumber}: ${failedWorkIds.length}件の取得失敗`);
		logger.debug(
			`失敗ID一覧: ${failedWorkIds.slice(0, 10).join(", ")}${failedWorkIds.length > 10 ? "..." : ""}`,
		);
	}
}

/**
 * 価格履歴の保存状況をデバッグログ出力
 */
function logPriceHistoryDebug(
	batchNumber: number,
	priceHistoryUpdated: number,
	apiResponses: DLsiteApiResponse[],
	existingWorksMap?: Map<string, WorkDocument>,
): void {
	if (priceHistoryUpdated === 0 && apiResponses.length > 0) {
		logger.warn(`[DEBUG] バッチ ${batchNumber}: 価格履歴が1件も保存されませんでした`);
		logger.warn(`[DEBUG] 現在時刻: ${new Date().toISOString()}`);
		logger.warn(
			`[DEBUG] JST時刻: ${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}`,
		);
		// 既存作品の状態を確認
		const sampleWorkId = apiResponses[0]?.workno;
		if (sampleWorkId && existingWorksMap) {
			const existingWork = existingWorksMap.get(sampleWorkId);
			logger.warn(
				`[DEBUG] サンプル作品 ${sampleWorkId} の既存データ: ${existingWork ? "あり" : "なし"}`,
			);
		}
	}
}

/**
 * バッチ処理の結果をログ出力
 */
function logBatchComplete(
	batchNumber: number,
	workIdsLength: number,
	apiDataMapSize: number,
	aggregatedResults: ReturnType<typeof aggregateProcessingResults>,
): void {
	logger.info(`バッチ ${batchNumber}: 統合処理完了`, {
		入力: workIdsLength,
		API成功: apiDataMapSize,
		Work更新: aggregatedResults.workUpdated,
		Circle更新: aggregatedResults.circleUpdated,
		Creator更新: aggregatedResults.creatorUpdated,
		価格履歴: aggregatedResults.priceHistoryUpdated,
		エラー数: aggregatedResults.errors.length,
	});
}

/**
 * SPR-229: 週次フルスイープの取りこぼし検知ログ
 *
 * `wouldSkipStableIds`（通常runならstableとしてスキップされていたはずの作品）のうち、
 * 実際にWorkの変化が検出された件数を出す。0件が理想（stable の作品は 1 日 1 回の取得と、検索結果で
 * 見つけた変化の取り直しで足りている、という裏付け）。非0が続く場合は、検索結果では見つからない変化
 * （評価・レビュー数など）が 1 日 1 回では足りていないので、`VOLATILE_RELEASE_WINDOW_DAYS` の見直しを検討する。
 */
function logFullSweepMissedChanges(
	batchNumber: number,
	processingResults: ProcessingResult[],
	wouldSkipStableIds: Set<string> | undefined,
): void {
	if (!wouldSkipStableIds || wouldSkipStableIds.size === 0) {
		return;
	}

	const targeted = processingResults.filter((r) => wouldSkipStableIds.has(r.workId));
	const missed = targeted.filter((r) => r.updates.work);

	logger.info(`バッチ ${batchNumber}: 週次フルスイープ取りこぼし検知`, {
		stable想定件数: targeted.length,
		変化検出件数: missed.length,
		...(missed.length > 0 && { 変化検出workIds: missed.map((r) => r.workId) }),
	});
}

/**
 * 取得側の打ち切り情報を、オーケストレータへ返す形に直す（締め切りの未着手分は使わないので落とす）
 */
function toResultInterruption(
	interruption: BatchInterruption | undefined,
): UnifiedFetchResult["interruption"] {
	if (!interruption) {
		return undefined;
	}
	return interruption.reason === "rate_limit"
		? {
				reason: "rate_limit",
				retryAfterSeconds: interruption.retryAfterSeconds,
				skippedWorkIds: interruption.skippedWorkIds,
			}
		: { reason: "deadline" };
}

/**
 * バッチ処理実行
 */
export async function processBatch(batchInfo: BatchProcessingInfo): Promise<UnifiedFetchResult> {
	const {
		batchNumber,
		totalBatches,
		workIds,
		existingWorksMap,
		wouldSkipStableIds,
		fetchDeadlineAt,
		isPartialRetry = false,
	} = batchInfo;

	logger.info(`バッチ ${batchNumber}/${totalBatches} 処理開始: ${workIds.length}件`);

	try {
		// 1. Individual Info API 呼び出し（バッチ）
		const {
			results: apiDataMap,
			failedWorkIds,
			interruption: fetchInterruption,
		} = await batchFetchIndividualInfo(workIds, {
			maxConcurrent: MAX_CONCURRENT_API_REQUESTS,
			batchDelay: API_REQUEST_DELAY,
			deadlineAt: fetchDeadlineAt,
		});
		const interruption = toResultInterruption(fetchInterruption);
		const attemptedCount = workIds.length - (fetchInterruption?.skippedWorkIds.length ?? 0);

		// 1件も取れなくても、次の 2 つでは「APIレスポンスなし」（全面停止アラートの契約）を出さない。
		// - 打ち切った: 原因が別（レート制限・締め切り）で、専用のログをオーケストレータが出す
		// - バッチの一部の取り直し: バッチ全体を試していない（`isPartialRetry` を参照）
		if (apiDataMap.size === 0 && (interruption || isPartialRetry)) {
			logApiFailures(batchNumber, failedWorkIds);
			return {
				workCount: 0,
				apiCallCount: attemptedCount,
				apiSuccessCount: 0,
				basicDataUpdated: 0,
				interruption,
			};
		}

		if (apiDataMap.size === 0) {
			logger.warn(`バッチ ${batchNumber}: APIレスポンスなし`);
			return createNoResponseResult(workIds.length);
		}

		// 失敗作品のログ
		logApiFailures(batchNumber, failedWorkIds);

		const apiResponses = Array.from(apiDataMap.values());

		// デバッグ: API取得数とデータ内容を確認
		logger.info(`[DEBUG] バッチ ${batchNumber}: API取得成功数=${apiResponses.length}`);
		if (apiResponses.length > 0 && apiResponses[0]) {
			logger.info(`[DEBUG] サンプルworkno: ${apiResponses[0].workno}`);
		}

		// 2. 新しい統合処理を使用
		const processingResults = await processBatchUnifiedDLsiteData(apiResponses, {
			skipPriceHistory: false, // 価格履歴も含めて全て更新
			forceUpdate: false, // 差分チェックあり
			existingWorksMap, // 既存作品マップを渡す
		});

		// 3. 結果の集計
		const aggregatedResults = aggregateProcessingResults(processingResults);

		// デバッグ: 価格履歴保存の詳細
		logPriceHistoryDebug(
			batchNumber,
			aggregatedResults.priceHistoryUpdated,
			apiResponses,
			existingWorksMap,
		);

		// ログ出力
		logBatchComplete(batchNumber, workIds.length, apiDataMap.size, aggregatedResults);
		logFullSweepMissedChanges(batchNumber, processingResults, wouldSkipStableIds);

		return {
			...createBatchResult(aggregatedResults, attemptedCount),
			apiSuccessCount: apiDataMap.size,
			interruption,
		};
	} catch (error) {
		logger.error(`バッチ ${batchNumber} 処理エラー:`, { error });
		return {
			workCount: 0,
			apiCallCount: workIds.length,
			basicDataUpdated: 0,
			error: error instanceof Error ? error.message : "不明なエラー",
		};
	}
}
