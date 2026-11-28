/**
 * DLsite 統合データ収集: オーケストレータ（この関数群が run の本処理）
 *
 * サイクル解決（継続 or 新規・due-set 計算・fast-lane 並べ替え）→ バッチループ →
 * 完了処理 → creator recompute drain の流れを組み立てる。
 * ハンドラ（fetch-dlsite-unified-data.ts）から `runUnifiedDataCollection` が呼ばれる。
 */

import type { CollectionMetadata, WorkDocument } from "@suzumina.click/shared-types";
import { Timestamp } from "../../infrastructure/database/firestore";
import { recomputeCreatorStats } from "../../services/dlsite/creator-firestore";
import {
	resetCreatorRecomputeQueue,
	takeQueuedCreators,
} from "../../services/dlsite/creator-recompute-queue";
import { getExistingWorksMap } from "../../services/dlsite/dlsite-firestore";
import {
	getDlsiteReadMetrics,
	resetDlsiteReadMetrics,
} from "../../services/dlsite/dlsite-read-metrics";
import {
	compareListingWithStored,
	type SearchListingItem,
} from "../../services/dlsite/search-listing";
import { collectWorkListingForProduction } from "../../services/dlsite/work-id-collector";
import { orderNewWorksFirst } from "../../services/dlsite/work-ordering";
import {
	classifyAndFilterStableTier,
	classifyWorkTiers,
	getStableCandidateIds,
	splitStableDueByLimit,
	type TieredWorkIds,
	toDueWorkIds,
} from "../../services/dlsite/work-tiering";
import { bulkCheckPriceHistoryExistsToday, getJSTDate } from "../../services/price-history";
import { chunkArray } from "../../shared/array-utils";
import * as logger from "../../shared/logger";
import {
	finalizeCompletedProcessing,
	getContinuationInfo,
	getOrCreateUnifiedMetadata,
	initializeNewBatchProcessing,
	updateUnifiedMetadata,
} from "./collection-metadata";
import {
	BATCH_SIZE,
	type BatchProcessingInfo,
	FUNCTION_RUN_BUDGET,
	processBatch,
	type RunBudget,
	type UnifiedFetchResult,
} from "./process-batch";

/**
 * レート制限で run を中断したときの WARN に付ける `alert` キー（SPR-408）。
 * terraform/monitoring_dlsite.tf の log-based メトリクスのフィルタと一致させる。
 */
const DLSITE_RATE_LIMITED_ALERT = "dlsite_rate_limited";

/**
 * レート制限の待ち時間（SPR-417）。待つのは `RunBudget.waitOnRateLimit` の run（Cloud Run Jobs）だけ
 *
 * - 既定: `Retry-After` が無いときの待ち時間。2026-11-13 の 429 は 300 秒のブロックだった（SPR-408）
 * - 下限: `Retry-After` は残り秒数なので、解除の直前だと数秒が返る。ブロックの状態は Cloudflare の中で
 *   揃っておらず、待ったあとの最初のリクエストがまたブロックされることがある（SPR-423）。短い待ちを
 *   繰り返して叩き続けないための下限
 * - 余裕: 解除の時刻ちょうどに送らないための上乗せ
 * - 回数の上限: 1 回の実行で待つ回数。30 秒の待ちが続いても、送るのは 2 リクエスト × 20 回で止まる
 */
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 300;
const MIN_RATE_LIMIT_WAIT_SECONDS = 30;
const RATE_LIMIT_WAIT_MARGIN_SECONDS = 5;
const MAX_RATE_LIMIT_WAITS_PER_RUN = 20;
/** 待ったあとに取得へ使える時間がこれより短いなら、待たずに run を終える */
const MIN_USABLE_MS_AFTER_WAIT = 60_000;

/**
 * 1サイクルの due-set の上限件数（SPR-411）。1サイクルを1 run で完了させるための値。
 *
 * 1 run で取得できるのは10バッチ・500件まで（準備 約45秒 + 45秒/バッチで、10バッチ目の開始が
 * 約450秒＝MAX_EXECUTION_TIME の 480秒以内。実測は 2026-11-14 16:03 JST の run）。準備が
 * 30秒遅れると10バッチ目が次の run に回りサイクルが2 run に延びるので、1バッチぶん空けて
 * 9バッチにしている。バッチ数の 9 は 45秒/バッチのペースから来ているので、取得ペース
 * （process-batch.ts）を変えたらここも見直す。
 *
 * サイクルが1 run で終わらないと、作品ID の再収集（新作の検知）と volatile の更新が
 * サイクル完了まで止まる。ペースを落とす前（SPR-410 以前）は全件でも1 run に収まっていた。
 */
const MAX_DUE_WORKS_PER_CYCLE = 9 * BATCH_SIZE;

/**
 * new + volatile だけで上限を超えるとき（大型セール中は volatile が 2,000件近くになる）でも
 * stable に回す最低件数。0 にすると stable の当日分 priceHistory が1日じゅう取れなくなる。
 */
const MIN_STABLE_DUE_PER_CYCLE = 50;

/**
 * SPR-229 Stage②: ティア差分によるdue-setフィルタの有効/無効フラグ。
 * 緊急時はこの環境変数をfalseにして再デプロイするだけで旧挙動（全件取得）に戻せる
 * （Firestoreスキーマ変更を伴わないためロールバックの障害はない）。
 * 呼び出し時に都度読む（モジュール読み込み時点で固定しない）ことで、テストから
 * `process.env`を切り替えて両分岐を検証できるようにする。
 */
function isTierFilteringEnabled(): boolean {
	return process.env.DLSITE_TIER_FILTERING_ENABLED !== "false";
}

/**
 * SPR-229 Stage②: ティア差分に基づき、この run で実際に取得すべき作品ID（due-set）を計算する
 *
 * stable ティア（変化の少ない旧作）は当日分 priceHistory が存在する場合のみスキップする。
 * `DLSITE_TIER_FILTERING_ENABLED=false` または `forceFullSweep=true`（週次フルスイープ）の
 * 場合はティア差分を無視して全件を対象にする。
 *
 * SPR-411: stable-due は1サイクルの上限（`MAX_DUE_WORKS_PER_CYCLE`）に収まる分だけを due-set に
 * 入れ、残りは次のサイクルへ繰り延べる。毎日0時（JST）は stable が全件 due になるため、
 * 上限が無いとそのサイクルが約5 run（10時間）に延びる。返す `tiered.stableDueIds` は
 * 「今回取得する分」（繰り延べ分は含まない）。全件対象の2経路（上記）には上限を掛けない。
 *
 * 受け入れている代償: stable の作品がセールに入ったことに気づくのは、その作品の順番が回って
 * きたとき（ティア判定は前回取得した `salesStatus.isSale` を見るため、取得するまで stable の
 * まま）。0時開始のセールの検知は「0時台の1 run」から「その日のどこか」に遅れる。
 *
 * read総数について: stable候補に対する`priceHistory/{today}`存在確認は、従来
 * `savePriceHistory`内で毎run・全作品に個別`get()`として発生していたread（重複防止チェック）を
 * 前段でバルク`getAll()`にまとめて行うもの。**stable-skip**作品（多数派）はread総数が実質不変
 * （後段の個別readが丸ごと不要になる代わりに前段のバルクreadが乗るだけ）。一方
 * **stable-due**作品（当日分がまだ無く実際に取得する少数派）は、前段のバルクreadに加えて
 * `savePriceHistory`側の個別重複チェックも従来通り実行されるため、その件数分だけreadが純増する
 * （レビュー指摘: 「新規readは発生しない」は無条件には成立しない。stable-dueは通常少数のため実害は小さい）。
 */
export async function computeDueWorkIds(
	currentWorkIds: string[],
	existingWorksMap: Map<string, WorkDocument>,
	forceFullSweep: boolean,
): Promise<{ dueWorkIds: string[]; tiered: TieredWorkIds | null }> {
	if (!isTierFilteringEnabled()) {
		logger.info("ティア差分をスキップして全件を対象にします", {
			理由: "DLSITE_TIER_FILTERING_ENABLED=false",
			対象数: currentWorkIds.length,
		});
		return { dueWorkIds: currentWorkIds, tiered: null };
	}

	// 週次フルスイープでも classifyAndFilterStableTier 自体は実行する（取りこぼし検知のため
	// stable想定の集合が必要）。差はdue-setに反映するかどうかのみ（下記）。
	// ティア分類は classifyWorkTiers で1回だけ行い、getStableCandidateIds /
	// classifyAndFilterStableTier の両方で結果を再利用する（同じ作品を2回分類しない）。
	const today = new Date();
	const tiers = classifyWorkTiers(currentWorkIds, existingWorksMap, today);
	const stableCandidateIds = getStableCandidateIds(currentWorkIds, tiers);
	const jstDate = getJSTDate();
	const priceHistoryTodayExists = await bulkCheckPriceHistoryExistsToday(
		stableCandidateIds,
		jstDate,
	);
	const classified = classifyAndFilterStableTier(currentWorkIds, tiers, priceHistoryTodayExists);

	// 週次フルスイープは全件が対象なので、繰り延べない（stable_due は分類結果のまま）。
	const stableLimit = forceFullSweep
		? classified.stableDueIds.length
		: Math.max(
				MIN_STABLE_DUE_PER_CYCLE,
				MAX_DUE_WORKS_PER_CYCLE - classified.newIds.length - classified.volatileIds.length,
			);
	const { selectedIds, deferredIds } = splitStableDueByLimit(
		classified.stableDueIds,
		stableLimit,
		jstDate,
	);
	const tiered: TieredWorkIds = { ...classified, stableDueIds: selectedIds };

	logger.info("ティア差分due-set計算完了(SPR-229 Stage②)", {
		対象総数: currentWorkIds.length,
		new: tiered.newIds.length,
		volatile: tiered.volatileIds.length,
		stable_due: tiered.stableDueIds.length,
		stable_deferred: deferredIds.length,
		stable_skip: tiered.stableSkippedIds.length,
	});

	if (forceFullSweep) {
		logger.info(
			"週次フルスイープ: due-setはティア差分を無視して全件にします（取りこぼし検知のためstable分類は維持）",
			{
				対象数: currentWorkIds.length,
				stable_would_skip: tiered.stableSkippedIds.length,
			},
		);
		return { dueWorkIds: currentWorkIds, tiered };
	}

	return { dueWorkIds: toDueWorkIds(tiered), tiered };
}

/**
 * バッチを途中で打ち切ったことをログに残す
 *
 * - レート制限・待たない run（Functions）: `alert` キー付きの WARN（log-based メトリクスの契約＝
 *   terraform/monitoring_dlsite.tf）。文言とキーを変えない
 * - レート制限・待つ run（Cloud Run Jobs）: 残り時間が足りずに終えるのは平常なので INFO。`alert` は付けない
 * - 締め切り: 平常時の Functions の run（約445秒）では起きない。出ていれば API のタイムアウトが
 *   続いている（失敗率のアラートと合わせて見る）か、複数 run にまたがるサイクルの最後のバッチ
 */
function logBatchInterruption(
	interruption: NonNullable<UnifiedFetchResult["interruption"]>,
	batchNumber: number,
	totalBatches: number,
	startTime: number,
	budget: RunBudget,
): void {
	const elapsedSeconds = Math.round((Date.now() - startTime) / 1000);
	if (interruption.reason === "rate_limit" && budget.waitOnRateLimit) {
		logger.info("DLsite レート制限: 待つ時間が残っていないため run を終了", {
			batchNumber,
			totalBatches,
			retryAfterSeconds: interruption.retryAfterSeconds,
			elapsedSeconds,
		});
		return;
	}
	if (interruption.reason === "rate_limit") {
		logger.warn("DLsite レート制限により run を中断", {
			alert: DLSITE_RATE_LIMITED_ALERT,
			batchNumber,
			totalBatches,
			retryAfterSeconds: interruption.retryAfterSeconds,
		});
		return;
	}
	logger.warn("API取得の締め切りにより run を中断", { batchNumber, totalBatches, elapsedSeconds });
}

/** 1 回の run でレート制限を待った回数と時間（run の集計ログに出す） */
interface RateLimitWaitStats {
	count: number;
	totalMs: number;
}

/**
 * レート制限の解除まで待つ時間（ms）を決める。待てないときは undefined
 *
 * 待てないのは、回数の上限に達したか、待ったあとに取得へ使える時間が残らないとき。
 */
function resolveRateLimitWaitMs(
	retryAfterSeconds: number | undefined,
	waits: RateLimitWaitStats,
	startTime: number,
	budget: RunBudget,
): number | undefined {
	if (waits.count >= MAX_RATE_LIMIT_WAITS_PER_RUN) {
		return undefined;
	}
	const waitSeconds =
		Math.max(retryAfterSeconds ?? DEFAULT_RATE_LIMIT_WAIT_SECONDS, MIN_RATE_LIMIT_WAIT_SECONDS) +
		RATE_LIMIT_WAIT_MARGIN_SECONDS;
	const waitMs = waitSeconds * 1000;
	const resumeAt = Date.now() + waitMs;
	return resumeAt + MIN_USABLE_MS_AFTER_WAIT <= startTime + budget.maxExecutionMs
		? waitMs
		: undefined;
}

/**
 * 1 バッチを処理する。レート制限を受けたら、予算が許す限り解除を待って、取れていない作品だけを取り直す
 *
 * 待つのは `budget.waitOnRateLimit` の run だけ。待たない run・待てない run は、`interruption` を付けて返す
 * （呼び出し側が cursor を進めずに run を終える）。待ちの回数と時間は `waits` に足し込む（副作用）。
 *
 * 取り直すのを `skippedWorkIds` に絞るのは、ブロックが開いている時間（約 3 分＝SPR-423）を、取得済みの
 * 作品の再取得で使わないため。
 */
async function processBatchWithRateLimitWaits(
	batchInfo: BatchProcessingInfo,
	startTime: number,
	budget: RunBudget,
	waits: RateLimitWaitStats,
): Promise<UnifiedFetchResult & { apiSuccessCount: number }> {
	let workIds = batchInfo.workIds;
	let isPartialRetry = false;
	let basicDataUpdated = 0;
	let apiCallCount = 0;
	let apiSuccessCount = 0;

	for (;;) {
		const result = await processBatch({ ...batchInfo, workIds, isPartialRetry });
		basicDataUpdated += result.basicDataUpdated;
		apiCallCount += result.apiCallCount;
		apiSuccessCount += result.apiSuccessCount ?? 0;
		const merged = {
			...result,
			workCount: basicDataUpdated,
			basicDataUpdated,
			apiCallCount,
			apiSuccessCount,
		};

		const interruption = result.interruption;
		if (interruption?.reason !== "rate_limit" || !budget.waitOnRateLimit) {
			return merged;
		}
		const waitMs = resolveRateLimitWaitMs(interruption.retryAfterSeconds, waits, startTime, budget);
		if (waitMs === undefined) {
			return merged;
		}

		waits.count += 1;
		waits.totalMs += waitMs;
		logger.info("DLsite レート制限のため待機", {
			batchNumber: batchInfo.batchNumber,
			totalBatches: batchInfo.totalBatches,
			retryAfterSeconds: interruption.retryAfterSeconds,
			waitSeconds: waitMs / 1000,
			waitCount: waits.count,
			remainingInBatch: interruption.skippedWorkIds.length,
		});
		await new Promise((resolve) => setTimeout(resolve, waitMs));
		workIds = interruption.skippedWorkIds;
		isPartialRetry = true;
	}
}

/** バッチループを抜けた理由（run の集計ログに出す） */
type BatchLoopStopReason = "completed" | "time_limit" | "rate_limit" | "deadline";

/**
 * バッチループ処理を実行
 */
async function executeBatchLoop(
	batches: string[][],
	startBatch: number,
	startTime: number,
	metadata: CollectionMetadata,
	budget: RunBudget,
	existingWorksMap?: Map<string, WorkDocument>,
	wouldSkipStableIds?: Set<string>,
): Promise<{
	totalUpdated: number;
	totalApiCalls: number;
	/** API から取得できた件数の合計（run の集計ログの `worksFetched`） */
	totalFetched: number;
	completedBatches: number[];
	stopReason: BatchLoopStopReason;
	rateLimitWaits: RateLimitWaitStats;
}> {
	let totalUpdated = 0;
	let totalApiCalls = 0;
	let totalFetched = 0;
	let stopReason: BatchLoopStopReason = "completed";
	const completedBatches: number[] = [];
	const rateLimitWaits: RateLimitWaitStats = { count: 0, totalMs: 0 };

	logger.info(
		`executeBatchLoop開始: startBatch=${startBatch}, batches.length=${batches.length}, completedBatches=${completedBatches.length}`,
	);

	// forループが実行されるかチェック
	if (startBatch >= batches.length) {
		logger.warn(
			`バッチ処理スキップ: startBatch(${startBatch}) >= batches.length(${batches.length})`,
		);
		logger.warn("これは全てのバッチが既に処理済みであることを意味します");
	}

	for (let i = startBatch; i < batches.length; i++) {
		// 実行時間チェック
		if (Date.now() - startTime > budget.maxExecutionMs) {
			logger.info(`実行時間制限に達しました。バッチ ${i}/${batches.length} で中断`);
			stopReason = "time_limit";

			await updateUnifiedMetadata({
				currentBatch: i,
				processedWorks: i * BATCH_SIZE,
				basicDataUpdated: (metadata.basicDataUpdated || 0) + totalUpdated,
				lastError: "実行時間制限により中断",
			});
			break;
		}

		// バッチ処理実行
		const batchInfo: BatchProcessingInfo = {
			batchNumber: i + 1,
			totalBatches: batches.length,
			workIds: batches[i] || [],
			startTime: Timestamp.now(),
			existingWorksMap,
			wouldSkipStableIds,
			fetchDeadlineAt: startTime + budget.fetchDeadlineMs,
		};

		const result = await processBatchWithRateLimitWaits(
			batchInfo,
			startTime,
			budget,
			rateLimitWaits,
		);
		totalUpdated += result.basicDataUpdated;
		totalApiCalls += result.apiCallCount;
		totalFetched += result.apiSuccessCount;

		// 打ち切り（レート制限＝SPR-408 / 締め切り＝SPR-319）: このバッチは未完了。cursor を進めずに中断し、
		// 次の run が同じバッチからやり直す（取れた分は保存済みで、再取得しても差分なしでスキップされる）。
		// 待つ run（Cloud Run Jobs）がここに来るのは、待つ時間が残っていないときだけ。
		if (result.interruption) {
			logBatchInterruption(result.interruption, i + 1, batches.length, startTime, budget);
			stopReason = result.interruption.reason;

			await updateUnifiedMetadata({
				currentBatch: i,
				processedWorks: i * BATCH_SIZE,
				basicDataUpdated: (metadata.basicDataUpdated || 0) + totalUpdated,
				lastError:
					result.interruption.reason === "rate_limit"
						? "レート制限により中断"
						: "API取得の締め切りにより中断",
			});
			break;
		}

		completedBatches.push(i);

		// メタデータ更新
		await updateUnifiedMetadata({
			currentBatch: i + 1,
			processedWorks: (i + 1) * BATCH_SIZE,
			basicDataUpdated: (metadata.basicDataUpdated || 0) + totalUpdated,
			completedBatches,
			lastError: result.error,
			currentBatchStartTime: Timestamp.now(),
		});

		// バッチ間の遅延
		if (i < batches.length - 1) {
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
	}

	return {
		totalUpdated,
		totalApiCalls,
		totalFetched,
		completedBatches,
		stopReason,
		rateLimitWaits,
	};
}

/**
 * 検索結果から読めた価格・割引率を works の保存値と比べ、件数をログに出す（SPR-418・観測のみ）
 *
 * **due-set には使っていない。** 検索結果で価格の変更とセールの開始・終了を見つけられるかを、
 * 本番（東京・全ページ）で確かめるための観測。`changed` は「個別に取り直す候補」、`unreadable` は
 * 「HTML から価格が読めなかった作品」。`unreadable` が多い回は、HTML の形が変わった疑いがある。
 */
function logListingComparison(
	workIds: string[],
	listings: Map<string, SearchListingItem>,
	existingWorksMap: Map<string, WorkDocument>,
): void {
	const comparison = compareListingWithStored(workIds, listings, existingWorksMap);
	logger.info("DLsite 検索結果と保存値の比較", {
		collected: workIds.length,
		listingRead: listings.size,
		unchanged: comparison.unchangedIds.length,
		changed: comparison.changedIds.length,
		unreadable: comparison.unreadableIds.length,
		new: comparison.newIds.length,
		changedSample: comparison.changedIds.slice(0, 5),
		unreadableSample: comparison.unreadableIds.slice(0, 5),
	});
}

/**
 * 新規バッチ処理の準備
 *
 * SPR-225 Stage 3a: 既存 works を読み、新作（`works` 不在）をサイクル先頭へ並べ替える。
 * 最新作は scrape 順で末尾に来るため、並べ替えないと末尾バッチ（タイムアウトで次 tick 待ち）
 * になり「登録直後にページに出ない」原因になる。先頭へ置くことで run がタイムアウトしても
 * 最初のバッチで作成される。取得した `existingWorksMap` は後段の skip 判定で再利用する
 * （二重読みを避ける）。
 *
 * SPR-229 Stage②: 並べ替えの前に `computeDueWorkIds` でティア差分の due-set 絞り込みを行う。
 * stable ティア（当日分 priceHistory あり）はこの run の対象から除外される。
 *
 * @param forceFullSweep 週次フルスイープ実行時 true（ティア差分を無視して全件を対象にする）
 */
async function prepareNewBatchProcessing(
	metadata: CollectionMetadata,
	forceFullSweep = false,
): Promise<{
	allWorkIds: string[];
	batches: string[][];
	existingWorksMap: Map<string, WorkDocument>;
	tiered: TieredWorkIds | null;
} | null> {
	// scrape 失敗時は stale な一覧でサイクルを回すより run を中断する方が安全。
	// 次の定期実行が自然なリトライになる（SPR-232: region 等価性の確認を経て asset fallback を撤去）。
	let currentWorkIds: string[];
	let listings: Map<string, SearchListingItem>;
	try {
		logger.info("作品ID収集を開始します...");
		({ workIds: currentWorkIds, listings } = await collectWorkListingForProduction());
		logger.info(`作品ID収集完了: ${currentWorkIds.length}件`);
	} catch (error) {
		logger.error("作品ID収集エラー: この run を中断します（次の定期実行でリトライ）", {
			error,
			errorType: error instanceof Error ? error.name : "Unknown",
		});
		return null;
	}

	// 作品数が変わっているかチェック
	const isWorkCountChanged =
		metadata.allWorkIds && metadata.allWorkIds.length !== currentWorkIds.length;

	if (isWorkCountChanged && metadata.allWorkIds) {
		logger.info("作品数が変更されたため新規処理として開始します", {
			前回の作品数: metadata.allWorkIds.length,
			現在の作品数: currentWorkIds.length,
		});
	}

	if (currentWorkIds.length === 0) {
		logger.error("収集対象の作品IDが見つかりません");
		return null;
	}

	// 既存 works を取得し、ティア差分でdue-setを絞り込んでから新作を先頭へ並べ替える（fast-lane）。
	const existingWorksMap = await getExistingWorksMap(currentWorkIds);
	logListingComparison(currentWorkIds, listings, existingWorksMap);
	const { dueWorkIds, tiered } = await computeDueWorkIds(
		currentWorkIds,
		existingWorksMap,
		forceFullSweep,
	);
	const { ordered: allWorkIds, newCount } = orderNewWorksFirst(dueWorkIds, existingWorksMap);
	logger.info("新規バッチ: 新作を先頭へ並べ替え（SPR-225 Stage 3a・fast-lane）", {
		scrape総数: currentWorkIds.length,
		due対象数: dueWorkIds.length,
		新作: newCount,
		既存: dueWorkIds.length - newCount,
	});

	const batches = chunkArray(allWorkIds, BATCH_SIZE);
	const tierBreakdown = tiered
		? {
				newCount: tiered.newIds.length,
				volatileCount: tiered.volatileIds.length,
				stableDueCount: tiered.stableDueIds.length,
				stableSkippedCount: tiered.stableSkippedIds.length,
			}
		: undefined;
	await initializeNewBatchProcessing(
		allWorkIds,
		batches,
		tierBreakdown,
		forceFullSweep,
		tiered?.stableSkippedIds,
	);

	return { allWorkIds, batches, existingWorksMap, tiered };
}

/**
 * SPR-225 Stage 1: この run で stat 変化のあった creator を 1 回ずつ recompute する。
 *
 * `updateCreatorWorkMapping` が per-work で積んだ変更 creator を run 末尾で dedup 取り出しし、
 * creator ごと 1 回だけ `recomputeCreatorStats`（全作品スキャン）を実行する。完走・中断・例外の
 * いずれの経路でも呼ばれる前提（finally）。recompute 失敗は集計の denormalize ズレに留まり、
 * 週次 `checkDataIntegrity` でも修復されるためログのみで握る。
 */
async function recomputeQueuedCreators(): Promise<void> {
	const creatorIds = takeQueuedCreators();
	if (creatorIds.length === 0) {
		return;
	}

	const results = await Promise.allSettled(
		creatorIds.map((creatorId) => recomputeCreatorStats(creatorId)),
	);
	// 失敗時はどの creator が denormalize ズレのまま残ったかを ID で残す
	// （デプロイ直後の観測で追えるように。週次 cron で最終的に修復される）。
	const failedIds = results
		.map((r, i) => (r.status === "rejected" ? creatorIds[i] : undefined))
		.filter((id): id is string => id !== undefined);
	logger.info("creator集計recompute(SPR-225 Stage1・dedup後)", {
		対象creator数: creatorIds.length,
		失敗: failedIds.length,
		...(failedIds.length > 0 && { 失敗creatorIds: failedIds }),
	});
}

/**
 * この run が処理すべきサイクル情報（継続 or 新規）
 */
export interface CycleInfo {
	allWorkIds: string[];
	batches: string[][];
	startBatch: number;
	/** 新規処理時は prepareNewBatchProcessing で取得済みの既存マップ（二重読み回避、継続時は undefined） */
	preparedExistingWorksMap?: Map<string, WorkDocument>;
	/** SPR-229: 週次フルスイープの取りこぼし検知に使う「stable想定」作品ID集合 */
	wouldSkipStableIds?: Set<string>;
}

/**
 * 継続処理かどうかに応じて、この run が処理すべき作品ID/バッチ/取りこぼし検知集合を組み立てる
 *
 * SPR-229: due-set/週次モードはサイクル開始時（新規処理）に確定済みのため、継続処理では
 * 再判定しない。forceFullSweep が渡されていても前サイクルが tiered モードで継続中なら
 * 今回は反映されない。ただしその場合 `pendingFullSweep` をメタデータに記録し、次に新規
 * サイクルが始まるタイミング（継続中サイクル完了後の次run）で強制フルスイープとして
 * 拾い直す（レビュー指摘対応: 継続中サイクルとの衝突で週次フルスイープがその週丸ごと
 * 無音で消えるのを防ぐ。1週間まるまる遅延はしない）。
 */
export async function resolveCycleInfo(
	metadata: CollectionMetadata,
	continuationInfo: ReturnType<typeof getContinuationInfo>,
	forceFullSweep: boolean,
): Promise<CycleInfo | null> {
	if (continuationInfo.isContinuation === true) {
		if (forceFullSweep) {
			logger.warn(
				"週次フルスイープの発火時に前サイクルが継続中でした。pendingFullSweepを記録し次の新規サイクルで拾い直します",
			);
			await updateUnifiedMetadata({ pendingFullSweep: true });
		}
		const allWorkIds = continuationInfo.allWorkIds;
		const batches = chunkArray(allWorkIds, BATCH_SIZE);
		const startBatch = continuationInfo.startBatch;
		const wouldSkipStableIds =
			metadata.isFullSweepCycle && metadata.fullSweepWouldSkipWorkIds
				? new Set(metadata.fullSweepWouldSkipWorkIds)
				: undefined;
		logger.info(
			`継続処理詳細: allWorkIds.length=${allWorkIds.length}, batches.length=${batches.length}, startBatch=${startBatch}`,
		);
		return { allWorkIds, batches, startBatch, wouldSkipStableIds };
	}

	// 新規処理: 作品IDを収集。前サイクルが継続中で反映できなかった週次フルスイープが
	// pendingFullSweepとして残っていれば、ここで拾い直す。
	const effectiveFullSweep = forceFullSweep || metadata.pendingFullSweep === true;
	const prepared = await prepareNewBatchProcessing(metadata, effectiveFullSweep);
	if (!prepared) {
		return null;
	}
	const wouldSkipStableIds =
		effectiveFullSweep && prepared.tiered ? new Set(prepared.tiered.stableSkippedIds) : undefined;
	return {
		allWorkIds: prepared.allWorkIds,
		batches: prepared.batches,
		startBatch: 0,
		preparedExistingWorksMap: prepared.existingWorksMap,
		wouldSkipStableIds,
	};
}

/**
 * 統合データ収集処理の実行
 *
 * @param forceFullSweep SPR-229 Stage②: 週次フルスイープ実行時 true（ティア差分を無視して全件を対象にする）
 * @param budget この run の予算（SPR-417）。省略時は Functions の値（待たずに打ち切る）
 */
export async function runUnifiedDataCollection(
	forceFullSweep = false,
	budget: RunBudget = FUNCTION_RUN_BUDGET,
): Promise<UnifiedFetchResult> {
	// SPR-225 Stage 0/P0: dlsite 同期 reads の内訳をこの run の分だけ計測する（挙動は変えない）。
	resetDlsiteReadMetrics();
	// SPR-225 Stage 1: 変更 creator の recompute キューを run 開始でクリアする。
	resetCreatorRecomputeQueue();

	// 実行時間の計測は run 起動時点から始める（SPR-318）。準備処理（メタデータ読み・
	// 作品ID収集・既存作品の読み取り）に約45秒かかるため、準備完了後に測ると MAX_EXECUTION_TIME が
	// そのまま関数 timeout との差になってくれない。
	const startTime = Date.now();

	try {
		// メタデータから処理状態を確認
		const metadata = await getOrCreateUnifiedMetadata();

		// 継続処理かどうかを先に判定し、この run が処理すべきサイクル情報を組み立てる
		const continuationInfo = getContinuationInfo(metadata);
		const cycleInfo = await resolveCycleInfo(metadata, continuationInfo, forceFullSweep);
		if (!cycleInfo) {
			return {
				workCount: 0,
				apiCallCount: 0,
				basicDataUpdated: 0,
				error: "収集対象の作品IDが見つかりません",
			};
		}
		const { allWorkIds, batches, startBatch, preparedExistingWorksMap, wouldSkipStableIds } =
			cycleInfo;

		// この run が対象とする作品ID（継続時は残りバッチ分・新規時は全件＝startBatch=0）。
		const remainingWorkIds = batches.slice(startBatch).flat();

		// 既存 works マップ: 新規処理は prepareNewBatchProcessing で並べ替え時に取得済みのものを
		// 再利用する（二重読み回避）。残りバッチ分を改めて取得するのは継続処理のときだけ
		// （preparedExistingWorksMap が未設定なのは継続時のみ）。
		const existingWorksMap =
			preparedExistingWorksMap ?? (await getExistingWorksMap(remainingWorkIds));
		logger.info(
			`既存作品マップ取得完了: ${existingWorksMap.size}件（対象: ${remainingWorkIds.length}件）`,
		);

		// デバッグ: バッチ処理の状態を確認
		logger.info(`バッチ処理開始: batches.length=${batches.length}, startBatch=${startBatch}`);
		if (batches.length === 0) {
			logger.error("バッチ配列が空です");
		}

		// バッチ処理の実行
		const { totalUpdated, totalApiCalls, totalFetched, stopReason, rateLimitWaits } =
			await executeBatchLoop(
				batches,
				startBatch,
				startTime,
				metadata,
				budget,
				existingWorksMap,
				wouldSkipStableIds,
			);
		const allBatchesCompleted = stopReason === "completed";

		// 1 回の run の取得量と待ち時間（SPR-417）。1 日の取得件数は、このログの worksFetched を足して数える。
		// - apiCalls: API を呼んで結果が出た件数（成功 + 失敗）
		// - worksFetched: そのうち取得できた件数。ログベースメトリクス dlsite_fetch_progress が `worksFetched>0` の
		//   run を数える（terraform/monitoring_dlsite.tf）。キー名と意味を変えない
		// - worksUpdated: 取得できたうち、差分があって works を更新した件数（平常でも 0 になりうる）
		logger.info("DLsite run の集計", {
			apiCalls: totalApiCalls,
			worksFetched: totalFetched,
			worksUpdated: totalUpdated,
			stopReason,
			rateLimitWaits: rateLimitWaits.count,
			rateLimitWaitSeconds: Math.round(rateLimitWaits.totalMs / 1000),
			elapsedSeconds: Math.round((Date.now() - startTime) / 1000),
		});

		if (allBatchesCompleted) {
			await finalizeCompletedProcessing(allWorkIds, totalUpdated);
		}

		return {
			workCount: totalUpdated,
			apiCallCount: totalApiCalls,
			basicDataUpdated: totalUpdated,
			unificationComplete: allBatchesCompleted,
		};
	} catch (error) {
		logger.error("統合データ収集エラー:", error);

		await updateUnifiedMetadata({
			isInProgress: false,
			lastError: error instanceof Error ? error.message : "不明なエラー",
			lastFetchedAt: Timestamp.now(),
		});

		return {
			workCount: 0,
			apiCallCount: 0,
			basicDataUpdated: 0,
			error: error instanceof Error ? error.message : "不明なエラー",
		};
	} finally {
		// SPR-225 Stage 1: 変更のあった creator を run 末尾で creator ごと 1 回だけ recompute。
		// 中断/例外時も、それまでに処理済みのバッチ分は recompute される（次 run へ持ち越さない）。
		await recomputeQueuedCreators();
		// この run の dlsite 同期 reads 内訳を 1 行で出す（type=QUERY の主因を分解。worksMap /
		// creator-sync / recompute を網羅）。recompute(drain) の読み取りも計上するため recompute の
		// 後に出す。Cloud Monitoring の絞り込みキーにするため、メッセージは Stage を含めない恒久キー。
		logger.info("dlsite reads計測(run)", { ...getDlsiteReadMetrics() });
	}
}
